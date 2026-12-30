import { join } from "node:path";
import { getPackageDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { connect } from "./rpc.ts";

export function sumUsage(entries: SessionEntry[]) {
  let sum: Extract<SessionEntry, { type: "usage" }>["usage"] | undefined;
  for (const entry of entries) {
    const item = entry.type === "message" ? entry.message : entry;
    if (!("usage" in item) || !item.usage) continue;
    const u = item.usage;
    if (!sum) { sum = structuredClone(u); continue; }
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) sum[k] += u[k];
    for (const k of ["reasoning", "cacheWrite1h"] as const) {
      if (u[k] !== undefined) sum[k] = (sum[k] ?? 0) + u[k];
    }
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) sum.cost[k] += u.cost[k];
  }
  return sum;
}

export async function execute(
  task: { id: string; prompt: string; model: string; thinking?: string },
  context: { cwd: string; parentFile?: string; parentId: string; trusted: boolean; signal: AbortSignal; ready: (steer: (text: string) => Promise<void>) => void },
  report: (data: Record<string, unknown>) => void,
): Promise<string> {
  const { signal, parentFile } = context;
  signal.throwIfAborted();
  const slash = task.model.indexOf("/");
  // RPC set_model / set_thinking_level can persist defaults. Use CLI overrides instead.
  return runWorker(task, context, report, [
      join(getPackageDir(), "dist/bundle/cli.js"), "--mode", "rpc",
      "--provider", task.model.slice(0, slash), "--model", task.model.slice(slash + 1),
      context.trusted ? "--approve" : "--no-approve",
      ...(!parentFile ? ["--no-session"] : []),
      ...(task.thinking ? ["--thinking", task.thinking] : [])
  ]);
}

export async function runWorker(
  task: Parameters<typeof execute>[0], context: Parameters<typeof execute>[1],
  report: Parameters<typeof execute>[2], args: string[]
): Promise<string> {
  const { parentFile, signal } = context;
  const end = Promise.withResolvers<void>();
  let reason = "missing response";
  let output = "";
  const client = connect(args, context.cwd, {
    PI_AGENTS_CHILD: "1", PI_AGENTS_PARENT_SESSION_ID: context.parentId, PI_AGENTS_TASK_ID: task.id
  }, event => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      reason = event.message.errorMessage || event.message.stopReason;
      output = event.message.content.map(c => c.type === "text" ? c.text : "").join("");
    }
    if (event.type === "agent_settled") {
      if (event.aborted) reason = "aborted";
      end.resolve();
    }
    if ("method" in event && ["confirm", "input", "select", "editor"].includes(String(event.method))) {
      blocked.resolve(Error("Child requires interactive input"));
    }
  });
  const blocked = Promise.withResolvers<Error>();
  const deadline = AbortSignal.timeout(30 * 60_000);
  const stop = AbortSignal.any([deadline, signal]);
  const abort = () => blocked.resolve(stop.reason instanceof Error ? stop.reason : Error("Aborted"));
  stop.addEventListener("abort", abort, { once: true });
  async function run() {
    stop.throwIfAborted();
    if (parentFile && (await client.send({ type: "new_session", parentSession: parentFile })).cancelled) throw Error("Session creation cancelled");
    const state = await client.send({ type: "get_state" });
    report({ sessionId: state.sessionId, sessionFile: state.sessionFile, thinking: state.thinkingLevel });
    if (`${state.model?.provider}/${state.model?.id}` !== task.model) throw Error(`Model unavailable: ${task.model}`);
    stop.throwIfAborted();
    const { disposition } = await client.send({ type: "prompt", message: `Investigate only; do not modify any files or delegate.\n\n${task.prompt}` });
    if (disposition !== "started") throw Error(`Unexpected prompt disposition: ${disposition}`);
    context.ready(async text => {
      if ((await client.send({ type: "steer", message: text })).disposition !== "queued") throw Error("Instruction not queued");
    });
    await end.promise;
    report({ usage: sumUsage((await client.send({ type: "get_entries" })).entries) });
    stop.throwIfAborted();
    if (reason !== "stop") throw Error(reason);
    return output;
  }
  try {
    const result = await Promise.race([run(), client.failure, blocked.promise]);
    if (result instanceof Error) throw result;
    return result;
  } catch (error) {
    void client.send({ type: "abort" }).catch(() => {});
    throw error;
  } finally {
    stop.removeEventListener("abort", abort);
    end.resolve();
    await client.close();
  }
}
