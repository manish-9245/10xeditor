/**
 * Daemon asset store: real media in, real media out.
 *
 * Uploads arrive as a raw request body (no multipart parser, no base64
 * bloat) and are streamed to disk while hashing — the store is
 * content-addressed by sha256, so re-importing the same file dedupes to
 * the same asset id instead of piling up copies. Type is validated three
 * ways (extension allowlist, declared content-type family, magic bytes)
 * so a renamed executable or a lying client cannot park arbitrary files
 * in the media library. Size is capped while streaming, not after.
 *
 * Serving supports HTTP Range (single range) so the studio <video>
 * element can seek without downloading the whole file, plus ETag/304.
 * Metadata (probe results included) lives in a sidecar JSON next to each
 * blob; the blob name is the hash, never user-controlled text.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isLocalOrigin, sendJson } from "./http.ts";

export type AssetKind = "video" | "audio" | "image";

export interface AssetMetadata {
  id: string;
  name: string;
  kind: AssetKind;
  mime: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  /** Absolute local path of the blob (render input). Localhost-only API. */
  uri: string;
  /** Range-capable content URL path on this daemon. */
  url: string;
  durationMs?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  /** ffprobe format name, when probing succeeded. */
  format?: string;
  /** Why probing did not produce metadata (asset is still stored). */
  probeError?: string;
}

export class AssetError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AssetError";
    this.code = code;
    this.status = status;
  }
}

interface ExtSpec { kind: AssetKind; mime: string; mimes: string[] }

const EXT_SPECS: Record<string, ExtSpec> = {
  mp4: { kind: "video", mime: "video/mp4", mimes: ["video/mp4", "application/mp4"] },
  m4v: { kind: "video", mime: "video/mp4", mimes: ["video/mp4", "video/x-m4v"] },
  mov: { kind: "video", mime: "video/quicktime", mimes: ["video/quicktime"] },
  webm: { kind: "video", mime: "video/webm", mimes: ["video/webm"] },
  mkv: { kind: "video", mime: "video/x-matroska", mimes: ["video/x-matroska", "video/matroska"] },
  mp3: { kind: "audio", mime: "audio/mpeg", mimes: ["audio/mpeg", "audio/mp3"] },
  wav: { kind: "audio", mime: "audio/wav", mimes: ["audio/wav", "audio/x-wav", "audio/wave"] },
  m4a: { kind: "audio", mime: "audio/mp4", mimes: ["audio/mp4", "audio/x-m4a", "audio/m4a"] },
  aac: { kind: "audio", mime: "audio/aac", mimes: ["audio/aac", "audio/x-aac"] },
  flac: { kind: "audio", mime: "audio/flac", mimes: ["audio/flac", "audio/x-flac"] },
  ogg: { kind: "audio", mime: "audio/ogg", mimes: ["audio/ogg", "application/ogg"] },
  png: { kind: "image", mime: "image/png", mimes: ["image/png"] },
  jpg: { kind: "image", mime: "image/jpeg", mimes: ["image/jpeg"] },
  jpeg: { kind: "image", mime: "image/jpeg", mimes: ["image/jpeg"] },
  gif: { kind: "image", mime: "image/gif", mimes: ["image/gif"] },
  webp: { kind: "image", mime: "image/webp", mimes: ["image/webp"] },
  bmp: { kind: "image", mime: "image/bmp", mimes: ["image/bmp", "image/x-ms-bmp"] },
};

export const SUPPORTED_ASSET_EXTS = Object.keys(EXT_SPECS);

