import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readlink, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../src/runtime.ts";
import { snapshot, git } from "../src/workspace.ts";

for (const kind of ["git", "jj", "colocated"]) test(`${kind}: dirty baseline remains private and stable across queued workers`, async t => {
  const temp = await mkdtemp(join(tmpdir(), "substrate-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(cwd);
  const cmd = (name: string, ...args: string[]) => execFileSync(name, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (kind === "git") cmd("git", "init", "-q");
  else cmd("jj", "git", "init", kind === "jj" ? "--no-colocate" : "--colocate");
  const put = (p: string, data: string) => writeFile(join(cwd, p), data);
  await put("source", "tracked");
  await put("deleted", "before");
  if (kind === "git") cmd("git", "add", ".");
  else cmd("jj", "status");
  await put("source", "dirty");
  await rm(join(cwd, "deleted"));
  await put("AGENTS.md", "instructions");
  await put(".env", "secret");
  await put(".gitignore", "*.ignored\n");
  await put("data.ignored", "required");
  await put("other.ignored", "omit");
  await symlink("source", join(cwd, "link"));
  await writeFile(join(cwd, "script"), "go", { mode: 0o755 });
  const identity = () => [
    kind !== "jj" && cmd("git", "ls-files", "--stage"),
    kind !== "jj" && cmd("git", "for-each-ref"),
    kind !== "git" && cmd("jj", "--at-op=@", "--ignore-working-copy", "op", "log", "-n1", "--no-graph", "-T", "id"),
    kind !== "git" && cmd("jj", "--at-op=@", "--ignore-working-copy", "workspace", "list")
  ];
  const before = identity();
  const runtime = new Runtime({
    defaultModel: "fixture/model", snapshot: { stateDir, include: ["data.ignored"] }, concurrency: { total: 1 }
  }, async (task, ctx) => {
    assert.deepEqual((await readdir(ctx.cwd)).sort(), [".gitignore", "AGENTS.md", "data.ignored", "link", "script", "source"]);
    assert.equal(await readlink(join(ctx.cwd, "link")), "source");
    assert.ok((await stat(join(ctx.cwd, "script"))).mode & 0o111);
    assert.equal(await readFile(join(ctx.cwd, "source"), "utf8"), "dirty");
    await writeFile(join(ctx.cwd, "source"), task.prompt);
    await writeFile(join(ctx.cwd, "binary"), Buffer.from([0, 128]));
    await rm(join(ctx.cwd, "script"));
    if (task.prompt === "one") await put("source", "later parent edit");
    else throw Error("worker failed");
    return "done";
  });
  const results = await runtime.run([{ prompt: "one" }, { prompt: "two" }], { cwd, parentId: "test", trusted: false });
  assert.equal(results[0].status, "completed", results[0].error);
  assert.equal(results[1].status, "failed");
  for (const [i, r] of results.entries()) {
    assert.deepEqual(r.changedFiles, ["binary", "script", "source"], r.error);
    assert.equal(await git(r.runDir!, ["show", `${r.patchId}:source`]), i ? "two" : "one");
    assert.deepEqual(await readdir(join(r.runDir!, "workers")), []);
  }
  assert.equal(await readFile(join(cwd, "source"), "utf8"), "later parent edit");
  assert.deepEqual(identity(), before);
});

test("concurrent workers can write the same file and a no-change batch releases storage", async t => {
  const temp = await mkdtemp(join(tmpdir(), "parallel-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "root"), stateDir = join(temp, "state");
  await mkdir(cwd);
  await writeFile(join(cwd, "file"), "original");
  const gate = Promise.withResolvers<void>();
  let writers = 0;
  const rt = new Runtime({ defaultModel: "fixture/test", snapshot: { stateDir } }, async (task, ctx) => {
    if (task.prompt === "noop") return "";
    const path = join(ctx.cwd, "file");
    await writeFile(path, task.prompt);
    if (++writers === 2) gate.resolve();
    await gate.promise;
    return readFile(path, "utf8");
  });
  const context = { cwd, trusted: false, parentId: "test" };
  await rt.run([{ prompt: "noop" }], context);
  assert.deepEqual(await readdir(stateDir), []);
  const results = await rt.run([{ prompt: "left" }, { prompt: "right" }], context);
  assert.deepEqual(results.map(r => r.output), ["left", "right"]);
  assert.equal(await readFile(join(cwd, "file"), "utf8"), "original");
});

test("list cannot see completion before changeset and teardown", async t => {
  const temp = await mkdtemp(join(tmpdir(), "terminal-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "root");
  await mkdir(cwd);
  const capture = Promise.withResolvers<string>();
  const rt = new Runtime({ defaultModel: "fixture/test", snapshot: { stateDir: join(temp, "state") } },
    async (_, ctx) => {
      await writeFile(join(ctx.cwd, "added"), "new");
      setImmediate(() => capture.resolve(ctx.cwd));
      return "ok";
    });
  const ids = rt.submit([{ prompt: "write" }], { cwd, trusted: false, parentId: "test" });
  const work = await capture.promise;
  assert.equal(rt.list()[0].status, "running");
  await rt.wait(ids);
  const [result] = rt.list();
  assert.equal(result.status, "completed", result.error);
  assert.ok(result.patchId);
  assert.deepEqual(result.changedFiles, ["added"]);
  await assert.rejects(stat(work), { code: "ENOENT" });
});

test("external symlinks fail without creating a usable workspace", async t => {
  const temp = await mkdtemp(join(tmpdir(), "links-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project");
  await mkdir(cwd);
  await symlink("../outside", join(cwd, "escape"));
  await assert.rejects(snapshot(cwd, { stateDir: join(temp, "state") }), /External symlink/);
});

for (const exclude of [undefined, ["vendor-repo"]]) test(`untracked nested repository is omitted, not fatal: exclude=${JSON.stringify(exclude)}`, async t => {
  const temp = await mkdtemp(join(tmpdir(), "nested-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(cwd);
  const cmd = (name: string, ...args: string[]) => execFileSync(name, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  cmd("git", "init", "-q");
  await writeFile(join(cwd, "source"), "tracked");
  cmd("git", "add", "source");
  await writeFile(join(cwd, "AGENTS.md"), "instructions");
  const nested = join(cwd, "vendor-repo");
  await mkdir(nested);
  execFileSync("git", ["init", "-q"], { cwd: nested, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  await writeFile(join(nested, "inner.txt"), "nested");
  const rt = new Runtime({ defaultModel: "fixture/test", snapshot: { stateDir, exclude } }, async (_, ctx) => {
    assert.deepEqual((await readdir(ctx.cwd)).sort(), ["AGENTS.md", "source"]);
    assert.equal(await readFile(join(ctx.cwd, "source"), "utf8"), "tracked");
    return "ok";
  });
  const [result] = await rt.run([{ prompt: "check" }], { cwd, trusted: false, parentId: "test" });
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.output, "ok");
  assert.equal(result.patchId, undefined);
  assert.equal(await readFile(join(nested, "inner.txt"), "utf8"), "nested"); // nested repository left untouched
});
