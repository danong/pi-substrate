import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const blocked = /(^|\/)(\.git|\.jj|\.env(\..*)?|auth\.json|.*\.(pem|key|p12|pfx|secrets?))(\/|$)/i;
const generated = /(^|\/)(node_modules|\.cache|\.venv|coverage|dist|build)(\/|$)/;

export async function discover(root: string, options: { include?: string[]; exclude?: string[] }, repo: string, tracked?: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const list = async (cmd: string, args: string[]) => {
    const { stdout } = await run(cmd, args, { cwd: root, env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean);
  };
  const paths = new Set(tracked);
  const nativeGit = existsSync(join(root, ".git"));
  const nativeJJ = existsSync(join(root, ".jj"));
  if (tracked && (nativeGit || nativeJJ)) throw Error("Unexpected worker VCS metadata");
  if (nativeJJ) {
    for (const p of await list("jj", ["--at-op=@", "--ignore-working-copy", "file", "list", "-T", 'path ++ "\\0"'])) paths.add(p);
  }
  const prefix = nativeGit ? [] : [`--git-dir=${repo}`, `--work-tree=${root}`];
  const git = (args: string[]) => list("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...prefix, "ls-files", "-z", ...args]);
  if (nativeGit) for (const p of await git(["--cached"])) paths.add(p);
  for (const p of await git(["--others", "--exclude-standard", "--exclude=.jj/"])) {
    // Git reports untracked nested repositories as directory markers (trailing slash); omit them.
    if (!generated.test(p) && !p.endsWith("/")) paths.add(p);
  }
  for (const p of options.include ?? []) paths.add(p);

  const files: string[] = [];
  const dirs = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    if (parts.some(part => !part || part === ".." || part === ".")) throw Error(`Invalid snapshot path: ${p}`);
    if (blocked.test(p) || options.exclude?.some(x => p === x || p.startsWith(x + "/"))) continue;
    let dir = root;
    try {
      let replaced = false;
      for (const part of parts.slice(0, -1)) {
        dir = join(dir, part);
        if (dirs.has(dir)) continue;
        const st = await lstat(dir);
        if (st.isFile()) { replaced = true; break; } // directory was replaced by a file
        if (!st.isDirectory()) throw Error(`Unsafe ancestor: ${dir}`);
        dirs.add(dir);
      }
      if (replaced) continue;
      const st = await lstat(join(root, p));
      if (st.isDirectory()) continue; // obsolete baseline path: the file became a directory
      if (!st.isFile() && !st.isSymbolicLink()) throw Error(`Unsupported file: ${p}`);
      files.push(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return files.sort();
}
