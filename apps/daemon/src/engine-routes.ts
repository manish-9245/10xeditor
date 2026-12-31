/**
 * Engine HTTP routes (render / jobs / probe / qc / variants), kept in their
 * own file so server.ts only needs two lines of wiring:
 *
 *   // top of server.ts
 *   import { createEngineContext, handleEngineRoute } from "./engine-routes.ts";
 *
 *   // inside createDaemon(), after `store` exists:
 *   const engineCtx = createEngineContext({
 *     jobsDir: opts.jobsDir,                       // optional; see below
 *     getProject: (id) => store.get(id),           // enables {projectId} bodies
 *   });
 *
 *   // inside handle(), after the token check:
 *   if (await handleEngineRoute(req, res, engineCtx)) return;
 *
 * Auth is the caller's job: server.ts already rejects unauthenticated
 * requests before routing, and this handler assumes that has happened.
 * Responses use the shared daemon helper (CORS for localhost origins +
 * security headers) and bodies share the daemon's 1 MB limit.
 * Paths in bodies are local filesystem paths on the daemon machine. If the
 * daemon must confine them, pass `allowedRoots` in the context and every
 * input/output path is checked — by real path, symlinks resolved — to live
 * under one of those roots.
 *
 * One JobManager owns every job: POST /render and POST /jobs create jobs in
 * it, and GET /jobs, GET /jobs/:id, cancel and resume all operate on the
 * same records. There is no separate legacy stub job store.
 *
 * Endpoints (all JSON, errors as {error:{code,message}}):
 *   POST /render            {projectId?|timeline+assets+grades, outputPath,
 *                            aspect?, fit?, captions?, lutPath?, ducking?,
 *                            crf?, preset?, wait?}      -> 202 {job} (200 if wait)
 *   POST /jobs              {kind:"render", projectId?|timeline, outputPath, ...}
 *                           {kind:"qc"|"analyse"|"preview", projectId?}
 *                                                        -> 202 {job}
 *   GET  /jobs              -> {jobs:[...]}
 *   GET  /jobs/:id          -> {job}
 *   POST /jobs/:id/cancel   -> {job}
 *   POST /jobs/:id/resume   -> {job}   (failed/cancelled/interrupted only)
 *   POST /probe             {path}     -> {probe}
 *   POST /qc                {path, projectId?|timeline?, captions?, ...} -> {qc}
 *   POST /variants          {projectId?|timeline, aspects:[...], trackPath?,
 *                            tracker?:"centre"|"saliency", render?, outputDir?,
 *                            assets?, grades?} -> {variants:[plan...], jobs?}
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { lstat, readlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Asset, ColourIR, Project, TimelineIR } from "../../../packages/core-ir/src/types.ts";
import {
  CentreTracker, EngineError, JobManager, SaliencyTracker,
  localPath, planVariants,
  applyVariantToTimeline, probe, runQc,
  type Aspect, type RenderRequest,
} from "../../../packages/engine/src/index.ts";
import { MAX_BODY_BYTES, readJsonObject, sendJson } from "./http.ts";

export interface EngineContext {
  jobs: JobManager;
  getProject?: (id: string) => Project | undefined | Promise<Project | undefined>;
  /** When set, every path in a request body must resolve under one root. */
  allowedRoots?: string[];
  maxBodyBytes?: number;
  /**
   * Resolve an uploaded asset id (asset store) to its local blob path.
   * Lets render bodies reference real media as {id, uri:"asset://<id>"}
   * (or a bare id) instead of leaking filesystem paths through the studio.
   * Daemon-managed blobs are exempt from allowedRoots — the daemon put
   * them there itself; caller-supplied paths are still confined.
   */
  resolveAssetPath?: (assetId: string) => Promise<string | undefined>;
}

const STUB_JOB_KINDS = ["qc", "analyse", "preview"] as const;

