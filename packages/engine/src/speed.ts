/**
 * Speed ramps / time remapping: curve model, exact duration maths, and
 * ffmpeg graph fragments (piecewise trim+setpts+concat for video,
 * atrim+atempo-chain+concat for audio), plus freeze frames and reverse.
 *
 * Model: points in SOURCE time, speed interpolates linearly between
 * points (hold = constant until next point). Rendering subdivides the
 * curve into constant-speed segments (default max 24) whose speed is
 * the exact harmonic mean over the segment, so output duration matches
 * the analytic integral even though each segment is constant-speed.
 *
 * Render integration (per picture clip, BEFORE effects/titles; the
 * clip's timeline duration becomes outputDurationMs):
 *   const frag = speedGraphFragment(ramp, {
 *     videoIn: "v0raw", audioIn: "a0raw", labelPrefix: "sp0_",
 *     sourceDurationMs: clip.durationMs, fps,
 *   });
 *   graph.push(...frag.graph);
 *   // video on frag.videoOut, audio on frag.audioOut (if audioIn given),
 *   // occupies frag.outputDurationMs on the timeline.
 * Input labels must be the trimmed clip (trim+setpts already applied,
 * starting at t=0). Freeze points insert held frames; reverse flips the
 * whole clip (ffmpeg reverse buffers the clip — keep clips short).
 */

export interface SpeedPoint {
  /** Source-time position. First point should be 0. */
  atMs: number;
  /** Playback speed multiplier: 2 = twice as fast, 0.5 = slow motion. */
  speed: number;
  /** Interpolation to the next point (default linear). */
  easing?: "linear" | "hold";
}

export interface FreezePoint {
  /** Source time whose frame is held. */
  atMs: number;
  /** How long the freeze lasts in output time. */
  durationMs: number;
}

export interface SpeedRamp {
  points: SpeedPoint[];
  freezes?: FreezePoint[];
  /** Reverse the whole clip before ramping. */
  reverse?: boolean;
}

export const SPEED_MIN = 0.05;
export const SPEED_MAX = 16;

export function validateSpeedRamp(ramp: SpeedRamp, sourceDurationMs?: number): string[] {
  const issues: string[] = [];
  if (!ramp || !Array.isArray(ramp.points) || ramp.points.length === 0) {
    return ["speed ramp needs at least one point"];
  }
  let prevAt = -1;
  for (const [i, p] of ramp.points.entries()) {
    if (!Number.isFinite(p.atMs) || p.atMs < 0) issues.push(`points[${i}].atMs must be >= 0`);
    else if (p.atMs <= prevAt) issues.push(`points[${i}].atMs must increase (sort/dedupe first)`);
    prevAt = p.atMs;
    if (!Number.isFinite(p.speed) || p.speed < SPEED_MIN || p.speed > SPEED_MAX) {
      issues.push(`points[${i}].speed must be within ${SPEED_MIN}..${SPEED_MAX} (use a freeze for 0)`);
    }
    if (sourceDurationMs !== undefined && p.atMs > sourceDurationMs) {
      issues.push(`points[${i}].atMs ${p.atMs} beyond source duration ${sourceDurationMs}`);
    }
  }
  for (const [i, f] of (ramp.freezes ?? []).entries()) {
    if (!Number.isFinite(f.atMs) || f.atMs < 0) issues.push(`freezes[${i}].atMs must be >= 0`);
    if (!Number.isFinite(f.durationMs) || f.durationMs <= 0 || f.durationMs > 60_000) {
      issues.push(`freezes[${i}].durationMs must be within 1..60000`);
    }
    if (sourceDurationMs !== undefined && f.atMs > sourceDurationMs) {
      issues.push(`freezes[${i}].atMs beyond source duration`);
    }
  }
  return issues;
}

export function assertValidSpeedRamp(ramp: SpeedRamp, sourceDurationMs?: number): void {
  const issues = validateSpeedRamp(ramp, sourceDurationMs);
  if (issues.length > 0) throw new Error(`invalid speed ramp: ${issues.join("; ")}`);
}

