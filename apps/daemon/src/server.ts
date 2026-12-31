import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  applyOps, createProject, timelineDurationMs, undoLast, OpError,
  type Op, type Project,
} from "../../../packages/core-ir/src/index.ts";
import {
  listProviders, routeCapability,
  type Capability, type Provider,
} from "../../../packages/providers/src/index.ts";
import { builtinPacks, type Pack } from "../../../packages/packs/src/index.ts";
import { MemoryStore, type ProjectStore } from "./store.ts";
import { createEngineContext, handleEngineRoute } from "./engine-routes.ts";
import { Director, type DirectorPlan } from "../../../packages/director/src/index.ts";

export const DAEMON_VERSION = "0.1.0";
const MAX_BODY_BYTES = 1_000_000;
const CAPABILITIES = new Set(["director", "vision", "asr", "tts", "music", "image"]);
const JOB_KINDS = new Set(["render", "preview", "qc", "analyse"]);

export interface Job {
  id: string;
  kind: string;
  projectId?: string;
  status: "queued" | "running" | "done" | "failed";
  progress: number;
  createdAt: string;
  result?: Record<string, unknown>;
  error?: string;
}

export interface DaemonOptions {
  store?: ProjectStore;
  /** When set, every endpoint except GET /health needs this bearer token. */
  token?: string;
  /** Injectable for tests; defaults to real provider detection. */
  listProviders?: () => Promise<Provider[]>;
  /** Injectable for tests; defaults to the builtin example packs. */
  listPacks?: () => Promise<Pack[]>;
  /** Job progress tick. The renderer is a stub; see README. */
  jobTickMs?: number;
}

