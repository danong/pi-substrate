import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs, { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { capture, git } from "./workspace.ts";

export interface Patch {
  id: string;
  patchId: string;
  changedFiles: string[];
}
export type IntegrationResult = {
  status: "integrated" | "already_integrated" | "conflict" | "failed" | "partial";
  parentModified: boolean;
  conflicts?: { path: string; agents: string[] }[];
  error?: string;
  backupPath?: string;
};

const stat = (file: string) => lstat(file).catch(e => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
});
const split = (out: string) => out.split("\0").filter(Boolean);

async function treePaths(dir: string, tree: string) {
  return new Set(split(await git(dir, ["ls-tree", "-r", "--name-only", "-z", tree])));
}

// Inspect the actual parent, not its ignore rules. Never traverse a link.
async function inspect(root: string, touched: string[], base: Set<string>) {
  const present: string[] = [], collisions = new Set<string>();
  const selected = new Set(touched);
  for (const path of touched) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      const s = await stat(join(root, p));
      if (!s) break;
      if (s.isDirectory()) continue;
      if (!selected.has(p) || !base.has(p) || !(s.isSymbolicLink() || s.isFile())) collisions.add(path);
      else if (p === path) present.push(path);
      break;
    }
  }
  return { present, collisions: [...collisions] };
}

async function checkout(dir: string, tree: string, dest: string, paths: string[]) {
  await mkdir(dest);
  if (!paths.length) return;
  const index = randomUUID();
  try {
    await git(dir, ["read-tree", tree], dest, index);
    await git(dir, ["checkout-index", "-z", "--stdin"], dest, index, paths.join("\0") + "\0");
  } finally { await rm(join(dir, index), { force: true }); }
}

async function same(a: string, b: string) {
  const [x, y] = await Promise.all([lstat(a), lstat(b)]);
  if (x.isSymbolicLink() && y.isSymbolicLink()) return await readlink(a) === await readlink(b);
  // Git tracks only the owner execute bit; group/other bits are parent-local.
  return x.isFile() && y.isFile() && !((x.mode ^ y.mode) & 0o100) &&
    (await readFile(a)).equals(await readFile(b));
}

async function install(from: string, to: string) {
  const s = await lstat(from);
  if (s.isSymbolicLink()) await symlink(await readlink(from), to);
  else await fs.copyFile(from, to, constants.COPYFILE_EXCL);
  return s;
}

// No recursive deletes in the parent. Roll back only entries still matching
// what we published. Non-cooperating editors can still race a filesystem call.
async function publish(root: string, stage: string, old: string[], next: string[], dirs: string[]) {
  const undo: Array<() => Promise<void>> = [];
  const modes = new Map<string, number>();
  async function ensureDir(path: string) {
    if (path === root) return;
    await ensureDir(dirname(path));
    const s = await stat(path);
    if (s?.isDirectory()) return;
    if (s) throw Error(`Unsafe ancestor: ${path}`);
    await mkdir(path);
    undo.push(() => rmdir(path));
  }
  try {
    for (const p of old) {
      const file = join(root, p), backup = join(stage, "before", p);
      await ensureDir(dirname(file));
      if (!await same(file, backup)) throw Error(`Parent changed: ${p}`);
      const mode = (await lstat(file)).mode;
      modes.set(p, mode);
      await unlink(file);
      undo.push(async () => {
        if ((await install(backup, file)).isFile()) await chmod(file, mode & 0o777);
      });
    }
    for (const path of dirs) {
      const mode = (await stat(path))!.mode;
      await rmdir(path);
      // mkdir applies the umask; restore the recorded mode explicitly.
      undo.push(async () => { await mkdir(path); await chmod(path, mode); });
    }
    for (const p of next) {
      const file = join(root, p), source = join(stage, "after", p);
      await ensureDir(dirname(file));
      const created = await install(source, file);
      undo.push(async () => {
        if (!await same(file, source)) throw Error(`External edit: ${p}`);
        await unlink(file);
      });
      const mode = modes.get(p);
      if (created.isFile() && mode !== undefined) {
        const exec = (mode ^ created.mode) & 0o100 ? created.mode & 0o100 : mode & 0o111;
        await fs.chmod(file, (mode & 0o666) | exec);
      }
    }
  } catch (error) {
    let partial = false;
    for (const rollback of undo.reverse()) {
      try { await rollback(); } catch { partial = true; }
    }
    return { status: partial ? "partial" : "failed", error: String(error), parentModified: partial,
      ...(partial ? { backupPath: stage } : {}) } satisfies IntegrationResult;
  }
}

