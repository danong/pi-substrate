import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { getPackageDir, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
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

export async function recoverUsage(file?: string) {
  if (!file) return undefined;
  try {
    const entries = parseSessionEntries(await readFile(file, "utf8"));
    return sumUsage(entries.filter(e => e.type !== "session"));
  } catch { return undefined; }
}

export async function execute(
  task: { id: string; prompt: string; model: string; thinking?: string; workspace?: "isolated" | "shared" },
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
      "--exclude-tools", `Agent,MessageAgent,StopAgent,AgentStatus,agents_*${task.workspace === "shared" ? ",edit,write,apply_patch" : ""}`,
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
  let sessionFile: string | undefined;
  let complete = false;
  const activity = (type: "generating" | "executing" | "idle", value: string) => {
    const activityAt = Date.now();
    report({ activity: value.slice(0, 100), activityAt, activityType: type });
  };
  const client = connect(args, context.cwd, {
    PI_AGENTS_CHILD: "1", PI_AGENTS_PARENT_SESSION_ID: context.parentId, PI_AGENTS_TASK_ID: task.id
  }, event => {
    if (event.type === "message_start" && event.message.role === "assistant") activity("generating", "generating");
    if (event.type === "message_update") activity("generating", "generating");
    if (event.type === "tool_execution_start") activity("executing", `tool: ${event.toolName}`);
    if (event.type === "tool_execution_update") activity("executing", `running: ${event.toolName}`);
    if (event.type === "tool_execution_end") activity("executing", `done: ${event.toolName}`);
    if (event.type === "message_end" && event.message.role === "assistant") {
      reason = event.message.errorMessage || event.message.stopReason;
      output = event.message.content.map(c => c.type === "text" ? c.text : "").join("");
      activity("idle", "ready");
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
    sessionFile = state.sessionFile;
    report({ sessionId: state.sessionId, sessionFile: state.sessionFile, thinking: state.thinkingLevel });
    if (`${state.model?.provider}/${state.model?.id}` !== task.model) throw Error(`Model unavailable: ${task.model}`);
    stop.throwIfAborted();
    const instruction = task.workspace === "shared" ? "Shared: investigate without modifying the parent project." :
      "Isolated: edit only your private working directory; do not commit or modify other workspaces.";
    const prefix = `You are a managed Pi subagent executing a bounded task.\nReturn concise results to your parent agent. Do not delegate.\n\nPI_AGENTS_CHILD=1 identifies this context and disables Substrate delegation. Subprocesses inherit this marker.\n\nStop when sufficient evidence answers your assigned task.\n\n${instruction}`;
    const { disposition } = await client.send({ type: "prompt", message: `${prefix}\n\n${task.prompt}` });
    if (disposition !== "started") throw Error(`Unexpected prompt disposition: ${disposition}`);
    activity("generating", "generating");
    context.ready(async text => {
      if ((await client.send({ type: "steer", message: text })).disposition !== "queued") throw Error("Instruction not queued");
    });
    await end.promise;
    const usage = sumUsage((await client.send({ type: "get_entries" })).entries);
    complete = reason === "stop" && !!usage && !stop.aborted;
    report({ usage, usageStatus: !usage ? "unavailable" : complete ? "complete" : "partial" });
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
    if (!complete) {
      const usage = await recoverUsage(sessionFile);
      if (usage) report({ usage, usageStatus: "partial" });
    }
  }
}
