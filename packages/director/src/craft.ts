/**
 * Human-craft defaults for the Director (research §7-§9): taste presets,
 * restraint budgets and confidence thresholds. These live behind an options
 * object so the coordinator can wire the same shape from @10xeditor/craft
 * when that package lands — Director code only depends on CraftOptions.
 */
export type TastePreset = "natural" | "retention" | "cinematic" | "podcast";

export interface CraftOptions {
  preset?: TastePreset;
  /** Residual pause kept between sentences, ms. */
  pauseFloorMs?: number;
  /** Restraint budget: max planned cuts per minute. */
  maxCutsPerMinute?: number;
  /** Restraint budget: max punch-ins per minute. */
  maxPunchInsPerMinute?: number;
  /** Preserve some fillers in long-form (isolated "um" is human). */
  preserveFillerDensity?: boolean;
  /** Caption reading-speed target / hard ceiling, chars per second. */
  captionTargetCps?: number;
  captionMaxCps?: number;
  /** Steps below this confidence are diff-flagged; approval must acknowledge. */
  confidenceThreshold?: number;
  /** Grade saturation cap (skin protection). */
  maxGradeSaturation?: number;
  /** LUT strength cap. */
  maxLutIntensity?: number;
  /** Music duck under speech, dB (render-time; carried in plan params). */
  musicDuckDb?: number;
  /** Loudness targets by destination. */
  socialLufs?: number;
  podcastLufs?: number;
  truePeakCeilingDbtp?: number;
}

export type ResolvedCraft = Required<CraftOptions>;

export const TASTE_PRESETS: Record<TastePreset, ResolvedCraft> = {
  // Default: restraint first. Pause floor 250ms, gentle grade, plain captions.
  natural: {
    preset: "natural", pauseFloorMs: 250, maxCutsPerMinute: 12, maxPunchInsPerMinute: 4,
    preserveFillerDensity: true, captionTargetCps: 17, captionMaxCps: 20,
    confidenceThreshold: 0.7, maxGradeSaturation: 1.25, maxLutIntensity: 0.6,
    musicDuckDb: -9, socialLufs: -14, podcastLufs: -16, truePeakCeilingDbtp: -1,
  },
  // Shorts, opt-in: tighter pauses and denser cuts, QC hard gates unchanged.
  retention: {
    preset: "retention", pauseFloorMs: 120, maxCutsPerMinute: 30, maxPunchInsPerMinute: 8,
    preserveFillerDensity: false, captionTargetCps: 17, captionMaxCps: 20,
    confidenceThreshold: 0.7, maxGradeSaturation: 1.25, maxLutIntensity: 0.6,
    musicDuckDb: -9, socialLufs: -14, podcastLufs: -16, truePeakCeilingDbtp: -1,
  },
  cinematic: {
    preset: "cinematic", pauseFloorMs: 250, maxCutsPerMinute: 10, maxPunchInsPerMinute: 1,
    preserveFillerDensity: true, captionTargetCps: 17, captionMaxCps: 20,
    confidenceThreshold: 0.7, maxGradeSaturation: 1.15, maxLutIntensity: 0.6,
    musicDuckDb: -12, socialLufs: -14, podcastLufs: -16, truePeakCeilingDbtp: -1,
  },
  podcast: {
    preset: "podcast", pauseFloorMs: 250, maxCutsPerMinute: 8, maxPunchInsPerMinute: 2,
    preserveFillerDensity: true, captionTargetCps: 17, captionMaxCps: 20,
    confidenceThreshold: 0.7, maxGradeSaturation: 1.25, maxLutIntensity: 0.5,
    musicDuckDb: -9, socialLufs: -14, podcastLufs: -16, truePeakCeilingDbtp: -1,
  },
};

export function resolveCraft(opts: CraftOptions = {}): ResolvedCraft {
  const base = TASTE_PRESETS[opts.preset ?? "natural"] ?? TASTE_PRESETS.natural;
  // An explicitly-undefined override must not erase a preset default:
  // the result is Required<CraftOptions>, so every field stays defined.
  const overrides = Object.fromEntries(
    Object.entries(opts).filter(([, v]) => v !== undefined),
  ) as CraftOptions;
  return { ...base, ...overrides, preset: opts.preset ?? base.preset };
}
