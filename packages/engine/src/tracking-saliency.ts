/**
 * Saliency / "face-ish" detector fallback, built on the existing
 * reframe code (saliencyCentroid). This is NOT face detection: it
 * finds where the detail is (edges/texture), trims that to a blob
 * bounding box, and reports honestly capped confidence. A talking
 * head against a plain wall reads well; a busy street does not, and
 * the confidence + seed gate in tracking.ts are what keep that from
 * dragging the crop around. Swap in a real local face/object model
 * behind FrameDetector when one ships.
 */
import { spawn } from "node:child_process";
import { EngineError, FFMPEG, assertReadableFile } from "./ffmpeg.ts";
import { saliencyCentroid } from "./reframe.ts";
import {
  DetectorTracker, clampBox,
  type DetectorObservation, type FrameDetector, type NormBox, type TrackRequest,
} from "./tracking.ts";

/**
 * Pure: bounding box of the high-gradient blob in a grayscale frame.
 * Gradient magnitudes above the 70th percentile (of non-zero values)
 * vote; the box is the 5–95 percentile extent of the votes, so a few
 * stray edges (subtitles, a window frame) don't stretch it.
 * Returns undefined for flat frames.
 */
export function saliencyBox(
  frame: Uint8Array, width: number, height: number,
): { box: NormBox; confidence: number } | undefined {
  if (width < 3 || height < 3 || frame.length < width * height) return undefined;
  const mags: number[] = [];
  const pts: { x: number; y: number; w: number }[] = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const w = Math.abs(frame[i + 1] - frame[i - 1]) + Math.abs(frame[i + width] - frame[i - width]);
      if (w > 0) { mags.push(w); pts.push({ x, y, w }); }
    }
  }
  if (pts.length < 8) return undefined;
  mags.sort((a, b) => a - b);
  const threshold = mags[Math.floor(mags.length * 0.7)];
  const hot = pts.filter((p) => p.w >= threshold);
  if (hot.length < 4) return undefined;
  const extent = (vals: number[], max: number) => {
    const sorted = [...vals].sort((a, b) => a - b);
    const lo = sorted[Math.floor(sorted.length * 0.05)];
    const hi = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95))];
    return { lo: lo / (max - 1), hi: hi / (max - 1) };
  };
  const ex = extent(hot.map((p) => p.x), width);
  const ey = extent(hot.map((p) => p.y), height);
  const centre = saliencyCentroid(frame, width, height);
  // A blob covering most of the frame is scenery, not a subject.
  const area = Math.max(0.01, ex.hi - ex.lo) * Math.max(0.01, ey.hi - ey.lo);
  const sizePenalty = area > 0.55 ? 0.45 : area > 0.35 ? 0.75 : 1;
  return {
    box: clampBox({
      x: ex.lo, y: ey.lo,
      width: Math.max(0.05, ex.hi - ex.lo),
      height: Math.max(0.05, ey.hi - ey.lo),
    }),
    // Capped: saliency is a hint, never a detection.
    confidence: Math.min(0.6, centre.confidence * sizePenalty),
  };
}

/** Decodes small grayscale frames with ffmpeg, one observation per sample. */
export class SaliencyDetector implements FrameDetector {
  readonly name = "saliency";
  async detect(req: TrackRequest, opts: { signal?: AbortSignal } = {}): Promise<DetectorObservation[]> {
    if (!req.path) throw new EngineError("invalid_path", "saliency detector needs a media path");
    if (opts.signal?.aborted) throw new EngineError("cancelled", "saliency detection cancelled before start");
    const src = await assertReadableFile(req.path);
    const everyMs = Math.max(200, req.sampleEveryMs ?? 500);
    const w = 64, h = 64;
    const raw = await new Promise<Buffer>((resolvePromise, reject) => {
      const child = spawn(FFMPEG, [
        "-v", "error", "-i", src, "-an",
        "-vf", `fps=${1000 / everyMs},scale=${w}:${h},format=gray`,
        "-f", "rawvideo", "pipe:1",
      ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = []; let err = "";
      const onAbort = () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref(); };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c: string) => { err += c; });
      child.on("error", (e) => reject(new EngineError("ffmpeg_missing", `ffmpeg failed to start: ${e.message}`)));
      child.on("close", (code) => {
        opts.signal?.removeEventListener("abort", onAbort);
        if (opts.signal?.aborted) reject(new EngineError("cancelled", "saliency detection cancelled"));
        else if (code === 0) resolvePromise(Buffer.concat(chunks));
        else reject(new EngineError("ffmpeg_failed", `ffmpeg saliency exited ${code}: ${err.trim().split("\n").slice(-4).join("\n")}`));
      });
    });
    const frameSize = w * h;
    const out: DetectorObservation[] = [];
    for (let off = 0, i = 0; off + frameSize <= raw.length; off += frameSize, i++) {
      const frame = raw.subarray(off, off + frameSize);
      const blob = saliencyBox(frame, w, h);
      const atMs = Math.round(i * everyMs);
      if (blob) {
        out.push({ atMs, box: blob.box, confidence: blob.confidence, label: "saliency-blob" });
      } else {
        const c = saliencyCentroid(frame, w, h);
        out.push({ atMs, point: { x: c.x, y: c.y }, confidence: Math.min(0.3, c.confidence), label: "saliency-centroid" });
      }
    }
    return out;
  }
}

/** Ready-made fallback tracker: saliency observations gated by seeds. */
export function saliencyTracker(opts: { gate?: number } = {}): DetectorTracker {
  return new DetectorTracker(new SaliencyDetector(), opts);
}
