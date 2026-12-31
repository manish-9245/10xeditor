/**
 * Multi-track compositor model: PiP/overlay transforms, blend modes and
 * transitions between adjacent clips.
 *
 * Additive model (core-ir Clip has no transform/transition fields): a clip
 * carries compositing either as keyframes — "composite.x" | "composite.y"
 * (top-left, frame fractions), "composite.scale" (width as a frame
 * fraction; height follows source aspect), "composite.blend" (string),
 * "transition.kind" (string, on the *incoming* clip) and
 * "transition.durationMs" — or via RenderRequest.composite[clipId].
 * Clip.opacity is the layer opacity. Tracks composite bottom-to-top in
 * timeline order; the first video track is the picture track.
 *
 * Transitions are centred on the cut and preserve total duration: the
 * outgoing clip extends half the duration past the cut (source handle, or
 * a freeze of its last frame) while the incoming clip pre-rolls half the
 * duration before it (source handle, or a freeze of its first frame), so
 * both clips' content stays in sync with audio/captions at the cut.
 */
import type { Clip } from "../../core-ir/src/types.ts";
import { keyFromClip, maskFromClip, type KeySpec, type ShapeMask } from "./mask.ts";

export type TransitionKind = "crossfade" | "dip-to-black" | "slide" | "wipe" | "zoom";
export const TRANSITION_KINDS: TransitionKind[] = ["crossfade", "dip-to-black", "slide", "wipe", "zoom"];

/** Blend modes ffmpeg's blend filter supports that map to editor names. */
export const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "difference", "exclusion", "addition", "subtract", "divide", "dodge",
  "burn", "hardlight", "softlight", "vividlight", "linearlight",
  "pinlight", "hardmix", "average", "negation", "reflect", "glow",
  "phoenix", "geometric", "harmonic", "bleach", "stain", "hardoverlay",
] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

export interface ClipTransform {
  /** Top-left as frame fractions (may be negative / >1 for off-frame). */
  x?: number; y?: number;
  /** Width as a frame fraction; height follows the source aspect. */
  scale?: number;
}

export interface ClipTransition { kind: TransitionKind; durationMs: number }

export interface ClipCompositeSpec {
  transform?: ClipTransform;
  blendMode?: BlendMode | string;
  opacity?: number;
  transition?: ClipTransition;
  mask?: ShapeMask;
  key?: KeySpec;
}

export interface ResolvedComposite {
  transform: ClipTransform;
  blendMode: BlendMode;
  opacity: number;
  transition?: ClipTransition;
  mask?: ShapeMask;
  key?: KeySpec;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function sanitizeBlendMode(mode: string | undefined): BlendMode {
  const m = (mode ?? "normal").toLowerCase().replace(/[\s_-]/g, "");
  const aliases: Record<string, BlendMode> = {
    add: "addition", linearDodge: "addition", colordodge: "dodge",
    colorburn: "burn", hardLight: "hardlight", softLight: "softlight",
  };
  if (aliases[m]) return aliases[m];
  return (BLEND_MODES as readonly string[]).includes(m) ? (m as BlendMode) : "normal";
}

export function sanitizeTransition(t: ClipTransition | undefined): ClipTransition | undefined {
  if (!t || !TRANSITION_KINDS.includes(t.kind) || !finite(t.durationMs) || t.durationMs <= 0) return undefined;
  return { kind: t.kind, durationMs: clamp(Math.round(t.durationMs), 40, 10_000) };
}

function kf(clip: Clip, property: string): number | string | undefined {
  let value: number | string | undefined;
  for (const k of clip.keyframes ?? []) if (k.property === property) value = k.value;
  return value;
}
const kfNum = (clip: Clip, p: string) => { const v = kf(clip, p); return finite(v) ? v : undefined; };
const kfStr = (clip: Clip, p: string) => { const v = kf(clip, p); return typeof v === "string" ? v : undefined; };

/** Resolve a clip's compositing spec: explicit override wins over keyframes. */
export function compositeFromClip(clip: Clip, override?: ClipCompositeSpec): ResolvedComposite {
  const kindRaw = kfStr(clip, "transition.kind")?.toLowerCase().replace(/_/g, "-");
  const kind = (kindRaw === "fade" || kindRaw === "dissolve" ? "crossfade"
    : kindRaw === "dip" || kindRaw === "fadeblack" ? "dip-to-black" : kindRaw) as TransitionKind;
  const fromKeyframes: ClipCompositeSpec = {
    transform: {
      x: kfNum(clip, "composite.x"), y: kfNum(clip, "composite.y"),
      scale: kfNum(clip, "composite.scale"),
    },
    blendMode: kfStr(clip, "composite.blend"),
    transition: TRANSITION_KINDS.includes(kind)
      ? { kind, durationMs: kfNum(clip, "transition.durationMs") ?? 500 } : undefined,
    mask: maskFromClip(clip),
    key: keyFromClip(clip),
  };
  const t = { ...fromKeyframes.transform, ...override?.transform };
  return {
    transform: {
      x: finite(t.x) ? clamp(t.x, -2, 3) : undefined,
      y: finite(t.y) ? clamp(t.y, -2, 3) : undefined,
      scale: finite(t.scale) ? clamp(t.scale, 0.01, 4) : undefined,
    },
    blendMode: sanitizeBlendMode(override?.blendMode ?? fromKeyframes.blendMode),
    opacity: clamp(override?.opacity ?? clip.opacity ?? 1, 0, 1),
    transition: sanitizeTransition(override?.transition ?? fromKeyframes.transition),
    mask: override?.mask ?? fromKeyframes.mask,
    key: override?.key ?? fromKeyframes.key,
  };
}

export interface CompositeBox { x: number; y: number; width: number; height: number; fullFrame: boolean }

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * Pixel box a clip occupies. No scale = full frame. With a scale but no
 * position, PiP convention: bottom-right with a 4% margin.
 */
export function compositeBox(
  transform: ClipTransform, frameW: number, frameH: number, sourceAspect?: number,
): CompositeBox {
  if (!finite(transform.scale)) {
    return { x: Math.round((transform.x ?? 0) * frameW), y: Math.round((transform.y ?? 0) * frameH), width: frameW, height: frameH, fullFrame: true };
  }
  const width = even(transform.scale * frameW);
  const aspect = finite(sourceAspect) && sourceAspect > 0 ? sourceAspect : frameW / frameH;
  const height = even(width / aspect);
  const margin = Math.round(frameW * 0.04);
  return {
    x: finite(transform.x) ? Math.round(transform.x * frameW) : frameW - width - margin,
    y: finite(transform.y) ? Math.round(transform.y * frameH) : frameH - height - margin,
    width, height, fullFrame: false,
  };
}

export interface TransitionPlan {
  kind: TransitionKind;
  durationMs: number;
  /** Timeline window the transition occupies (centred on the cut). */
  windowStartMs: number; windowEndMs: number; cutMs: number;
  /** Incoming clip pre-roll / outgoing clip extension (0 for dip-to-black). */
  preRollMs: number; extendMs: number;
  /** Alpha fade durations: incoming fade-in, outgoing fade-out. */
  fadeInMs: number; fadeOutMs: number;
}

/**
 * Plan a transition centred on `cutMs`, clamped so it fits inside both
 * clips (and does not start before 0). Dip-to-black fades the outgoing
 * clip out over the first half and the incoming in over the second, with
 * no handle consumption; the others overlap handles for the full window.
 */
export function planTransition(
  transition: ClipTransition, cutMs: number,
  outgoingDurationMs: number, incomingDurationMs: number,
): TransitionPlan {
  const maxDur = Math.max(0, Math.min(transition.durationMs, outgoingDurationMs * 2, incomingDurationMs * 2, cutMs * 2 || transition.durationMs));
  const durationMs = Math.max(0, Math.min(maxDur, transition.durationMs));
  const half = durationMs / 2;
  const dip = transition.kind === "dip-to-black";
  return {
    kind: transition.kind, durationMs, cutMs,
    windowStartMs: cutMs - half, windowEndMs: cutMs + half,
    preRollMs: dip ? 0 : half, extendMs: dip ? 0 : half,
    fadeInMs: dip ? half : transition.kind === "crossfade" ? durationMs : 0,
    fadeOutMs: dip ? half : 0,
  };
}

const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);
const esc = (expr: string) => expr.replace(/,/g, "\\,");

