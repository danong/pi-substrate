import { execFileSync, spawn } from "node:child_process";
import type { RpcCommand, RpcResponse, JsonAgentSessionEvent, RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";

type Command = Extract<RpcCommand, { type: "prompt" | "steer" | "abort" | "get_state" | "get_entries" | "new_session" }>;
type Data<K> = Extract<RpcResponse, { success: true; command: K }> extends { data: infer D } ? D : undefined;

export function connect(args: string[], cwd: string, env: NodeJS.ProcessEnv, onEvent: (event: JsonAgentSessionEvent | RpcExtensionUIRequest) => void) {
  const posix = process.platform !== "win32";
  const childEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const child = spawn(process.execPath, args, { cwd, env: childEnv, detached: posix });
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  const exited = Promise.withResolvers<number | NodeJS.Signals | null>();
  const failed = Promise.withResolvers<Error>();
  let error: Error | undefined;
  let stderr = "";
  let sequence = 0;
  let buffer = "";

  function fail(reason: Error) {
    if (error) return;
    error = reason;
    failed.resolve(reason);
    for (const request of pending.values()) request.reject(reason);
    pending.clear();
  }
  child.once("error", e => {
    fail(e);
    if (!child.pid) exited.resolve(null);
  });
  child.once("exit", (code, signal) => {
    fail(Error(`Pi exited (${signal ?? code}): ${stderr}`));
    exited.resolve(signal ?? code);
  });
  child.stdin.on("error", fail);
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-1200); });
  // Pi RPC uses LF only, not every character that readline treats as a newline.
  child.stdout.setEncoding("utf8").on("data", chunk => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record: RpcResponse | JsonAgentSessionEvent | RpcExtensionUIRequest = JSON.parse(line);
        if (record.type !== "response") { onEvent(record); continue; }
        if (!record.id) continue;
        const p = pending.get(record.id);
        pending.delete(record.id);
        if (!record.success) p?.reject(Error(record.error));
        else p?.resolve("data" in record ? record.data : undefined);
      } catch (e) { fail(Error(`Invalid Pi RPC event: ${e}`)); }
    }
  });

  function send<C extends Command>(command: C): Promise<Data<C["type"]>> {
    if (error) return Promise.reject(error);
    const id = String(++sequence);
    const p = Promise.withResolvers<unknown>();
    pending.set(id, p);
    child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
    return p.promise as Promise<Data<C["type"]>>;
  }

  function killTree(signal: NodeJS.Signals) {
    if (posix && child.pid) {
      try { process.kill(-child.pid, signal); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    } else child.kill(signal);
  }

  async function close(graceMs = 1500) {
    fail(Error("Pi RPC closed"));
    child.stdin.end();
    const timer = setTimeout(() => {
      // Pi starts its Bash tool in a separate group. Only on escalation,
      // include directly owned group leaders while their parent is still alive.
      if (posix && child.pid) {
        try {
          const rows = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 500 });
          for (const row of rows.trim().split("\n")) {
            const [pid, parent, group] = row.trim().split(/\s+/).map(Number);
            if (parent === child.pid && pid === group && pid > 1) {
              try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
            }
          }
        } catch { /* ps unavailable: still kill the worker group */ }
      }
      killTree("SIGKILL");
    }, graceMs);
    const status = await exited.promise;
    clearTimeout(timer);
    killTree("SIGKILL");
    child.stdout.destroy();
    child.stderr.destroy();
    return status;
  }
  return { send, close, failure: failed.promise };
}
