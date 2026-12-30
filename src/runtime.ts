import { randomUUID } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { snapshot, type SnapshotOptions } from "./workspace.ts";
import { integrate, type IntegrationResult } from "./integration.ts";
import type { execute, sumUsage } from "./session.ts";
import type { RpcSessionState } from "@earendil-works/pi-coding-agent";
type ThinkingLevel = RpcSessionState["thinkingLevel"];

export interface Task {
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  label?: string;
  workspace?: "shared" | "isolated";
}

export interface Config {
  snapshot?: SnapshotOptions;
  defaultModel: string;
  defaultThinking?: ThinkingLevel;
  concurrency?: { total?: number; default?: number; providers?: Record<string, number>; models?: Record<string, number> };
}

export interface Result {
  id: string;
  model: string;
  label?: string;
  thinking?: ThinkingLevel;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  submittedAt: number;
  queueMs?: number;
  durationMs?: number;
  sessionId?: string;
  sessionFile?: string;
  runDir?: string;
  patchId?: string;
  changedFiles?: string[];
  integration?: "pending" | "integrated" | "discarded";
  usage?: ReturnType<typeof sumUsage>;
  usageStatus?: "complete" | "partial" | "unavailable";
  output?: string;
  error?: string;
  activity?: string;
  activityAt?: number;
  activityType?: "generating" | "executing" | "idle";
}

/** Lightweight projection for progress rendering; never carries outputs or usage. */
export interface Progress {
  id: string;
  model: string;
  label?: string;
  status: Result["status"];
  submittedAt: number;
  activity?: string;
  activityAt?: number;
  activityType?: Result["activityType"];
}

type Context = Omit<Parameters<typeof execute>[1], "signal" | "ready"> & { parentModel?: string };
type Job = {
  batch?: { workspace: ReturnType<typeof snapshot>; remaining: number; retain: boolean };
  result: Result;
  task: Task & { model: string; id: string };
  context: Context;
  controller: AbortController;
  done: PromiseWithResolvers<void>;
  steer?: (message: string) => Promise<void>;
  inbox: string[];
  delivering?: Promise<void>;
  settling?: boolean;
};

