/**
 * Point/box tracking: interface, seed interpolation, detector association,
 * confidence-aware smoothing, and reframe-from-track keyframes.
 *
 * Pure module (no Node/ffmpeg imports) so the studio can import it
 * directly. The ffmpeg-backed saliency fallback lives in
 * tracking-saliency.ts; a real face/object model (local ONNX/MediaPipe
 * style detector, provider-supplied) slots in behind FrameDetector
 * without changing anything here.
 *
 * Coordinates are normalised 0..1 in source-frame space. A box is
 * top-left + size; a sample's x/y is always the box centre (or the
 * tracked point when no box is known), which is what reframe consumes.
 *
 * Human-craft rules baked in (docs/human-craft.md §7 spirit): the
 * reframed camera has a deadzone (small subject movement = no camera
 * movement), a max pan speed, and zero-phase smoothing, so the crop
 * never jitters or chases every head bob.
 */
import type { Keyframe, Op } from "../../core-ir/src/types.ts";

export interface NormPoint { x: number; y: number }
export interface NormBox { x: number; y: number; width: number; height: number }

/** A user keyframe seed: "the subject is here at this time". */
export interface TrackSeed {
  atMs: number;
  point?: NormPoint;
  box?: NormBox;
  /** 0..1, default 1 (a human placed it). */
  confidence?: number;
}

/** One detector observation for one sampled frame. */
export interface DetectorObservation {
  atMs: number;
  point?: NormPoint;
  box?: NormBox;
  confidence: number;
  label?: string;
}

export type TrackSampleSource = "seed" | "detected" | "interpolated" | "held";

export interface TrackSample {
  atMs: number;
  /** Subject centre, 0..1. */
  x: number; y: number;
  box?: NormBox;
  /** 0..1. Low confidence = hold the camera, don't chase. */
  confidence: number;
  source: TrackSampleSource;
}

export interface TrackResult {
  tracker: string;
  samples: TrackSample[];
  /** Fraction of samples at/above the usable-confidence floor. */
  coverage: number;
  meanConfidence: number;
  /** Spans where confidence stayed below the floor (subject lost). */
  lostSpans: { startMs: number; endMs: number }[];
  warnings: string[];
}

export interface TrackRequest {
  /** Local media path, for detectors that decode frames. */
  path?: string;
  seeds: TrackSeed[];
  durationMs?: number;
  sampleEveryMs?: number;
}

/** Anything that can produce a subject track from seeds. */
export interface PointBoxTracker {
  readonly name: string;
  track(req: TrackRequest, opts?: { signal?: AbortSignal }): Promise<TrackResult>;
}

/** A per-frame detector (face/object model, saliency, …). */
export interface FrameDetector {
  readonly name: string;
  detect(req: TrackRequest, opts?: { signal?: AbortSignal }): Promise<DetectorObservation[]>;
}

export const USABLE_CONFIDENCE = 0.35;

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
const round4 = (v: number) => Math.round(v * 10000) / 10000;

export function boxCentre(box: NormBox): NormPoint {
  return { x: clamp01(box.x + box.width / 2), y: clamp01(box.y + box.height / 2) };
}

export function clampBox(box: NormBox): NormBox {
  const width = Math.max(0.01, Math.min(1, box.width));
  const height = Math.max(0.01, Math.min(1, box.height));
  return {
    x: Math.max(0, Math.min(1 - width, box.x)),
    y: Math.max(0, Math.min(1 - height, box.y)),
    width, height,
  };
}

function seedCentre(seed: TrackSeed): NormPoint {
  if (seed.box) return boxCentre(seed.box);
  if (seed.point) return { x: clamp01(seed.point.x), y: clamp01(seed.point.y) };
  return { x: 0.5, y: 0.5 };
}

function sortedSeeds(seeds: TrackSeed[]): TrackSeed[] {
  return [...seeds]
    .filter((s) => Number.isFinite(s.atMs))
    .sort((a, b) => a.atMs - b.atMs);
}

const smoothstep = (t: number) => t * t * (3 - 2 * t);

/**
 * Pure: interpolate between keyframe seeds at a fixed cadence.
 * Between seeds the centre eases (smoothstep) so the implied camera
 * move accelerates/decelerates like a human pan instead of a robot
 * constant-velocity slide. Outside the seed range the nearest seed is
 * held and confidence decays with distance — a seed 30 s away says
 * little about where the subject is now.
 */
