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
 *   // inside handle(), after the token check and BEFORE the stub
 *   // POST /jobs + GET /jobs/:id handlers (this handler owns those paths
 *   // for real render jobs; the stub handlers can then be deleted):
 *   if (await handleEngineRoute(req, res, engineCtx)) return;
 *
 * Auth is the caller's job: server.ts already rejects unauthenticated
 * requests before routing, and this handler assumes that has happened.
 * Paths in bodies are local filesystem paths on the daemon machine. If the
 * daemon must confine them, pass `allowedRoots` in the context and every
 * input/output path is checked to live under one of those roots.
 *
 * Endpoints (all JSON, errors as {error:{code,message}}):
 *   POST /render            {projectId?|timeline+assets+grades, outputPath,
 *                            aspect?, fit?, captions?, lutPath?, ducking?,
 *                            crf?, preset?, wait?}      -> 202 {job} (200 if wait)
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
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { Asset, ColourIR, Project, TimelineIR } from "../../../packages/core-ir/src/types.ts";
import {
  CentreTracker, EngineError, JobManager, SaliencyTracker,
  localPath, planVariants, probe, runQc,
  type Aspect, type RenderRequest,
} from "../../../packages/engine/src/index.ts";

export interface EngineContext {
  jobs: JobManager;
  getProject?: (id: string) => Project | undefined | Promise<Project | undefined>;
  /** When set, every path in a request body must resolve under one root. */
  allowedRoots?: string[];
  maxBodyBytes?: number;
}

export function createEngineContext(opts: {
  jobsDir?: string;
  jobs?: JobManager;
  getProject?: EngineContext["getProject"];
  allowedRoots?: string[];
  maxConcurrent?: number;
} = {}): EngineContext {
  const dir = opts.jobsDir ?? process.env.TENX_JOBS_DIR ?? join(tmpdir(), "10xeditor-jobs");
  return {
    jobs: opts.jobs ?? new JobManager(dir, { maxConcurrent: opts.maxConcurrent }),
    getProject: opts.getProject,
    allowedRoots: opts.allowedRoots?.map((r) => resolve(r)),
  };
}

