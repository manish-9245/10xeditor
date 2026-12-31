/**
 * Persistent job manager. Each job is one JSON file in `dir`
 * (<id>.json, atomic tmp+rename writes), so state survives a daemon
 * restart: jobs found queued/running at load() become "interrupted" and
 * resume() / resumeAll() re-runs them from their persisted spec.
 * Specs must be JSON-serialisable; the builtin "render" kind carries a
 * RenderRequest. Custom kinds can be registered with register().
 */
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EngineError, localPath } from "./ffmpeg.ts";
import { renderTimeline, type RenderRequest } from "./render.ts";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

export interface JobSpec {
  kind: string;
  render?: RenderRequest;
  payload?: unknown;
  label?: string;
}

export interface JobRecord {
  id: string;
  kind: string;
  label?: string;
  status: JobStatus;
  /** 0..100 */
  progress: number;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  spec: JobSpec;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface JobContext {
  signal: AbortSignal;
  onProgress: (pct: number) => void;
}
export type JobExecutor = (spec: JobSpec, ctx: JobContext) => Promise<unknown>;

let counter = 0;
function newJobId(): string {
  counter += 1;
  return `job_${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export class JobManager {
  readonly dir: string;
  #jobs = new Map<string, JobRecord>();
  #controllers = new Map<string, AbortController>();
  #executors = new Map<string, JobExecutor>();
  #maxConcurrent: number;
  #running = 0;
  #loaded = false;
  #loading: Promise<JobRecord[]> | undefined;
  #waiters = new Map<string, ((job: JobRecord) => void)[]>();

  constructor(dir: string, opts: { maxConcurrent?: number } = {}) {
    this.dir = localPath(dir);
    // NaN/Infinity must not survive: `#running < NaN` is always false and
    // every job would stay queued forever.
    const mc = opts.maxConcurrent;
    this.#maxConcurrent = typeof mc === "number" && Number.isFinite(mc)
      ? Math.max(1, Math.floor(mc)) : 1;
    this.register("render", async (spec, ctx) => {
      if (!spec.render) throw new EngineError("invalid_job", 'render job needs spec.render (RenderRequest)');
      return renderTimeline(spec.render, { signal: ctx.signal, onProgress: ctx.onProgress });
    });
  }

  register(kind: string, executor: JobExecutor): void {
    this.#executors.set(kind, executor);
  }