export function createEngineContext(opts: {
  jobsDir?: string;
  jobs?: JobManager;
  getProject?: EngineContext["getProject"];
  allowedRoots?: string[];
  resolveAssetPath?: EngineContext["resolveAssetPath"];
  maxConcurrent?: number;
  maxBodyBytes?: number;
  /** Delay before stub qc/analyse/preview jobs complete (tests/lifecycle). */
  stubJobDelayMs?: number;
} = {}): EngineContext {
  const dir = opts.jobsDir ?? process.env.TENX_JOBS_DIR ?? join(tmpdir(), "10xeditor-jobs");
  const jobs = opts.jobs ?? new JobManager(dir, { maxConcurrent: opts.maxConcurrent });
  if (!opts.jobs) {
    // qc/analyse/preview have no real executor yet; they run as honest stub
    // jobs in the same manager as renders, so they are listed, pollable,
    // cancellable and resumable exactly like render jobs.
    const delayMs = opts.stubJobDelayMs ?? 400;
    for (const kind of STUB_JOB_KINDS) {
      jobs.register(kind, async (spec, ctx) => {
        if (delayMs > 0) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
        }
        if (ctx.signal.aborted) throw new EngineError("cancelled", `${kind} job cancelled`);
        ctx.onProgress(100);
        return {
          stub: true,
          kind,
          projectId: (spec.payload as { projectId?: string } | undefined)?.projectId,
          note: "Job lifecycle is real; no executor is wired for this kind yet.",
        };
      });
    }
  }
  return {
    jobs,
    getProject: opts.getProject,
    allowedRoots: opts.allowedRoots?.map((r) => resolve(r)),
    maxBodyBytes: opts.maxBodyBytes,
    resolveAssetPath: opts.resolveAssetPath,
  };
}

let defaultCtx: EngineContext | undefined;

function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  sendJson(req, res, status, body);
}

function fail(req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string): void {
  send(req, res, status, { error: { code, message } });
}

function statusFor(code: string): number {
  if (code === "job_not_found" || code === "project_not_found" || code === "file_not_found" || code === "asset_not_found") return 404;
  if (code === "body_too_large") return 413;
  if (code === "ffmpeg_missing") return 503;
  if (code === "job_not_resumable") return 409;
  // A wait:true render that outlives the wait window is not malformed
  // input: the job keeps running asynchronously, so this is a gateway
  // timeout, and the client can poll GET /jobs/:id.
  if (code === "timeout") return 504;
  return 400;
}

/**
 * Real path of `p`, resolving symlinks in every existing component. For a
 * not-yet-existing output path, the nearest existing ancestor (the output
 * parent chain) is resolved and the remainder appended; a dangling symlink
 * component is followed to its target so it cannot smuggle the path out.
 */
