/**
 * Decode angle audio to an RMS envelope with ffmpeg (streaming, so a
 * two-hour podcast never sits in memory as PCM), then sync angles by
 * cross-correlation. The maths is in multicam.ts (pure); this file is
 * only the Node/ffmpeg edge.
 */
import { spawn } from "node:child_process";
import { EngineError, FFMPEG, assertReadableFile } from "./ffmpeg.ts";
import {
  syncAngles,
  type Envelope, type MulticamProject, type SyncResult,
} from "./multicam.ts";

export async function extractEnvelope(
  path: string,
  opts: { hopMs?: number; sampleRate?: number; signal?: AbortSignal } = {},
): Promise<Envelope> {
  if (opts.signal?.aborted) throw new EngineError("cancelled", "envelope extraction cancelled before start");
  const src = await assertReadableFile(path);
  const hopMs = Math.max(5, opts.hopMs ?? 10);
  const sampleRate = opts.sampleRate ?? 8000;
  const hopSamples = Math.max(1, Math.round(sampleRate * hopMs / 1000));
  const samples: number[] = [];
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(FFMPEG, [
      "-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", String(sampleRate),
      "-f", "s16le", "pipe:1",
    ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let err = "", settled = false;
    let carry: Buffer | undefined;
    let sumSq = 0, inHop = 0;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (e) reject(e); else resolvePromise();
    };
    const onAbort = () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    child.stdout.on("data", (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let off = 0; off < usable; off += 2) {
        const v = buf.readInt16LE(off) / 32768;
        sumSq += v * v;
        if (++inHop === hopSamples) {
          samples.push(Math.sqrt(sumSq / hopSamples));
          sumSq = 0; inHop = 0;
        }
      }
      carry = usable < buf.length ? buf.subarray(usable) : undefined;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { if (err.length < 8192) err += c; });
    child.on("error", (e) => finish(new EngineError("ffmpeg_missing", `ffmpeg failed to start: ${e.message}`)));
    child.on("close", (code) => {
      if (inHop > 0) samples.push(Math.sqrt(sumSq / inHop));
      if (opts.signal?.aborted) finish(new EngineError("cancelled", "envelope extraction cancelled"));
      else if (code === 0) finish();
      else finish(new EngineError("ffmpeg_failed", `ffmpeg envelope exited ${code}: ${err.trim().split("\n").slice(-4).join("\n")}`));
    });
  });
  return { samples, hopMs };
}

/** Extract every angle's envelope and sync against the reference. */
export async function syncAngleFiles(
  project: MulticamProject,
  pathsByAngleId: Record<string, string>,
  opts: { hopMs?: number; maxLagMs?: number; signal?: AbortSignal } = {},
): Promise<{
  project: MulticamProject;
  results: (SyncResult & { angleId: string })[];
  envelopes: Record<string, Envelope>;
  warnings: string[];
}> {
  const envelopes: Record<string, Envelope> = {};
  const warnings: string[] = [];
  for (const angle of project.angles) {
    const path = pathsByAngleId[angle.id];
    if (!path) { warnings.push(`no file supplied for angle "${angle.label}"`); continue; }
    envelopes[angle.id] = await extractEnvelope(path, opts);
    if (envelopes[angle.id].samples.length === 0) {
      warnings.push(`angle "${angle.label}" decoded to no audio (silent or missing track?)`);
    }
  }
  const synced = syncAngles(project, envelopes, opts);
  return { ...synced, envelopes, warnings: [...warnings, ...synced.warnings] };
}
