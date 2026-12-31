/**
 * Ingest HTTP routes: reference/media download + analysis.
 * Auth/CORS are server.ts's job (token check runs before routing).
 *
 *   GET  /ingest/status            -> {ytDlp:{available,version?,hint?}}
 *   POST /ingest/url               {url, destDir?, rights, kind?}
 *                                  -> direct https download w/ provenance
 *   POST /ingest/youtube           {url, destDir?, mode, rights, ...}
 *                                  -> yt-dlp download w/ provenance
 *   POST /ingest/metadata          {url} -> yt-dlp metadata (no download)
 *   POST /ingest/reference         {path, subtitlesPath?}
 *                                  -> {profile, plan} clone-a-reel
 *   POST /ingest/grade-reference   {path?|url?, destDir?, rights?, sourcePath?, intensity?}
 *                                  -> grade-from-reference-picture + ops
 *   POST /ingest/extract-audio     {path, outputPath, format?}
 *   POST /ingest/link              {url, rights, kind?} -> link reference record
 *
 * Every download requires an explicit rights assertion; provenance is
 * returned (and stored on the asset when projectId is supplied).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { applyOps, type Project } from "../../../packages/core-ir/src/index.ts";
import { probe } from "../../../packages/engine/src/index.ts";
import { MAX_BODY_BYTES, readJsonObject, sendJson } from "./http.ts";
import {
  analyseReference, classifyLinkReference, detectYtDlp, downloadUrl, extractAudio,
  gradeFromReferenceFile, gradeFromReferenceUrl, linkReference, profileToMatchPlan,
  ytDlpDownload, ytDlpMetadata, IngestError,
  type ProvenancedAsset, type RightsAssertion,
} from "../../../packages/ingest/src/index.ts";

export interface IngestContext {
  getProject?: (id: string) => Project | undefined;
  putProject?: (p: Project) => Promise<void> | void;
  downloadDir?: string;
}

function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  sendJson(req, res, status, body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return readJsonObject(req, MAX_BODY_BYTES, (code, message) => new IngestError(code, message));
}

function rightsOf(body: Record<string, unknown>): RightsAssertion {
  const r = (body.rights ?? {}) as Record<string, unknown>;
  return {
    rightsBasis: r.rightsBasis as RightsAssertion["rightsBasis"],
    licenceNote: typeof r.licenceNote === "string" ? r.licenceNote : undefined,
    rightsConfirmed: r.rightsConfirmed === true,
  };
}

export async function handleIngestRoute(
  req: IncomingMessage, res: ServerResponse, ctx: IngestContext = {},
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname.replace(/\/$/, "") || "/";
  if (!path.startsWith("/ingest")) return false;
  const method = req.method ?? "GET";
  const downloadDir = resolve(ctx.downloadDir ?? process.env.TENX_DOWNLOAD_DIR ?? join(tmpdir(), "10xeditor-downloads"));
  try {
    if (method === "GET" && path === "/ingest/status") {
      send(req, res, 200, { ytDlp: await detectYtDlp() });
      return true;
    }
    if (method !== "POST") { send(req, res, 404, { error: { code: "not_found", message: `no endpoint ${method} ${path}` } }); return true; }
    const body = await readJson(req);
    const destDir = typeof body.destDir === "string" ? resolve(body.destDir) : downloadDir;

    if (path === "/ingest/link") {
      send(req, res, 200, { reference: linkReference(String(body.url ?? ""), rightsOf(body)) });
      return true;
    }
    if (path === "/ingest/metadata") {
      send(req, res, 200, { metadata: await ytDlpMetadata(String(body.url ?? "")) });
      return true;
    }
    if (path === "/ingest/url") {
      const rights = rightsOf(body);
      const sourceUrl = String(body.url ?? "");
      // Rights gate first, then URL validation: a malformed URL must be a
      // coded 400, not a bare TypeError from `new URL` surfacing as 500.
      const { assertRightsAssertion, validatePublicHttpsUrl } =
        await import("../../../packages/ingest/src/index.ts");
      assertRightsAssertion(rights);
      const parsed = validatePublicHttpsUrl(sourceUrl);
      const kind = classifyLinkReference(sourceUrl);
      const ext = extname(parsed.pathname) || ".bin";
      const dest = join(destDir, `ingest-${Date.now().toString(36)}${ext}`);
      const dl = await downloadUrl(sourceUrl, dest, { verify: async (part) => { await probe(part); } });
      const p = await probe(dl.path);
      const asset: ProvenancedAsset = {
        id: `asset_${Date.now().toString(36)}`,
        kind: kind === "audio" ? "audio" : kind === "image" ? "image" : kind === "lut" ? "lut" : "video",
        name: basename(dl.path), uri: dl.path,
        durationMs: p.durationMs || undefined, width: p.width, height: p.height, hash: dl.sha256,
        provenance: {
          sourceUrl, finalUrl: dl.finalUrl, fetchedAt: new Date().toISOString(), fetcher: "direct-https",
          rightsBasis: rights.rightsBasis, licenceNote: rights.licenceNote, rightsConfirmed: true,
          sha256: dl.sha256, sizeBytes: dl.sizeBytes,
        },
      };
      await maybeAddAsset(ctx, body, asset);
      send(req, res, 201, { asset, probe: p });
      return true;
    }
    if (path === "/ingest/youtube") {
      const result = await ytDlpDownload(String(body.url ?? ""), destDir, {
        mode: (body.mode as "video" | "audio" | "reference") ?? "video",
        maxHeight: typeof body.maxHeight === "number" ? body.maxHeight : undefined,
        audioFormat: body.audioFormat as "mp3" | "m4a" | "wav" | undefined,
        subtitles: body.subtitles === true,
        thumbnail: body.thumbnail === true,
        playlistCap: typeof body.playlistCap === "number" ? body.playlistCap : 0,
        rights: rightsOf(body),
      });
      send(req, res, 201, result);
      return true;
    }
    if (path === "/ingest/reference") {
      const profile = await analyseReference(String(body.path ?? ""), {
        subtitlesPath: typeof body.subtitlesPath === "string" ? body.subtitlesPath : undefined,
      });
      send(req, res, 200, { profile, plan: profileToMatchPlan(profile, { hasMusic: body.hasMusic === true }) });
      return true;
    }
    if (path === "/ingest/grade-reference") {
      const intensity = typeof body.intensity === "number" ? body.intensity : 0.6;
      const sourcePath = typeof body.sourcePath === "string" ? body.sourcePath : undefined;
      const result = typeof body.url === "string" && body.url
        ? await gradeFromReferenceUrl(body.url, destDir, rightsOf(body), { sourcePath, intensity })
        : await gradeFromReferenceFile(String(body.path ?? ""), { sourcePath, intensity });
      send(req, res, 200, {
        grade: result.grade, ops: result.ops, intensity: result.intensity,
        confidence: result.confidence, warnings: result.warnings,
        palette: result.profile.palette, preview: result.preview,
        cubeText: result.cubeText, provenance: result.provenance,
      });
      return true;
    }
    if (path === "/ingest/extract-audio") {
      const result = await extractAudio(
        String(body.path ?? ""), String(body.outputPath ?? ""),
        (body.format as "mp3" | "m4a" | "wav") ?? "wav",
      );
      send(req, res, 201, result);
      return true;
    }
    send(req, res, 404, { error: { code: "not_found", message: `no endpoint ${method} ${path}` } });
    return true;
  } catch (e) {
    if (e instanceof IngestError) {
      const status = e.code === "ytdlp_missing" || e.code === "ffmpeg_missing" ? 501
        : e.code === "body_too_large" ? 413
        : e.code === "file_not_found" || e.code === "asset_not_found" ? 404
        : 400;
      send(req, res, status, { error: { code: e.code, message: e.message } });
      return true;
    }
    // Engine errors carry stable codes too (e.g. file_not_found from probe
    // inside reference/extract-audio): map the client-error ones instead
    // of masking them as 500s.
    const code = (e as { code?: unknown })?.code;
    if (typeof code === "string" && e instanceof Error) {
      const status = code === "file_not_found" || code === "asset_not_found" ? 404
        : code === "ffmpeg_missing" ? 503
        : code.startsWith("invalid_") || code === "path_not_allowed" ? 400
        : undefined;
      if (status !== undefined) {
        send(req, res, status, { error: { code, message: e.message } });
        return true;
      }
    }
    console.error("ingest error:", e);
    send(req, res, 500, { error: { code: "internal_error", message: "unexpected ingest error" } });
    return true;
  }
}

async function maybeAddAsset(ctx: IngestContext, body: Record<string, unknown>, asset: ProvenancedAsset): Promise<void> {
  if (typeof body.projectId !== "string" || !ctx.getProject || !ctx.putProject) return;
  const project = ctx.getProject(body.projectId);
  if (!project) return;
  const result = applyOps(project, [{ type: "asset.add", asset }], { actor: "ingest" });
  await ctx.putProject(result.project);
}
