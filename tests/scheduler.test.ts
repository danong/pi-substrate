import test from "node:test";
import assert from "node:assert/strict";
import { Runtime, type Task } from "../src/runtime.ts";

const context = { cwd: process.cwd(), trusted: false, parentId: "test" };
const task = (model = "local/a"): Task => ({ prompt: "test", workspace: "shared", model });

test("interrupting wait leaves submitted jobs alive; foreground interruption cancels only its batch", async () => {
  const rt = new Runtime({ defaultModel: "local/a" }, async (_, ctx) =>
    new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(Error("abort")))));
  const signal = new AbortController();
  const background = rt.submit([task()], context);
  const wait = rt.wait(background, "all", undefined, signal.signal);
  const run = rt.run([task(), task()], context, signal.signal);
  signal.abort();
  await Promise.all([assert.rejects(wait), assert.rejects(run)]);
  assert.deepEqual(rt.list().map(r => r.status), ["running", "cancelled", "cancelled"]);
  await rt.shutdown();
});

test("overlapping caps, steering, event waits and cancellation during teardown", async () => {
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<string>());
  const calls: string[] = [];
  const runtime = new Runtime({
    defaultModel: "local/a", concurrency: { total: 2, providers: { local: 1 }, models: { "local/a": 2, "cloud/c": 1 } }
  }, async (t, ctx) => {
    const gate = gates[calls.length];
    calls.push(t.model);
    ctx.ready(async text => gate.resolve(text));
    return gate.promise;
  });
  const ids = runtime.submit([task(), task("local/b"), task("cloud/c"), task("cloud/c")], context);
  assert.deepEqual(calls, ["local/a", "cloud/c"]);
  assert.equal((await runtime.wait(ids, "all", 1)).timedOut, true);
  const cancelled = runtime.cancel([ids[0]]);
  assert.equal(calls.length, 2);
  gates[0].resolve("");
  await cancelled;
  assert.equal(calls[2], "local/b");
  assert.equal((await runtime.wait(ids, "any")).results[0].status, "cancelled");
  await runtime.cancel([ids[3]]);
  await runtime.message(ids[2], "ok");
  gates[2].resolve("done");
  const { results } = await runtime.wait(ids);
  assert.deepEqual(results.map(r => r.status), ["cancelled", "completed", "completed", "cancelled"]);
  assert.equal(results[2].output, "ok");
  assert.equal(calls.length, 3);
});

test("instructions during worker initialization are buffered until steering is ready", async () => {
  const init = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<string>();
  const delivered: string[] = [];
  const runtime = new Runtime({ defaultModel: "local/a" }, async (_, ctx) => {
    await init.promise; // initialization stalls before the RPC steering handler exists
    ctx.ready(async text => {
      delivered.push(text);
      gate.resolve(text);
    });
    return gate.promise;
  });
  const ids = runtime.submit([task()], context);
  assert.equal(runtime.list()[0].status, "running");
  await runtime.message(ids[0], "first");
  await runtime.message(ids[0], "second");
  assert.deepEqual(delivered, []); // accepted and buffered, not rejected
  init.resolve();
  const { results } = await runtime.wait(ids);
  assert.equal(results[0].status, "completed", results[0].error);
  assert.deepEqual(delivered, ["first", "second"]); // delivered exactly once, in order
  assert.equal(results[0].output, "first");
  await assert.rejects(runtime.message(ids[0], "late"), /not accepting/);
  await runtime.shutdown();
});

test("failed buffered delivery is observable on the result and strands nothing", async () => {
  const init = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<string>();
  const delivered: string[] = [];
  let attempts = 0;
  const runtime = new Runtime({ defaultModel: "local/a" }, async (_, ctx) => {
    await init.promise; // initialization stalls before the RPC steering handler exists
    ctx.ready(async text => {
      attempts++;
      if (attempts === 1) throw Error("Instruction not queued"); // the first buffered instruction is rejected
      delivered.push(text);
      gate.resolve(text);
    });
    return gate.promise;
  });
  const ids = runtime.submit([task()], context);
  await runtime.message(ids[0], "first");
  await runtime.message(ids[0], "second");
  assert.deepEqual(delivered, []); // buffered during initialization
  init.resolve();
  const { timedOut, results } = await runtime.wait(ids, "all", 1000);
  assert.equal(timedOut, false, "worker stalled; buffered delivery did not complete");
  assert.equal(results[0].status, "completed");
  assert.match(results[0].error ?? "", /Instruction delivery failed/); // observable through the result
  assert.deepEqual(delivered, ["second"]); // later instruction still delivered
  assert.equal(attempts, 2); // rejected instruction is not retried
  assert.equal(results[0].output, "second");
  await runtime.shutdown();
});

test("steering delivery stops when the job is cancelled mid-batch", async () => {
  const delivered: string[] = [];
  const started = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const runtime = new Runtime({ defaultModel: "local/a" }, async (_, ctx) => {
    ctx.ready(async text => {
      if (text === "first") { started.resolve(); await hold.promise; return; }
      delivered.push(text);
    });
    return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => setTimeout(() => reject(Error("abort")), 10)));
  });
  const ids = runtime.submit([task()], context);
  void runtime.message(ids[0], "first");
  void runtime.message(ids[0], "second");
  await started.promise; // first send is in flight
  const cancelled = runtime.cancel([ids[0]]);
  hold.resolve();
  await new Promise(resolve => setTimeout(resolve, 0)); // let the delivery loop resume after the in-flight send
  assert.deepEqual(delivered, []); // cancellation checked before the second send
  await cancelled;
  assert.deepEqual(delivered, []); // cancellation checked before the second send
  assert.equal(runtime.list()[0].status, "cancelled");
  await runtime.shutdown();
});

test("setup failure releases capacity; shutdown drains queued and running jobs", async () => {
  const runtime = new Runtime({ defaultModel: "local/a", concurrency: { total: 1 } }, async (t, ctx) => {
    if (t.model === "bad/key") throw Error("Unknown model");
    return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(Error("abort"))));
  });
  const ids = runtime.submit([task("bad/key"), task(), task()], context);
  await runtime.wait(ids, "any");
  await runtime.shutdown();
  assert.deepEqual(runtime.list().map(r => r.status), ["failed", "cancelled", "cancelled"]);
  assert.throws(() => runtime.submit([task()], context));
});

test("throwing progress listener does not block scheduler or settlement", async () => {
  const gates = Promise.withResolvers<string>();
  const runtime = new Runtime({ defaultModel: "local/a", concurrency: { total: 2 } }, async (t, ctx) => {
    ctx.ready(async () => {});
    return gates.promise;
  });

  runtime.subscribe(() => { throw Error("UI listener crashed"); });

  const ids = runtime.submit([task(), task(), task()], context);
  
  // First task should start despite listener throwing during drain()
  assert.equal(runtime.list(ids)[0].status, "running");
  
  // Second task should also start (capacity available)
  assert.equal(runtime.list(ids)[1].status, "running");
  
  // Third should be queued
  assert.equal(runtime.list(ids)[2].status, "queued");
  
  // Resolve first task - settle() calls changed() which should not throw
  gates.resolve("done");
  
  // Wait for completion - should not hang
  const { timedOut, results } = await runtime.wait(ids, "all", 1000);
  
  // Verify settlement completed and third task was admitted
  assert.equal(timedOut, false);
  assert.deepEqual(results.map(r => r.status), ["completed", "completed", "completed"]);
  
  await runtime.shutdown();
});