/** Sorted points with a synthetic point at 0 and at the source end. */
function normalisedPoints(ramp: SpeedRamp, sourceDurationMs: number): SpeedPoint[] {
  const sorted = [...ramp.points].sort((a, b) => a.atMs - b.atMs);
  const points: SpeedPoint[] = [];
  if (sorted[0].atMs > 0) points.push({ atMs: 0, speed: sorted[0].speed, easing: "hold" });
  points.push(...sorted.filter((p) => p.atMs <= sourceDurationMs));
  const last = points[points.length - 1];
  if (last.atMs < sourceDurationMs) {
    points.push({ atMs: sourceDurationMs, speed: last.speed, easing: "hold" });
  }
  return points;
}

/** Speed at a source time (linear between points, held at the ends). */
export function speedAt(ramp: SpeedRamp, sourceMs: number): number {
  const points = [...ramp.points].sort((a, b) => a.atMs - b.atMs);
  if (sourceMs <= points[0].atMs) return points[0].speed;
  for (let i = 1; i < points.length; i++) {
    if (sourceMs < points[i].atMs) {
      const prev = points[i - 1], next = points[i];
      if (prev.easing === "hold") return prev.speed;
      const u = (sourceMs - prev.atMs) / Math.max(1, next.atMs - prev.atMs);
      return prev.speed + (next.speed - prev.speed) * u;
    }
  }
  return points[points.length - 1].speed;
}

/**
 * Exact output duration for a source span under linear speed:
 * integral of dt/speed(t); for speed a->b over T it is
 * T/(b-a) * ln(b/a) (or T/a when a == b / hold).
 */
function spanOutputMs(fromMs: number, toMs: number, speedFrom: number, speedTo: number): number {
  const t = toMs - fromMs;
  if (t <= 0) return 0;
  if (Math.abs(speedTo - speedFrom) < 1e-9) return t / speedFrom;
  return (t / (speedTo - speedFrom)) * Math.log(speedTo / speedFrom);
}

/** Output time corresponding to a source time (freezes add their hold). */
export function sourceToOutputMs(ramp: SpeedRamp, sourceDurationMs: number, sourceMs: number): number {
  assertValidSpeedRamp(ramp, sourceDurationMs);
  const points = normalisedPoints(ramp, sourceDurationMs);
  const target = Math.min(Math.max(0, sourceMs), sourceDurationMs);
  let out = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1], next = points[i];
    const segEnd = Math.min(next.atMs, target);
    if (segEnd > prev.atMs) {
      const endSpeed = prev.easing === "hold" ? prev.speed
        : prev.speed + (next.speed - prev.speed)
          * ((segEnd - prev.atMs) / Math.max(1, next.atMs - prev.atMs));
      out += spanOutputMs(prev.atMs, segEnd, prev.speed, endSpeed);
    }
    if (target <= next.atMs) break;
  }
  for (const freeze of ramp.freezes ?? []) {
    if (freeze.atMs < target || (freeze.atMs === target && target >= sourceDurationMs)) {
      out += freeze.durationMs;
    }
  }
  return out;
}

export function outputDurationMs(ramp: SpeedRamp, sourceDurationMs: number): number {
  return sourceToOutputMs(ramp, sourceDurationMs, sourceDurationMs)
    + (ramp.freezes ?? [])
      .filter((f) => f.atMs >= sourceDurationMs)
      .reduce((sum, f) => sum + f.durationMs, 0);
}

