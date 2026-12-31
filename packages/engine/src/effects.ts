/**
 * Effects pack v1: registry of ffmpeg filter builders with validated
 * parameters. Every effect is a pure function params -> filter strings;
 * most are single-chain filters, glow needs split/blend and is built as
 * a labelled graph fragment.
 *
 * Render integration (per picture clip, after fit/grade, before format):
 *   const frag = effectsGraphFragment(clipEffects, {
 *     inLabel: "v0", outLabel: "v0fx", labelPrefix: "fx0_",
 *     width, height, keyframes: clip.keyframes,
 *   });
 *   graph.push(...frag.graph); videoLabel = frag.outLabel;
 * Effect instances may carry startMs/endMs (clip-relative) -> enable=
 * windows. Numeric params can be keyframed via property
 * "effect.<effectId>.<paramKey>" (see keyframes.ts); keyframed params
 * are emitted as ffmpeg expressions instead of constants. Glow's
 * opacity/blur are structural and cannot be keyframed.
 */
import type { Keyframe } from "../../core-ir/src/types.ts";
import { hasKeyframes, keyframeExpression, type NumericKeyframe } from "./keyframes.ts";

export interface EffectParamDef {
  key: string;
  label: string;
  min: number;
  max: number;
  defaultValue: number;
  step?: number;
  unit?: string;
  integer?: boolean;
  /** False for structural params baked into the graph shape (glow). */
  keyframeable?: boolean;
}

export interface EffectContext { width: number; height: number }

type ParamValues = Record<string, number | string>;

export interface EffectDef {
  id: string;
  name: string;
  category: "blur" | "stylize" | "distort" | "colour";
  description: string;
  params: EffectParamDef[];
  /** True when the effect needs split/blend labels (glow). */
  needsGraph?: boolean;
  /** Chain filters for resolved params (values may be expressions). */
  build: (p: ParamValues, ctx: EffectContext) => string[];
}

export interface EffectInstance {
  effectId: string;
  params?: Record<string, number>;
  enabled?: boolean;
  /** Clip-relative enable window; omit for always-on. */
  startMs?: number;
  endMs?: number;
}

const n = (v: number | string) => typeof v === "number" ? trimNum(v) : v;
const trimNum = (v: number) => {
  const s = v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
};