export class Runtime {
  private publication = Promise.resolve();
  private jobs = new Map<string, Job>();
  private active = new Set<Job>();
  private closed = false;
  private config: Config;
  private execute: typeof execute;
  private finish: (result: Result) => void;
  private listeners = new Set<() => void>();
  subscribe(listener: () => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private changed() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        console.error("Progress listener failed:", e);
      }
    }
  }

  constructor(config: Config, worker: typeof execute, finish: (result: Result) => void = () => {}) {
    this.config = structuredClone(config);
    this.execute = worker;
    this.finish = finish;
    const limits = config.concurrency;
    for (const n of [limits?.total, limits?.default, ...Object.values(limits?.providers ?? {}), ...Object.values(limits?.models ?? {})]) {
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw Error("Invalid concurrency limit");
    }
  }

  submit(tasks: Task[], context: Context): string[] {
    if (this.closed || !tasks.length) throw Error("Runtime closed or batch empty");
    const jobs = tasks.map<Job>(input => {
      const id = randomUUID();
      const model = input.model ?? (this.config.defaultModel || context.parentModel || "");
      if (!input.prompt.trim() || !/^[^\s/]+\/\S+$/.test(model)) throw Error("Expected prompt and provider/model");
      const thinking = input.thinking ?? this.config.defaultThinking;
      return {
        task: { ...input, id, model, thinking }, context: { ...context },
        result: { id, model, thinking, label: input.label, status: "queued", submittedAt: Date.now() },
        controller: new AbortController(), done: Promise.withResolvers<void>(), inbox: []
      };
    });
    const isolated = jobs.filter(j => j.task.workspace !== "shared");
    if (isolated.length) {
      const workspace = snapshot(context.cwd, this.config.snapshot);
      void workspace.catch(() => {}); // queued jobs await this same promise on admission
      const batch = { workspace, remaining: isolated.length, retain: false };
      for (const job of isolated) job.batch = batch;
    }
    for (const job of jobs) this.jobs.set(job.task.id, job);
    this.drain();
    return jobs.map(job => job.task.id);
  }

  private drain() {
    if (this.closed) return;
    const limits = this.config.concurrency;
    for (const job of this.jobs.values()) {
      if (this.active.size >= (limits?.total ?? 4)) break;
      if (job.result.status !== "queued") continue;
      const { model } = job.task;
      const provider = model.split("/")[0];
      const running = [...this.active];
      if (running.filter(j => j.task.model === model).length >= (limits?.models?.[model] ?? limits?.default ?? 2)) continue;
      if (running.filter(j => j.task.model.startsWith(provider + "/")).length >= (limits?.providers?.[provider] ?? Infinity)) continue;
      this.active.add(job);
      job.result.status = "running";
      this.changed();
      void this.start(job);
    }
  }

  private async start(job: Job) {
    const { result, controller: { signal } } = job;
    const start = Date.now();
    result.queueMs = start - result.submittedAt;
    result.usageStatus = "unavailable";
    let work: string | undefined;
    let status: Result["status"] = "completed";
    try {
      if (job.batch) {
        const space = await job.batch.workspace;
        signal.throwIfAborted();
        result.runDir = space.dir;
        work = await space.checkout(result.id);
        signal.throwIfAborted();
      }
      const output = await this.execute(job.task, {
        ...job.context, cwd: work ?? job.context.cwd, signal, ready: steer => {
          job.steer = steer;
          void this.deliver(job).catch(e => console.error("Buffered instruction delivery failed:", e));
        }
      }, data => { Object.assign(result, data); this.changed(); });
      result.output = output.length > 8000 ? output.slice(0, 8000) + "… [truncated]" : output;
    } catch (e) {
      status = "failed";
      result.error = String(e).slice(0, 1000);
    } finally {
      job.settling = true;
      job.steer = undefined;
      if (job.batch && work) {
        try {
          const patch = await (await job.batch.workspace).save(result.id);
          Object.assign(result, patch);
          if (patch.patchId) {
            job.batch.retain = true;
          }
          await rm(work, { recursive: true, force: true });
        } catch (e) {
          job.batch.retain = true;
          status = "failed";
          result.error = `Workspace retained at ${work}: ${e}`;
        }
      }
      await this.settle(job, status, start);
      this.drain();
    }
  }

  private async settle(job: Job, status: Result["status"], start?: number) {
    job.steer = undefined;
    const batch = job.batch;
    job.batch = undefined;
    if (batch && --batch.remaining === 0 && !batch.retain) {
      const space = await batch.workspace.catch(() => undefined);
      if (space) {
        try {
          await rm(space.dir, { recursive: true, force: true });
          for (const j of this.jobs.values()) if (j.result.runDir === space.dir) delete j.result.runDir;
        } catch (e) {
          console.error(`Failed to clean workspace ${space.dir}: ${e}`);
          for (const j of this.jobs.values()) if (j.result.runDir === space.dir) j.result.error ??= `Cleanup failed; workspace retained at ${space.dir}`;
        }
      }
    }
    if (start !== undefined) job.result.durationMs = Date.now() - start;
    this.active.delete(job);
    job.result.status = job.controller.signal.aborted ? "cancelled" : status;
    if (job.result.runDir && job.result.patchId && job.result.status === "completed") {
      job.result.integration = "pending";
    }
    this.changed();
    try { this.finish(structuredClone(job.result)); }
    catch (e) { console.error("Failed to record delegation:", e); }
    job.done.resolve();
  }

  private select(ids: string[]) {
    if (!ids.length) throw Error("Empty selection");
    return ids.map(id => {
      const job = this.jobs.get(id);
      if (!job) throw Error(`Unknown agent ${id}`);
      return job;
    });
  }

  list(ids?: string[]) {
    return (ids ? this.select(ids) : [...this.jobs.values()]).map(j => structuredClone(j.result));
  }

  progress(): Progress[] {
    return [...this.jobs.values()].map(({ result }) => ({
      id: result.id, model: result.model, label: result.label, status: result.status,
      submittedAt: result.submittedAt, activity: result.activity, activityAt: result.activityAt,
      activityType: result.activityType
    }));
  }

  private serialize<T>(fn: () => Promise<T>) {
    const operation = this.publication.then(fn);
    this.publication = operation.then(() => {}, () => {});
    return operation;
  }

  integrate(ids: string[]): Promise<IntegrationResult> {
    return this.serialize(async () => {
      const jobs = this.select([...new Set(ids)]);
      const dir = jobs[0].result.runDir;
      if (!dir || jobs.some(j => j.result.runDir !== dir)) throw Error("Select isolated agents from one batch");
      const patches = jobs.map(({ result: r }) => {
        if (r.status !== "completed" || !r.patchId || !r.changedFiles) throw Error(`No completed changeset: ${r.id}`);
        return { id: r.id, patchId: r.patchId, changedFiles: r.changedFiles };
      });
      const outcome = await integrate(dir, patches, jobs[0].context.cwd);
      if (outcome.status === "integrated") for (const j of jobs) j.result.integration = "integrated";
      return outcome;
    });
  }

  discard(id: string) {
    return this.serialize(async () => {
      const dir = this.select([id])[0].result.runDir;
      if (!dir) throw Error("No retained workspace for this agent");
      if ([...this.jobs.values()].some(j => j.batch)) throw Error("Wait for isolated tasks to finish first");
      const marker = await lstat(join(dir, "publishing.json")).catch(e => {
        if (e.code !== "ENOENT") throw e;
      });
      if (marker) throw Error(`Unfinished publication; inspect ${dir}`);
      await rm(dir, { recursive: true, force: true });
      for (const { result } of this.jobs.values()) {
        if (result.runDir !== dir) continue;
        delete result.runDir;
        if (result.integration === "pending") result.integration = "discarded";
      }
    });
  }

  async run(tasks: Task[], context: Context, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return this.foreground(this.submit(tasks, context), signal);
  }

  async foreground(ids: string[], signal?: AbortSignal) {
    try {
      return (await this.wait(ids, "all", undefined, signal)).results;
    } catch (error) {
      await this.cancel(ids);
      throw error;
    }
  }

  async wait(ids: string[], mode: "all" | "any" = "all", timeoutMs?: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const promises = this.select(ids).map(j => j.done.promise);
    const stop = Promise.withResolvers<boolean>();
    const abort = () => stop.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop.resolve(true), timeoutMs);
    try {
      const complete = mode === "any" ? Promise.race(promises) : Promise.all(promises);
      const timedOut = await Promise.race([complete.then(() => false), stop.promise]);
      return { timedOut, results: this.list(ids) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  /** Deliver buffered instructions in order once the worker's steering handler exists. */
  private deliver(job: Job) {
    const operation = (job.delivering ?? Promise.resolve()).then(async () => {
      while (job.inbox.length) {
        if (job.controller.signal.aborted) return; // cancelled; remaining instructions die with the job
        const steer = job.steer;
        if (!steer) return; // worker still initializing; instructions stay buffered
        const text = job.inbox.shift()!;
        try {
          await steer(text);
        } catch (e) {
          // Surface delivery failure on the agent's result; never retry an ambiguous RPC failure.
          job.result.error ??= `Instruction delivery failed: ${String(e)}`;
          this.changed();
          // Continue: later instructions must not strand behind one failed send.
        }
      }
    });
    job.delivering = operation.then(() => {}, () => {});
    return operation;
  }

  async message(id: string, text: string) {
    const [job] = this.select([id]);
    if (job.result.status === "queued") {
      job.task.prompt += "\n\nAdditional instruction: " + text;
      return;
    }
    if (job.result.status !== "running" || job.controller.signal.aborted || job.settling) throw Error("Agent not accepting messages");
    job.inbox.push(text);
    await this.deliver(job);
  }

  async cancel(ids: string[]) {
    const jobs = this.select(ids);
    for (const job of jobs) {
      if (job.result.status === "queued") {
        job.result.status = "cancelled";
        job.result.queueMs = Date.now() - job.result.submittedAt;
        void this.settle(job, "cancelled");
      } else if (job.result.status === "running") job.controller.abort();
    }
    await Promise.all(jobs.map(j => j.done.promise));
    return this.list(ids);
  }

  async shutdown() {
    this.closed = true;
    if (this.jobs.size) await this.cancel([...this.jobs.keys()]);
    await this.publication;
  }
}