/**
 * Overlay filtergraph line compositing `top` onto `base` for a time
 * window. Position may be an ffmpeg expression in t (slide transitions).
 */
export function overlayLine(
  base: string, top: string, out: string,
  pos: { x: number | string; y: number | string },
  window: { startMs: number; endMs: number },
): string {
  const x = typeof pos.x === "number" ? String(Math.round(pos.x)) : `'${esc(pos.x)}'`;
  const y = typeof pos.y === "number" ? String(Math.round(pos.y)) : `'${esc(pos.y)}'`;
  return `[${base}][${top}]overlay=x=${x}:y=${y}` +
    `:enable='between(t,${sec(window.startMs)},${sec(window.endMs)})':eof_action=pass,format=yuv420p[${out}]`;
}

/** Slide-in position expression: from off-frame right to the box x. */
export function slideXExpression(box: CompositeBox, frameW: number, plan: TransitionPlan): string {
  const start = sec(plan.windowStartMs), dur = sec(Math.max(1, plan.durationMs));
  // progress 0..1 across the window; x interpolates frameW -> box.x, then holds.
  return `${frameW}+(${box.x - frameW})*clip((t-${start})/${dur},0,1)`;
}

/**
 * Wipe alpha chain fragment (applied in segment time, where the segment
 * starts at the window start): reveals left-to-right across the window.
 */
export function wipeFilterChain(plan: TransitionPlan): string[] {
  const dur = sec(Math.max(1, plan.durationMs));
  return [
    "format=rgba",
    `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${esc(`alpha(X,Y)*lt(X,W*clip(T/${dur},0,1))`)}'`,
    "format=yuva420p",
  ];
}

/**
 * Zoom scale chain fragment (segment time): scales the already-box-sized
 * segment from 20% to 100% across the window; overlay centres it on the box.
 */
export function zoomFilterChain(box: CompositeBox, plan: TransitionPlan): string[] {
  const dur = sec(Math.max(1, plan.durationMs));
  const p = `0.2+0.8*clip(t/${dur},0,1)`;
  return [
    `scale=w='max(2,${box.width}*(${p}))':h='max(2,${box.height}*(${p}))':eval=frame`,
  ];
}

/** Neutral pad colour per blend mode (area outside a PiP box). */
export function blendNeutralColor(mode: BlendMode): string {
  switch (mode) {
    case "multiply": case "darken": case "burn": case "divide": return "white";
    case "overlay": case "hardlight": case "softlight": case "vividlight":
    case "linearlight": case "pinlight": case "hardoverlay": return "0x808080";
    default: return "black"; // screen, lighten, addition, difference, …
  }
}