export const EFFECTS: readonly EffectDef[] = [
  {
    id: "blur", name: "Gaussian Blur", category: "blur",
    description: "Softens the image; keyframe sigma for focus pulls / transitions.",
    params: [{ key: "sigma", label: "Amount", min: 0, max: 100, defaultValue: 8 }],
    build: (p) => [`gblur=sigma=${n(p.sigma)}`],
  },
  {
    id: "sharpen", name: "Sharpen", category: "blur",
    description: "Unsharp mask; negative amounts soften instead.",
    params: [
      { key: "amount", label: "Amount", min: -2, max: 5, defaultValue: 1 },
      { key: "radius", label: "Radius", min: 3, max: 23, defaultValue: 5, integer: true },
    ],
    build: (p) => [`unsharp=lx=${n(p.radius)}:ly=${n(p.radius)}:la=${n(p.amount)}:cx=${n(p.radius)}:cy=${n(p.radius)}:ca=${n(p.amount)}`],
  },
  {
    id: "vignette", name: "Vignette", category: "stylize",
    description: "Darkens the corners to pull focus to the centre.",
    params: [
      { key: "angle", label: "Strength", min: 0, max: 1.4, defaultValue: 0.55, unit: "rad" },
      { key: "x0", label: "Centre X", min: 0, max: 1, defaultValue: 0.5 },
      { key: "y0", label: "Centre Y", min: 0, max: 1, defaultValue: 0.5 },
    ],
    build: (p) => [`vignette=angle=${n(p.angle)}:x0=${n(p.x0)}:y0=${n(p.y0)}`],
  },
  {
    id: "grain", name: "Film Grain", category: "stylize",
    description: "Animated luma/chroma noise for a filmic texture.",
    params: [
      { key: "strength", label: "Strength", min: 0, max: 100, defaultValue: 18 },
      { key: "chroma", label: "Colour grain", min: 0, max: 100, defaultValue: 6 },
    ],
    build: (p) => [`noise=alls=${n(p.strength)}:allf=t+u:c1s=${n(p.chroma)}:c2s=${n(p.chroma)}`],
  },
  {
    id: "glow", name: "Glow", category: "stylize",
    description: "Screen-blended blurred copy; dreamy highlights / neon bloom.",
    needsGraph: true,
    params: [
      { key: "sigma", label: "Radius", min: 1, max: 100, defaultValue: 24, keyframeable: false },
      { key: "opacity", label: "Intensity", min: 0, max: 1, defaultValue: 0.55, keyframeable: false },
      { key: "brightness", label: "Threshold lift", min: -0.5, max: 0.5, defaultValue: 0.08, keyframeable: false },
    ],
    build: () => { throw new Error("glow needs a graph fragment (split/blend), not a chain"); },
  },
  {
    id: "chromatic-aberration", name: "Chromatic Aberration", category: "distort",
    description: "RGB channel split for glitch / lens-fringe looks.",
    params: [
      { key: "redX", label: "Red shift X", min: -64, max: 64, defaultValue: 6, integer: true, unit: "px" },
      { key: "blueX", label: "Blue shift X", min: -64, max: 64, defaultValue: -6, integer: true, unit: "px" },
      { key: "redY", label: "Red shift Y", min: -64, max: 64, defaultValue: 0, integer: true, unit: "px" },
      { key: "blueY", label: "Blue shift Y", min: -64, max: 64, defaultValue: 0, integer: true, unit: "px" },
    ],
    build: (p) => [`rgbashift=rh=${n(p.redX)}:bh=${n(p.blueX)}:rv=${n(p.redY)}:bv=${n(p.blueY)}`],
  },
  {
    id: "old-film", name: "Old Film", category: "stylize",
    description: "Sepia cast, grain, vignette and exposure flicker.",
    params: [
      { key: "sepia", label: "Sepia", min: 0, max: 1, defaultValue: 0.85 },
      { key: "grain", label: "Grain", min: 0, max: 60, defaultValue: 14 },
      { key: "flicker", label: "Flicker", min: 0, max: 0.3, defaultValue: 0.05 },
      { key: "vignette", label: "Vignette", min: 0, max: 1.4, defaultValue: 0.7 },
    ],
    build: (p) => {
      // Sepia via colour matrix lerped toward identity by `sepia` when it
      // is a constant; keyframed sepia uses the full matrix (documented).
      const s = typeof p.sepia === "number" ? p.sepia : 1;
      const mix = (target: number, identity: number) => trimNum(identity + (target - identity) * s);
      return [
        `colorchannelmixer=rr=${mix(0.393, 1)}:rg=${mix(0.769, 0)}:rb=${mix(0.189, 0)}`
        + `:gr=${mix(0.349, 0)}:gg=${mix(0.686, 1)}:gb=${mix(0.168, 0)}`
        + `:br=${mix(0.272, 0)}:bg=${mix(0.534, 0)}:bb=${mix(0.131, 1)}`,
        `eq=brightness='${typeof p.flicker === "number" && p.flicker === 0 ? "0" : `${n(p.flicker)}*sin(2*PI*t*11)+${n(p.flicker)}*0.6*sin(2*PI*t*23+1.7)`}':eval=frame`,
        `noise=alls=${n(p.grain)}:allf=t+u`,
        `vignette=angle=${n(p.vignette)}`,
      ];
    },
  },
  {
    id: "fisheye", name: "Fisheye", category: "distort",
    description: "Barrel distortion for action-cam / skate looks.",
    params: [
      { key: "strength", label: "Strength", min: -1, max: 1, defaultValue: -0.45 },
      { key: "centreX", label: "Centre X", min: 0, max: 1, defaultValue: 0.5 },
      { key: "centreY", label: "Centre Y", min: 0, max: 1, defaultValue: 0.5 },
    ],
    build: (p) => [`lenscorrection=cx=${n(p.centreX)}:cy=${n(p.centreY)}:k1=${n(p.strength)}:k2=${typeof p.strength === "number" ? trimNum(p.strength * 0.35) : "0"}`],
  },
  {
    id: "pixelate", name: "Pixelate", category: "stylize",
    description: "Mosaic blocks; censor faces or go retro.",
    params: [
      { key: "block", label: "Block size", min: 2, max: 128, defaultValue: 16, integer: true, unit: "px" },
    ],
    build: (p) => [`pixelize=w=${n(p.block)}:h=${n(p.block)}`],
  },
  {
    id: "hue-shift", name: "Hue Shift", category: "colour",
    description: "Rotates hues; keyframe for psychedelic cycles.",
    params: [
      { key: "degrees", label: "Hue", min: -360, max: 360, defaultValue: 45, unit: "deg" },
      { key: "saturation", label: "Saturation", min: 0, max: 3, defaultValue: 1 },
    ],
    build: (p) => [`hue=h=${n(p.degrees)}:s=${n(p.saturation)}`],
  },
];

