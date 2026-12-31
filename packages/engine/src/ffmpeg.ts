/**
 * Low-level FFmpeg/ffprobe wrappers. Every process is spawned with an
 * argument array (never a shell), and every user-supplied path is validated
 * before it reaches argv or a filtergraph.
 */
import { spawn } from "node:child_process";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class EngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

export const FFMPEG = process.env.TENX_FFMPEG ?? "ffmpeg";
export const FFPROBE = process.env.TENX_FFPROBE ?? "ffprobe";

/**
 * Normalise an asset uri / user path to a local filesystem path.
 * Rejects remote URLs (the daemon never fetches implicitly), NUL bytes and
 * empty strings. `file://` URIs are decoded; relative paths are resolved
 * against `baseDir` (default cwd).
 */
export function localPath(uriOrPath: unknown, baseDir?: string): string {
  if (typeof uriOrPath !== "string" || uriOrPath.trim() === "") {
    throw new EngineError("invalid_path", "path must be a non-empty string");
  }
  if (uriOrPath.includes("\0")) throw new EngineError("invalid_path", "path contains NUL byte");
  if (/^https?:\/\//i.test(uriOrPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(uriOrPath) && !/^file:\/\//i.test(uriOrPath)) {
    throw new EngineError("remote_path", `refusing non-local path "${uriOrPath.slice(0, 80)}"`);
  }
  const raw = /^file:\/\//i.test(uriOrPath) ? fileURLToPath(uriOrPath) : uriOrPath;
  return isAbsolute(raw) ? resolve(raw) : resolve(baseDir ?? process.cwd(), raw);
}

export async function assertReadableFile(path: string): Promise<string> {
  const p = localPath(path);
  try {
    const s = await stat(p);
    if (!s.isFile()) throw new EngineError("not_a_file", `"${p}" is not a file`);
    await access(p, constants.R_OK);
  } catch (e) {
    if (e instanceof EngineError) throw e;
    throw new EngineError("file_not_found", `cannot read "${p}"`);
  }
  return p;
}

export async function ensureParentDir(path: string): Promise<string> {
  const p = localPath(path);
  await mkdir(dirname(p), { recursive: true });
  return p;
}

/** Escape a path/value for use inside an ffmpeg filtergraph option. */
export function escapeFilterValue(value: string): string {
  // Filtergraph escaping: \ : ' [ ] , ; and (for drawtext-style) %
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'")
    .replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called for each stdout line (used for `ffmpeg -progress pipe:1`). */
  onStdoutLine?: (line: string) => void;
  maxBufferBytes?: number;
}

export interface RunResult { stdout: string; stderr: string; code: number }

/** Spawn `bin args...` with no shell. Rejects with EngineError on failure/abort. */
export function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) {
      reject(new EngineError("cancelled", `${bin} cancelled before start`));
      return;
    }
    const child = spawn(bin, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const max = opts.maxBufferBytes ?? 32 * 1024 * 1024;
    let stdout = "", stderr = "", lineBuf = "", settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => { child.kill("SIGKILL"); finish(new EngineError("timeout", `${bin} timed out after ${opts.timeoutMs}ms`)); }, opts.timeoutMs)
      : undefined;
    const onAbort = () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    function finish(err?: Error, value?: RunResult) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err); else resolvePromise(value as RunResult);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < max) stdout += chunk;
      if (opts.onStdoutLine) {
        lineBuf += chunk;
        let i: number;
        while ((i = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, i).trim();
          lineBuf = lineBuf.slice(i + 1);
          try {
            opts.onStdoutLine(line);
          } catch (e) {
            // A throwing progress callback must reject run(), not escape
            // the event handler and crash the host process.
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 1500).unref();
            finish(e instanceof Error ? e : new EngineError("callback_failed", String(e)));
            return;
          }
        }
      }
    });
    child.stderr.on("data", (chunk: string) => { if (stderr.length < max) stderr += chunk; });
    child.on("error", (e: NodeJS.ErrnoException) => {
      finish(new EngineError(e.code === "ENOENT" ? "ffmpeg_missing" : "spawn_failed",
        e.code === "ENOENT" ? `${bin} not found on PATH (install ffmpeg or set TENX_FFMPEG/TENX_FFPROBE)` : `${bin} failed to start: ${e.message}`));
    });
    child.on("close", (code) => {
      if (opts.signal?.aborted) { finish(new EngineError("cancelled", `${bin} cancelled`)); return; }
      if (code === 0) finish(undefined, { stdout, stderr, code: 0 });
      else finish(new EngineError("ffmpeg_failed", `${bin} exited ${code}: ${stderr.trim().split("\n").slice(-6).join("\n")}`));
    });
  });
}

let ffmpegChecked: boolean | undefined;
export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegChecked !== undefined) return ffmpegChecked;
  try { await run(FFMPEG, ["-version"], { timeoutMs: 10_000 }); ffmpegChecked = true; }
  catch { ffmpegChecked = false; }
  return ffmpegChecked;
}