/** Sniff the container family from magic bytes; null = unrecognised. */
export function sniffKind(head: Buffer): { family: string; kind: AssetKind } | null {
  const ascii = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  if (head.length >= 12 && ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (/^(M4A |M4B |mp41|mp42|isom|iso2|avc1|dash|qt  |M4V )/.test(brand)) {
      return { family: "mp4", kind: brand.startsWith("M4A") || brand.startsWith("M4B") ? "audio" : "video" };
    }
    return { family: "mp4", kind: "video" };
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return { family: "ebml", kind: "video" }; // webm / mkv share EBML
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { family: "wav", kind: "audio" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { family: "webp", kind: "image" };
  if (ascii(0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
    return { family: "mp3", kind: "audio" }; // ID3 tag or MPEG/ADTS frame sync
  }
  if (ascii(0, 4) === "fLaC") return { family: "flac", kind: "audio" };
  if (ascii(0, 4) === "OggS") return { family: "ogg", kind: "audio" };
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { family: "png", kind: "image" };
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { family: "jpeg", kind: "image" };
  }
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { family: "gif", kind: "image" };
  if (ascii(0, 2) === "BM") return { family: "bmp", kind: "image" };
  return null;
}

const EXT_FAMILY: Record<string, string[]> = {
  mp4: ["mp4"], m4v: ["mp4"], mov: ["mp4"], m4a: ["mp4"],
  webm: ["ebml"], mkv: ["ebml"],
  mp3: ["mp3"], aac: ["mp3"], wav: ["wav"], flac: ["flac"], ogg: ["ogg"],
  png: ["png"], jpg: ["jpeg"], jpeg: ["jpeg"], gif: ["gif"], webp: ["webp"], bmp: ["bmp"],
};

export interface ProbeLike {
  durationMs?: number; width?: number; height?: number; fps?: number;
  hasVideo?: boolean; hasAudio?: boolean; format?: string;
}

export interface AssetStoreOptions {
  dir?: string;
  maxBytes?: number;
  /** Injectable for tests; defaults to ffprobe via the engine. */
  probeFn?: (path: string) => Promise<ProbeLike>;
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

export function defaultAssetsDir(): string {
  return process.env.TENX_ASSETS_DIR ?? join(homedir() || tmpdir(), ".10xeditor", "assets");
}

export class AssetStore {
  readonly dir: string;
  readonly maxBytes: number;
  #probeFn?: (path: string) => Promise<ProbeLike>;
  #cache = new Map<string, AssetMetadata>();
  #loaded = false;

  constructor(opts: AssetStoreOptions = {}) {
    this.dir = opts.dir ?? defaultAssetsDir();
    const envCap = Number(process.env.TENX_MAX_ASSET_BYTES);
    this.maxBytes = opts.maxBytes ?? (Number.isFinite(envCap) && envCap > 0 ? envCap : DEFAULT_MAX_BYTES);
    this.#probeFn = opts.probeFn;
  }

  async #ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return; // no store yet — first upload creates it
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(await readFile(join(this.dir, name), "utf8")) as AssetMetadata;
        if (meta && typeof meta.id === "string" && typeof meta.sha256 === "string") {
          meta.uri = join(this.dir, `${meta.sha256}.${meta.ext}`);
          meta.url = `/assets/${meta.id}/content`;
          this.#cache.set(meta.id, meta);
        }
      } catch {
        // A corrupt sidecar must not brick the library; skip that asset.
      }
    }
  }

  async list(): Promise<AssetMetadata[]> {
    await this.#load();
    return [...this.#cache.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<AssetMetadata | undefined> {
    await this.#load();
    return this.#cache.get(id);
  }

  /** Local blob path for an asset id (render/transcribe resolution). */
  async pathFor(id: string): Promise<string | undefined> {
    const meta = await this.get(id);
    if (!meta) return undefined;
    try {
      await stat(meta.uri);
      return meta.uri;
    } catch {
      return undefined;
    }
  }

  async #probe(path: string): Promise<{ probe?: ProbeLike; probeError?: string }> {
    try {
      const probeFn = this.#probeFn ?? (async (p: string) => {
        const engine = await import("../../../packages/engine/src/index.ts");
        return engine.probe(p);
      });
      return { probe: await probeFn(path) };
    } catch (e) {
      // ffprobe missing / unparseable media: the asset is still stored and
      // servable; metadata just says probing did not happen, honestly.
      return { probeError: e instanceof Error ? e.message.slice(0, 300) : String(e) };
    }
  }

  /** Re-probe an existing asset and refresh its sidecar. */
  async reprobe(id: string): Promise<AssetMetadata | undefined> {
    const meta = await this.get(id);
    if (!meta) return undefined;
    const { probe, probeError } = await this.#probe(meta.uri);
    const next: AssetMetadata = {
      ...meta,
      durationMs: probe?.durationMs, width: probe?.width, height: probe?.height,
      fps: probe?.fps, hasVideo: probe?.hasVideo, hasAudio: probe?.hasAudio,
      format: probe?.format, probeError,
    };
    await this.#writeSidecar(next);
    this.#cache.set(id, next);
    return next;
  }

  async #writeSidecar(meta: AssetMetadata): Promise<void> {
    await this.#ensureDir();
    const tmp = join(this.dir, `.${meta.sha256}.${process.pid}.tmp.json`);
    await writeFile(tmp, JSON.stringify(meta, null, 2), "utf8");
    await rename(tmp, join(this.dir, `${meta.sha256}.json`));
  }

  /**
   * Stream an upload body into the store. `name` is display-only (the
   * blob path is hash-derived); `contentType` is the declared type.
   * Returns the metadata plus whether identical bytes already existed.
   */
  async ingest(
    body: AsyncIterable<Buffer>,
    opts: { name: string; contentType?: string },
  ): Promise<{ asset: AssetMetadata; deduped: boolean }> {
    const name = (opts.name || "upload").split(/[\\/]/).pop()?.slice(0, 200) || "upload";
    const ext = extname(name).slice(1).toLowerCase();
    const spec = EXT_SPECS[ext];
    if (!spec) {
      throw new AssetError(
        "unsupported_media_type",
        `".${ext || "(none)"}" is not a supported media type; supported: ${SUPPORTED_ASSET_EXTS.join(", ")}`,
        415,
      );
    }
    const declared = opts.contentType?.split(";")[0].trim().toLowerCase();
    if (declared && declared !== "application/octet-stream" && !spec.mimes.includes(declared)) {
      throw new AssetError(
        "unsupported_media_type",
        `declared content-type "${declared}" does not match ".${ext}" (${spec.mimes.join(" / ")})`,
        415,
      );
    }

    await this.#ensureDir();
    await this.#load();
    const tmpPath = join(this.dir, `.upload-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`);
    const hash = createHash("sha256");
    let size = 0;
    let head = Buffer.alloc(0);
    const out = createWriteStream(tmpPath);
    try {
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > this.maxBytes) {
          throw new AssetError(
            "asset_too_large",
            `upload exceeds the ${this.maxBytes}-byte asset cap (TENX_MAX_ASSET_BYTES)`,
            413,
          );
        }
        hash.update(buf);
        if (head.length < 16) head = Buffer.concat([head, buf]).subarray(0, 16);
        if (!out.write(buf)) await new Promise<void>((r) => out.once("drain", r));
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.once("error", reject);
      });
    } catch (e) {
      out.destroy();
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw e;
    }

    if (size === 0) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw new AssetError("empty_upload", "upload body was empty", 400);
    }
    const sniffed = sniffKind(head);
    if (!sniffed || !EXT_FAMILY[ext].includes(sniffed.family)) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw new AssetError(
        "unsupported_media_type",
        `file bytes do not look like ".${ext}" media (sniffed: ${sniffed?.family ?? "unknown"}); refusing to store it`,
        415,
      );
    }
    // Kind follows the bytes within a family (e.g. M4A brand in .mp4 is audio).
    const kind = sniffed.family === "mp4" ? sniffed.kind : spec.kind;

    const sha256 = hash.digest("hex");
    const id = `asset_${sha256.slice(0, 24)}`;
    const existing = this.#cache.get(id);
    if (existing) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      return { asset: existing, deduped: true };
    }
    const blobPath = join(this.dir, `${sha256}.${ext}`);
    try {
      await rename(tmpPath, blobPath);
    } catch {
      // Cross-device or racing identical upload: if the blob now exists, dedupe.
      const raced = await stat(blobPath).catch(() => null);
      await rm(tmpPath, { force: true }).catch(() => undefined);
      if (!raced) throw new AssetError("asset_store_failed", "could not store uploaded asset", 500);
    }
    const { probe, probeError } = await this.#probe(blobPath);
    const meta: AssetMetadata = {
      id, name, kind, mime: spec.mime, ext, sizeBytes: size, sha256,
      createdAt: new Date().toISOString(),
      uri: blobPath,
      url: `/assets/${id}/content`,
      durationMs: probe?.durationMs, width: probe?.width, height: probe?.height,
      fps: probe?.fps, hasVideo: probe?.hasVideo, hasAudio: probe?.hasAudio,
      format: probe?.format, probeError,
    };
    await this.#writeSidecar(meta);
    this.#cache.set(id, meta);
    return { asset: meta, deduped: false };
  }
}