export function getEffect(id: string): EffectDef {
  const def = EFFECTS.find((e) => e.id === id);
  if (!def) throw new Error(`unknown effect "${id}" (have: ${EFFECTS.map((e) => e.id).join(", ")})`);
  return def;
}

/** Keyframe property name for an effect parameter. */
export function effectParamProperty(effectId: string, paramKey: string): string {
  return `effect.${effectId}.${paramKey}`;
}

/** Parse "effect.<id>.<param>" back to its parts, or undefined. */
export function parseEffectParamProperty(
  property: string,
): { effectId: string; paramKey: string; def: EffectParamDef } | undefined {
  const m = property.match(/^effect\.([a-z0-9-]+)\.([A-Za-z0-9]+)$/);
  if (!m) return undefined;
  const effect = EFFECTS.find((e) => e.id === m[1]);
  const def = effect?.params.find((p) => p.key === m[2]);
  return def ? { effectId: m[1], paramKey: m[2], def } : undefined;
}

/** Problems with an instance; empty array means buildable. */
export function validateEffectInstance(instance: EffectInstance): string[] {
  const issues: string[] = [];
  if (!instance || typeof instance !== "object") return ["effect instance must be an object"];
  const def = EFFECTS.find((e) => e.id === instance.effectId);
  if (!def) return [`unknown effect "${instance.effectId}"`];
  for (const [key, value] of Object.entries(instance.params ?? {})) {
    const param = def.params.find((p) => p.key === key);
    if (!param) { issues.push(`unknown param "${key}" for effect "${def.id}"`); continue; }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push(`param "${key}" must be a finite number`);
    } else if (value < param.min || value > param.max) {
      issues.push(`param "${key}"=${value} outside ${param.min}..${param.max}`);
    } else if (param.integer && !Number.isInteger(value)) {
      issues.push(`param "${key}" must be an integer`);
    }
  }
  if (instance.startMs !== undefined && (!Number.isFinite(instance.startMs) || instance.startMs < 0)) {
    issues.push("startMs must be >= 0");
  }
  if (instance.endMs !== undefined
    && (!Number.isFinite(instance.endMs) || instance.endMs <= (instance.startMs ?? 0))) {
    issues.push("endMs must be after startMs");
  }
  return issues;
}

export function assertValidEffectInstance(instance: EffectInstance): void {
  const issues = validateEffectInstance(instance);
  if (issues.length > 0) {
    throw new Error(`invalid effect "${instance?.effectId}": ${issues.join("; ")}`);
  }
}