export function interpolateSeeds(
  seeds: TrackSeed[],
  opts: { durationMs?: number; sampleEveryMs?: number; holdDecayMs?: number } = {},
): TrackSample[] {
  const s = sortedSeeds(seeds);
  if (s.length === 0) return [];
  const every = Math.max(40, opts.sampleEveryMs ?? 250);
  const start = 0;
  const end = Math.max(s[s.length - 1].atMs, opts.durationMs ?? s[s.length - 1].atMs);
  const decay = Math.max(500, opts.holdDecayMs ?? 8000);
  const out: TrackSample[] = [];
  for (let t = start; t <= end; t += every) {
    out.push(sampleSeedsAt(s, t, decay));
    if (t === end) break;
    if (t + every > end) { out.push(sampleSeedsAt(s, end, decay)); break; }
  }
  return out;
}

function sampleSeedsAt(s: TrackSeed[], t: number, decayMs: number): TrackSample {
  const first = s[0], last = s[s.length - 1];
  if (t <= first.atMs || t >= last.atMs) {
    const seed = t <= first.atMs ? first : last;
    const dist = Math.abs(t - seed.atMs);
    const c = seedCentre(seed);
    return {
      atMs: t, x: c.x, y: c.y,
      box: seed.box ? clampBox(seed.box) : undefined,
      confidence: round4(clamp01(seed.confidence ?? 1) * Math.exp(-dist / decayMs)),
      source: dist === 0 ? "seed" : "held",
    };
  }
  let i = 0;
  while (i < s.length - 2 && s[i + 1].atMs < t) i++;
  const a = s[i], b = s[i + 1];
  if (t === a.atMs || t === b.atMs) {
    const seed = t === a.atMs ? a : b;
    const c = seedCentre(seed);
    return {
      atMs: t, x: c.x, y: c.y, box: seed.box ? clampBox(seed.box) : undefined,
      confidence: clamp01(seed.confidence ?? 1), source: "seed",
    };
  }
  const raw = (t - a.atMs) / Math.max(1, b.atMs - a.atMs);
  const k = smoothstep(raw);
  const ca = seedCentre(a), cb = seedCentre(b);
  const box = a.box && b.box ? clampBox({
    x: a.box.x + (b.box.x - a.box.x) * k,
    y: a.box.y + (b.box.y - a.box.y) * k,
    width: a.box.width + (b.box.width - a.box.width) * k,
    height: a.box.height + (b.box.height - a.box.height) * k,
  }) : undefined;
  // Confidence dips mid-gap: interpolation is a guess, wider gap = weaker.
  const gapPenalty = Math.exp(-(b.atMs - a.atMs) / 20000);
  const conf = Math.min(clamp01(a.confidence ?? 1), clamp01(b.confidence ?? 1))
    * (0.55 + 0.45 * gapPenalty) * (1 - 0.25 * Math.sin(Math.PI * raw));
  return {
    atMs: t,
    x: round4(ca.x + (cb.x - ca.x) * k),
    y: round4(ca.y + (cb.y - ca.y) * k),
    box, confidence: round4(conf), source: "interpolated",
  };
}

/** Seed-only tracker: honest baseline when no detector is available. */
export class SeedTracker implements PointBoxTracker {
  readonly name = "seeds";
  async track(req: TrackRequest): Promise<TrackResult> {
    const samples = interpolateSeeds(req.seeds, req);
    return summariseTrack(this.name, samples,
      req.seeds.length === 0 ? ["no seeds: nothing to track"] : []);
  }
}

/**
 * Associate detector observations with the seed trajectory: an
 * observation is accepted only inside a gate around where the seeds
 * say the subject should be (rejects the other person in frame, a
 * poster on the wall, …). Gaps are filled by seed interpolation, so
 * the output cadence is uniform and confidence says what is real.
 */
