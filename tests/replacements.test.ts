import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshot, git } from "../src/workspace.ts";

const treeOf = async (dir: string, ref = "refs/substrate/base") =>
  (await git(dir, ["ls-tree", "-r", "--name-only", ref])).trim().split("\n").sort();

test("worker replaces a baseline file with a directory and can restore it", async t => {
  const temp = await mkdtemp(join(tmpdir(), "replacements-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(cwd);
  await writeFile(join(cwd, "source"), "file");
  await writeFile(join(cwd, "keep"), "same");
  const ws = await snapshot(cwd, { stateDir });
  const work = await ws.checkout("w1");
  await rm(join(work, "source"));
  await mkdir(join(work, "source"));
  await writeFile(join(work, "source", "inner"), "now a dir");
  const patch = await ws.save("w1");
  assert.deepEqual(patch.changedFiles!.sort(), ["source", "source/inner"]);
  assert.equal(await git(ws.dir, ["show", `${patch.patchId}:source/inner`]), "now a dir");
  assert.deepEqual(await treeOf(ws.dir, patch.patchId!), ["keep", "source/inner"]);
  // Restoring the original file makes the tree match the baseline again.
  const work2 = await ws.checkout("w2");
  await rm(join(work2, "source"), { recursive: true });
  await writeFile(join(work2, "source"), "file");
  assert.deepEqual(await ws.save("w2"), {});
});

test("worker replaces a baseline directory with a file", async t => {
  const temp = await mkdtemp(join(tmpdir(), "replacements-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "dir", "file"), "old");
  await writeFile(join(cwd, "keep"), "same");
  const ws = await snapshot(cwd, { stateDir });
  const work = await ws.checkout("w1");
  await rm(join(work, "dir"), { recursive: true });
  await writeFile(join(work, "dir"), "now a file");
  const patch = await ws.save("w1");
  assert.deepEqual(patch.changedFiles!.sort(), ["dir", "dir/file"]);
  assert.equal(await git(ws.dir, ["show", `${patch.patchId}:dir`]), "now a file");
  assert.deepEqual(await treeOf(ws.dir, patch.patchId!), ["dir", "keep"]);
});

test("dirty parent discovery accepts both replacements and the baseline stays usable", async t => {
  const temp = await mkdtemp(join(tmpdir(), "replacements-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(cwd);
  const cmd = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  cmd("init", "-q");
  await mkdir(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "dir", "file"), "old");
  await writeFile(join(cwd, "source"), "old");
  cmd("-c", "user.name=t", "-c", "user.email=t@localhost", "add", ".");
  cmd("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "init");
  await rm(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "dir"), "now a file");
  await rm(join(cwd, "source"));
  await mkdir(join(cwd, "source"));
  await writeFile(join(cwd, "source", "inner"), "now a dir");
  const ws = await snapshot(cwd, { stateDir });
  assert.deepEqual(await treeOf(ws.dir), ["dir", "source/inner"]);
  const work = await ws.checkout("w1");
  await writeFile(join(work, "extra"), "new");
  const patch = await ws.save("w1");
  assert.deepEqual(patch.changedFiles, ["extra"]);
});

test("symlink ancestors are still rejected, not treated as replacements", async t => {
  const temp = await mkdtemp(join(tmpdir(), "replacements-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  // Worker: a baseline directory ancestor becomes a symlink.
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "dir", "file"), "old");
  const ws = await snapshot(cwd, { stateDir });
  const work = await ws.checkout("w1");
  await mkdir(join(work, "elsewhere"));
  await rm(join(work, "dir"), { recursive: true });
  await symlink("elsewhere", join(work, "dir"));
  await assert.rejects(ws.save("w1"), /Unsafe ancestor/);
  // Parent: an include path under a symlinked ancestor never gets followed.
  const other = join(temp, "project2");
  await mkdir(other);
  await symlink("project", join(other, "link"));
  await assert.rejects(snapshot(other, { stateDir, include: ["link/dir/file"] }), /Unsafe ancestor/);
});
