import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { Runtime, type Result } from "../src/runtime.ts";
import { execute } from "../src/session.ts";
import * as schema from "./schema.ts";

function config<T extends TSchema>(dir: string, shape: T): Static<T> {
  const file = join(dir, "agents.json");
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error(`${file}: ${e}`);
    data = {};
  }
  if (!Value.Check(shape, data)) throw Error(`Invalid configuration: ${file}`);
  return data;
}

function reply(data: unknown, text: string, details: unknown = data) {
  return {
    content: [{ type: "text" as const, text: text.length > 16000 ? text.slice(0, 16000) + "\n… [truncated]" : text }],
    details, structuredContent: data as JsonValue
  };
}

function summaries(results: Result[]) {
  return results.map(({ output, ...summary }) => summary);
}

function describe(results: Result[]) {
  return results.map(r => [
    `${r.id} ${r.status} ${r.model}${r.label ? ` (${r.label})` : ""}`,
    r.changedFiles?.length ? `${r.integration}: ${r.changedFiles.slice(0, 8).join(", ")}${r.changedFiles.length > 8 ? " …" : ""}` : "",
    r.error
  ].filter(Boolean).join(" — ")).join("\n") || "No agents.";
}

function answers(results: Result[]) {
  const output = results.filter(r => r.output).map(r => `${r.label ?? r.id}: ${r.output}`);
  return [describe(results), ...output].join("\n\n");
}

export default function agents(pi: ExtensionAPI) {
  if (process.env.PI_AGENTS_CHILD === "1") return;
  const namespace = { name: "agents", description: "Delegate, steer and integrate batches of Pi agents." };
  let runtime: Runtime | undefined;
  function get(ctx: ExtensionContext) {
    if (runtime) return runtime;
    const user = config(getAgentDir(), schema.globalConfig);
    const project: Static<typeof schema.projectConfig> = ctx.isProjectTrusted()
      ? config(join(ctx.cwd, CONFIG_DIR_NAME), schema.projectConfig) : {};
    const parentId = ctx.sessionManager.getSessionId();
    runtime = new Runtime({
      ...user, ...project,
      defaultModel: project.defaultModel ?? user.defaultModel ?? "",
      snapshot: { ...user.snapshot, ...project.snapshot }
    }, execute, result => {
      const { output, usage, ...summary } = result;
      pi.appendEntry("agents.finished", { parentId, ...summary });
      if (usage) {
        const slash = result.model.indexOf("/");
        pi.appendUsage({
          kind: "subagent", provider: result.model.slice(0, slash), model: result.model.slice(slash + 1),
          usage, note: result.id
        });
      }
    });
    return runtime;
  }
  pi.on("session_shutdown", async () => {
    await runtime?.shutdown();
    runtime = undefined;
  });
  pi.registerCommand("agents-discard", {
    description: "Delete a settled batch's private changesets: /agents-discard <agent-id>",
    async handler(args, ctx) {
      if (!ctx.hasUI) throw Error("Discard requires interactive confirmation");
      const rt = get(ctx);
      const id = args.trim();
      const [{ runDir }] = rt.list([id]);
      if (!runDir) throw Error("No retained workspace for this agent");
      if (!await ctx.ui.confirm("Discard entire batch?", `Delete ${runDir}, including all unapplied changes?`)) return;
      await rt.discard(id);
      pi.appendEntry("agents.discarded", { id, runDir });
      ctx.ui.notify("Batch discarded. Parent edits and Pi transcripts retained.", "info");
    }
  });

  pi.registerTool({
    name: "agents_run", label: "Delegate", namespace,
    description: "Run a batch on selected models. Isolated edits require agents_integrate; shared is read-only scouting. background returns IDs for agents_wait.",
    parameters: schema.run, outputSchema: schema.results,
    async execute(callId, { tasks, background }, signal, _update, ctx) {
      signal?.throwIfAborted();
      const rt = get(ctx);
      const parentId = ctx.sessionManager.getSessionId();
      const ids = rt.submit(tasks, {
        cwd: ctx.cwd, parentId, parentFile: ctx.sessionManager.getSessionFile(), trusted: ctx.isProjectTrusted(),
        parentModel: ctx.model && `${ctx.model.provider}/${ctx.model.id}`
      });
      const initial = rt.list(ids);
      pi.appendEntry("agents.submitted", {
        parentId, callId, tasks: initial.map(({ id, model, thinking, submittedAt }, i) => ({
          id, model, thinking, submittedAt, workspace: tasks[i].workspace ?? "isolated",
          requestedModel: tasks[i].model, requestedThinking: tasks[i].thinking
        }))
      });
      if (background) return reply(initial, describe(initial));
      const results = await rt.foreground(ids, signal);
      return reply(results, answers(results), summaries(results));
    }
  });
  pi.registerTool({
    name: "agents_wait", label: "Wait", namespace,
    description: "Wait for all or any selected agents. Timeout leaves jobs running.",
    parameters: schema.wait, outputSchema: schema.waited,
    async execute(_, { ids, mode, timeoutMs }, signal, _update, ctx) {
      const data = await get(ctx).wait(ids, mode, timeoutMs, signal);
      return reply(data, (data.timedOut ? "Timed out.\n" : "") + answers(data.results), summaries(data.results));
    }
  });
  pi.registerTool({
    name: "agents_list", label: "Agents", namespace,
    description: "List agent IDs, states and changesets in this session.",
    parameters: Type.Object({}), outputSchema: schema.summaries,
    async execute(_, _args, _signal, _update, ctx) {
      const data = summaries(get(ctx).list());
      return reply(data, data.map(r => [describe([r]), r.sessionFile, r.runDir].filter(Boolean).join("\n")).join("\n") || "No agents.");
    }
  });
  pi.registerTool({
    name: "agents_message", label: "Steer", namespace,
    description: "Queue instructions for a queued or running agent.",
    parameters: schema.message, outputSchema: Type.Object({ id: Type.String(), queued: Type.Boolean() }),
    async execute(_, { id, text }, _signal, _update, ctx) {
      await get(ctx).message(id, text);
      return reply({ id, queued: true }, `Queued for ${id}.`);
    }
  });
  pi.registerTool({
    name: "agents_cancel", label: "Cancel", namespace,
    description: "Cancel selected queued or running agents.",
    parameters: schema.selection, outputSchema: schema.summaries,
    async execute(_, { ids }, _signal, _update, ctx) {
      const data = summaries(await get(ctx).cancel(ids));
      return reply(data, describe(data));
    }
  });
  pi.registerTool({
    name: "agents_integrate", label: "Integrate", namespace,
    description: "Apply completed edits from one batch to the working copy. Conflicts publish nothing.",
    parameters: schema.selection, outputSchema: schema.integrated,
    async execute(callId, { ids }, signal, _update, ctx) {
      signal?.throwIfAborted();
      const data = await get(ctx).integrate(ids);
      pi.appendEntry("agents.integration", { callId, ids, ...data });
      return reply(data, JSON.stringify(data));
    }
  });
}
