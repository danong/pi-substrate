import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { connect } from "../src/rpc.ts";
import { runWorker } from "../src/session.ts";
import { Runtime } from "../src/runtime.ts";

const worker = join(import.meta.dirname, "worker.mjs");
const cwd = process.cwd();
for (const mode of ["normal", "stubborn"]) {
  test(`shutdown reaps ${mode} worker`, { timeout: 5000 }, async () => {
    const rpc = connect([worker, mode], cwd, {}, () => {});
    const pid = Number((await rpc.send({ type: "get_state" })).sessionId);
    const failed = assert.rejects(rpc.send({ type: "steer", message: "pending" }), /closed/);
    assert.equal(await rpc.close(300), mode === "stubborn" ? "SIGKILL" : 0);
    await failed;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}

test("unexpected exit rejects every pending command", { timeout: 5000 }, async () => {
  const rpc = connect([worker, "crash"], cwd, {}, () => {});
  try {
    await Promise.all([
      assert.rejects(rpc.send({ type: "steer", message: "pending" }), /exited \(23\)/),
      assert.rejects(rpc.send({ type: "abort" }), /exited \(23\)/)
    ]);
  } finally { await rpc.close(); }
});

test("crash after prompt acceptance releases capacity without waiting for settlement", { timeout: 5000 }, async () => {
  const runtime = new Runtime({ defaultModel: "fixture/normal", concurrency: { total: 1 } },
    (task, ctx, report) => runWorker(task, ctx, report, [worker, task.model.split("/")[1]]));
  const [a, b] = await runtime.run([
    { prompt: "test", workspace: "shared", model: "fixture/crash" },
    { prompt: "test", workspace: "shared" }
  ], { cwd, parentId: "test", trusted: false });
  assert.equal(a.status, "failed");
  assert.match(a.error!, /exited \(23\)/);
  assert.equal(b.output, "ok");
});

test("message and tool events produce a deterministic activity sequence", { timeout: 5000 }, async () => {
  const reports: Record<string, unknown>[] = [];
  const output = await runWorker(
    { id: "activity", prompt: "go", model: "fixture/activity" },
    { cwd, parentId: "test", trusted: false, signal: new AbortController().signal, ready: async () => {} },
    data => reports.push(data),
    [worker, "activity"]
  );
  assert.equal(output, "Hello world");
  const activity = reports.filter(r => "activity" in r);
  assert.deepEqual(activity.map(r => [r.activity, r.activityType]), [
    ["generating", "generating"],   // execution start
    ["generating", "generating"],   // message_start
    ["generating", "generating"],   // message_update
    ["ready", "idle"],              // assistant turn ends before its tools run
    ["tool: bash", "executing"],    // tool_execution_start
    ["running: bash", "executing"], // tool_execution_update
    ["done: bash", "executing"],    // tool_execution_end
    ["generating", "generating"],   // message_start
    ["generating", "generating"],   // message_update
    ["ready", "idle"]               // final turn ends
  ]);
  const at = activity.map(r => r.activityAt as number);
  assert.ok(at.every((t, i) => t >= (at[i - 1] ?? 0)));
});

test("cancelling a stuck worker reaps it before the next admission", { timeout: 6000 }, async () => {
  const ready = Promise.withResolvers<void>();
  let pid = 0;
  const runtime = new Runtime({ defaultModel: "fixture/normal", concurrency: { total: 1 } },
    (task, ctx, report) => {
      if (pid) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      return runWorker(task, { ...ctx, ready(fn) { ctx.ready(fn); ready.resolve(); } }, data => {
        if (data.sessionId) pid = Number(data.sessionId);
        report(data);
      }, [worker, task.model.split("/")[1]]);
    });
  const ids = runtime.submit([
    { prompt: "test", workspace: "shared", model: "fixture/stubborn" },
    { prompt: "test", workspace: "shared" }
  ], { cwd, parentId: "test", trusted: false });
  await ready.promise;
  await runtime.cancel([ids[0]]);
  const { results } = await runtime.wait(ids);
  assert.deepEqual(results.map(r => r.status), ["cancelled", "completed"]);
});


for (const mode of ["descendant", "detached"]) test(`forced shutdown stops Bash (${mode})`, { timeout: 5000 }, async () => {
  const rpc = connect([worker, mode], cwd, {}, () => {});
  const state = await rpc.send({ type: "get_state" }) as unknown as { descendantPid: number };
  await rpc.close(300);
  assert.throws(() => process.kill(state.descendantPid, 0), { code: "ESRCH" });
});