export function associateObservations(
  seeds: TrackSeed[],
  observations: DetectorObservation[],
  opts: { durationMs?: number; sampleEveryMs?: number; gate?: number; minConfidence?: number } = {},
): { samples: TrackSample[]; accepted: number; rejected: number } {
  const every = Math.max(40, opts.sampleEveryMs ?? 250);
  const gate = opts.gate ?? 0.35;
  const minConf = opts.minConfidence ?? 0.2;
  const base = interpolateSeeds(
    seeds.length ? seeds : [{ atMs: 0, point: { x: 0.5, y: 0.5 }, confidence: 0.3 }],
    { durationMs: opts.durationMs, sampleEveryMs: every },
  );
  const bySlot = new Map<number, DetectorObservation>();
  let accepted = 0, rejected = 0;
  for (const obs of observations) {
    const centre = obs.box ? boxCentre(obs.box)
      : obs.point ? { x: clamp01(obs.point.x), y: clamp01(obs.point.y) } : undefined;
    if (!centre || obs.confidence < minConf || !Number.isFinite(obs.atMs)) { rejected++; continue; }
    const slot = Math.round(obs.atMs / every) * every;
    const expected = sampleAt(base, obs.atMs);
    if (Math.hypot(centre.x - expected.x, centre.y - expected.y) > gate) { rejected++; continue; }
    const prev = bySlot.get(slot);
    if (!prev || obs.confidence > prev.confidence) bySlot.set(slot, obs);
    accepted++;
  }
  const seedBox = sortedSeeds(seeds).find((s) => s.box)?.box;
  const samples = base.map((b) => {
    const obs = bySlot.get(b.atMs);
    if (!obs) return b;
    const centre = obs.box ? boxCentre(obs.box) : { x: clamp01(obs.point!.x), y: clamp01(obs.point!.y) };
    return {
      atMs: b.atMs, x: round4(centre.x), y: round4(centre.y),
      box: obs.box ? clampBox(obs.box)
        : seedBox ? clampBox({ ...seedBox, x: centre.x - seedBox.width / 2, y: centre.y - seedBox.height / 2 })
        : undefined,
      confidence: round4(clamp01(obs.confidence)),
      source: "detected" as const,
    };
  });
  return { samples, accepted, rejected };
}

/** Tracker backed by any FrameDetector, gated by the user's seeds. */
export class DetectorTracker implements PointBoxTracker {
  readonly name: string;
  #detector: FrameDetector;
  #gate?: number;
  constructor(detector: FrameDetector, opts: { gate?: number } = {}) {
    this.#detector = detector;
    this.#gate = opts.gate;
    this.name = `detector:${detector.name}`;
  }
  async track(req: TrackRequest, opts: { signal?: AbortSignal } = {}): Promise<TrackResult> {
    const observations = await this.#detector.detect(req, opts);
    const { samples, accepted, rejected } = associateObservations(req.seeds, observations, {
      durationMs: req.durationMs, sampleEveryMs: req.sampleEveryMs, gate: this.#gate,
    });
    const warnings: string[] = [];
    if (accepted === 0) warnings.push(`${this.#detector.name} found nothing near the seeds; fell back to seed interpolation`);
    if (rejected > 0) warnings.push(`${rejected} observation(s) rejected (outside seed gate or low confidence)`);
    return summariseTrack(this.name, samples, warnings);
  }
}

/** Interpolated sample at an arbitrary time (linear between neighbours). */
export function sampleAt(samples: TrackSample[], atMs: number): TrackSample {
  if (samples.length === 0) {
    return { atMs, x: 0.5, y: 0.5, confidence: 0, source: "held" };
  }
  const s = [...samples].sort((a, b) => a.atMs - b.atMs);
  if (atMs <= s[0].atMs) return { ...s[0], atMs };
  if (atMs >= s[s.length - 1].atMs) return { ...s[s.length - 1], atMs };
  let i = 0;
  while (i < s.length - 2 && s[i + 1].atMs < atMs) i++;
  const a = s[i], b = s[i + 1];
  const k = (atMs - a.atMs) / Math.max(1, b.atMs - a.atMs);
  return {
    atMs,
    x: round4(a.x + (b.x - a.x) * k),
    y: round4(a.y + (b.y - a.y) * k),
    box: a.box && b.box ? clampBox({
      x: a.box.x + (b.box.x - a.box.x) * k, y: a.box.y + (b.box.y - a.box.y) * k,
      width: a.box.width + (b.box.width - a.box.width) * k,
      height: a.box.height + (b.box.height - a.box.height) * k,
    }) : a.box ?? b.box,
    confidence: round4(a.confidence + (b.confidence - a.confidence) * k),
    source: "interpolated",
  };
}

export function resampleTrack(samples: TrackSample[], everyMs: number, durationMs?: number): TrackSample[] {
  if (samples.length === 0) return [];
  const every = Math.max(20, everyMs);
  const end = durationMs ?? samples[samples.length - 1].atMs;
  const out: TrackSample[] = [];
  for (let t = 0; t <= end; t += every) out.push(sampleAt(samples, t));
  if (out[out.length - 1]?.atMs !== end) out.push(sampleAt(samples, end));
  return out;
}

