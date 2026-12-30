import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getPackageDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { connect } from "../src/rpc.ts";

// Exercise the real CLI, extension loader, tool dispatcher, codemode and child
// processes. Only the provider is scripted; no keys or inference are needed.
test("ordinary and codemode delegation persist usage once and integrate explicitly", { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "substrate-cli-"));
  const cwd = join(dir, "project");
  await mkdir(cwd);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen: Record<string, string[][]> = {};
  const calls: Record<string, [string, object][]> = {
    parent: [
      ["agents_run", { tasks: [{ prompt: "write" }] }],
      ["codemode", { code: `
        const [worker] = await tools.agents_list({});
        const [scout] = await tools.agents_run({ tasks: [{ prompt: "review", workspace: "shared", model: "fixture/scout" }], background: true });
        const {results} = await tools.agents_wait({ids: [scout.id]});
        if (results[0].output !== "ok" || worker.status !== "completed") throw Error("unexpected results");
        return await tools.agents_integrate({ids: [worker.id]});
      ` }]
    ],
    writer: [["write", { path: "answer.txt", content: "written" }]]
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, tools } = JSON.parse(body);
    (seen[model] ??= []).push(tools.map((tool: { function: { name: string } }) => tool.function.name));
    const call = calls[model]?.shift();
    const delta = call ? { tool_calls: [{ index: 0, id: `call_${model}_${seen[model].length}`, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "ok" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = { id: "fixture", model, object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: call ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const save = (name: string, data: unknown) => writeFile(join(dir, name), JSON.stringify(data));
  await save("settings.json", { packages: [join(import.meta.dirname, "..")], defaultTools: ["+codemode"] });
  await save("agents.json", { defaultModel: "fixture/writer", snapshot: { stateDir: join(dir, "state") } });
  await save("models.json", { providers: { fixture: {
    api: "openai-completions", apiKey: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`,
    models: ["parent", "writer", "scout"].map(id => ({ id, name: id }))
  } } });
  const done = Promise.withResolvers<void>();
  const cli = join(process.env.PI_TEST_PACKAGE ?? getPackageDir(), "dist/bundle/cli.js");
  const rpc = connect([cli, "--mode", "rpc", "--model", "fixture/parent", "--no-approve"], cwd,
    { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_AGENTS_CHILD: undefined, PI_AGENTS_PARENT_SESSION_ID: undefined, PI_AGENTS_TASK_ID: undefined }, event => {
      if (event.type === "agent_settled") done.resolve();
    });
  t.after(async () => { await rpc.close(); });
  const state = await rpc.send({ type: "get_state" });
  await rpc.send({ type: "prompt", message: "test" });
  const error = await Promise.race([done.promise, rpc.failure]);
  if (error) throw error;
  const { entries } = await rpc.send({ type: "get_entries" });
  const results = entries.flatMap(e => e.type === "message" && e.message.role === "toolResult" ? [e.message] : []);
  assert.deepEqual(results.map(r => r.isError), [false, false], JSON.stringify(results.map(r => r.content)));
  assert.ok(results.every(r => !r.usage));
  const submitted = entries.filter(e => e.type === "custom" && e.customType === "agents.submitted");
  assert.equal(submitted.length, 2);
  assert.equal(entries.filter(e => e.type === "custom" && e.customType === "agents.integration").length, 1);
  assert.ok(seen.parent[0].includes("agents_run"));
  assert.ok(!seen.writer[0].includes("agents_run"));
  assert.ok(!seen.scout[0].includes("agents_run"));
  assert.ok(!seen.scout[0].some(n => ["edit", "write", "apply_patch"].includes(n)));
  assert.ok(seen.writer[0].some(n => ["edit", "write", "apply_patch"].includes(n)));
  const usage = entries.filter(e => e.type === "usage" && e.kind === "subagent");
  assert.deepEqual(usage.map(e => e.type === "usage" && [e.model, e.usage.totalTokens]), [["writer", 30], ["scout", 15]]);
  const finished = entries.filter(e => e.type === "custom" && e.customType === "agents.finished");
  assert.equal(finished.length, 2);
  for (const entry of finished) {
    if (entry.type !== "custom") continue;
    const data = entry.data as { sessionFile: string; id: string };
    assert.equal(SessionManager.open(data.sessionFile).getHeader()?.parentSession, state.sessionFile);
    assert.ok(usage.some(e => e.type === "usage" && e.note === data.id));
  }
  assert.equal(await readFile(join(cwd, "answer.txt"), "utf8"), "written");
});
