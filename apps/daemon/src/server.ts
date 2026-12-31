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
import { handleIngestRoute } from "./ingest-routes.ts";
import { MAX_BODY_BYTES, isLocalOrigin, readJsonObject, readJsonValue, sendJson } from "./http.ts";

export const DAEMON_VERSION = "0.1.0";
const CAPABILITIES = new Set(["director", "vision", "asr", "tts", "music", "image"]);

export interface DaemonOptions {
  store?: ProjectStore;
  /** When set, every endpoint except GET /health needs this bearer token. */
  token?: string;
  /** Injectable for tests; defaults to real provider detection. */
  listProviders?: () => Promise<Provider[]>;
  /** Injectable for tests; defaults to the builtin example packs. */
  listPacks?: () => Promise<Pack[]>;
  /** Delay for stub qc/analyse/preview job executors. See engine-routes. */
  jobTickMs?: number;
  /** Directory for persisted engine jobs. Defaults to TENX_JOBS_DIR / tmp. */
  jobsDir?: string;
  /** When set, engine input/output paths must resolve under one root. */
  allowedRoots?: string[];
}

export function createDaemon(opts: DaemonOptions = {}): Server {
  const store = opts.store ?? new MemoryStore();
  const token = opts.token;
  const startedAt = Date.now();
  // One job manager for every job path (POST /render, POST /jobs, GET
  // /jobs, cancel/resume): there is no separate legacy stub job store.
  const engineCtx = createEngineContext({
    getProject: (id: string) => store.get(id),
    jobsDir: opts.jobsDir,
    allowedRoots: opts.allowedRoots,
    maxBodyBytes: MAX_BODY_BYTES,
    stubJobDelayMs: opts.jobTickMs,
  });
  const director = new Director();
  // Per-project serialisation of read-modify-write cycles. Without this,
  // concurrent POST /ops each snapshot the same project and the last put
  // silently wins (lost updates, found by integration tests).
  const projectLocks = new Map<string, Promise<unknown>>();
  function withProjectLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prior = projectLocks.get(id) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    projectLocks.set(id, run.then(() => undefined, () => undefined));
    return run;
  }
  const plans = new Map<string, DirectorPlan>();
  let providerCache: { at: number; providers: Provider[] } | null = null;

  async function getProviders(refresh: boolean): Promise<Provider[]> {
    if (!refresh && providerCache && Date.now() - providerCache.at < 10_000) {
      return providerCache.providers;
    }
    const providers = opts.listProviders ? await opts.listProviders() : await listProviders();
    providerCache = { at: Date.now(), providers };
    return providers;
  }

  // All responses go through the shared helper (CORS + security headers).
  function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
    sendJson(req, res, status, body);
  }

  function fail(req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string): void {
    send(req, res, status, { error: { code, message } });
  }

  const bodyError = (code: string, message: string): OpError => new OpError(code, message);
  /** Object bodies only: `null`/array/scalar JSON is a 400, never a 500. */
  function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    return readJsonObject(req, MAX_BODY_BYTES, bodyError);
  }

  function projectSummary(project: Project): Record<string, unknown> {
    return {
      id: project.id,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      durationMs: timelineDurationMs(project),
      assets: project.assets?.length ?? 0,
      ops: project.opLog?.length ?? 0,
    };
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
            "GET /packs", "POST /render", "POST /jobs", "GET /jobs", "GET /jobs/:id",
            "POST /jobs/:id/cancel", "POST /jobs/:id/resume", "POST /probe", "POST /qc", "POST /variants",
            "POST /director/plan", "POST /director/approve", "POST /director/qc",
            "GET /ingest/status", "POST /ingest/url", "POST /ingest/youtube", "POST /ingest/metadata",
            "POST /ingest/reference", "POST /ingest/grade-reference", "POST /ingest/extract-audio", "POST /ingest/link",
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
        const body = await readJson(req);
        const name = typeof body.name === "string" && body.name ? body.name : "Untitled project";
        // Validate dimensions/fps before storing: persisting an invalid
        // timeline would make every later mutation fail validation.
        for (const field of ["width", "height"] as const) {
          if (body[field] !== undefined
            && (typeof body[field] !== "number" || !Number.isFinite(body[field]) || (body[field] as number) <= 0)) {
            fail(req, res, 400, "invalid_project", `${field} must be a positive number`);
            return;
          }
        }
        if (body.fps !== undefined
          && (typeof body.fps !== "number" || !Number.isFinite(body.fps) || body.fps < 1 || body.fps > 240)) {
          fail(req, res, 400, "invalid_project", "fps must be between 1 and 240");
          return;
        }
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
        const projectId = decodeURIComponent(opsMatch[1]);
        const body = await readJsonValue(req, MAX_BODY_BYTES, bodyError);
        const bodyObj = body && typeof body === "object" && !Array.isArray(body)
          ? body as Record<string, unknown>
          : null;
        const ops = (Array.isArray(body) ? body : bodyObj?.ops) as Op[];
        const actor = typeof bodyObj?.actor === "string" ? bodyObj.actor : "studio";
        if (!Array.isArray(ops) || ops.length === 0) {
          fail(req, res, 400, "invalid_ops", 'body must be {"ops": [ ... ]} with at least one op');
          return;
        }
        await withProjectLock(projectId, async () => {
          const project = store.get(projectId);
          if (!project) { fail(req, res, 404, "project_not_found", `no project "${projectId}"`); return; }
          const result = applyOps(project, ops, { actor });
          await store.put(result.project);
          send(req, res, 200, { project: result.project, diff: result.diff });
        });
        return;
      }

      const undoMatch = path.match(/^\/projects\/([^/]+)\/undo$/);
      if (method === "POST" && undoMatch) {
        const projectId = decodeURIComponent(undoMatch[1]);
        await withProjectLock(projectId, async () => {
          const project = store.get(projectId);
          if (!project) { fail(req, res, 404, "project_not_found", `no project "${projectId}"`); return; }
          const result = undoLast(project);
          await store.put(result.project);
          send(req, res, 200, { project: result.project, undone: result.undone.summary });
        });
        return;
      }

      if (method === "GET" && path === "/packs") {
        const packs = opts.listPacks ? await opts.listPacks() : (await builtinPacks()).packs;
        send(req, res, 200, { packs });
        return;
      }

      if (await handleIngestRoute(req, res, { getProject: (id) => store.get(id), putProject: (p) => withProjectLock(p.id, async () => {
          const fresh = store.get(p.id);
          // Merge assets added by ingest onto the freshest project so a
          // concurrent ops write is not clobbered by a stale snapshot.
          if (fresh && fresh !== p) {
            const known = new Set(fresh.assets.map((a) => a.id));
            const merged = { ...fresh, assets: [...fresh.assets, ...p.assets.filter((a) => !known.has(a.id))] };
            await store.put(merged);
          } else {
            await store.put(p);
          }
        }) })) return;
      if (await handleEngineRoute(req, res, engineCtx)) return;

      if (method === "POST" && (path === "/director/plan" || path === "/director/approve" || path === "/director/qc")) {
        const body = await readJson(req);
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
        await withProjectLock(project.id, async () => {
          const fresh = store.get(project.id) ?? project;
          const result = director.approve(plan, fresh, { acknowledgeFlagged: body.acknowledgeFlagged === true });
          await store.put(result.project);
          send(req, res, 200, { project: result.project, qc: result.qc, diff: result.diff });
        });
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