export interface ProbeStream {
  index: number; codecType: string; codecName?: string;
  width?: number; height?: number; fps?: number;
  sampleRate?: number; channels?: number; durationMs?: number;
}
export interface ProbeResult {
  path: string; format?: string; durationMs: number; sizeBytes?: number; bitRate?: number;
  streams: ProbeStream[]; hasVideo: boolean; hasAudio: boolean;
  width?: number; height?: number; fps?: number;
}

function parseRate(rate: unknown): number | undefined {
  if (typeof rate !== "string") return undefined;
  const [a, b] = rate.split("/").map(Number);
  if (!a) return undefined;
  return b ? a / b : a;
}

export async function probe(path: string, opts: RunOptions = {}): Promise<ProbeResult> {
  const p = await assertReadableFile(path);
  const { stdout } = await run(FFPROBE, [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", p,
  ], opts);
  let data: { format?: Record<string, string>; streams?: Record<string, unknown>[] };
  try { data = JSON.parse(stdout); } catch { throw new EngineError("probe_failed", `ffprobe returned invalid JSON for "${p}"`); }
  const streams: ProbeStream[] = (data.streams ?? []).map((s) => ({
    index: Number(s.index ?? 0),
    codecType: String(s.codec_type ?? "unknown"),
    codecName: typeof s.codec_name === "string" ? s.codec_name : undefined,
    width: typeof s.width === "number" ? s.width : undefined,
    height: typeof s.height === "number" ? s.height : undefined,
    fps: parseRate(s.avg_frame_rate) ?? parseRate(s.r_frame_rate),
    sampleRate: s.sample_rate ? Number(s.sample_rate) : undefined,
    channels: typeof s.channels === "number" ? s.channels : undefined,
    durationMs: s.duration ? Math.round(Number(s.duration) * 1000) : undefined,
  }));
  const video = streams.find((s) => s.codecType === "video");
  const fmt = data.format ?? {};
  return {
    path: p,
    format: fmt.format_name,
    durationMs: fmt.duration ? Math.round(Number(fmt.duration) * 1000)
      : Math.max(0, ...streams.map((s) => s.durationMs ?? 0)),
    sizeBytes: fmt.size ? Number(fmt.size) : undefined,
    bitRate: fmt.bit_rate ? Number(fmt.bit_rate) : undefined,
    streams,
    hasVideo: Boolean(video),
    hasAudio: streams.some((s) => s.codecType === "audio"),
    width: video?.width, height: video?.height, fps: video?.fps,
  };
}

/**
 * Refuse an output that is the input under another name: identical string,
 * symlink alias, or hardlink (same dev+inode). String equality alone misses
 * `out -> src` symlinks and hardlinked paths, either of which would make
 * ffmpeg destructively overwrite the source.
 */
export async function assertOutputNotInput(src: string, out: string, label: string): Promise<void> {
  const fail = () => { throw new EngineError("output_overwrites_input", `${label} outputPath must differ from the input file (output_overwrites_input)`); };
  if (out === src) fail();
  const [srcStat, outStat] = await Promise.all([
    stat(src).catch(() => null),
    stat(out).catch(() => null),
  ]);
  if (srcStat && outStat && srcStat.dev === outStat.dev && srcStat.ino === outStat.ino) fail();
  if (srcStat) {
    const [srcReal, outReal] = await Promise.all([
      realpath(src).catch(() => src),
      realpath(out).catch(() => null),
    ]);
    if (outReal !== null && outReal === srcReal) fail();
    if (outReal === null) {
      // Output does not exist yet: compare via its real parent directory.
      const parentReal = await realpath(dirname(out)).catch(() => null);
      if (parentReal !== null && resolve(parentReal, basename(out)) === srcReal) fail();
    }
  }
}

export interface ProxyOptions { height?: number; crf?: number; signal?: AbortSignal; onProgress?: (pct: number) => void }

