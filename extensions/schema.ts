import { Type as T } from "typebox";

function StringEnum<const V extends readonly string[]>(values: V) {
  return T.Unsafe<V[number]>({ type: "string", enum: [...values] });
}
const opt = T.Optional;
const string = T.String();
const strings = T.Array(string);
const text = T.String({ minLength: 1 });
const number = T.Number();
const limit = T.Integer({ minimum: 1 });
const limits = T.Record(T.String(), limit);
const thinking = StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const);
const defaults = { defaultModel: opt(text), defaultThinking: opt(thinking) };
const files = { include: opt(strings), exclude: opt(strings) };
const strict = { additionalProperties: false };
export const globalConfig = T.Object({
  ...defaults,
  snapshot: opt(T.Object({ ...files, stateDir: opt(text) }, strict)),
  concurrency: opt(T.Object({ total: opt(limit), default: opt(limit), providers: opt(limits), models: opt(limits) }, strict))
}, strict);
export const projectConfig = T.Object({ ...defaults, snapshot: opt(T.Object(files, strict)) }, strict);

const task = T.Object({
  prompt: text, model: opt(T.String({ description: "Exact provider/model ID" })), thinking: opt(thinking),
  workspace: opt(StringEnum(["isolated", "shared"] as const)), label: opt(string)
}, strict);
const ids = T.Array(text, { minItems: 1 });
export const selection = T.Object({ ids }, strict);
export const run = T.Object({ tasks: T.Array(task, { minItems: 1 }), background: opt(T.Boolean()) }, strict);
export const wait = T.Object({
  ids, mode: opt(StringEnum(["all", "any"] as const)), timeoutMs: opt(T.Integer({ minimum: 0, maximum: 2147483647 }))
}, strict);
export const message = T.Object({ id: text, text }, strict);
const summary = {
  id: string, model: string, label: opt(string), thinking: opt(thinking),
  status: StringEnum(["queued", "running", "completed", "failed", "cancelled"] as const),
  submittedAt: number, queueMs: opt(number), durationMs: opt(number),
  sessionId: opt(string), sessionFile: opt(string), error: opt(string), runDir: opt(string),
  patchId: opt(string), changedFiles: opt(strings), integration: opt(StringEnum(["pending", "integrated", "discarded"] as const)),
  usageStatus: opt(StringEnum(["complete", "partial", "unavailable"] as const)),
  usage: opt(T.Object({
    input: number, output: number, cacheRead: number, cacheWrite: number, totalTokens: number,
    reasoning: opt(number), cacheWrite1h: opt(number),
    cost: T.Object({ input: number, output: number, cacheRead: number, cacheWrite: number, total: number })
  }))
};
export const summaries = T.Array(T.Object(summary));
export const results = T.Array(T.Object({ ...summary, output: opt(string) }));
export const waited = T.Object({ timedOut: T.Boolean(), results });
export const integrated = T.Object({
  status: StringEnum(["integrated", "already_integrated", "conflict", "failed", "partial"] as const),
  parentModified: T.Boolean(), conflicts: opt(T.Array(T.Object({ path: string, agents: strings }))),
  backupPath: opt(string), error: opt(string)
});