/**
 * Zero-phase (forward+backward) EMA smoothing, confidence-weighted:
 * low-confidence samples pull less, so a lost subject doesn't drag
 * the camera. `smoothingMs` is the EMA time constant; larger = calmer.
 * A final velocity clamp enforces maxPanPerSec (normalised units/s)
 * so even a genuine subject jump becomes a fast pan, not a teleport.
 */
export function smoothSamples(
  samples: TrackSample[],
  opts: { smoothingMs?: number; maxPanPerSec?: number } = {},
): TrackSample[] {
  if (samples.length < 2) return samples.map((s) => ({ ...s }));
  const tau = Math.max(20, opts.smoothingMs ?? 600);
  const pass = (input: TrackSample[], dir: 1 | -1): TrackSample[] => {
    const out = input.map((s) => ({ ...s }));
    const idx = dir === 1 ? out.map((_, i) => i) : out.map((_, i) => out.length - 1 - i);
    let px = out[idx[0]].x, py = out[idx[0]].y, pt = out[idx[0]].atMs;
    for (const i of idx.slice(1)) {
      const dt = Math.abs(out[i].atMs - pt);
      const w = clamp01(out[i].confidence);
      const alpha = (1 - Math.exp(-dt / tau)) * (0.15 + 0.85 * w);
      px += (out[i].x - px) * alpha;
      py += (out[i].y - py) * alpha;
      out[i] = { ...out[i], x: px, y: py };
      pt = out[i].atMs;
    }
    return out;
  };
  let out = pass(pass(samples, 1), -1);
  const maxPan = opts.maxPanPerSec;
  if (maxPan && maxPan > 0) {
    // Cumulative: each step clamps against the already-clamped
    // previous sample, or a jump would leak through in two steps.
    const clamped: TrackSample[] = [];
    out = out.map((s, i) => {
      if (i === 0) { clamped.push(s); return s; }
      const prev = clamped[i - 1];
      const maxStep = maxPan * Math.max(0, s.atMs - prev.atMs) / 1000;
      const dx = s.x - prev.x, dy = s.y - prev.y;
      const d = Math.hypot(dx, dy);
      if (d <= maxStep || d === 0) { clamped.push(s); return s; }
      const k = maxStep / d;
      const x = prev.x + dx * k, y = prev.y + dy * k;
      const next = { ...s, x: round4(x), y: round4(y),
        box: s.box ? clampBox({ ...s.box, x: x - s.box.width / 2, y: y - s.box.height / 2 }) : s.box };
      clamped.push(next);
      return next;
    });
  }
  return out.map((s) => ({ ...s, x: round4(clamp01(s.x)), y: round4(clamp01(s.y)) }));
}

export function summariseTrack(tracker: string, samples: TrackSample[], warnings: string[] = []): TrackResult {
  const usable = samples.filter((s) => s.confidence >= USABLE_CONFIDENCE).length;
  const lostSpans: TrackResult["lostSpans"] = [];
  let lostStart: number | undefined;
  for (const s of samples) {
    if (s.confidence < USABLE_CONFIDENCE && lostStart === undefined) lostStart = s.atMs;
    if (s.confidence >= USABLE_CONFIDENCE && lostStart !== undefined) {
      lostSpans.push({ startMs: lostStart, endMs: s.atMs });
      lostStart = undefined;
    }
  }
  if (lostStart !== undefined && samples.length) {
    lostSpans.push({ startMs: lostStart, endMs: samples[samples.length - 1].atMs });
  }
  return {
    tracker, samples,
    coverage: samples.length ? round4(usable / samples.length) : 0,
    meanConfidence: samples.length
      ? round4(samples.reduce((a, s) => a + s.confidence, 0) / samples.length) : 0,
    lostSpans, warnings,
  };
}

export interface ReframeFromTrackOptions {
  /** Subject may wander this far (normalised) before the camera moves. Default 0.06. */
  deadzone?: number;
  /** Camera speed ceiling, normalised units/sec. Default 0.18. */
  maxPanPerSec?: number;
  smoothingMs?: number;
  keyframeEveryMs?: number;
  /** Clip-relative offset: sample atMs minus this = keyframe atMs. */
  clipStartMs?: number;
  /** Where the crop starts; default first usable subject position. */
  initialFocal?: NormPoint;
  /** Below this confidence the camera holds still. Default USABLE_CONFIDENCE. */
  holdBelowConfidence?: number;
  /** Headroom: focal sits this far above the subject centre. Default 0. */
  headroomBiasY?: number;
}

