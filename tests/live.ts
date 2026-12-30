// Opt-in: two real provider calls through the same runtime as the extension.
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execute, recoverUsage } from "../src/session.ts";
import { Runtime } from "../src/runtime.ts";

const cwd = process.cwd();
const parent = SessionManager.create(cwd);
parent.appendMessage({ role: "user", content: "Pi Substrate smoke test", timestamp: Date.now() });
const models = ["basalt/qwen4", "openai-codex/gpt-6-luna"];
const runtime = new Runtime({ defaultModel: models[0], defaultThinking: "low" }, execute);
try {
  const results = await runtime.run(models.map(model => ({
    model, workspace: "shared", prompt: "Reply only OK. Do not use tools."
  })), { cwd, parentId: parent.getSessionId(), parentFile: parent.getSessionFile(), trusted: false }, AbortSignal.timeout(120_000));
  for (const r of results) {
    console.log(r.model, r.status, r.sessionId, r.usageStatus, r.usage?.totalTokens, r.error ?? "");
  }
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, "completed");
    const child = SessionManager.open(r.sessionFile!);
    assert.equal(child.getHeader()?.parentSession, parent.getSessionFile());
    assert.equal(child.getSessionId(), r.sessionId);
    const messages = child.getEntries().flatMap(e => e.type === "message" ? [e.message] : []);
    const replies = messages.filter(m => m.role === "assistant");
    assert.ok(replies.length && replies.every(m => `${m.provider}/${m.model}` === models[i]));
    const tools = messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []);
    console.log(r.model, "loaded tools:", tools.join(", "));
    assert.ok(tools.includes("codemode"));
    if (i === 1) assert.ok(tools.includes("apply_patch"));
    assert.equal(r.usageStatus, "complete");
    assert.ok(r.usage!.totalTokens > 0);
    assert.deepEqual(await recoverUsage(r.sessionFile), r.usage);
  }
} finally { await runtime.shutdown(); }