/** Inverse of sourceToOutputMs (binary search; freeze plateaus map to the freeze point). */
export function outputToSourceMs(ramp: SpeedRamp, sourceDurationMs: number, outputMs: number): number {
  const total = outputDurationMs(ramp, sourceDurationMs);
  if (outputMs <= 0) return 0;
  if (outputMs >= total) return sourceDurationMs;
  let lo = 0, hi = sourceDurationMs;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (sourceToOutputMs(ramp, sourceDurationMs, mid) < outputMs) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface SpeedSegment {
  kind: "play" | "freeze";
  /** Source span (freeze: atMs..atMs). */
  sourceStartMs: number;
  sourceEndMs: number;
  /** Constant speed for play segments (harmonic mean of the curve). */
  speed: number;
  outputDurationMs: number;
}

/**
 * Subdivide the curve into constant-speed segments for ffmpeg.
 * Segment boundaries include every point and freeze; long ramps are
 * split so total segments stay within maxSegments (default 24).
 */
export function planSpeedSegments(
  ramp: SpeedRamp, sourceDurationMs: number, maxSegments = 24,
): SpeedSegment[] {
  assertValidSpeedRamp(ramp, sourceDurationMs);
  if (!Number.isFinite(sourceDurationMs) || sourceDurationMs <= 0) {
    throw new Error("sourceDurationMs must be positive");
  }
  const points = normalisedPoints(ramp, sourceDurationMs);
  const freezes = [...(ramp.freezes ?? [])].sort((a, b) => a.atMs - b.atMs);
  const boundaries = new Set<number>([0, sourceDurationMs]);
  for (const p of points) boundaries.add(p.atMs);
  for (const f of freezes) boundaries.add(Math.min(f.atMs, sourceDurationMs));

  // Subdivide spans where speed actually changes.
  const base = [...boundaries].sort((a, b) => a - b);
  const spans: [number, number][] = [];
  for (let i = 1; i < base.length; i++) spans.push([base[i - 1], base[i]]);
  const changing = spans.filter(([a, b]) => Math.abs(speedAt(ramp, a) - speedAt(ramp, b)) > 1e-6);
  const budget = Math.max(0, Math.floor(maxSegments) - spans.length - freezes.length);
  if (changing.length > 0 && budget > 0) {
    const perSpan = Math.max(1, Math.floor(budget / changing.length));
    for (const [a, b] of changing) {
      for (let k = 1; k <= perSpan; k++) boundaries.add(a + ((b - a) * k) / (perSpan + 1));
    }
  }

  const sorted = [...boundaries].sort((a, b) => a - b);
  const segments: SpeedSegment[] = [];
  const pushFreezesAt = (atMs: number) => {
    for (const f of freezes.filter((x) => Math.min(x.atMs, sourceDurationMs) === atMs)) {
      segments.push({
        kind: "freeze", sourceStartMs: f.atMs, sourceEndMs: f.atMs,
        speed: 0, outputDurationMs: f.durationMs,
      });
    }
  };
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = [sorted[i - 1], sorted[i]];
    pushFreezesAt(a);
    if (b <= a) continue;
    const out = spanOutputMs(a, b, speedAt(ramp, a),
      // Hold segments keep the left speed across the span.
      isHoldSpan(ramp, a, b) ? speedAt(ramp, a) : speedAt(ramp, b));
    segments.push({
      kind: "play", sourceStartMs: a, sourceEndMs: b,
      speed: (b - a) / out, outputDurationMs: out,
    });
  }
  pushFreezesAt(sourceDurationMs);
  return segments;
}

function isHoldSpan(ramp: SpeedRamp, fromMs: number, toMs: number): boolean {
  const points = [...ramp.points].sort((a, b) => a.atMs - b.atMs);
  for (let i = 0; i < points.length; i++) {
    const segStart = points[i].atMs;
    const segEnd = points[i + 1]?.atMs ?? Number.POSITIVE_INFINITY;
    if (fromMs >= segStart && toMs <= segEnd) return points[i].easing === "hold";
  }
  return false;
}

/**
 * atempo chain for a speed factor. Single atempo degrades far from 1,
 * so chain stages within 0.5..2 (same approach as music/harmonic.ts).
 */
export function atempoChain(speed: number): string[] {
  if (!Number.isFinite(speed) || speed <= 0) throw new Error("atempo speed must be positive");
  const stages: string[] = [];
  let r = speed;
  while (r > 2 && stages.length < 32) { stages.push("atempo=2.0"); r /= 2; }
  while (r < 0.5 && stages.length < 32) { stages.push("atempo=0.5"); r /= 0.5; }
  stages.push(`atempo=${r.toFixed(6)}`);
  return stages;
}

export interface SpeedGraphOptions {
  videoIn: string;
  /** Omit for video-only; audioOut is then undefined. */
  audioIn?: string;
  labelPrefix: string;
  sourceDurationMs: number;
  fps?: number;
  maxSegments?: number;
}

export interface SpeedGraphFragment {
  graph: string[];
  videoOut: string;
  audioOut?: string;
  outputDurationMs: number;
  segments: SpeedSegment[];
}

const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);

/**
 * Labelled graph fragment retiming one trimmed clip. Video segments
 * trim+setpts=PTS/speed; freeze segments hold one frame via tpad;
 * audio segments atrim+atempo chain, freeze audio is silence.
 * A single constant 1x segment with no freeze/reverse is a passthrough
 * (null/anull) so callers can always splice the fragment in.
 */
