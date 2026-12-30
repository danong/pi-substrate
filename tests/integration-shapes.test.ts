import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, chmod, lstat, readlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshot } from "../src/workspace.ts";
import { integrate, type Patch } from "../src/integration.ts";

type Space = Awaited<ReturnType<typeof snapshot>>;

async function patch(space: Space, id: string): Promise<Patch> {
  const saved = await space.save(id);
  assert.ok(saved.patchId, `patch ${id} has patchId`);
  assert.ok(saved.changedFiles, `patch ${id} has changedFiles`);
  return { id, patchId: saved.patchId, changedFiles: saved.changedFiles };
}

const missing = async (path: string) => {
  const code = await lstat(path).then(() => "present", (e: NodeJS.ErrnoException) => e.code);
  assert.ok(code === "ENOENT" || code === "ENOTDIR", `${path} should be gone, got ${code}`);
};

test("integrate handles binary changes, exec bit, symlink change, addition, deletion, file-dir replacement", async t => {
  const temp = await mkdtemp(join(tmpdir(), "integration-shapes-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "binary"), Buffer.from([0, 1, 2, 0xff]));
  await writeFile(join(cwd, "script"), "#!/bin/sh\necho old\n");
  await chmod(join(cwd, "script"), 0o755);
  await symlink("script", join(cwd, "link"));
  await writeFile(join(cwd, "gone"), "delete me");
  await writeFile(join(cwd, "dir", "file"), "old");
  await writeFile(join(cwd, "keep"), "same");

  const space = await snapshot(cwd, { stateDir });
  const work = await space.checkout("w1");
  await writeFile(join(work, "binary"), Buffer.from([9, 8, 7, 0x00, 1]));
  await writeFile(join(work, "script"), "#!/bin/sh\necho new\n");
  await chmod(join(work, "script"), 0o644);
  await rm(join(work, "link"));
  await symlink("binary", join(work, "link"));
  await rm(join(work, "gone"));
  await writeFile(join(work, "added"), "new file");
  await rm(join(work, "dir"), { recursive: true });
  await writeFile(join(work, "dir"), "now a file");

  const result = await integrate(space.dir, [await patch(space, "w1")]);
  assert.equal(result.status, "integrated", result.error);
  assert.equal(result.parentModified, true);

  assert.deepEqual(await readFile(join(cwd, "binary")), Buffer.from([9, 8, 7, 0x00, 1]));
  const script = await lstat(join(cwd, "script"));
  assert.ok(script.isFile());
  assert.equal(script.mode & 0o111, 0, "exec bit cleared");
  assert.equal(await readFile(join(cwd, "script"), "utf8"), "#!/bin/sh\necho new\n");
  assert.ok((await lstat(join(cwd, "link"))).isSymbolicLink());
  assert.equal(await readlink(join(cwd, "link")), "binary");
  await missing(join(cwd, "gone"));
  assert.equal(await readFile(join(cwd, "added"), "utf8"), "new file");
  assert.ok((await lstat(join(cwd, "dir"))).isFile());
  assert.equal(await readFile(join(cwd, "dir"), "utf8"), "now a file");
  assert.equal(await readFile(join(cwd, "keep"), "utf8"), "same");
});

test("integrate replaces a baseline file with a directory", async t => {
  const temp = await mkdtemp(join(tmpdir(), "integration-shapes-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "source"), "file");
  await writeFile(join(cwd, "keep"), "same");

  const space = await snapshot(cwd, { stateDir });
  const work = await space.checkout("w1");
  await rm(join(work, "source"));
  await mkdir(join(work, "source"));
  await writeFile(join(work, "source", "inner"), "now a dir");
  const p = await patch(space, "w1");
  assert.deepEqual(p.changedFiles.sort(), ["source", "source/inner"]);

  const result = await integrate(space.dir, [p]);
  assert.equal(result.status, "integrated", result.error);
  assert.equal(result.parentModified, true);
  assert.ok((await lstat(join(cwd, "source"))).isDirectory());
  assert.equal(await readFile(join(cwd, "source", "inner"), "utf8"), "now a dir");
  assert.equal(await readFile(join(cwd, "keep"), "utf8"), "same");
});

test("integrate rejects replacing a directory holding parent-only ignored extra", async t => {
  const temp = await mkdtemp(join(tmpdir(), "integration-shapes-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project"), stateDir = join(temp, "state");
  await mkdir(join(cwd, "dir"), { recursive: true });
  await writeFile(join(cwd, "dir", "file"), "old");
  const space = await snapshot(cwd, { stateDir, exclude: ["dir/extra"] });

  // parent-only extra, ignored by the snapshot
  await writeFile(join(cwd, "dir", "extra"), "parent only, ignored");

  const work = await space.checkout("w1");
  await rm(join(work, "dir"), { recursive: true });
  await writeFile(join(work, "dir"), "now a file");
  const p = await patch(space, "w1");
  assert.ok(p.changedFiles.includes("dir"));

  const result = await integrate(space.dir, [p]);
  assert.equal(result.status, "conflict");
  assert.ok(result.conflicts?.some(c => c.path === "dir" || c.path.startsWith("dir/")));
  // parent left untouched
  assert.ok((await lstat(join(cwd, "dir"))).isDirectory());
  assert.equal(await readFile(join(cwd, "dir", "file"), "utf8"), "old");
  assert.equal(await readFile(join(cwd, "dir", "extra"), "utf8"), "parent only, ignored");
});
