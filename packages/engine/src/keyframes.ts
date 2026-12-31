/**
 * Keyframe model + easing interpolation + ffmpeg expression builder.
 *
 * Compatible with the core-ir Keyframe shape ({ atMs, property, value,
 * easing }) so keyframes stored on a Clip can be evaluated directly.
 * Only numeric values interpolate; string values are hold-only.
 *
 * Property naming:
 *   "opacity"          0..1
 *   "scale"            0.1..4 (zoom factor, centre crop)
 *   "position.x"       -1..1 (fraction of frame width from centre)
 *   "position.y"       -1..1 (fraction of frame height from centre)
 *   "rotation"         degrees -180..180
 *   "effect.<id>.<param>"  an effects.ts registry parameter, e.g.
 *                      "effect.blur.sigma" — range from the registry.
 * Legacy reframe.focalX/Y keyframes keep their existing render path.
 *
 * Render integration: keyframeExpression() returns an ffmpeg expression
 * in clip-relative seconds `t` (after trim+setpts, like focalExpression
 * in render.ts) that can be dropped into any timeline-capable filter
 * option, e.g. `gblur=sigma='${expr}'` or colorchannelmixer alpha.
 */
import type { Keyframe } from "../../core-ir/src/types.ts";

export type Easing = "linear" | "ease-in" | "ease-out" | "ease-in-out" | "hold";
export const EASINGS: readonly Easing[] = ["linear", "ease-in", "ease-out", "ease-in-out", "hold"];

export interface NumericKeyframe {
  atMs: number;
  property: string;
  value: number;
  easing?: Easing;
}

/** Eased progress for u in 0..1. "hold" stays 0 until the next keyframe. */
export function applyEasing(easing: Easing | undefined, u: number): number {
  const x = Math.min(1, Math.max(0, u));
  switch (easing) {
    case "hold": return 0;
    case "ease-in": return x * x * x;
    case "ease-out": return 1 - Math.pow(1 - x, 3);
    case "ease-in-out": return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    default: return x;
  }
}

export interface PropertyRange { min: number; max: number; defaultValue: number; label: string }

export const KEYFRAME_PROPERTIES: Record<string, PropertyRange> = {
  "opacity": { min: 0, max: 1, defaultValue: 1, label: "Opacity" },
  "scale": { min: 0.1, max: 4, defaultValue: 1, label: "Scale" },
  "position.x": { min: -1, max: 1, defaultValue: 0, label: "Position X" },
  "position.y": { min: -1, max: 1, defaultValue: 0, label: "Position Y" },
  "rotation": { min: -180, max: 180, defaultValue: 0, label: "Rotation (deg)" },
};

/**
 * Sorted, de-duplicated (last wins at the same time) numeric keyframes
 * for one property. Non-numeric / non-finite values are dropped.
 */
export function normalizeKeyframes(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  property: string,
): NumericKeyframe[] {
  const byTime = new Map<number, NumericKeyframe>();
  for (const kf of keyframes ?? []) {
    if (kf.property !== property) continue;
    if (typeof kf.value !== "number" || !Number.isFinite(kf.value)) continue;
    if (!Number.isFinite(kf.atMs) || kf.atMs < 0) continue;
    byTime.set(kf.atMs, {
      atMs: kf.atMs, property, value: kf.value,
      easing: (EASINGS as readonly string[]).includes(kf.easing ?? "")
        ? (kf.easing as Easing) : "linear",
    });
  }
  return [...byTime.values()].sort((a, b) => a.atMs - b.atMs);
}

/**
 * Value of `property` at clip-relative `atMs`: held at the ends,
 * eased between keyframes (easing belongs to the segment's first
 * keyframe, matching core-ir / focal convention). `fallback` when the
 * property has no keyframes.
 */
export function keyframeValueAt(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  property: string,
  atMs: number,
  fallback: number,
): number {
  const points = normalizeKeyframes(keyframes, property);
  if (points.length === 0) return fallback;
  if (atMs <= points[0].atMs) return points[0].value;
  for (let i = 1; i < points.length; i++) {
    if (atMs < points[i].atMs) {
      const prev = points[i - 1], next = points[i];
      const u = (atMs - prev.atMs) / Math.max(1, next.atMs - prev.atMs);
      return prev.value + (next.value - prev.value) * applyEasing(prev.easing, u);
    }
  }
  return points[points.length - 1].value;
}

/** Sample a property curve at `count` evenly spaced times (graph editor). */
export function sampleKeyframes(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  property: string,
  durationMs: number,
  fallback: number,
  count = 65,
): { atMs: number; value: number }[] {
  const n = Math.max(2, Math.floor(count));
  return Array.from({ length: n }, (_, i) => {
    const atMs = (durationMs * i) / (n - 1);
    return { atMs, value: keyframeValueAt(keyframes, property, atMs, fallback) };
  });
}

/** Insert or replace the keyframe at (property, atMs); returns a new sorted array. */
export function upsertKeyframe(
  keyframes: readonly NumericKeyframe[], next: NumericKeyframe,
): NumericKeyframe[] {
  if (!Number.isFinite(next.value)) throw new Error("keyframe value must be finite");
  if (!Number.isFinite(next.atMs) || next.atMs < 0) throw new Error("keyframe atMs must be >= 0");
  const rest = keyframes.filter((k) => !(k.property === next.property && k.atMs === next.atMs));
  return [...rest, { ...next }].sort((a, b) => a.atMs - b.atMs || a.property.localeCompare(b.property));
}

