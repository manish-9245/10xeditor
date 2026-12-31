/**
 * Grade-from-reference-picture, and link references for any studio.
 * A reference can be a local image/video file OR an https link (image,
 * video, audio, LUT, pack): links go through the same secure ingest
 * validation + rights assertion + provenance as every other download.
 */
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { FFMPEG, hasFfmpeg, probe, run } from "../../engine/src/index.ts";
import { gradeFromReference, type GradeFromReferenceResult } from "../../colour/src/index.ts";
import type { Op } from "../../core-ir/src/index.ts";
import { downloadUrl, validatePublicHttpsUrl } from "./url-security.ts";
import { assertRightsAssertion, IngestError, type Provenance, type RightsAssertion } from "./types.ts";

export type LinkReferenceKind = "video" | "image" | "audio" | "lut" | "pack" | "unknown";

const VIDEO_HOSTS = ["youtube.com", "youtu.be", "vimeo.com", "tiktok.com", "instagram.com"];

export function classifyLinkReference(url: string): LinkReferenceKind {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "unknown"; }
  const ext = extname(parsed.pathname).toLowerCase();
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return "video";
  if ([".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff"].includes(ext)) return "image";
  if ([".mp3", ".m4a", ".wav", ".flac", ".ogg"].includes(ext)) return "audio";
  if (ext === ".cube") return "lut";
  if ([".zip", ".json"].includes(ext)) return "pack";
  // Hostname match, not a substring search over the whole URL: a query
  // string or lookalike host ("youtube.com.evil.example") is not a video.
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return "video";
  return "unknown";
}

export interface LinkReference {
  url: string;
  kind: LinkReferenceKind;
  studio: "video" | "photo" | "colour" | "music" | "packs";
  provenance: Provenance;
}

const STUDIO_FOR: Record<LinkReferenceKind, LinkReference["studio"]> = {
  video: "video", image: "colour", audio: "music", lut: "colour", pack: "packs", unknown: "video",
};

/** Record a link reference (no download yet) with rights + provenance. */
export function linkReference(url: string, rights: RightsAssertion, kind?: LinkReferenceKind): LinkReference {
  assertRightsAssertion(rights);
  const parsed = validatePublicHttpsUrl(url); // record-only links still must be public https
  if (kind !== undefined && !Object.hasOwn(STUDIO_FOR, kind)) {
    throw new IngestError("invalid_option", `unknown link reference kind "${String(kind)}"`);
  }
  const k = kind ?? classifyLinkReference(parsed.toString());
  return {
    url: parsed.toString(), kind: k, studio: STUDIO_FOR[k],
    provenance: {
      sourceUrl: parsed.toString(), fetchedAt: new Date().toISOString(), fetcher: "direct-https",
      rightsBasis: rights.rightsBasis, licenceNote: rights.licenceNote, rightsConfirmed: true,
    },
  };
}

/** Decode an image (or a video frame at `atMs`) to small RGB pixels via ffmpeg. */
export async function pixelsFromMedia(
  path: string, opts: { atMs?: number; width?: number } = {},
): Promise<{ pixels: Uint8ClampedArray; width: number; height: number }> {
  if (!(await hasFfmpeg())) throw new IngestError("ffmpeg_missing", "ffmpeg is required to read reference media");
  // Missing/empty path is a client error with a clean code, not a raw
  // ffmpeg failure (which the daemon would surface as a 500 with stderr).
  if (!path || typeof path !== "string") {
    throw new IngestError("invalid_option", "reference media path is required");
  }
  try {
    await access(resolve(path));
  } catch {
    throw new IngestError("file_not_found", `cannot read reference media "${basename(path)}"`);
  }
  const width = opts.width ?? 128;
  const args = ["-hide_banner", "-v", "error"];
  if (opts.atMs) args.push("-ss", String(opts.atMs / 1000));
  const tmp = `${resolve(path)}.pixels.rgb24`;
  args.push("-i", resolve(path), "-frames:v", "1", "-vf", `scale=${width}:-2`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-y", tmp);
  await run(FFMPEG, args, { timeoutMs: 120_000 });
  const buf = await readFile(tmp);
  await rm(tmp, { force: true }).catch(() => {});
  if (buf.length < 3) throw new IngestError("decode_failed", `could not decode a frame from "${basename(path)}"`);
  const height = Math.floor(buf.length / 3 / width);
  return { pixels: new Uint8ClampedArray(buf.subarray(0, width * height * 3)), width, height };
}

export interface GradeFromReferenceMediaResult extends GradeFromReferenceResult {
  provenance?: Provenance;
  ops: Op[];
}

/** Grade from a local reference image/video file (+ optional source frame). */
export async function gradeFromReferenceFile(
  referencePath: string,
  opts: { sourcePath?: string; intensity?: number; atMs?: number } = {},
): Promise<GradeFromReferenceMediaResult> {
  const ref = await pixelsFromMedia(referencePath, { atMs: opts.atMs });
  const src = opts.sourcePath ? await pixelsFromMedia(opts.sourcePath) : undefined;
  const result = gradeFromReference(ref.pixels, src?.pixels, {
    intensity: opts.intensity ?? 0.6, channels: 3,
  });
  return { ...result, ops: [{ type: "colour.upsertGrade", grade: result.grade }] };
}

/**
 * Grade from a reference LINK: securely download the image/video first
 * (rights assertion required, provenance recorded), then analyse it.
 */
export async function gradeFromReferenceUrl(
  url: string,
  destDir: string,
  rights: RightsAssertion,
  opts: { sourcePath?: string; intensity?: number; maxBytes?: number } = {},
): Promise<GradeFromReferenceMediaResult & { downloadedPath: string }> {
  assertRightsAssertion(rights);
  // Validate before classifying/parsing for the extension: a
  // malformed/private URL is a coded IngestError (400), never a bare
  // TypeError from `new URL`.
  const parsed = validatePublicHttpsUrl(url);
  const kind = classifyLinkReference(parsed.toString());
  if (kind !== "image" && kind !== "video" && kind !== "unknown") {
    throw new IngestError("invalid_option", `grade reference must be an image or video link (got ${kind})`);
  }
  await mkdir(resolve(destDir), { recursive: true });
  // Whitelist the extension that lands in the destination filename.
  const rawExt = extname(parsed.pathname).toLowerCase();
  const ext = [".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff",
    ".mp4", ".mov", ".webm", ".mkv"].includes(rawExt) ? rawExt : ".img";
  const dest = join(resolve(destDir), `reference-grade${ext}`);
  const dl = await downloadUrl(url, dest, {
    maxBytes: opts.maxBytes ?? 200 * 1024 * 1024,
    verify: async (part) => { await probe(part); },
  });
  const result = await gradeFromReferenceFile(dl.path, opts);
  return {
    ...result,
    downloadedPath: dl.path,
    provenance: {
      sourceUrl: url, finalUrl: dl.finalUrl, fetchedAt: new Date().toISOString(),
      fetcher: "direct-https", rightsBasis: rights.rightsBasis,
      licenceNote: rights.licenceNote, rightsConfirmed: true,
      sha256: dl.sha256, sizeBytes: dl.sizeBytes,
    },
  };
}