export interface ReframeFromTrack {
  /** Camera focal path actually used (after deadzone/smoothing/clamp). */
  focalPath: { atMs: number; x: number; y: number }[];
  /** reframe.focalX / reframe.focalY keyframes (clip-relative). */
  keyframes: Keyframe[];
  /** Ready-to-apply ops when trackId+clipId were supplied, else []. */
  ops: Op[];
  /** How far the camera travelled in total (normalised units). */
  travel: number;
  warnings: string[];
}

/**
 * Turn a subject track into a calm camera: deadzone first (no movement
 * for small subject drift), then smoothing, then a pan-speed clamp.
 * Keyframes are emitted only when the focal point actually moves
 * (>0.002), plus first/last, so the op-log stays readable and the
 * renderer's linear interpolation between them is the pan itself.
 */
export function reframeFromTrack(
  samples: TrackSample[],
  opts: ReframeFromTrackOptions & { trackId?: string; clipId?: string } = {},
): ReframeFromTrack {
  const warnings: string[] = [];
  if (samples.length === 0) {
    return { focalPath: [], keyframes: [], ops: [], travel: 0, warnings: ["empty track: no reframe keyframes"] };
  }
  const deadzone = Math.max(0, opts.deadzone ?? 0.06);
  const maxPan = Math.max(0.01, opts.maxPanPerSec ?? 0.18);
  const holdBelow = opts.holdBelowConfidence ?? USABLE_CONFIDENCE;
  const biasY = opts.headroomBiasY ?? 0;
  const every = Math.max(100, opts.keyframeEveryMs ?? 500);
  const sorted = [...samples].sort((a, b) => a.atMs - b.atMs);
  const firstUsable = sorted.find((s) => s.confidence >= holdBelow) ?? sorted[0];
  let focal: NormPoint = opts.initialFocal
    ? { x: clamp01(opts.initialFocal.x), y: clamp01(opts.initialFocal.y) }
    : { x: firstUsable.x, y: clamp01(firstUsable.y - biasY) };

  // Deadzone target path at sample cadence.
  const targets = sorted.map((s) => {
    if (s.confidence >= holdBelow) {
      const tx = s.x, ty = clamp01(s.y - biasY);
      const dx = tx - focal.x, dy = ty - focal.y;
      const d = Math.hypot(dx, dy);
      if (d > deadzone) {
        const k = (d - deadzone) / d;
        focal = { x: clamp01(focal.x + dx * k), y: clamp01(focal.y + dy * k) };
      }
    }
    return { atMs: s.atMs, x: focal.x, y: focal.y, confidence: s.confidence, source: s.source };
  });
  const smoothed = smoothSamples(targets, { smoothingMs: opts.smoothingMs ?? 700, maxPanPerSec: maxPan });
  const focalPath = smoothed.map((s) => ({ atMs: s.atMs, x: s.x, y: s.y }));
  let travel = 0;
  for (let i = 1; i < focalPath.length; i++) {
    travel += Math.hypot(focalPath[i].x - focalPath[i - 1].x, focalPath[i].y - focalPath[i - 1].y);
  }
  if (sorted.every((s) => s.confidence < holdBelow)) {
    warnings.push("track confidence never reached the usable floor; camera held at the initial focal point");
  }

  const clipStart = opts.clipStartMs ?? 0;
  const keyframes: Keyframe[] = [];
  let lastEmitted: { atMs: number; x: number; y: number } | undefined;
  const emit = (p: { atMs: number; x: number; y: number }) => {
    const atMs = Math.max(0, Math.round(p.atMs - clipStart));
    keyframes.push(
      { atMs, property: "reframe.focalX", value: round4(p.x), easing: "ease-in-out" },
      { atMs, property: "reframe.focalY", value: round4(p.y), easing: "ease-in-out" },
    );
    lastEmitted = p;
  };
  for (const p of focalPath) {
    if (!lastEmitted) { emit(p); continue; }
    const moved = Math.hypot(p.x - lastEmitted.x, p.y - lastEmitted.y);
    if (moved > 0.002 && p.atMs - lastEmitted.atMs >= every) emit(p);
  }
  const last = focalPath[focalPath.length - 1];
  if (last && lastEmitted && last.atMs !== lastEmitted.atMs
      && Math.hypot(last.x - lastEmitted.x, last.y - lastEmitted.y) > 0.002) emit(last);

  const ops: Op[] = opts.trackId && opts.clipId
    ? keyframes.map((keyframe) => ({
        type: "timeline.addKeyframe" as const, trackId: opts.trackId!, clipId: opts.clipId!, keyframe,
      }))
    : [];
  return { focalPath, keyframes, ops, travel: round4(travel), warnings };
}
