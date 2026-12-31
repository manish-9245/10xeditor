/**
 * yt-dlp adapter: download video/audio/subtitles/thumbnail/metadata from
 * YouTube and other sites the user points at. Rules:
 *  - binary is detected, never bundled; absence degrades gracefully with
 *    an install hint (same pattern as whisper.cpp / ffmpeg adapters)
 *  - every invocation is execFile/spawn with an argument ARRAY — user text
 *    (URL, title) is never interpolated into a shell
 *  - URL passes the same public-HTTPS validation as direct downloads
 *  - rights assertion is required before any download; provenance is
 *    recorded from yt-dlp metadata (title, uploader, licence field)
 *  - no DRM circumvention: no cookies-from-browser, no extractor args,
 *    no age-gate bypass flags are ever added
 *  - playlists are capped (default: single video; explicit cap <= 25)
 */
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { validateAndResolve, validatePublicHttpsUrl, type LookupFn } from "./url-security.ts";
import { assertRightsAssertion, IngestError, type Provenance, type RightsAssertion } from "./types.ts";

export const YTDLP = process.env.TENX_YTDLP ?? "yt-dlp";
export const YTDLP_INSTALL_HINT =
  "yt-dlp not found on PATH. Install it (brew install yt-dlp · pipx install yt-dlp · winget install yt-dlp) or set TENX_YTDLP, then retry. Direct https:// file downloads work without it.";

export interface YtDlpStatus { available: boolean; version?: string; hint?: string }

let cached: YtDlpStatus | undefined;

