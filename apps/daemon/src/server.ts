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
import { Director, DirectorError, type DirectorPlan } from "../../../packages/director/src/index.ts";
import { handleIngestRoute } from "./ingest-routes.ts";
import { AssetStore, handleAssetRoute, type AssetMetadata } from "./assets.ts";
import { handleBrainRoute, type BrainContext } from "./brain-routes.ts";
import type { WhisperAdapter } from "../../../packages/captions/src/whisper.ts";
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
  /** Directory for the content-addressed asset store (TENX_ASSETS_DIR). */
  assetsDir?: string;
  /** Upload size cap in bytes (TENX_MAX_ASSET_BYTES, default 512 MB). */
  maxAssetBytes?: number;
  /** Injectable asset probe for tests; defaults to ffprobe. */
  probeAsset?: (path: string) => Promise<{ durationMs?: number; width?: number; height?: number; fps?: number; hasVideo?: boolean; hasAudio?: boolean; format?: string }>;
  /** Injectable provider invocation for tests; defaults to real calls. */
  invokeProviderFn?: BrainContext["invokeFn"];
  /** Injectable whisper adapter for tests; defaults to whisper.cpp. */
  whisperAdapter?: WhisperAdapter;
  /** Timeout for provider invocation (coding tool / local / API). */
  providerTimeoutMs?: number;
}

export function createDaemon(opts: DaemonOptions = {}): Server {
  const store = opts.store ?? new MemoryStore();
  const token = opts.token;
  const startedAt = Date.now();
  // One job manager for every job path (POST /render, POST /jobs, GET
  // /jobs, cancel/resume): there is no separate legacy stub job store.
  const assetStore = new AssetStore({
    dir: opts.assetsDir,
    maxBytes: opts.maxAssetBytes,
    probeFn: opts.probeAsset,
  });
  const engineCtx = createEngineContext({
    getProject: (id: string) => store.get(id),
    jobsDir: opts.jobsDir,
    allowedRoots: opts.allowedRoots,
    maxBodyBytes: MAX_BODY_BYTES,
    stubJobDelayMs: opts.jobTickMs,
    resolveAssetPath: (assetId: string) => assetStore.pathFor(assetId),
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
          "access-control-allow-methods": "GET, POST, HEAD, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-tenx-token, x-file-name, range",
          "access-control-expose-headers": "content-range, accept-ranges, content-length, etag",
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
            "POST /assets?name=clip.mp4&projectId=", "GET /assets", "GET /assets/:id",
            "GET /assets/:id/content (Range)", "POST /assets/:id/probe",
            "POST /projects/:id/sync", "POST /providers/invoke",
            "POST /captions/transcribe", "GET /captions/whisper",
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

      if (await handleAssetRoute(req, res, {
        store: assetStore,
        attachToProject: async (projectId: string, asset: AssetMetadata) => {
          let attached = false;
          await withProjectLock(projectId, async () => {
            const project = store.get(projectId);
            if (!project) return;
            attached = true;
            if (project.assets.some((a) => a.id === asset.id)) return;
            const result = applyOps(project, [{
              type: "asset.add",
              asset: {
                id: asset.id, kind: asset.kind, name: asset.name, uri: asset.uri,
                durationMs: asset.durationMs, width: asset.width, height: asset.height,
                hash: asset.sha256,
              },
            }], { actor: "studio-import" });
            await store.put(result.project);
          });
          return attached;
        },
      })) return;
      if (await handleBrainRoute(req, res, {
        getProject: (id: string) => store.get(id),
        getProviders,
        rememberPlan: (projectId: string, plan: DirectorPlan) => { plans.set(projectId, plan); },
        assetPath: (assetId: string) => assetStore.pathFor(assetId),
        invokeFn: opts.invokeProviderFn,
        whisper: opts.whisperAdapter,
        providerTimeoutMs: opts.providerTimeoutMs,
      })) return;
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

      const syncMatch = path.match(/^\/projects\/([^/]+)\/sync$/);
      if (method === "POST" && syncMatch) {
        // Studio -> daemon state sync: the studio timeline (real clips with
        // assetIds) replaces the daemon project's timeline/assets so
        // Director planning and project renders operate on what the user
        // actually sees. Op-log history is preserved; stored plans are
        // dropped because they were made against the old state.
        const projectId = decodeURIComponent(syncMatch[1]);
        const body = await readJson(req);
        const timeline = body.timeline as Project["timeline"] | undefined;
        if (!timeline || !Array.isArray(timeline.tracks)) {
          fail(req, res, 400, "invalid_timeline", "sync needs {timeline:{fps,width,height,tracks}, assets:[...]}");
          return;
        }
        const rawAssets = Array.isArray(body.assets) ? body.assets as Project["assets"] : [];
        const assets: Project["assets"] = [];
        for (const asset of rawAssets) {
          const uri = typeof asset?.uri === "string" ? asset.uri : "";
          if (uri.startsWith("asset://") || !uri) {
            const storeId = uri.startsWith("asset://") ? uri.slice("asset://".length) : asset.id;
            const meta = await assetStore.get(storeId);
            if (!meta) {
              fail(req, res, 404, "asset_not_found", `asset "${storeId}" is not in the daemon asset store; upload it first (POST /assets)`);
              return;
            }
            assets.push({
              id: meta.id, kind: meta.kind, name: meta.name, uri: meta.uri,
              durationMs: meta.durationMs, width: meta.width, height: meta.height, hash: meta.sha256,
            });
          } else {
            assets.push(asset);
          }
        }
        let synced: Project | undefined;
        await withProjectLock(projectId, async () => {
          const project = store.get(projectId);
          if (!project) return;
          synced = {
            ...project,
            timeline,
            assets,
            colourGrades: Array.isArray(body.colourGrades)
              ? body.colourGrades as Project["colourGrades"] : project.colourGrades,
            updatedAt: new Date().toISOString(),
          };
          plans.delete(projectId);
          await store.put(synced);
        });
        if (!synced) { fail(req, res, 404, "project_not_found", `no project "${projectId}"`); return; }
        send(req, res, 200, { project: synced });
        return;
      }

      if (method === "POST" && (path === "/director/approve" || path === "/director/qc")) {
        const body = await readJson(req);
        const project = typeof body.projectId === "string" ? store.get(body.projectId) : undefined;
        if (!project) { fail(req, res, 404, "project_not_found", "director needs a valid projectId"); return; }
        if (path === "/director/qc") { send(req, res, 200, { qc: director.qc(project) }); return; }
        // /director/plan is served by brain-routes (provider-aware).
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
      if (e instanceof DirectorError) {
        const status = e.code === "stale_plan" || e.code === "flagged_steps" || e.code === "invalid_state" ? 409 : 400;
        send(req, res, status, { error: { code: e.code, message: e.message } });
        return;
      }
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