/** Parse a single HTTP Range header. Returns null = ignore (serve full),
 *  "invalid" = 416, or {start,end} inclusive. */
export function parseRange(
  header: string | undefined, size: number,
): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  return { start, end };
}

export interface AssetRouteContext {
  store: AssetStore;
  /** Attach an uploaded asset to a project (asset.add). Returns false if no such project. */
  attachToProject?: (projectId: string, asset: AssetMetadata) => Promise<boolean>;
}

/**
 * Asset HTTP routes:
 *   POST /assets?name=clip.mp4[&projectId=...]   raw body -> 201 {asset, deduped}
 *        (name may also come from the x-file-name header, URL-encoded)
 *   GET  /assets                                  -> {assets}
 *   GET  /assets/:id                              -> {asset}
 *   GET|HEAD /assets/:id/content                  -> bytes, Range-aware
 *   POST /assets/:id/probe                        -> {asset} (re-probed)
 */
export async function handleAssetRoute(
  req: IncomingMessage, res: ServerResponse, ctx: AssetRouteContext,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = req.method ?? "GET";
  const idMatch = path.match(/^\/assets\/([^/]+)$/);
  const contentMatch = path.match(/^\/assets\/([^/]+)\/content$/);
  const probeMatch = path.match(/^\/assets\/([^/]+)\/probe$/);
  const isAssetRoute =
    (method === "POST" && path === "/assets") ||
    (method === "GET" && path === "/assets") ||
    (method === "GET" && Boolean(idMatch)) ||
    ((method === "GET" || method === "HEAD") && Boolean(contentMatch)) ||
    (method === "POST" && Boolean(probeMatch));
  if (!isAssetRoute) return false;

  const fail = (status: number, code: string, message: string) =>
    sendJson(req, res, status, { error: { code, message } });

  try {
    if (method === "POST" && path === "/assets") {
      const headerName = req.headers["x-file-name"];
      let name = url.searchParams.get("name") ?? "";
      if (!name && typeof headerName === "string") {
        try { name = decodeURIComponent(headerName); } catch { name = headerName; }
      }
      if (!name) {
        fail(400, "missing_name", "asset upload needs a file name: ?name=clip.mp4 or an x-file-name header");
        return true;
      }
      const declaredLength = Number(req.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > ctx.store.maxBytes) {
        fail(413, "asset_too_large", `upload exceeds the ${ctx.store.maxBytes}-byte asset cap (TENX_MAX_ASSET_BYTES)`);
        req.resume();
        return true;
      }
      const { asset, deduped } = await ctx.store.ingest(req, {
        name,
        contentType: req.headers["content-type"],
      });
      let attachedToProject: string | undefined;
      const projectId = url.searchParams.get("projectId");
      if (projectId && ctx.attachToProject) {
        if (await ctx.attachToProject(projectId, asset)) attachedToProject = projectId;
        else {
          fail(404, "project_not_found", `asset stored as ${asset.id}, but no project "${projectId}" to attach it to`);
          return true;
        }
      }
      sendJson(req, res, deduped ? 200 : 201, { asset, deduped, attachedToProject });
      return true;
    }

    if (method === "GET" && path === "/assets") {
      sendJson(req, res, 200, { assets: await ctx.store.list() });
      return true;
    }

    if (method === "POST" && probeMatch) {
      const asset = await ctx.store.reprobe(decodeURIComponent(probeMatch[1]));
      if (!asset) { fail(404, "asset_not_found", `no asset "${probeMatch[1]}"`); return true; }
      sendJson(req, res, 200, { asset });
      return true;
    }

    if (method === "GET" && idMatch) {
      const asset = await ctx.store.get(decodeURIComponent(idMatch[1]));
      if (!asset) { fail(404, "asset_not_found", `no asset "${idMatch[1]}"`); return true; }
      sendJson(req, res, 200, { asset });
      return true;
    }

    if (contentMatch) {
      const asset = await ctx.store.get(decodeURIComponent(contentMatch[1]));
      if (!asset) { fail(404, "asset_not_found", `no asset "${contentMatch[1]}"`); return true; }
      const st = await stat(asset.uri).catch(() => null);
      if (!st) { fail(404, "asset_not_found", `asset "${asset.id}" metadata exists but its file is missing`); return true; }
      const size = st.size;
      const etag = `"${asset.sha256}"`;
      const headers: Record<string, string> = {
        "content-type": asset.mime,
        "accept-ranges": "bytes",
        etag,
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        "content-disposition": `inline; filename="${asset.name.replace(/["\\\r\n]/g, "_")}"`,
      };
      const origin = req.headers.origin;
      if (isLocalOrigin(origin)) {
        headers["access-control-allow-origin"] = origin;
        headers["access-control-expose-headers"] = "content-range, accept-ranges, content-length, etag";
        headers.vary = "Origin";
      }
      const range = parseRange(req.headers.range, size);
      if (range === "invalid") {
        res.writeHead(416, { ...headers, "content-range": `bytes */${size}`, "content-length": "0" });
        res.end();
        return true;
      }
      if (!range && req.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        res.end();
        return true;
      }
      if (range) {
        headers["content-range"] = `bytes ${range.start}-${range.end}/${size}`;
        headers["content-length"] = String(range.end - range.start + 1);
        res.writeHead(206, headers);
        if (method === "HEAD") { res.end(); return true; }
        createReadStream(asset.uri, { start: range.start, end: range.end }).pipe(res);
        return true;
      }
      headers["content-length"] = String(size);
      res.writeHead(200, headers);
      if (method === "HEAD") { res.end(); return true; }
      createReadStream(asset.uri).pipe(res);
      return true;
    }
    return false;
  } catch (e) {
    if (e instanceof AssetError) {
      fail(e.status, e.code, e.message);
      return true;
    }
    console.error("asset route error:", e);
    fail(500, "internal_error", "unexpected asset error");
    return true;
  }
}
