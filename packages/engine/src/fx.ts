/**
 * THE render integration hook for titles + effects + speed + keyframes.
 * Parent: splice this into engine/src/render.ts; nothing here edits it.
 *
 * Per picture clip, after the existing trim/setpts/fit/grade chain has
 * produced a labelled stream at output size (call it `[v0]`), and the
 * clip's trimmed audio is `[a0]`:
 *
 *   import { clipFxGraphFragment } from "./fx.ts";
 *   const fx = clipFxGraphFragment({
 *     videoIn: "v0", audioIn: hasAudio ? "a0" : undefined,
 *     labelPrefix: `fx${clipIndex}_`,
 *     width, height, fps,
 *     sourceDurationMs: clip.durationMs,
 *     speedRamp: clipFx?.speedRamp,       // optional
 *     effects: clipFx?.effects,           // optional EffectInstance[]
 *     keyframes: clip.keyframes,          // opacity/scale/position/effect.*
 *     baseOpacity: clip.opacity,
 *   });
 *   graph.push(...fx.graph);
 *   // Use fx.videoOut where "v0" was used, fx.audioOut for the audio
 *   // stem, and fx.outputDurationMs as the clip's timeline duration
 *   // (speed ramps change it; without a ramp it equals the source).
 *
 * Order inside the fragment: speed retime -> scale/position keyframes
 * -> effects (enable windows + effect-param keyframes are in OUTPUT
 * time, i.e. after retiming) -> opacity keyframes.
 *
 * Titles are timeline-level, not per-clip: after captions burn-in,
 *   import { titlesToAss } from "../../captions/src/titles.ts";
 *   write titlesToAss(cards, width, height) to a temp file and append
 *   `[${videoOut}]subtitles=filename='${escapeFilterValue(path)}'[vtitle]`
 * or merge via titleAssParts() into the captions ASS (see titles.ts).
 */
import type { Keyframe } from "../../core-ir/src/types.ts";
import { effectsGraphFragment, type EffectInstance } from "./effects.ts";
import {
  hasKeyframes, opacityKeyframeFilters, scalePositionKeyframeFilter,
  type NumericKeyframe,
} from "./keyframes.ts";
import { speedGraphFragment, type SpeedRamp } from "./speed.ts";

export interface ClipFxOptions {
  videoIn: string;
  audioIn?: string;
  /** Unique label prefix per clip, e.g. "fx0_". */
  labelPrefix: string;
  width: number;
  height: number;
  fps?: number;
  sourceDurationMs: number;
  speedRamp?: SpeedRamp;
  effects?: readonly EffectInstance[];
  keyframes?: readonly (Keyframe | NumericKeyframe)[];
  baseOpacity?: number;
}

export interface ClipFxFragment {
  graph: string[];
  videoOut: string;
  audioOut?: string;
  /** Timeline duration after retiming (= source when no ramp). */
  outputDurationMs: number;
}

export function clipFxGraphFragment(opts: ClipFxOptions): ClipFxFragment {
  const graph: string[] = [];
  let video = opts.videoIn;
  let audio = opts.audioIn;
  let outputDurationMs = opts.sourceDurationMs;
  const p = opts.labelPrefix;

  if (opts.speedRamp) {
    const frag = speedGraphFragment(opts.speedRamp, {
      videoIn: video, audioIn: audio, labelPrefix: `${p}sp_`,
      sourceDurationMs: opts.sourceDurationMs, fps: opts.fps,
    });
    graph.push(...frag.graph);
    video = frag.videoOut;
    audio = frag.audioOut ?? audio;
    outputDurationMs = frag.outputDurationMs;
  }

  const scaleFilters = scalePositionKeyframeFilter(opts.keyframes, opts.width, opts.height);
  if (scaleFilters.length > 0) {
    graph.push(`[${video}]${scaleFilters.join(",")}[${p}scale]`);
    video = `${p}scale`;
  }

  if (opts.effects && opts.effects.some((e) => e.enabled !== false)) {
    const frag = effectsGraphFragment(opts.effects, {
      inLabel: video, outLabel: `${p}effects`, labelPrefix: `${p}fx_`,
      width: opts.width, height: opts.height, keyframes: opts.keyframes,
    });
    graph.push(...frag.graph);
    video = frag.outLabel;
  }

  const opacityFilters = opacityKeyframeFilters(opts.keyframes, opts.baseOpacity ?? 1);
  if (opacityFilters.length > 0) {
    graph.push(`[${video}]${opacityFilters.join(",")}[${p}opacity]`);
    video = `${p}opacity`;
  }

  if (video === opts.videoIn) {
    // Nothing to do: still emit a passthrough so callers can always
    // reference videoOut/audioOut uniformly.
    graph.push(`[${video}]null[${p}vout]`);
    video = `${p}vout`;
    if (audio) {
      graph.push(`[${audio}]anull[${p}aout]`);
      audio = `${p}aout`;
    }
  }

  return { graph, videoOut: video, audioOut: audio, outputDurationMs };
}

/** True when a clip carries any fx this fragment would apply. */
export function clipHasFx(opts: Pick<ClipFxOptions, "speedRamp" | "effects" | "keyframes" | "baseOpacity">): boolean {
  if (opts.speedRamp) return true;
  if (opts.effects?.some((e) => e.enabled !== false)) return true;
  if ((opts.baseOpacity ?? 1) < 0.999) return true;
  return ["opacity", "scale", "position.x", "position.y"].some(
    (property) => hasKeyframes(opts.keyframes, property),
  );
}