export function speedGraphFragment(ramp: SpeedRamp, opts: SpeedGraphOptions): SpeedGraphFragment {
  const segments = planSpeedSegments(ramp, opts.sourceDurationMs, opts.maxSegments ?? 24);
  const totalOut = segments.reduce((s, x) => s + x.outputDurationMs, 0);
  const videoOut = `${opts.labelPrefix}vout`;
  const audioOut = opts.audioIn ? `${opts.labelPrefix}aout` : undefined;
  const fps = Math.min(120, Math.max(1, Math.round(opts.fps ?? 30)));

  const identity = !ramp.reverse && segments.length === 1
    && segments[0].kind === "play" && Math.abs(segments[0].speed - 1) < 1e-9;
  if (identity) {
    const graph = [`[${opts.videoIn}]null[${videoOut}]`];
    if (opts.audioIn && audioOut) graph.push(`[${opts.audioIn}]anull[${audioOut}]`);
    return { graph, videoOut, audioOut, outputDurationMs: totalOut, segments };
  }

  const graph: string[] = [];
  let videoIn = opts.videoIn, audioIn = opts.audioIn;
  if (ramp.reverse) {
    graph.push(`[${videoIn}]reverse[${opts.labelPrefix}vrev]`);
    videoIn = `${opts.labelPrefix}vrev`;
    if (audioIn) {
      graph.push(`[${audioIn}]areverse[${opts.labelPrefix}arev]`);
      audioIn = `${opts.labelPrefix}arev`;
    }
  }

  const videoLabels: string[] = [], audioLabels: string[] = [];
  const splitV = segments.map((_, i) => `${opts.labelPrefix}vs${i}`);
  graph.push(`[${videoIn}]split=${segments.length}${splitV.map((l) => `[${l}]`).join("")}`);
  let splitA: string[] = [];
  if (audioIn) {
    splitA = segments.map((_, i) => `${opts.labelPrefix}as${i}`);
    graph.push(`[${audioIn}]asplit=${segments.length}${splitA.map((l) => `[${l}]`).join("")}`);
  }

  segments.forEach((segment, i) => {
    const vLabel = `${opts.labelPrefix}v${i}`;
    if (segment.kind === "freeze") {
      // Hold the frame at the freeze point: take a 1-frame slice at fps,
      // then clone-pad to the freeze duration.
      const frameMs = 1000 / fps;
      const start = Math.max(0, Math.min(segment.sourceStartMs, opts.sourceDurationMs - frameMs));
      graph.push(
        `[${splitV[i]}]trim=start=${sec(start)}:end=${sec(start + frameMs)},setpts=PTS-STARTPTS,`
        + `tpad=stop_mode=clone:stop_duration=${sec(Math.max(0, segment.outputDurationMs - frameMs))},`
        + `trim=end=${sec(segment.outputDurationMs)},setpts=PTS-STARTPTS,fps=${fps}[${vLabel}]`,
      );
    } else {
      graph.push(
        `[${splitV[i]}]trim=start=${sec(segment.sourceStartMs)}:end=${sec(segment.sourceEndMs)},`
        + `setpts=(PTS-STARTPTS)/${segment.speed.toFixed(6)},fps=${fps}[${vLabel}]`,
      );
    }
    videoLabels.push(vLabel);

    if (audioIn) {
      const aLabel = `${opts.labelPrefix}a${i}`;
      if (segment.kind === "freeze") {
        graph.push(
          `[${splitA[i]}]atrim=start=0:end=${sec(segment.outputDurationMs)},asetpts=PTS-STARTPTS,`
          + `volume=0,apad,atrim=end=${sec(segment.outputDurationMs)}[${aLabel}]`,
        );
      } else {
        graph.push(
          `[${splitA[i]}]atrim=start=${sec(segment.sourceStartMs)}:end=${sec(segment.sourceEndMs)},`
          + `asetpts=PTS-STARTPTS,${atempoChain(segment.speed).join(",")}[${aLabel}]`,
        );
      }
      audioLabels.push(aLabel);
    }
  });

  graph.push(
    `${videoLabels.map((l) => `[${l}]`).join("")}concat=n=${videoLabels.length}:v=1:a=0[${videoOut}]`,
  );
  if (audioIn && audioOut) {
    graph.push(
      `${audioLabels.map((l) => `[${l}]`).join("")}concat=n=${audioLabels.length}:v=0:a=1[${audioOut}]`,
    );
  }
  return { graph, videoOut, audioOut, outputDurationMs: totalOut, segments };
}
