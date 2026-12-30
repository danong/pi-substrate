import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshot } from "../src/workspace.ts";
import { integrate, type Patch } from "../src/integration.ts";

type Space = Awaited<ReturnType<typeof snapshot>>;

// Git records only the owner execute bit; group/other bits are parent-local
// and checkout-index re-derives them from the umask, so pin the umask for
// deterministic expectations. node:test runs this file's tests sequentially.
function pinUmask(mask: number) {
  const previous = process.umask(mask);
  return () => process.umask(previous);
}

async function project(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "integration-modes-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "project");
  await mkdir(cwd);
  async function patch(space: Space, id: string): Promise<Patch> {
    const saved = await space.save(id);
    assert.ok(saved.patchId && saved.changedFiles);
    return { id, patchId: saved.patchId, changedFiles: saved.changedFiles };
  }
  const mode = async (path: string) => (await lstat(path)).mode & 0o7777;
  return { cwd, patch, mode, snap: () => snapshot(cwd, { stateDir: join(temp, "state") }) };
}

test("content-only updates keep parent modes 0700 and 0750 under git owner-exec semantics", async t => {
  t.after(pinUmask(0o022));
  const { cwd, patch, mode, snap } = await project(t);
  await writeFile(join(cwd, "tight"), "old\n");
  await chmod(join(cwd, "tight"), 0o700);
  await writeFile(join(cwd, "group"), "old\n");
  await chmod(join(cwd, "group"), 0o750);

  const space = await snap();
  const work = await space.checkout("w1");
  await writeFile(join(work, "tight"), "new\n");
  await writeFile(join(work, "group"), "new\n");

  const result = await integrate(space.dir, [await patch(space, "w1")]);
  assert.equal(result.status, "integrated", result.error);
  assert.equal(await readFile(join(cwd, "tight"), "utf8"), "new\n");
  assert.equal(await readFile(join(cwd, "group"), "utf8"), "new\n");
  assert.equal(await mode(join(cwd, "tight")), 0o700);
  assert.equal(await mode(join(cwd, "group")), 0o750);
});

test("owner exec changes follow git semantics while keeping the other parent bits", async t => {
  t.after(pinUmask(0o022));
  const { cwd, patch, mode, snap } = await project(t);
  await writeFile(join(cwd, "drop"), "same\n");
  await chmod(join(cwd, "drop"), 0o750);
  await writeFile(join(cwd, "raise"), "same\n");
  await chmod(join(cwd, "raise"), 0o640);

  const space = await snap();
  const work = await space.checkout("w1");
  await chmod(join(work, "drop"), 0o644); // 100755 -> 100644
  await chmod(join(work, "raise"), 0o750); // 100644 -> 100755

  const result = await integrate(space.dir, [await patch(space, "w1")]);
  assert.equal(result.status, "integrated", result.error);
  assert.equal(await readFile(join(cwd, "drop"), "utf8"), "same\n");
  assert.equal(await mode(join(cwd, "drop")), 0o640, "owner exec cleared, rw bits kept");
  assert.equal(await readFile(join(cwd, "raise"), "utf8"), "same\n");
  assert.equal(await mode(join(cwd, "raise")), 0o740, "owner exec set, other bits kept");
});

test("chmod failure after copying rolls back the new file before restoring the original", async t => {
  const { cwd, patch, mode, snap } = await project(t);
  const file = join(cwd, "script");
  await writeFile(file, "original");
  await chmod(file, 0o750);
  const space = await snap();
  const work = await space.checkout("w1");
  await writeFile(join(work, "script"), "replacement");
  const changes = await patch(space, "w1");
  const hook = t.mock.method(fs, "chmod", async () => {
    assert.equal(await readFile(file, "utf8"), "replacement");
    throw Error("simulated chmod failure");
  }, { times: 1 });
  const result = await integrate(space.dir, [changes]);
  hook.mock.restore();
  assert.match(result.error ?? "", /simulated chmod failure/);
  assert.equal(result.status, "failed");
  assert.equal(result.parentModified, false);
  assert.equal(await readFile(file, "utf8"), "original");
  assert.equal(await mode(file), 0o750);
});

test("rollback restores the removed directory mode despite the umask, then retry integrates", async t => {
  t.after(pinUmask(0o027)); // plain mkdir would yield 0750 here, not 0700
  const { cwd, patch, mode, snap } = await project(t);
  await mkdir(join(cwd, "dir"));
  await writeFile(join(cwd, "dir", "a"), "old\n");
  await chmod(join(cwd, "dir", "a"), 0o644);
  await chmod(join(cwd, "dir"), 0o700);

  const space = await snap();
  const work = await space.checkout("w1");
  await rm(join(work, "dir"), { recursive: true });
  await writeFile(join(work, "dir"), "now a file");

  const real = fs.copyFile;
  const hook = t.mock.method(fs, "copyFile", async (...args: Parameters<typeof fs.copyFile>) => {
    if (args[1] === join(cwd, "dir")) throw Error("simulated failure");
    return real(...args);
  });
  const failed = await integrate(space.dir, [await patch(space, "w1")]);
  hook.mock.restore();
  assert.equal(failed.status, "failed", failed.error);
  assert.equal(failed.parentModified, false);
  assert.ok((await lstat(join(cwd, "dir"))).isDirectory());
  assert.equal(await mode(join(cwd, "dir")), 0o700);
  assert.equal(await readFile(join(cwd, "dir", "a"), "utf8"), "old\n");
  assert.equal(await mode(join(cwd, "dir", "a")), 0o644);

  const retried = await integrate(space.dir, [await patch(space, "w1")]);
  assert.equal(retried.status, "integrated", retried.error);
  assert.ok((await lstat(join(cwd, "dir"))).isFile());
  assert.equal(await readFile(join(cwd, "dir"), "utf8"), "now a file");
});
