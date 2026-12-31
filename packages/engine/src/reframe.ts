/**
 * Reframe / aspect-variant planning.
 *
 * Subject tracking is an interface so a real detector (face/person model
 * via a provider) can slot in later. Two builtin trackers ship:
 * - CentreTracker: always the frame centre (safe default).
 * - SaliencyTracker: decodes small grayscale frames with ffmpeg and takes
 *   the gradient-magnitude-weighted centroid per sampled frame — a cheap,
 *   dependency-free "where is the detail" estimate. It is a fallback, not
 *   face tracking; results are smoothed and clamped toward centre.
 *
 * Variant plans are expressed as core-ir Ops: the IR has no resize/crop op,
 * so the crop is recorded as `reframe.focalX` / `reframe.focalY` /
 * `reframe.aspectW` / `reframe.aspectH` keyframes on each picture clip.
 * renderTimeline() honours all four (per-clip animated focal crop, and
 * aspect/fit derived from the aspect keyframes), so applying the ops —
 * see applyVariantToTimeline() — makes the variant reproducible from the
 * op-log alone, with each clip's own focal point.
 */
import { spawn } from "node:child_process";
import type { Clip, Op, TimelineIR } from "../../core-ir/src/types.ts";
import { EngineError, FFMPEG, assertReadableFile } from "./ffmpeg.ts";
import { ASPECTS, dimensionsForAspect, type Aspect } from "./render.ts";

export interface TrackPoint {
  atMs: number;
  /** Focal point, 0..1 in source-frame coordinates. */
  x: number; y: number;
  confidence: number;
}

export interface SubjectTracker {
  readonly name: string;
  track(path: string, opts?: { sampleEveryMs?: number; signal?: AbortSignal }): Promise<TrackPoint[]>;
}

export class CentreTracker implements SubjectTracker {
  readonly name = "centre";
  async track(): Promise<TrackPoint[]> {
    return [{ atMs: 0, x: 0.5, y: 0.5, confidence: 0.5 }];
  }
}

/**
 * Pure: gradient-magnitude-weighted centroid of a grayscale frame.
 * Returns centre with low confidence for flat frames.
 */
export function saliencyCentroid(frame: Uint8Array, width: number, height: number): { x: number; y: number; confidence: number } {
  if (width < 3 || height < 3 || frame.length < width * height) return { x: 0.5, y: 0.5, confidence: 0 };
  let sum = 0, sx = 0, sy = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = Math.abs(frame[i + 1] - frame[i - 1]);
      const gy = Math.abs(frame[i + width] - frame[i - width]);
      const w = gx + gy;
      if (w > 0) { sum += w; sx += w * x; sy += w * y; }
    }
  }
  if (sum === 0) return { x: 0.5, y: 0.5, confidence: 0 };
  const meanGradient = sum / ((width - 2) * (height - 2));
  return {
    x: sx / sum / (width - 1),
    y: sy / sum / (height - 1),
    confidence: Math.max(0, Math.min(1, meanGradient / 32)),
  };
}

/** Smooth track points (moving average) and pull low-confidence points to centre. */
export function smoothTrack(points: TrackPoint[], window = 3): TrackPoint[] {
  if (points.length === 0) return points;
  const half = Math.floor(window / 2);
  return points.map((p, i) => {
    let sx = 0, sy = 0, n = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(points.length - 1, i + half); j++) {
      sx += points[j].x; sy += points[j].y; n++;
    }
    const pull = 1 - Math.max(0, Math.min(1, p.confidence)) * 0.8; // keep >=20% centre bias at conf 0... inverted below
    const keep = 1 - pull * 0.5;
    return {
      ...p,
      x: 0.5 + ((sx / n) - 0.5) * keep,
      y: 0.5 + ((sy / n) - 0.5) * keep,
    };
  });
}

export class SaliencyTracker implements SubjectTracker {
  readonly name = "saliency";
  async track(path: string, opts: { sampleEveryMs?: number; signal?: AbortSignal } = {}): Promise<TrackPoint[]> {
    // An already-aborted signal never fires the abort listener; check
    // before spawning ffmpeg so cancellation consumes no resources.
    if (opts.signal?.aborted) throw new EngineError("cancelled", "saliency tracking cancelled before start");
    const src = await assertReadableFile(path);
    const everyMs = Math.max(200, opts.sampleEveryMs ?? 1000);
    const fps = 1000 / everyMs;
    const w = 64, h = 64; // square squash: centroid ratios survive, aspect is reapplied by crop maths
    const raw = await new Promise<Buffer>((resolvePromise, reject) => {
      const child = spawn(FFMPEG, [
        "-v", "error", "-i", src, "-an",
        "-vf", `fps=${fps},scale=${w}:${h},format=gray`,
        "-f", "rawvideo", "pipe:1",
      ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = []; let err = "";
      const onAbort = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c: string) => { err += c; });
      child.on("error", (e) => reject(new EngineError("ffmpeg_missing", `ffmpeg failed to start: ${e.message}`)));
      child.on("close", (code) => {
        opts.signal?.removeEventListener("abort", onAbort);
        if (opts.signal?.aborted) reject(new EngineError("cancelled", "saliency tracking cancelled"));
        else if (code === 0) resolvePromise(Buffer.concat(chunks));
        else reject(new EngineError("ffmpeg_failed", `ffmpeg saliency exited ${code}: ${err.trim().split("\n").slice(-4).join("\n")}`));
      });
    });
    const frameSize = w * h;
    const points: TrackPoint[] = [];
    for (let off = 0, i = 0; off + frameSize <= raw.length; off += frameSize, i++) {
      const c = saliencyCentroid(raw.subarray(off, off + frameSize), w, h);
      points.push({ atMs: Math.round(i * everyMs), x: c.x, y: c.y, confidence: c.confidence });
    }
    if (points.length === 0) return [{ atMs: 0, x: 0.5, y: 0.5, confidence: 0 }];
    return smoothTrack(points);
  }
}