function isLocalOrigin(origin: string | undefined): origin is string {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function createDaemon(opts: DaemonOptions = {}): Server {
  const store = opts.store ?? new MemoryStore();
  const token = opts.token;
  const jobTickMs = opts.jobTickMs ?? 400;
  const startedAt = Date.now();
  const jobs = new Map<string, Job>();
  const engineCtx = createEngineContext({ getProject: (id: string) => store.get(id) });
  const director = new Director();
  const plans = new Map<string, DirectorPlan>();
  let jobCounter = 0;
  let providerCache: { at: number; providers: Provider[] } | null = null;

  async function getProviders(refresh: boolean): Promise<Provider[]> {
    if (!refresh && providerCache && Date.now() - providerCache.at < 10_000) {
      return providerCache.providers;
    }
    const providers = opts.listProviders ? await opts.listProviders() : await listProviders();
    providerCache = { at: Date.now(), providers };
    return providers;
  }

  function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
    const origin = req.headers.origin;
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'",
    };
    if (isLocalOrigin(origin)) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }

  function fail(req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string): void {
    send(req, res, status, { error: { code, message } });
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new OpError("body_too_large", `request body exceeds ${MAX_BODY_BYTES} bytes`);
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new OpError("invalid_json", "request body is not valid JSON");
    }
  }

  function projectSummary(project: Project): Record<string, unknown> {
    return {
      id: project.id,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      durationMs: timelineDurationMs(project),
      assets: project.assets.length,
      ops: project.opLog.length,
    };
  }

  function startJob(kind: string, projectId: string | undefined): Job {
    jobCounter += 1;
    const job: Job = {
      id: `job_${Date.now().toString(36)}${jobCounter}`,
      kind,
      projectId,
      status: "queued",
      progress: 0,
      createdAt: new Date().toISOString(),
    };
    jobs.set(job.id, job);
    const timer = setInterval(() => {
      if (job.status === "queued") job.status = "running";
      job.progress = Math.min(100, job.progress + 25);
      if (job.progress >= 100) {
        job.status = "done";
        job.result = {
          stub: true,
          note: "Job lifecycle is real; no renderer is wired yet. FFmpeg-backed render/preview/qc/analyse is the next major PR.",
        };
        clearInterval(timer);
      }
    }, jobTickMs);
    timer.unref();
    return job;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/$/, "") || "/";
    const method = req.method ?? "GET";

    if (method === "OPTIONS") {
      const origin = req.headers.origin;
      if (isLocalOrigin(origin)) {
        res.writeHead(204, {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-tenx-token",
          "access-control-max-age": "600",
          vary: "Origin",
        });
      } else {
        res.writeHead(204);
      }
      res.end();
      return;
    }

    const isHealth = method === "GET" && path === "/health";
    if (token && !isHealth) {
      const auth = req.headers.authorization;
      const presented = auth?.startsWith("Bearer ") ? auth.slice(7) : req.headers["x-tenx-token"];
      if (presented !== token) {
        fail(req, res, 401, "unauthorized", "missing or wrong daemon token (set Authorization: Bearer <TENX_TOKEN>)");
        return;
      }
    }

    try {
      if (isHealth) {
        send(req, res, 200, {
          ok: true, name: "10xeditor-daemon", version: DAEMON_VERSION,
          uptimeMs: Date.now() - startedAt, store: store.kind,
        });
        return;
      }

      if (method === "GET" && path === "/") {
        send(req, res, 200, {
          name: "10xeditor-daemon", version: DAEMON_VERSION,
          endpoints: [
            "GET /health", "GET /providers?capability=director&refresh=1",
            "GET /projects", "POST /projects", "GET /projects/:id",
            "POST /projects/:id/ops", "POST /projects/:id/undo",
            "GET /packs", "POST /render", "GET /jobs", "GET /jobs/:id",
            "POST /jobs/:id/cancel", "POST /jobs/:id/resume", "POST /probe", "POST /qc", "POST /variants",
            "POST /director/plan", "POST /director/approve", "POST /director/qc",
          ],
        });
        return;
      }

      if (method === "GET" && path === "/providers") {
        const providers = await getProviders(url.searchParams.get("refresh") === "1");
        const capability = url.searchParams.get("capability");
        if (capability !== null) {
          if (!CAPABILITIES.has(capability)) {
            fail(req, res, 400, "invalid_capability", `capability must be one of ${[...CAPABILITIES].join(", ")}`);
            return;
          }
          const allowCloud = url.searchParams.get("allowCloud") !== "0";
          const ranked = routeCapability(providers, capability as Capability, { allowCloud })
            .map((r) => ({ providerId: r.provider.id, score: r.score, reasons: r.reasons }));
          send(req, res, 200, { providers, capability, ranked });
          return;
        }
        send(req, res, 200, { providers });
        return;
      }

      if (method === "GET" && path === "/projects") {
        send(req, res, 200, { projects: store.list().map(projectSummary) });
        return;
      }

      if (method === "POST" && path === "/projects") {
        const body = (await readJson(req)) as Record<string, unknown>;
        const name = typeof body.name === "string" && body.name ? body.name : "Untitled project";
        const project = createProject(name, {
          width: typeof body.width === "number" ? body.width : undefined,
          height: typeof body.height === "number" ? body.height : undefined,
          fps: typeof body.fps === "number" ? body.fps : undefined,
        });
        await store.put(project);
        send(req, res, 201, { project });
        return;
      }

      const projectMatch = path.match(/^\/projects\/([^/]+)$/);
      if (method === "GET" && projectMatch) {
        const project = store.get(decodeURIComponent(projectMatch[1]));
        if (!project) { fail(req, res, 404, "project_not_found", `no project "${projectMatch[1]}"`); return; }
        send(req, res, 200, { project });
        return;
      }

      const opsMatch = path.match(/^\/projects\/([^/]+)\/ops$/);
      if (method === "POST" && opsMatch) {
        const project = store.get(decodeURIComponent(opsMatch[1]));
        if (!project) { fail(req, res, 404, "project_not_found", `no project "${opsMatch[1]}"`); return; }
        const body = await readJson(req);
        const ops = (Array.isArray(body) ? body : (body as { ops?: unknown }).ops) as Op[];
        const actor = !Array.isArray(body) && typeof (body as { actor?: unknown }).actor === "string"
          ? (body as { actor: string }).actor
          : "studio";
        if (!Array.isArray(ops) || ops.length === 0) {
          fail(req, res, 400, "invalid_ops", 'body must be {"ops": [ ... ]} with at least one op');
          return;
        }
        const result = applyOps(project, ops, { actor });
        await store.put(result.project);
        send(req, res, 200, { project: result.project, diff: result.diff });
        return;
      }

      const undoMatch = path.match(/^\/projects\/([^/]+)\/undo$/);
      if (method === "POST" && undoMatch) {
        const project = store.get(decodeURIComponent(undoMatch[1]));
        if (!project) { fail(req, res, 404, "project_not_found", `no project "${undoMatch[1]}"`); return; }
        const result = undoLast(project);
        await store.put(result.project);
        send(req, res, 200, { project: result.project, undone: result.undone.summary });
        return;
      }

      if (method === "GET" && path === "/packs") {
        const packs = opts.listPacks ? await opts.listPacks() : (await builtinPacks()).packs;
        send(req, res, 200, { packs });
        return;
      }

      if (await handleEngineRoute(req, res, engineCtx)) return;

      if (method === "POST" && (path === "/director/plan" || path === "/director/approve" || path === "/director/qc")) {
        const body = (await readJson(req)) as Record<string, unknown>;
        const project = typeof body.projectId === "string" ? store.get(body.projectId) : undefined;
        if (!project) { fail(req, res, 404, "project_not_found", "director needs a valid projectId"); return; }
        if (path === "/director/qc") { send(req, res, 200, { qc: director.qc(project) }); return; }
        if (path === "/director/plan") {
          const plan = await director.plan(String(body.prompt ?? ""), project);
          plans.set(project.id, plan);
          send(req, res, 200, { plan }); return;
        }
        const plan = plans.get(project.id);
        if (!plan) { fail(req, res, 404, "plan_not_found", "no stored plan; call /director/plan first"); return; }
        const result = director.approve(plan, project, { acknowledgeFlagged: body.acknowledgeFlagged === true });
        await store.put(result.project);
        send(req, res, 200, { project: result.project, qc: result.qc, diff: result.diff }); return;
      }

      if (method === "POST" && path === "/jobs") {
        const body = (await readJson(req)) as Record<string, unknown>;
        const kind = typeof body.kind === "string" ? body.kind : "render";
        if (!JOB_KINDS.has(kind)) {
          fail(req, res, 400, "invalid_job_kind", `kind must be one of ${[...JOB_KINDS].join(", ")}`);
          return;
        }
        const projectId = typeof body.projectId === "string" ? body.projectId : undefined;
        if (projectId && !store.get(projectId)) {
          fail(req, res, 404, "project_not_found", `no project "${projectId}"`);
          return;
        }
        send(req, res, 202, { job: startJob(kind, projectId) });
        return;
      }

      const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
      if (method === "GET" && jobMatch) {
        const job = jobs.get(decodeURIComponent(jobMatch[1]));
        if (!job) { fail(req, res, 404, "job_not_found", `no job "${jobMatch[1]}"`); return; }
        send(req, res, 200, { job });
        return;
      }

      fail(req, res, 404, "not_found", `no endpoint ${method} ${path}`);
    } catch (e) {
      if (e instanceof OpError) {
        const status = e.code === "body_too_large" ? 413 : 400;
        send(req, res, status, { error: { code: e.code, message: e.message, opIndex: e.opIndex } });
        return;
      }
      console.error("daemon error:", e);
      fail(req, res, 500, "internal_error", "unexpected daemon error");
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error("daemon error:", e);
      if (!res.headersSent) fail(req, res, 500, "internal_error", "unexpected daemon error");
    });
  });
}
