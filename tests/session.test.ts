import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { sumUsage, recoverUsage } from "../src/session.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("usage recovery tolerates interrupted JSONL and distinguishes missing from measured zero", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-"));
  try {
    const file = join(dir, "session.jsonl");
    assert.equal(await recoverUsage(file), undefined);
    for (const totalTokens of [0, 42]) {
      await writeFile(file, JSON.stringify({ type: "usage", usage: { totalTokens } }) + '\n{"unfinished":');
      assert.equal((await recoverUsage(file))?.totalTokens, totalTokens);
    }
  } finally { await rm(dir, { recursive: true }); }
});

test("counts all billed entries once, including compacted turns and nested tool totals", () => {
  const usage = {
    input: 10, output: 5, reasoning: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 17,
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }
  };
  const entries = [
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage, details: { usage } } },
    { type: "usage", usage },
    { type: "compaction", usage },
    { type: "custom", data: { usage } }
  ] as SessionEntry[];
  const sum = sumUsage(entries);
  assert.equal(sum?.totalTokens, 68);
  assert.equal(sum?.reasoning, 12);
  assert.equal(sum?.cost.total, 8);
  assert.equal(usage.input, 10);
  assert.equal(sumUsage([]), undefined);
});