/** Editing proxy: H.264, scaled to `height` (default 540), fast preset. */
export async function makeProxy(input: string, output: string, opts: ProxyOptions = {}): Promise<{ path: string; probe: ProbeResult }> {
  const src = await assertReadableFile(input);
  const out = await ensureParentDir(output);
  await assertOutputNotInput(src, out, "proxy");
  const info = await probe(src, { signal: opts.signal });
  const height = Math.max(72, Math.min(2160, Math.round(opts.height ?? 540)));
  await run(FFMPEG, [
    "-y", "-v", "error", "-progress", "pipe:1", "-i", src,
    "-vf", `scale=-2:min(${height}\\,ih)`, "-c:v", "libx264", "-preset", "veryfast",
    "-crf", String(opts.crf ?? 28), "-pix_fmt", "yuv420p",
    ...(info.hasAudio ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
    "-movflags", "+faststart", out,
  ], { signal: opts.signal, onStdoutLine: progressLine(info.durationMs, opts.onProgress) });
  return { path: out, probe: await probe(out) };
}

export async function thumbnail(
  input: string, output: string,
  opts: { atMs?: number; width?: number; signal?: AbortSignal } = {},
): Promise<{ path: string }> {
  const src = await assertReadableFile(input);
  const out = await ensureParentDir(output);
  await assertOutputNotInput(src, out, "thumbnail");
  const at = Math.max(0, (opts.atMs ?? 1000) / 1000);
  const width = Math.max(16, Math.min(4096, Math.round(opts.width ?? 480)));
  await run(FFMPEG, [
    "-y", "-v", "error", "-ss", String(at), "-i", src,
    "-frames:v", "1", "-vf", `scale=${width}:-2`, "-q:v", "3", out,
  ], { signal: opts.signal });
  return { path: out };
}

/** Pure: reduce interleaved s16le mono PCM to `buckets` peak amplitudes in 0..1. */
export function peaksFromPcm(pcm: Buffer, buckets: number): number[] {
  const n = Math.max(1, Math.floor(buckets));
  const samples = Math.floor(pcm.length / 2);
  const peaks = new Array<number>(n).fill(0);
  if (samples === 0) return peaks;
  for (let i = 0; i < samples; i++) {
    const v = Math.abs(pcm.readInt16LE(i * 2)) / 32768;
    const b = Math.min(n - 1, Math.floor((i / samples) * n));
    if (v > peaks[b]) peaks[b] = v;
  }
  return peaks.map((v) => Math.round(v * 10000) / 10000);
}

/**
 * Streaming peak aggregator: feed s16le PCM chunks (any split, odd bytes
 * carried over) and read `buckets` peak amplitudes. Memory is O(buckets),
 * never O(duration) — long recordings cannot exhaust the daemon.
 * `totalSamples` (from probe) maps sample index -> bucket; samples past
 * the estimate clamp into the last bucket.
 */
export function createPeakAggregator(totalSamples: number, buckets: number): {
  push: (chunk: Buffer) => void; peaks: () => number[];
} {
  const n = Math.max(1, Math.floor(buckets));
  const peaks = new Array<number>(n).fill(0);
  const total = Math.max(1, Math.floor(totalSamples));
  let carry: Buffer | undefined;
  let index = 0;
  return {
    push(chunk: Buffer) {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let off = 0; off < usable; off += 2, index++) {
        const v = Math.abs(buf.readInt16LE(off)) / 32768;
        const b = Math.min(n - 1, Math.floor((index / total) * n));
        if (v > peaks[b]) peaks[b] = v;
      }
      carry = usable < buf.length ? buf.subarray(usable) : undefined;
    },
    peaks: () => peaks.map((v) => Math.round(v * 10000) / 10000),
  };
}

export async function waveformPeaks(
  input: string, opts: { buckets?: number; signal?: AbortSignal } = {},
): Promise<{ peaks: number[]; buckets: number }> {
  if (opts.signal?.aborted) throw new EngineError("cancelled", "waveform cancelled before start");
  const src = await assertReadableFile(input);
  const buckets = Math.max(1, Math.min(10000, Math.floor(opts.buckets ?? 200)));
  // Expected sample count at the decode rate, so peaks can be aggregated
  // while streaming instead of buffering the whole decoded PCM.
  const info = await probe(src, { signal: opts.signal });
  const sampleRate = 8000;
  const aggregator = createPeakAggregator((info.durationMs / 1000) * sampleRate, buckets);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(FFMPEG, ["-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "pipe:1"],
      { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let err = "", settled = false;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (e) reject(e); else resolvePromise();
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      // Same delayed SIGKILL fallback as run(): cancellation must always
      // release the process even if ffmpeg ignores SIGTERM.
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    child.stdout.on("data", (c: Buffer) => aggregator.push(c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { if (err.length < 8192) err += c; });
    child.on("error", (e) => finish(new EngineError("ffmpeg_missing", `ffmpeg failed to start: ${e.message}`)));
    child.on("close", (code) => {
      if (opts.signal?.aborted) finish(new EngineError("cancelled", "waveform cancelled"));
      else if (code === 0) finish();
      else finish(new EngineError("ffmpeg_failed", `ffmpeg waveform exited ${code}: ${err.trim().split("\n").slice(-4).join("\n")}`));
    });
  });
  return { peaks: aggregator.peaks(), buckets };
}

/** Build an `-progress pipe:1` line handler reporting 0..100 percent. */
export function progressLine(totalMs: number, onProgress?: (pct: number) => void): ((line: string) => void) | undefined {
  if (!onProgress) return undefined;
  return (line: string) => {
    const m = line.match(/^out_time_(?:ms|us)=(\d+)$/);
    if (m && totalMs > 0) onProgress(Math.max(0, Math.min(99, (Number(m[1]) / 1000 / totalMs) * 100)));
    else if (line === "progress=end") onProgress(100);
  };
}