/** Params with defaults filled (validated). */
export function resolvedEffectParams(instance: EffectInstance): Record<string, number> {
  assertValidEffectInstance(instance);
  const def = getEffect(instance.effectId);
  const out: Record<string, number> = {};
  for (const param of def.params) out[param.key] = instance.params?.[param.key] ?? param.defaultValue;
  return out;
}

const enableSuffix = (instance: EffectInstance): string => {
  if (instance.startMs === undefined && instance.endMs === undefined) return "";
  const a = ((instance.startMs ?? 0) / 1000).toFixed(3);
  const b = instance.endMs === undefined ? "1e9" : (instance.endMs / 1000).toFixed(3);
  return `:enable='between(t,${a},${b})'`;
};

/**
 * Chain filters for one instance. Keyframed params (when `keyframes`
 * carries effect.<id>.<param>) become expressions. Throws for glow
 * (needsGraph) — use effectsGraphFragment for a mixed stack.
 */
export function effectChainFilters(
  instance: EffectInstance,
  ctx: EffectContext,
  keyframes?: readonly (Keyframe | NumericKeyframe)[],
): string[] {
  const def = getEffect(instance.effectId);
  if (def.needsGraph) throw new Error(`effect "${def.id}" needs effectsGraphFragment (split/blend)`);
  const resolved = resolvedEffectParams(instance);
  const values: ParamValues = {};
  for (const param of def.params) {
    const property = effectParamProperty(def.id, param.key);
    values[param.key] = param.keyframeable !== false && hasKeyframes(keyframes, property)
      ? `'${keyframeExpression(keyframes, property, resolved[param.key])}'`
      : resolved[param.key];
  }
  const enable = enableSuffix(instance);
  return def.build(values, ctx).map((f) => f + enable);
}

export interface EffectsGraphOptions {
  inLabel: string;
  outLabel: string;
  /** Unique label prefix, e.g. "fx0_". */
  labelPrefix: string;
  width: number;
  height: number;
  keyframes?: readonly (Keyframe | NumericKeyframe)[];
}

/**
 * Labelled graph fragment applying an effect stack in order.
 * Returns graph lines to push into filter_complex; the result is on
 * outLabel. An empty/disabled stack is a single `null` passthrough.
 */
export function effectsGraphFragment(
  instances: readonly EffectInstance[],
  opts: EffectsGraphOptions,
): { graph: string[]; outLabel: string } {
  const active = instances.filter((i) => i.enabled !== false);
  for (const instance of active) assertValidEffectInstance(instance);
  if (active.length === 0) {
    return { graph: [`[${opts.inLabel}]null[${opts.outLabel}]`], outLabel: opts.outLabel };
  }
  const graph: string[] = [];
  let current = opts.inLabel;
  active.forEach((instance, i) => {
    const last = i === active.length - 1;
    const next = last ? opts.outLabel : `${opts.labelPrefix}${i}`;
    const def = getEffect(instance.effectId);
    if (def.id === "glow") {
      const p = resolvedEffectParams(instance);
      const base = `${opts.labelPrefix}${i}base`, blur = `${opts.labelPrefix}${i}blur`;
      const enable = enableSuffix(instance);
      graph.push(`[${current}]split[${base}][${blur}]`);
      graph.push(`[${blur}]gblur=sigma=${trimNum(p.sigma)},eq=brightness=${trimNum(p.brightness)}[${blur}g]`);
      graph.push(`[${base}][${blur}g]blend=all_mode=screen:all_opacity=${trimNum(p.opacity)}${enable}[${next}]`);
    } else {
      const filters = effectChainFilters(instance, opts, opts.keyframes);
      graph.push(`[${current}]${filters.join(",")}[${next}]`);
    }
    current = next;
  });
  return { graph, outLabel: opts.outLabel };
}