export function runArgv(bin: string, args: string[], timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false;
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new IngestError("timeout", `${bin} timed out`)); }, timeoutMs);
    function finish(err?: Error, value?: { stdout: string; stderr: string }) {
      if (settled) return; settled = true; clearTimeout(timer);
      if (err) reject(err); else resolvePromise(value as { stdout: string; stderr: string });
    }
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { if (stdout.length < 8 * 1024 * 1024) stdout += c; });
    child.stderr.on("data", (c: string) => { if (stderr.length < 1024 * 1024) stderr += c; });
    child.on("error", (e: NodeJS.ErrnoException) => {
      finish(new IngestError(e.code === "ENOENT" ? "ytdlp_missing" : "spawn_failed",
        e.code === "ENOENT" ? YTDLP_INSTALL_HINT : `${bin} failed to start: ${e.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) finish(undefined, { stdout, stderr });
      else finish(new IngestError("ytdlp_failed", `yt-dlp exited ${code}: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`));
    });
  });
}

export async function detectYtDlp(bin: string = YTDLP): Promise<YtDlpStatus> {
  if (bin === YTDLP && cached) return cached;
  let status: YtDlpStatus;
  try {
    const { stdout } = await runArgv(bin, ["--version"], 10_000);
    status = { available: true, version: stdout.trim() };
  } catch {
    status = { available: false, hint: YTDLP_INSTALL_HINT };
  }
  if (bin === YTDLP) cached = status;
  return status;
}

export type YtDlpMode = "video" | "audio" | "reference";
export type AudioFormat = "mp3" | "m4a" | "wav";

export interface YtDlpOptions {
  mode: YtDlpMode;
  /** Video height cap (e.g. 1080). Default 1080; reference defaults 720. */
  maxHeight?: number;
  audioFormat?: AudioFormat;
  subtitles?: boolean;
  thumbnail?: boolean;
  /** 0 = single item only (default). Hard cap 25. */
  playlistCap?: number;
  rights: RightsAssertion;
  /** Injectable DNS lookup for tests; defaults to the system resolver. */
  lookupFn?: LookupFn;
}

const AUDIO_FORMATS = new Set(["mp3", "m4a", "wav"]);

/**
 * Pure argument construction (unit-tested: no shell, URL is one argv entry,
 * output template is fixed inside destDir, no bypass flags).
 */
export function buildYtDlpArgs(url: string, destDir: string, opts: YtDlpOptions): string[] {
  const parsed = validatePublicHttpsUrl(url);
  assertRightsAssertion(opts.rights);
  const cap = Math.max(0, Math.min(25, Math.floor(opts.playlistCap ?? 0)));
  const height = Math.max(144, Math.min(4320, Math.floor(opts.maxHeight ?? (opts.mode === "reference" ? 720 : 1080))));
  const args: string[] = [
    "--no-warnings",
    "--restrict-filenames",
    "--no-overwrites",
    "--write-info-json",
    "-P", resolve(destDir),
    "-o", "%(title).80s-%(id)s.%(ext)s",
  ];
  if (cap === 0) args.push("--no-playlist");
  else args.push("--yes-playlist", "--playlist-end", String(cap));
  if (opts.subtitles) args.push("--write-subs", "--write-auto-subs", "--sub-langs", "en.*,en", "--convert-subs", "srt");
  if (opts.thumbnail) args.push("--write-thumbnail");
  if (opts.mode === "audio") {
    const fmt = opts.audioFormat ?? "mp3";
    if (!AUDIO_FORMATS.has(fmt)) throw new IngestError("invalid_option", `audio format must be mp3|m4a|wav`);
    args.push("-x", "--audio-format", fmt, "--audio-quality", "0", "-f", "bestaudio/best");
  } else {
    args.push("-f", `bv*[height<=${height}]+ba/b[height<=${height}]/b`, "--merge-output-format", "mp4");
  }
  args.push("--", parsed.toString());
  return args;
}

export interface YtDlpMetadata {
  id?: string; title?: string; uploader?: string; durationSec?: number;
  width?: number; height?: number; license?: string; webpageUrl?: string;
  extractor?: string; isPlaylist?: boolean; entryCount?: number;
}

/** Metadata-only probe (`-J`); does not download media. */
export async function ytDlpMetadata(url: string, bin: string = YTDLP, lookupFn?: LookupFn): Promise<YtDlpMetadata> {
  // DNS-checked before yt-dlp is invoked: a public name resolving to a
  // private/metadata address must never reach the extractor, which
  // would happily fetch it (and follow its redirects) itself.
  const parsed = await validateAndResolve(url, lookupFn);
  const { stdout } = await runArgv(bin, ["--no-warnings", "--no-playlist", "-J", "--", parsed.toString()], 60_000);
  let data: Record<string, unknown>;
  try { data = JSON.parse(stdout); } catch {
    throw new IngestError("ytdlp_failed", "yt-dlp returned invalid JSON metadata");
  }
  return {
    id: typeof data.id === "string" ? data.id : undefined,
    title: typeof data.title === "string" ? data.title : undefined,
    uploader: typeof data.uploader === "string" ? data.uploader : (typeof data.channel === "string" ? data.channel : undefined),
    durationSec: typeof data.duration === "number" ? data.duration : undefined,
    width: typeof data.width === "number" ? data.width : undefined,
    height: typeof data.height === "number" ? data.height : undefined,
    license: typeof data.license === "string" ? data.license : undefined,
    webpageUrl: typeof data.webpage_url === "string" ? data.webpage_url : undefined,
    extractor: typeof data.extractor_key === "string" ? data.extractor_key : undefined,
    isPlaylist: data._type === "playlist",
    entryCount: Array.isArray(data.entries) ? data.entries.length : undefined,
  };
}

export interface YtDlpDownloadResult {
  files: string[];
  metadata?: YtDlpMetadata;
  provenance: Provenance;
}

/**
 * Download via yt-dlp into destDir. Rights assertion is mandatory.
 * Provenance licence note prefers the source's own licence metadata
 * (e.g. YouTube "Creative Commons Attribution") over the user's note.
 */
export async function ytDlpDownload(
  url: string, destDir: string, opts: YtDlpOptions, bin: string = YTDLP,
): Promise<YtDlpDownloadResult> {
  assertRightsAssertion(opts.rights);
  const parsed = await validateAndResolve(url, opts.lookupFn);
  const status = await detectYtDlp(bin);
  if (!status.available) throw new IngestError("ytdlp_missing", YTDLP_INSTALL_HINT);
  const dest = resolve(destDir);
  await mkdir(dest, { recursive: true });
  const before = new Set(await readdir(dest).catch(() => [] as string[]));
  await runArgv(bin, buildYtDlpArgs(url, dest, opts), 30 * 60_000);
  const after = await readdir(dest);
  const files = after.filter((f) => !before.has(f)).map((f) => join(dest, f));
  if (!files.length) throw new IngestError("ytdlp_failed", "yt-dlp finished but produced no files");
  let metadata: YtDlpMetadata | undefined;
  const infoFile = files.find((f) => f.endsWith(".info.json"));
  if (infoFile) {
    try {
      const data = JSON.parse(await readFile(infoFile, "utf8")) as Record<string, unknown>;
      metadata = {
        id: typeof data.id === "string" ? data.id : undefined,
        title: typeof data.title === "string" ? data.title : undefined,
        uploader: typeof data.uploader === "string" ? data.uploader : undefined,
        license: typeof data.license === "string" ? data.license : undefined,
        webpageUrl: typeof data.webpage_url === "string" ? data.webpage_url : undefined,
      };
    } catch { /* metadata is best-effort; provenance below still records the URL */ }
  }
  const media = files.find((f) => !f.endsWith(".info.json"));
  const sizeBytes = media ? (await stat(media)).size : undefined;
  return {
    files,
    metadata,
    provenance: {
      sourceUrl: parsed.toString(),
      finalUrl: metadata?.webpageUrl,
      fetchedAt: new Date().toISOString(),
      fetcher: "yt-dlp",
      rightsBasis: opts.rights.rightsBasis,
      licenceNote: metadata?.license ?? opts.rights.licenceNote,
      rightsConfirmed: true,
      title: metadata?.title ?? (media ? basename(media) : undefined),
      uploader: metadata?.uploader,
      sizeBytes,
    },
  };
}