let defaultCtx: EngineContext | undefined;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { error: { code, message } });
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new EngineError("body_too_large", `request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new EngineError("invalid_json", "request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof EngineError) throw e;
    throw new EngineError("invalid_json", "request body is not valid JSON");
  }
}

function statusFor(code: string): number {
  if (code === "job_not_found" || code === "project_not_found" || code === "file_not_found" || code === "asset_not_found") return 404;
  if (code === "body_too_large") return 413;
  if (code === "ffmpeg_missing") return 503;
  if (code === "job_not_resumable") return 409;
  return 400;
}

function checkPath(ctx: EngineContext, value: unknown, field: string): string {
  const p = localPath(value);
  if (ctx.allowedRoots && ctx.allowedRoots.length > 0) {
    const ok = ctx.allowedRoots.some((root) => p === root || p.startsWith(root + sep));
    if (!ok) throw new EngineError("path_not_allowed", `${field} "${p}" is outside the allowed roots`);
  }
  return p;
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

const ASPECT_SET = new Set(["9:16", "1:1", "16:9", "4:5"]);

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
    (method === "POST" && ["/render", "/probe", "/qc", "/variants"].includes(path)) ||
    (method === "GET" && (path === "/jobs" || Boolean(jobMatch))) ||
    (method === "POST" && Boolean(jobActionMatch));
  if (!isEngineRoute) return false;

  try {
    const body = method === "POST" ? await readJson(req, context.maxBodyBytes ?? 5_000_000) : {};

    if (method === "POST" && path === "/render") {
      const { timeline, assets, grades } = await resolveTimeline(context, body);
      const outputPath = checkPath(context, body.outputPath, "outputPath");
      for (const asset of assets) checkPath(context, asset.uri, `asset ${asset.id} uri`);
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
        fontFile: typeof body.fontFile === "string" ? checkPath(context, body.fontFile, "fontFile") : undefined,
        lutPath: typeof body.lutPath === "string" ? checkPath(context, body.lutPath, "lutPath") : undefined,
        ducking: (body.ducking as RenderRequest["ducking"]) ?? undefined,
        crf: typeof body.crf === "number" ? body.crf : undefined,
        preset: typeof body.preset === "string" ? body.preset : undefined,
      };
      const job = await context.jobs.start({ kind: "render", render: request, label: `render ${outputPath}` });
      if (body.wait === true) {
        const done = await context.jobs.waitFor(job.id);
        send(res, done.status === "done" ? 200 : 500, { job: done });
      } else {
        send(res, 202, { job });
      }
      return true;
    }

    if (method === "GET" && path === "/jobs") {
      await context.jobs.load();
      send(res, 200, { jobs: context.jobs.list() });
      return true;
    }
    if (method === "GET" && jobMatch) {
      await context.jobs.load();
      const job = context.jobs.get(decodeURIComponent(jobMatch[1]));
      if (!job) return false; // fall through to legacy stub jobs in server.ts
      send(res, 200, { job });
      return true;
    }
    if (method === "POST" && jobActionMatch) {
      const id = decodeURIComponent(jobActionMatch[1]);
      const job = jobActionMatch[2] === "cancel"
        ? await context.jobs.cancel(id)
        : await context.jobs.resume(id);
      send(res, 200, { job });
      return true;
    }

    if (method === "POST" && path === "/probe") {
      const p = checkPath(context, body.path ?? body.uri, "path");
      send(res, 200, { probe: await probe(p) });
      return true;
    }

    if (method === "POST" && path === "/qc") {
      const p = checkPath(context, body.path ?? body.uri, "path");
      let timeline: TimelineIR | undefined;
      if (body.projectId || body.timeline) timeline = (await resolveTimeline(context, body)).timeline;
      const qc = await runQc(p, {
        timeline,
        captions: Array.isArray(body.captions) ? (body.captions as { text: string; startMs: number; endMs: number }[]) : undefined,
        targetLufs: typeof body.targetLufs === "number" ? body.targetLufs : undefined,
        loudnessToleranceLu: typeof body.loudnessToleranceLu === "number" ? body.loudnessToleranceLu : undefined,
        maxTruePeakDbtp: typeof body.maxTruePeakDbtp === "number" ? body.maxTruePeakDbtp : undefined,
      });
      send(res, 200, { qc });
      return true;
    }

    if (method === "POST" && path === "/variants") {
      const { timeline, assets, grades } = await resolveTimeline(context, body);
      const aspects = (Array.isArray(body.aspects) ? body.aspects : ["9:16", "1:1", "4:5"]) as string[];
      for (const a of aspects) {
        if (!ASPECT_SET.has(a)) throw new EngineError("invalid_aspect", `aspect must be one of ${[...ASPECT_SET].join(", ")}`);
      }
      let trackPoints;
      if (typeof body.trackPath === "string" && body.trackPath) {
        const tracker = body.tracker === "centre" ? new CentreTracker() : new SaliencyTracker();
        trackPoints = await tracker.track(checkPath(context, body.trackPath, "trackPath"));
      }
      const variants = planVariants(timeline, aspects as Aspect[], { trackPoints });
      const response: Record<string, unknown> = { variants, trackPoints };
      if (body.render === true) {
        const outputDir = checkPath(context, body.outputDir, "outputDir");
        for (const asset of assets) checkPath(context, asset.uri, `asset ${asset.id} uri`);
        const jobs = [];
        for (const variant of variants) {
          const outputPath = join(outputDir, `variant-${variant.aspect.replace(":", "x")}.mp4`);
          jobs.push(await context.jobs.start({
            kind: "render",
            label: `variant ${variant.aspect}`,
            render: {
              timeline, assets, grades, outputPath,
              aspect: variant.aspect, fit: "crop", focal: variant.focal,
              crf: typeof body.crf === "number" ? body.crf : undefined,
              preset: typeof body.preset === "string" ? body.preset : undefined,
            },
          }));
        }
        response.jobs = jobs;
      }
      send(res, 200, response);
      return true;
    }

    return false;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const code = err.code ?? "engine_error";
    fail(res, statusFor(code), code, err.message ?? String(e));
    return true;
  }
}