/** Focal point at a timeline time: nearest track point (points are sparse). */
export function focalAt(points: TrackPoint[], atMs: number): { x: number; y: number } {
  if (points.length === 0) return { x: 0.5, y: 0.5 };
  let best = points[0];
  for (const p of points) if (Math.abs(p.atMs - atMs) < Math.abs(best.atMs - atMs)) best = p;
  return { x: best.x, y: best.y };
}

export interface CropRect { x: number; y: number; width: number; height: number }

/** Pure: largest rect of `aspect` inside the source, centred on the focal point. */
export function cropRectForAspect(
  sourceWidth: number, sourceHeight: number, aspect: Aspect,
  focal: { x: number; y: number } = { x: 0.5, y: 0.5 },
): CropRect {
  const [aw, ah] = ASPECTS[aspect];
  const target = aw / ah;
  let width = sourceWidth, height = Math.round(sourceWidth / target);
  if (height > sourceHeight) { height = sourceHeight; width = Math.round(sourceHeight * target); }
  const x = Math.round(Math.max(0, Math.min(sourceWidth - width, focal.x * sourceWidth - width / 2)));
  const y = Math.round(Math.max(0, Math.min(sourceHeight - height, focal.y * sourceHeight - height / 2)));
  return { x, y, width, height };
}

export interface VariantPlan {
  aspect: Aspect;
  width: number;
  height: number;
  /** Crop rect in timeline-frame coordinates for the first picture clip. */
  crop: CropRect;
  focal: { x: number; y: number };
  /** Core-ir ops recording this reframe on every picture clip. */
  ops: Op[];
}

/**
 * Generate variant plans (+ ops) for the requested aspects. Track points,
 * when supplied, set each clip's focal keyframe from the subject position
 * at the clip's midpoint; otherwise the centre (or opts.focal) is used.
 */
export function planVariants(
  timeline: TimelineIR,
  aspects: Aspect[],
  opts: { trackPoints?: TrackPoint[]; focal?: { x: number; y: number } } = {},
): VariantPlan[] {
  const pictureTrack = timeline.tracks.find((t) => t.kind === "video" && !t.muted && t.clips.length > 0);
  return aspects.map((aspect) => {
    if (!ASPECTS[aspect]) throw new EngineError("invalid_aspect", `aspect must be one of ${Object.keys(ASPECTS).join(", ")}`);
    const dims = dimensionsForAspect(timeline, aspect);
    const ops: Op[] = [];
    let firstFocal = opts.focal ?? { x: 0.5, y: 0.5 };
    if (pictureTrack) {
      pictureTrack.clips.forEach((clip: Clip, i: number) => {
        const focal = opts.trackPoints?.length
          ? focalAt(opts.trackPoints, clip.startMs + clip.durationMs / 2)
          : (opts.focal ?? { x: 0.5, y: 0.5 });
        if (i === 0) firstFocal = focal;
        const [aw, ah] = ASPECTS[aspect];
        for (const [property, value] of [
          ["reframe.focalX", focal.x], ["reframe.focalY", focal.y],
          ["reframe.aspectW", aw], ["reframe.aspectH", ah],
        ] as [string, number][]) {
          ops.push({
            type: "timeline.addKeyframe", trackId: pictureTrack.id, clipId: clip.id,
            keyframe: { atMs: 0, property, value: Math.round(value * 10000) / 10000 },
          });
        }
      });
    }
    return {
      aspect, width: dims.width, height: dims.height,
      crop: cropRectForAspect(timeline.width, timeline.height, aspect, firstFocal),
      focal: firstFocal, ops,
    };
  });
}

/**
 * Apply a variant plan to a copy of the timeline: per-clip focal/aspect
 * keyframes from `variant.ops` replace any existing reframe keyframes at
 * the same time, and the frame size becomes the variant size. Render the
 * returned timeline (no aspect/focal override needed) and every clip is
 * cropped around ITS focal point — passing only `variant.focal` (the
 * first clip's) to a render discards the other clips' tracking.
 * The input timeline is not mutated.
 */
export function applyVariantToTimeline(timeline: TimelineIR, variant: VariantPlan): TimelineIR {
  const copy = structuredClone(timeline);
  copy.width = variant.width;
  copy.height = variant.height;
  for (const op of variant.ops) {
    if (op.type !== "timeline.addKeyframe") continue;
    const track = copy.tracks.find((t) => t.id === op.trackId);
    const clip = track?.clips.find((c) => c.id === op.clipId);
    if (!clip) continue;
    clip.keyframes = (clip.keyframes ?? []).filter(
      (kf) => !(kf.property === op.keyframe.property && kf.atMs === op.keyframe.atMs));
    clip.keyframes.push({ ...op.keyframe });
  }
  return copy;
}
