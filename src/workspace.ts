import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { discover } from "./discovery.ts";

export interface SnapshotOptions {
  stateDir?: string;
  include?: string[];
  exclude?: string[];
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

export function git(dir: string, args: string[], cwd = dir, index = "index", input = "") {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const repo = join(dir, "repository.git");
  return new Promise<string>((ok, fail) => {
    const proc = execFile("git", [
      "-c", "core.filemode=true", "-c", "core.symlinks=true", "-c", "core.hooksPath=/dev/null",
      "-c", "gc.auto=0", "-c", "user.name=Pi Substrate", "-c", "user.email=worker@localhost",
      ...args
    ], {
      cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
      env: {
        ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
        ...(args[0] === "init" ? {} : { GIT_DIR: repo, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: join(dir, index) })
      }
    }, (error, out) => error ? fail(Object.assign(error, { stdout: out })) : ok(out));
    // Fast plumbing commands may already have closed stdin; avoid a zero-byte write.
    proc.stdin!.on("error", fail);
    if (input) proc.stdin!.end(input);
    else proc.stdin!.end();
  });
}

export async function capture(dir: string, root: string, paths: string[], overlay?: { base: string; touched: string[] }) {
  const index = randomUUID() + ".index";
  try {
    if (overlay) {
      await git(dir, ["read-tree", overlay.base], root, index);
      await git(dir, ["update-index", "--force-remove", "-z", "--stdin"], root, index,
        overlay.touched.map(path => path + "\0").join(""));
    }
    await git(dir, ["update-index", "--add", "--remove", "-z", "--stdin"], root, index,
      paths.map(path => path + "\0").join(""));
    return (await git(dir, ["write-tree"], root, index)).trim();
  } finally {
    await rm(join(dir, index), { force: true });
  }
}

async function validateLinks(root: string, paths: string[]) {
  for (const path of paths) {
    const file = join(root, path);
    const stat = await lstat(file);
    if (!stat.isSymbolicLink()) continue;
    const target = await readlink(file);
    if (isAbsolute(target) || !inside(root, resolve(dirname(file), target))) {
      throw Error(`External symlink unsupported: ${path}`);
    }
  }
}

export async function snapshot(cwd: string, options: SnapshotOptions = {}) {
  const root = await realpath(cwd);
  const state = resolve(options.stateDir ?? join(process.env.XDG_STATE_HOME ||
    join(homedir(), process.platform === "darwin" ? "Library/Application Support" : ".local/state"), "pi-substrate"));
  if (inside(root, state)) throw Error("State directory must be outside the project");
  await mkdir(state, { recursive: true, mode: 0o700 });
  if (inside(root, await realpath(state))) throw Error("State directory resolves into project");
  const dir = join(state, randomUUID());
  await mkdir(dir, { mode: 0o700 });
  try {
    const repo = join(dir, "repository.git");
    await git(dir, ["init", "--bare", "--template=", repo]);
    await mkdir(join(repo, "info"), { recursive: true });
    // Store exact bytes even in repositories using EOL conversion or LFS.
    await writeFile(join(repo, "info/attributes"), "* -text -filter -ident -working-tree-encoding !merge\n");
    const files = await discover(root, options, repo);
    await validateLinks(root, files);
    const tree = await capture(dir, root, files);
    if (tree !== await capture(dir, root, await discover(root, options, repo))) throw Error("Project changed during snapshot");
    const base = (await git(dir, ["commit-tree", tree, "-m", "baseline"])).trim();
    await git(dir, ["update-ref", "refs/substrate/base", base]);
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ root, base }));
    return {
      dir,
      async checkout(id: string) {
        const work = join(dir, "workers", id);
        await mkdir(work, { recursive: true });
        const index = id + ".index";
        try {
          await git(dir, ["read-tree", base], work, index);
          await git(dir, ["checkout-index", "--all"], work, index);
        } finally { await rm(join(dir, index), { force: true }); }
        return work;
      },
      async save(id: string) {
        const work = join(dir, "workers", id);
        const paths = await discover(work, options, repo, files);
        await validateLinks(work, paths);
        const result = await capture(dir, work, paths);
        if (result === tree) return {};
        const patchId = (await git(dir, ["commit-tree", result, "-p", base, "-m", id])).trim();
        await git(dir, ["update-ref", `refs/substrate/${id}`, patchId]);
        const diff = await git(dir, ["diff-tree", "--no-commit-id", "--no-renames", "-r", "--name-only", "-z", base, patchId]);
        const changedFiles = diff.split("\0").filter(Boolean);
        await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, patchId, changedFiles }));
        return { patchId, changedFiles };
      }
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