async function realCandidate(p: string, depth = 0): Promise<string> {
  if (depth > 40) throw new EngineError("path_not_allowed", `too many symlinks resolving "${p}"`);
  try {
    return await realpath(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
  }
  try {
    const st = await lstat(p);
    if (st.isSymbolicLink()) {
      const target = await readlink(p);
      return realCandidate(resolve(dirname(p), target), depth + 1);
    }
  } catch {
    // Component does not exist (or an ancestor is a file): walk up.
  }
  const parent = dirname(p);
  if (parent === p) return p;
  return join(await realCandidate(parent, depth + 1), basename(p));
}

async function checkPath(ctx: EngineContext, value: unknown, field: string): Promise<string> {
  const p = localPath(value);
  if (!ctx.allowedRoots || ctx.allowedRoots.length === 0) return p;
  // Confinement is by real path, not lexical prefix: <root>/link/file where
  // link -> /elsewhere must be rejected, for inputs and output parents alike.
  const candidate = await realCandidate(p);
  for (const root of ctx.allowedRoots) {
    const realRoot = await realCandidate(root);
    if (candidate === realRoot || candidate.startsWith(realRoot === sep ? sep : realRoot + sep)) {
      return candidate;
    }
  }
  throw new EngineError("path_not_allowed", `${field} "${p}" is outside the allowed roots`);
}

interface TimelineBody { timeline: TimelineIR; assets: Asset[]; grades: ColourIR[] }

async function resolveTimeline(ctx: EngineContext, body: Record<string, unknown>): Promise<TimelineBody> {
  if (typeof body.projectId === "string" && body.projectId) {
    if (!ctx.getProject) throw new EngineError("no_project_store", "projectId given but engine context has no getProject");
    const project = await ctx.getProject(body.projectId);
    if (!project) throw new EngineError("project_not_found", `no project "${body.projectId}"`);
    return { timeline: project.timeline, assets: project.assets, grades: project.colourGrades };
  }
  const timeline = body.timeline as TimelineIR | undefined;
  if (!timeline || !Array.isArray(timeline.tracks)) {
    throw new EngineError("invalid_timeline", "body needs projectId or timeline {fps,width,height,tracks}");
  }
  return {
    timeline,
    assets: Array.isArray(body.assets) ? (body.assets as Asset[]) : [],
    grades: Array.isArray(body.grades) ? (body.grades as ColourIR[]) : [],
  };
}

/**
 * Resolve asset URIs for a render: "asset://<id>" (or an empty uri with a
 * known id) becomes the daemon-managed blob path; plain paths pass the
 * allowedRoots confinement check. Returns fresh asset objects — the
 * caller's/project's assets are never mutated.
 */
async function resolveAssets(context: EngineContext, assets: Asset[]): Promise<Asset[]> {
  const resolved: Asset[] = [];
  for (const asset of assets) {
    const uri = typeof asset.uri === "string" ? asset.uri : "";
    const storeId = uri.startsWith("asset://") ? uri.slice("asset://".length) : (!uri ? asset.id : null);
    if (storeId !== null && context.resolveAssetPath) {
      const path = await context.resolveAssetPath(storeId);
      if (!path) {
        throw new EngineError("asset_not_found", `asset "${storeId}" is not in the daemon asset store; upload it first (POST /assets)`);
      }
      resolved.push({ ...asset, uri: path });
    } else if (storeId !== null) {
      throw new EngineError("asset_not_found", `asset "${asset.id}" has no uri and no asset store is configured`);
    } else {
      resolved.push({ ...asset, uri: await checkPath(context, uri, `asset ${asset.id} uri`) });
    }
  }
  return resolved;
}

const ASPECT_SET = new Set(["9:16", "1:1", "16:9", "4:5"]);
const JOB_KINDS = new Set(["render", ...STUB_JOB_KINDS]);

async function startRenderJob(
  context: EngineContext,
  body: Record<string, unknown>,
): Promise<Awaited<ReturnType<JobManager["start"]>>> {
  const { timeline, assets: rawAssets, grades } = await resolveTimeline(context, body);
  const assets = await resolveAssets(context, rawAssets);
  const outputPath = await checkPath(context, body.outputPath, "outputPath");
  if (body.aspect !== undefined && !ASPECT_SET.has(String(body.aspect))) {
    throw new EngineError("invalid_aspect", `aspect must be one of ${[...ASPECT_SET].join(", ")}`);
  }
  const request: RenderRequest = {
    timeline, assets, grades, outputPath,
    aspect: body.aspect as Aspect | undefined,
    width: typeof body.width === "number" ? body.width : undefined,
    height: typeof body.height === "number" ? body.height : undefined,
    fit: body.fit === "crop" || body.fit === "pad" ? body.fit : undefined,
    captions: body.captions === "ass" || body.captions === "drawtext" || body.captions === "none"
      ? body.captions : undefined,
    fontFile: typeof body.fontFile === "string" ? await checkPath(context, body.fontFile, "fontFile") : undefined,
    lutPath: typeof body.lutPath === "string" ? await checkPath(context, body.lutPath, "lutPath") : undefined,
    ducking: (body.ducking as RenderRequest["ducking"]) ?? undefined,
    crf: typeof body.crf === "number" ? body.crf : undefined,
    preset: typeof body.preset === "string" ? body.preset : undefined,
  };
  return context.jobs.start({ kind: "render", render: request, label: `render ${outputPath}` });
}

/**
 * Handle one engine route. Returns true when the path was an engine route
 * (response already sent), false to let the caller continue routing.
 */
export async function handleEngineRoute(
  req: IncomingMessage, res: ServerResponse, ctx?: EngineContext,
): Promise<boolean> {
  const context = ctx ?? (defaultCtx ??= createEngineContext());
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = req.method ?? "GET";
  const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
  const jobActionMatch = path.match(/^\/jobs\/([^/]+)\/(cancel|resume)$/);
  const isEngineRoute =
    (method === "POST" && ["/render", "/jobs", "/probe", "/qc", "/variants"].includes(path)) ||
    (method === "GET" && (path === "/jobs" || Boolean(jobMatch))) ||
    (method === "POST" && Boolean(jobActionMatch));
  if (!isEngineRoute) return false;

  try {
    // Same 1 MB cap as every other daemon route (was 5 MB here).
    const body = method === "POST"
      ? await readJsonObject(req, context.maxBodyBytes ?? MAX_BODY_BYTES,
          (code, message) => new EngineError(code, message))
      : {};

    if (method === "POST" && path === "/render") {
      const job = await startRenderJob(context, body);
      if (body.wait === true) {
        const done = await context.jobs.waitFor(job.id);
        send(req, res, done.status === "done" ? 200 : 500, { job: done });
      } else {
        send(req, res, 202, { job });
      }
      return true;
    }

    if (method === "POST" && path === "/jobs") {
      const kind = typeof body.kind === "string" ? body.kind : "render";
      if (!JOB_KINDS.has(kind)) {
        throw new EngineError("invalid_job_kind", `kind must be one of ${[...JOB_KINDS].join(", ")}`);
      }
      const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
      if (projectId && context.getProject && !(await context.getProject(projectId))) {
        throw new EngineError("project_not_found", `no project "${projectId}"`);
      }
      if (kind === "render") {
        if (typeof body.outputPath !== "string" || !body.outputPath) {
          throw new EngineError(
            "invalid_job",
            "render jobs need outputPath (and projectId or timeline); use POST /render or POST /jobs {kind:\"render\", projectId, outputPath}",
          );
        }
        const job = await startRenderJob(context, body);
        send(req, res, 202, { job });
        return true;
      }
      const job = await context.jobs.start({
        kind,
        label: projectId ? `${kind} ${projectId}` : kind,
        payload: { projectId },
      });
      send(req, res, 202, { job });
      return true;
    }

    if (method === "GET" && path === "/jobs") {
      await context.jobs.load();
      send(req, res, 200, { jobs: context.jobs.list() });
      return true;
    }
    if (method === "GET" && jobMatch) {
      await context.jobs.load();
      const job = context.jobs.get(decodeURIComponent(jobMatch[1]));
      if (!job) {
        fail(req, res, 404, "job_not_found", `no job "${decodeURIComponent(jobMatch[1])}"`);
        return true;
      }
      send(req, res, 200, { job });
      return true;
    }
    if (method === "POST" && jobActionMatch) {
      const id = decodeURIComponent(jobActionMatch[1]);
      const job = jobActionMatch[2] === "cancel"
        ? await context.jobs.cancel(id)
        : await context.jobs.resume(id);
      send(req, res, 200, { job });
      return true;
    }

    if (method === "POST" && path === "/probe") {
      const p = await checkPath(context, body.path ?? body.uri, "path");
      send(req, res, 200, { probe: await probe(p) });
      return true;
    }

    if (method === "POST" && path === "/qc") {
      const p = await checkPath(context, body.path ?? body.uri, "path");
      let timeline: TimelineIR | undefined;
      if (body.projectId || body.timeline) timeline = (await resolveTimeline(context, body)).timeline;
      const qc = await runQc(p, {
        timeline,
        captions: Array.isArray(body.captions) ? (body.captions as { text: string; startMs: number; endMs: number }[]) : undefined,
        targetLufs: typeof body.targetLufs === "number" ? body.targetLufs : undefined,
        loudnessToleranceLu: typeof body.loudnessToleranceLu === "number" ? body.loudnessToleranceLu : undefined,
        maxTruePeakDbtp: typeof body.maxTruePeakDbtp === "number" ? body.maxTruePeakDbtp : undefined,
      });
      send(req, res, 200, { qc });
      return true;
    }

    if (method === "POST" && path === "/variants") {
      const { timeline, assets, grades } = await resolveTimeline(context, body);
      if (body.aspects !== undefined && !Array.isArray(body.aspects)) {
        throw new EngineError("invalid_aspect", "aspects must be an array");
      }
      const aspects = (Array.isArray(body.aspects) ? body.aspects : ["9:16", "1:1", "4:5"]) as string[];
      if (aspects.length === 0) {
        throw new EngineError("invalid_aspect", "aspects must not be empty");
      }
      for (const a of aspects) {
        if (!ASPECT_SET.has(a)) throw new EngineError("invalid_aspect", `aspect must be one of ${[...ASPECT_SET].join(", ")}`);
      }
      // Duplicates would plan/render the same variant twice to the same
      // output path, racing/overwriting when maxConcurrent > 1.
      if (new Set(aspects).size !== aspects.length) {
        throw new EngineError("invalid_aspect", `aspects must not contain duplicates: ${aspects.join(", ")}`);
      }
      let trackPoints;
      if (typeof body.trackPath === "string" && body.trackPath) {
        const tracker = body.tracker === "centre" ? new CentreTracker() : new SaliencyTracker();
        trackPoints = await tracker.track(await checkPath(context, body.trackPath, "trackPath"));
      }
      const variants = planVariants(timeline, aspects as Aspect[], { trackPoints });
      const response: Record<string, unknown> = { variants, trackPoints };
      if (body.render === true) {
        const outputDir = await checkPath(context, body.outputDir, "outputDir");
        const renderAssets = await resolveAssets(context, assets);
        const jobs = [];
        for (const variant of variants) {
          const outputPath = join(outputDir, `variant-${variant.aspect.replace(":", "x")}.mp4`);
          jobs.push(await context.jobs.start({
            kind: "render",
            label: `variant ${variant.aspect}`,
            render: {
              timeline: applyVariantToTimeline(timeline, variant), assets: renderAssets, grades, outputPath,
              aspect: variant.aspect, fit: "crop",
              crf: typeof body.crf === "number" ? body.crf : undefined,
              preset: typeof body.preset === "string" ? body.preset : undefined,
            },
          }));
        }
        response.jobs = jobs;
      }
      send(req, res, 200, response);
      return true;
    }

    return false;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const code = err.code ?? "engine_error";
    fail(req, res, statusFor(code), code, err.message ?? String(e));
    return true;
  }
}