  /**
   * Load persisted jobs; unfinished ones become "interrupted" (not auto-run).
   * Idempotent for a live manager: polling load() (e.g. GET /jobs) must not
   * flip an active job to "interrupted", resurrect stale on-disk state over
   * a fresher in-memory record, or orphan the running job's controller.
   */
  async load(): Promise<JobRecord[]> {
    if (this.#loaded) return this.list();
    this.#loading ??= this.#loadOnce().finally(() => { this.#loading = undefined; });
    return this.#loading;
  }

  async #loadOnce(): Promise<JobRecord[]> {
    await mkdir(this.dir, { recursive: true });
    const files = await readdir(this.dir).catch(() => [] as string[]);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const job = JSON.parse(await readFile(join(this.dir, file), "utf8")) as JobRecord;
        if (!job.id || !ID_RE.test(job.id)) continue;
        if (this.#jobs.has(job.id)) continue; // in-memory record is fresher
        if (job.status === "running" || job.status === "queued") {
          job.status = "interrupted";
          job.updatedAt = new Date().toISOString();
          this.#jobs.set(job.id, job);
          await this.#persist(job);
        } else {
          this.#jobs.set(job.id, job);
        }
      } catch { /* skip corrupt job files */ }
    }
    this.#loaded = true;
    return this.list();
  }

  async #ensureLoaded(): Promise<void> {
    if (!this.#loaded) await this.load();
  }

  #persistChains = new Map<string, Promise<void>>();

  /** Serialised per job so a slow progress write can never overwrite a newer state. */
  #persist(job: JobRecord): Promise<void> {
    const snapshot = JSON.stringify(job, null, 2);
    const prev = this.#persistChains.get(job.id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      await mkdir(this.dir, { recursive: true });
      const tmp = join(this.dir, `.${job.id}.${Math.random().toString(36).slice(2, 8)}.tmp`);
      await writeFile(tmp, snapshot, "utf8");
      await rename(tmp, join(this.dir, `${job.id}.json`));
    });
    this.#persistChains.set(job.id, next);
    return next;
  }

  list(): JobRecord[] {
    return [...this.#jobs.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((j) => structuredClone(j));
  }

  get(id: string): JobRecord | undefined {
    const job = this.#jobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  #mustGet(id: string): JobRecord {
    if (!ID_RE.test(id)) throw new EngineError("invalid_job_id", `bad job id "${id}"`);
    const job = this.#jobs.get(id);
    if (!job) throw new EngineError("job_not_found", `no job "${id}"`);
    return job;
  }

  /** Queue a job and start it when a slot is free. Returns immediately. */
  async start(spec: JobSpec): Promise<JobRecord> {
    await this.#ensureLoaded();
    if (!spec || typeof spec.kind !== "string" || !this.#executors.has(spec.kind)) {
      throw new EngineError("unknown_job_kind", `unknown job kind "${spec?.kind}" (registered: ${[...this.#executors.keys()].join(", ")})`);
    }
    // Specs are persisted, so they must round-trip through JSON.
    const cleanSpec = JSON.parse(JSON.stringify(spec)) as JobSpec;
    const now = new Date().toISOString();
    const job: JobRecord = {
      id: newJobId(), kind: spec.kind, label: spec.label, status: "queued",
      progress: 0, attempts: 0, createdAt: now, updatedAt: now, spec: cleanSpec,
    };
    this.#jobs.set(job.id, job);
    await this.#persist(job);
    this.#pump();
    return structuredClone(job);
  }

  async cancel(id: string): Promise<JobRecord> {
    await this.#ensureLoaded();
    const job = this.#mustGet(id);
    if (job.status === "queued" || job.status === "interrupted") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      await this.#persist(job);
      this.#notify(job);
    } else if (job.status === "running") {
      this.#controllers.get(id)?.abort();
      // Status flips to cancelled when the executor unwinds.
    }
    return structuredClone(job);
  }

  /** Re-run a failed/cancelled/interrupted job from its persisted spec. */
  async resume(id: string): Promise<JobRecord> {
    await this.#ensureLoaded();
    const job = this.#mustGet(id);
    if (job.status === "running" || job.status === "queued" || job.status === "done") {
      throw new EngineError("job_not_resumable", `job "${id}" is ${job.status}; only failed/cancelled/interrupted can resume`);
    }
    job.status = "queued";
    job.progress = 0;
    delete job.error;
    delete job.finishedAt;
    job.updatedAt = new Date().toISOString();
    await this.#persist(job);
    this.#pump();
    return structuredClone(job);
  }

  /** Resume every interrupted/failed job (e.g. after a daemon restart). */
  async resumeAll(): Promise<JobRecord[]> {
    await this.#ensureLoaded();
    const out: JobRecord[] = [];
    for (const job of this.list()) {
      if (job.status === "interrupted" || job.status === "failed") out.push(await this.resume(job.id));
    }
    return out;
  }

  /** Resolve when the job reaches a terminal state (done/failed/cancelled). */
  async waitFor(id: string, timeoutMs = 10 * 60_000): Promise<JobRecord> {
    await this.#ensureLoaded();
    const job = this.#mustGet(id);
    if (job.status === "done" || job.status === "failed" || job.status === "cancelled") {
      // Status flips in memory before the final persist lands; wait for it
      // so callers reading the job file see the same state.
      await this.#persistChains.get(id)?.catch(() => undefined);
      return structuredClone(job);
    }
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new EngineError("timeout", `job "${id}" not finished in ${timeoutMs}ms`)), timeoutMs);
      const waiters = this.#waiters.get(id) ?? [];
      waiters.push((done) => { clearTimeout(timer); resolvePromise(done); });
      this.#waiters.set(id, waiters);
    });
  }

  #notify(job: JobRecord): void {
    const waiters = this.#waiters.get(job.id);
    if (!waiters) return;
    this.#waiters.delete(job.id);
    for (const w of waiters) {
      try { w(structuredClone(job)); }
      catch { w(JSON.parse(JSON.stringify(job)) as JobRecord); }
    }
  }

  #pump(): void {
    while (this.#running < this.#maxConcurrent) {
      const next = [...this.#jobs.values()]
        .filter((j) => j.status === "queued")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return;
      void this.#run(next);
    }
  }

  async #run(job: JobRecord): Promise<void> {
    const executor = this.#executors.get(job.kind);
    const controller = new AbortController();
    this.#controllers.set(job.id, controller);
    this.#running += 1;
    job.status = "running";
    job.attempts += 1;
    job.startedAt = new Date().toISOString();
    job.updatedAt = job.startedAt;
    await this.#persist(job).catch(() => undefined);
    let lastPersist = 0;
    try {
      if (!executor) throw new EngineError("unknown_job_kind", `no executor for kind "${job.kind}"`);
      const result = await executor(job.spec, {
        signal: controller.signal,
        onProgress: (pct) => {
          if (!Number.isFinite(pct)) return;
          job.progress = Math.max(0, Math.min(100, Math.round(pct)));
          job.updatedAt = new Date().toISOString();
          if (Date.now() - lastPersist > 1000) {
            lastPersist = Date.now();
            void this.#persist(job).catch(() => undefined);
          }
        },
      });
      job.status = controller.signal.aborted ? "cancelled" : "done";
      if (job.status === "done") {
        // Results are persisted and cloned to waiters, so they must
        // round-trip through JSON. A non-cloneable result (function,
        // BigInt, cycle, ...) is a normal failed job — it must not let
        // DataCloneError escape from finally, strand waitFor(), or stop
        // the queue from pumping.
        try {
          if (result !== undefined) structuredClone(result); // rejects functions etc.
          job.result = result === undefined ? undefined
            : JSON.parse(JSON.stringify(result)) as unknown;
        } catch {
          throw new EngineError("invalid_job_result",
            `executor for kind "${job.kind}" returned a non-JSON-serialisable result`);
        }
        job.progress = 100;
      }
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (controller.signal.aborted || err.code === "cancelled") {
        job.status = "cancelled";
      } else {
        job.status = "failed";
        job.error = { code: err.code ?? "job_failed", message: err.message ?? String(e) };
      }
    } finally {
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      this.#controllers.delete(job.id);
      this.#running -= 1;
      await this.#persist(job).catch(() => undefined);
      this.#notify(job);
      this.#pump();
    }
  }
}