export async function integrate(dir: string, patches: Patch[], expectedRoot?: string): Promise<IntegrationResult> {
  const { base, root } = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  if (expectedRoot && root !== await realpath(expectedRoot)) throw Error("Changeset belongs to a different project");
  const touched = [...new Set(patches.flatMap(p => p.changedFiles))].sort();
  if (!touched.length || touched.some(p => p.split("/").some(s => !s || /^(?:\.|\.\.|\.git|\.jj)$/i.test(s)))) {
    throw Error("Invalid changeset paths");
  }
  // Pi's public API queues one file at a time. Deduplicate aliases before
  // nesting the queues, or a symlink and its target can wait on each other.
  const keys = await Promise.all(touched.map(async p => {
    const path = resolve(root, p);
    return realpath(path).catch(() => path);
  }));
  const paths = [...new Set(keys)].sort();
  const lock = (i: number): Promise<IntegrationResult> => i === paths.length
    ? merge(dir, patches, root, base, touched)
    : withFileMutationQueue(paths[i], () => lock(i + 1));
  return lock(0);
}

async function merge(dir: string, patches: Patch[], root: string, base: string, touched: string[]): Promise<IntegrationResult> {
  const conflict = (paths: string[]): IntegrationResult => ({
    status: "conflict", parentModified: false,
    conflicts: paths.map(path => ({ path, agents: patches.filter(p => p.changedFiles.includes(path)).map(p => p.id) }))
  });
  const marker = join(dir, "publishing.json");
  if (await stat(marker)) throw Error("Unfinished publication; inspect " + marker);
  const integrated = join(dir, "integrated.json");
  const accepted: string[] = await stat(integrated) ? JSON.parse(await readFile(integrated, "utf8")) : [];
  if (patches.some(p => accepted.includes(p.patchId))) return { status: "already_integrated", parentModified: false };
  const original = await treePaths(dir, base);
  const { present, collisions } = await inspect(root, touched, original);
  if (collisions.length) return conflict(collisions);
  const parent = await capture(dir, root, present, { base, touched });
  let tree = parent;
  for (const patch of patches) {
    const tip = (await git(dir, ["commit-tree", tree, "-p", base, "-m", "staged"])).trim();
    try {
      tree = (await git(dir, ["merge-tree", "--write-tree", "--name-only", "-z", `--merge-base=${base}`, tip, patch.patchId])).split("\0")[0];
    } catch (e) {
      const err = e as { code: number; stdout: string };
      if (err.code !== 1 || !err.stdout) throw e;
      return conflict(split(err.stdout.split("\0\0")[0]).slice(1));
    }
  }
  const changed = split(await git(dir, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", parent, tree]));
  if (changed.some(p => !touched.includes(p))) return conflict(changed);
  const final = await treePaths(dir, tree);
  const old = changed.filter(p => present.includes(p));
  const next = changed.filter(p => final.has(p));
  const dirs: string[] = [];
  async function removable(p: string): Promise<boolean> {
    if (old.includes(p)) return true;
    if (!old.some(f => f.startsWith(p + "/"))) return false;
    const path = join(root, p);
    if (!(await stat(path))?.isDirectory()) return false;
    for (const child of await readdir(path)) if (!await removable(join(p, child))) return false;
    dirs.push(path);
    return true;
  }
  for (const p of next) {
    if (old.some(f => p.startsWith(f + "/"))) continue;
    if (await stat(join(root, p)) && !await removable(p)) return conflict([p]);
  }
  const stage = join(dir, randomUUID());
  await mkdir(stage);
  let retain = false;
  try {
    await checkout(dir, parent, join(stage, "before"), old);
    await checkout(dir, tree, join(stage, "after"), next);
    const check = await inspect(root, touched, original);
    if (check.collisions.length || parent !== await capture(dir, root, check.present, { base, touched })) return conflict(touched);
    await writeFile(marker, JSON.stringify({ stage, changed }), { flag: "wx" });
    retain = true;
    const failure = await publish(root, stage, old, next, dirs);
    if (failure?.parentModified) return failure;
    if (!failure) await writeFile(integrated, JSON.stringify([...accepted, ...patches.map(p => p.patchId)]));
    await unlink(marker);
    retain = false;
    return failure ?? { status: "integrated", parentModified: changed.length > 0 };
  } catch (error) {
    if (!retain) throw error;
    return { status: "partial", parentModified: true, error: String(error), backupPath: stage };
  } finally {
    if (!retain) await rm(stage, { recursive: true, force: true }).catch(console.error);
  }
}