export function removeKeyframe(
  keyframes: readonly NumericKeyframe[], property: string, atMs: number,
): NumericKeyframe[] {
  return keyframes.filter((k) => !(k.property === property && k.atMs === atMs));
}

/** Move a keyframe (graph-editor drag); clamps time/value when bounds given. */
export function moveKeyframe(
  keyframes: readonly NumericKeyframe[],
  property: string,
  fromAtMs: number,
  to: { atMs: number; value: number },
  bounds?: { durationMs?: number; min?: number; max?: number },
): NumericKeyframe[] {
  const existing = keyframes.find((k) => k.property === property && k.atMs === fromAtMs);
  if (!existing) throw new Error(`no ${property} keyframe at ${fromAtMs}ms`);
  const atMs = Math.round(Math.min(
    bounds?.durationMs ?? Number.POSITIVE_INFINITY, Math.max(0, to.atMs),
  ));
  const value = Math.min(bounds?.max ?? Number.POSITIVE_INFINITY,
    Math.max(bounds?.min ?? Number.NEGATIVE_INFINITY, to.value));
  return upsertKeyframe(removeKeyframe(keyframes, property, fromAtMs),
    { ...existing, atMs, value });
}

const fmt = (n: number) => {
  const s = n.toFixed(5).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
};

/** ffmpeg expression for eased progress u (already an expression string). */
function easingExpression(easing: Easing | undefined, u: string): string {
  switch (easing) {
    case "hold": return "0";
    case "ease-in": return `pow(${u}\\,3)`;
    case "ease-out": return `(1-pow(1-(${u})\\,3))`;
    case "ease-in-out":
      return `if(lt(${u}\\,0.5)\\,4*pow(${u}\\,3)\\,1-pow(-2*(${u})+2\\,3)/2)`;
    default: return `(${u})`;
  }
}

/**
 * ffmpeg expression (in `t`, clip-relative seconds) evaluating the
 * property curve. Exact for linear/hold; polynomial for eased segments.
 * Dense curves are downsampled to 64 points to bound expression size.
 * Returns the fallback constant when there are no keyframes.
 */
export function keyframeExpression(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  property: string,
  fallback: number,
): string {
  let points = normalizeKeyframes(keyframes, property);
  if (points.length === 0) return fmt(fallback);
  if (points.length > 64) {
    const step = (points.length - 1) / 63;
    points = Array.from({ length: 64 }, (_, i) => points[Math.round(i * step)]);
  }
  if (points.length === 1) return fmt(points[0].value);
  let expr = fmt(points[points.length - 1].value);
  for (let i = points.length - 1; i >= 1; i--) {
    const prev = points[i - 1], next = points[i];
    const t0 = prev.atMs / 1000, t1 = next.atMs / 1000;
    const u = `(t-${fmt(t0)})/${fmt(Math.max(0.001, t1 - t0))}`;
    const segment = prev.easing === "hold"
      ? fmt(prev.value)
      : `${fmt(prev.value)}+(${fmt(next.value - prev.value)})*${easingExpression(prev.easing, u)}`;
    expr = `if(lt(t\\,${fmt(t1)})\\,${segment}\\,${expr})`;
  }
  // Before the first keyframe, hold its value.
  if (points[0].atMs > 0) {
    expr = `if(lt(t\\,${fmt(points[0].atMs / 1000)})\\,${fmt(points[0].value)}\\,${expr})`;
  }
  return expr;
}

export function hasKeyframes(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined, property: string,
): boolean {
  return normalizeKeyframes(keyframes, property).length > 0;
}

/**
 * Opacity keyframes as filters: eq brightness evaluated per frame,
 * brightness = -(1-opacity) — opacity over black, matching render.ts's
 * existing approximation (colorchannelmixer alpha takes no expression,
 * and true alpha needs the compositor). Returns [] for constant 1.
 */
export function opacityKeyframeFilters(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  baseOpacity = 1,
): string[] {
  if (!hasKeyframes(keyframes, "opacity") && baseOpacity >= 0.999) return [];
  const expr = keyframeExpression(keyframes, "opacity", baseOpacity);
  return [`eq=brightness='-(1-(${expr}))':eval=frame`];
}

/**
 * Scale (zoom) keyframes as a centre-crop filter. scale eval=frame
 * re-evaluates dimensions per frame; dimensions are forced even.
 * Position keyframes shift the crop window. Returns [] for constant
 * scale 1 / position 0 with no keyframes.
 */
export function scalePositionKeyframeFilter(
  keyframes: readonly (Keyframe | NumericKeyframe)[] | undefined,
  width: number,
  height: number,
): string[] {
  const animated = hasKeyframes(keyframes, "scale")
    || hasKeyframes(keyframes, "position.x") || hasKeyframes(keyframes, "position.y");
  if (!animated) return [];
  const scale = keyframeExpression(keyframes, "scale", 1);
  const px = keyframeExpression(keyframes, "position.x", 0);
  const py = keyframeExpression(keyframes, "position.y", 0);
  // Zoom in: scale up then crop the frame window; zoom out (<1) pads.
  // Crop offsets clamp inside the scaled frame; position shifts centre.
  const cropX = `max(0\\,min(iw-${width}\\,iw/2-${width / 2}+(${px})*${width}))`;
  const cropY = `max(0\\,min(ih-${height}\\,ih/2-${height / 2}+(${py})*${height}))`;
  return [
    `scale=w='trunc(${width}*max(1\\,${scale})/2)*2':h='trunc(${height}*max(1\\,${scale})/2)*2':eval=frame`,
    `crop=${width}:${height}:x='${cropX}':y='${cropY}'`,
  ];
}
