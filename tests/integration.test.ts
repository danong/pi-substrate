import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { Runtime } from "../src/runtime.ts";

async function setup(t: TestContext, kind = "git") {
  const temp = await mkdtemp(join(tmpdir(), "merge-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "root");
  await mkdir(cwd);
  const cmd = (name: string, ...args: string[]) => execFileSync(name, args, { cwd, encoding: "utf8", stdio: "pipe" });
  if (kind === "git") cmd("git", "init", "-q");
  else cmd("jj", "git", "init", kind === "jj" ? "--no-colocate" : "--colocate");
  const put = (name: string, text: string) => writeFile(join(cwd, name), text);
  const get = (name: string) => readFile(join(cwd, name), "utf8");
  const identity = () => [
    kind !== "jj" && cmd("git", "ls-files", "--stage"),
    kind !== "jj" && cmd("git", "for-each-ref"),
    kind !== "git" && cmd("jj", "--at-op=@", "--ignore-working-copy", "op", "log", "-n1", "--no-graph", "-T", "id")
  ];
  await put("source", "before\n");
  if (kind === "git") cmd("git", "add", "source");
  else cmd("jj", "status");
  const original = "a\n2\n3\n4\nb\n6\n7\n8\nc\ndirty\n";
  await put("source", original);
  const runtime = new Runtime({ defaultModel: "fake/model", snapshot: { stateDir: join(temp, "runs") } },
    async (task, ctx) => {
      for (const [name, value] of Object.entries<string>(JSON.parse(task.prompt))) {
        await mkdir(join(ctx.cwd, name, ".."), { recursive: true });
        await writeFile(join(ctx.cwd, name), value);
      }
      return "ok";
    });
  async function run(...changes: Record<string, string>[]) {
    const results = await runtime.run(changes.map(change => ({ prompt: JSON.stringify(change) })),
      { cwd, trusted: false, parentId: "test" });
    for (const result of results) assert.equal(result.status, "completed", result.error);
    return results.map(r => r.id);
  }
  return { runtime, put, get, run, identity, original, cwd };
}

for (const kind of ["git", "jj", "colocated"]) test(`${kind}: merge compatible workers and later parent changes once`, async t => {
  const { runtime, put, get, run, identity, original } = await setup(t, kind);
  const before = identity();
  const ids = await run({ source: original.replace("a", "A"), first: "one" }, { source: original.replace("b", "B"), second: "two" });
  await put("source", original.replace("c", "C"));
  const [a, b] = await Promise.all([runtime.integrate(ids), runtime.integrate(ids)]);
  assert.equal(a.status, "integrated", JSON.stringify(a));
  assert.equal(b.status, "already_integrated");
  assert.equal(await get("source"), "A\n2\n3\n4\nB\n6\n7\n8\nC\ndirty\n");
  assert.equal(await get("first"), "one");
  assert.equal(await get("second"), "two");
  await put("source", "parent rewrote");
  assert.equal((await runtime.integrate([ids[0]])).status, "already_integrated");
  assert.equal(await get("source"), "parent rewrote");
  assert.deepEqual(identity(), before);
});

test("worker conflict preserves all files, allows retrying one patch; parent conflict stays pending", async t => {
  const { runtime, put, get, run, original } = await setup(t);
  await put(".gitattributes", "source merge=union\n");
  const ids = await run({ source: "one", added: "new" }, { source: "two" });
  const result = await runtime.integrate(ids);
  assert.deepEqual(result, { status: "conflict", conflicts: [{ path: "source", agents: ids }], parentModified: false });
  assert.equal(await get("source"), original);
  await assert.rejects(get("added"), { code: "ENOENT" });
  await put("source", "other");
  assert.equal((await runtime.integrate([ids[0]])).status, "conflict");
  assert.equal(await get("source"), "other");
  await put("source", original);
  assert.equal((await runtime.integrate([ids[0]])).status, "integrated");
  assert.equal(await get("source"), "one");
  const dir = runtime.list(ids)[0].runDir!;
  await runtime.discard(ids[0]);
  assert.deepEqual(runtime.list(ids).map(r => r.integration), ["integrated", "discarded"]);
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
  assert.equal(await get("source"), "one");
});

test("protect ignored files, even when identical, and reject parent symlink ancestors", async t => {
  const { runtime, cwd, run, get, put, original } = await setup(t);
  await put(".git/info/exclude", "private\n");
  await put("private", "mine");
  const ids = await run({ private: "mine", source: "new" }, { "alias/file": "unsafe" });
  await symlink(".", join(cwd, "alias"));
  const result = await runtime.integrate(ids);
  assert.equal(result.status, "conflict");
  assert.deepEqual(result.conflicts?.map(c => c.path), ["alias/file", "private"]);
  assert.equal(await get("private"), "mine");
  assert.equal(await get("source"), original);
  await assert.rejects(get("file"), { code: "ENOENT" });
});

for (const race of [false, true]) test(`publication failure: ${race ? "retain external edit and backups" : "roll back and retry"}`, async t => {
  const { runtime, run, get, put, cwd, original } = await setup(t);
  const ids = await run({ source: "replacement", z: "last" });
  const copy = fs.copyFile;
  const hook = t.mock.method(fs, "copyFile", async (...args: Parameters<typeof copy>) => {
    if (args[1] === join(cwd, "z")) {
      if (race) await put("source", "external");
      throw Error("simulated failure");
    }
    return copy(...args);
  });
  const result = await runtime.integrate(ids);
  hook.mock.restore();
  assert.equal(result.parentModified, race);
  assert.equal(result.status, race ? "partial" : "failed");
  assert.equal(await get("source"), race ? "external" : original);
  if (race) {
    assert.equal(await readFile(join(result.backupPath!, "before/source"), "utf8"), original);
    await assert.rejects(runtime.integrate(ids), /Unfinished publication/);
    await assert.rejects(runtime.discard(ids[0]), /Unfinished publication/);
  } else {
    assert.equal((await runtime.integrate(ids)).status, "integrated");
  }
});
