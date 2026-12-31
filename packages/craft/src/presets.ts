/**
 * Taste presets and per-format restraint budgets — human craft as code.
 *
 * Thresholds marked [default] are starting points to tune with evals on
 * real footage, not universal laws; caption/loudness figures follow
 * published Netflix/BBC/EBU/Spotify/Apple guidance. See
 * docs/human-craft.md for the summary and enforcement guidance.
 *
 * Core principle (§0): restraint is the tell. AI edits do too much, too
 * uniformly. Every preset/budget here is a *cap*, not a target to hit.
 */

export type PresetName = "natural" | "punchy" | "cinematic" | "retention";
export type FormatName =
  | "talking-head" | "podcast" | "short-form" | "montage" | "photo" | "music";
export type Orientation = "landscape" | "vertical";
export type Severity = "hard" | "warn" | "info";

export interface Violation {
  code: string;
  severity: Severity;
  message: string;
  /** Measured value that triggered the violation, when numeric. */
  value?: number;
  /** Limit it was measured against, when numeric. */
  limit?: number;
  /** Index into the input array (cue, cut, pause, ...) when applicable. */
  index?: number;
  atMs?: number;
}

export interface HumanisationAmounts {
  /** Kick/downbeats stay anchored: 0..this many ms late, never early. */
  kickAnchorMaxMs: number;
  /** Snare backbeat laid back by ~this many ms (research: +4..+12). */
  snareLaybackMs: number;
  /** Extra delay on offbeat hats (swing), ms. */
  hatSwingMs: number;
  /** Patterned hat variation around the swing, ±ms (research: 6-14). */
  hatVariationMs: number;
  /** Chord strum/roll spread across notes, ms (research: 8-28). */
  strumSpreadMs: number;
  /** Melody microtiming magnitude, ±ms (research: 5-12). */
  melodyMicroMs: number;
  /** 0 = flat velocity, 1 = full accent/ghost contrast. */
  velocityContrast: number;
}

export interface TastePreset {
  name: PresetName;
  label: string;
  description: string;
  cutDensityPerMin: { min: number; max: number };
  minShotMs: number;
  /** Shot-length coefficient of variation floor (research §1.1). */
  shotLengthCvMin: number;
  silence: {
    /** Residual pause floor between sentences. Never zero. */
    residualPauseFloorMs: number;
    /** Pauses longer than this are candidates for shortening (to floor). */
    shortenPauseAboveMs: number;
    /** Attenuate loud breaths by this much instead of deleting (dB, <0). */
    breathAttenuationDb: number;
    /** Keep at least this many fillers per 45 s of natural speech. */
    fillerKeepPer45s: number;
    /** Max share of detected fillers that may be removed (0-1). */
    fillerMaxRemovalRatio: number;
  };
  captions: {
    style: "plain" | "karaoke" | "minimal";
    caseStyle: "sentence" | "sentence-emphasis";
    targetCps: number;
    maxCps: number;
    charsPerLine: number;
    charsPerLineVertical: number;
    maxLines: number;
    maxLinesVertical: number;
    minCueMs: number;
    maxCueMs: number;
    /** Emphasis (highlight/animated) words allowed per cue. */
    emphasisWordsPerCue: number;
  };
  grade: {
    /** Overall look intensity 0-1. */
    intensity: number;
    /** LUT strength applied by default (research §3: 50-70%, ~60%). */
    lutIntensityDefault: number;
    /** Above this, a look needs diff approval / QC warning. */
    lutIntensityCap: number;
    /** Saturation multiplier delta vs camera default (e.g. -0.05 = -5%). */
    saturationDelta: number;
    /** Saturation multiplier ceiling (1 = neutral). */
    saturationCap: number;
    /** Contrast multiplier ceiling (1 = neutral). */
    contrastCap: number;
    /** Split-tone (teal-orange) strength ceiling 0-1. */
    splitToneCap: number;
  };
  music: {
    duckDb: number;
    duckAttackMs: number;
    duckReleaseMs: number;
    humanisation: HumanisationAmounts;
    lufsTargetSocial: number;
    lufsTargetPodcast: number;
    truePeakMaxDbtp: number;
  };
  zoom: {
    maxPunchesPerMin: number;
    /** Punch-in scale range; <1.10 reads as a dropped frame (§1.4). */
    punchInMinScale: number;
    punchInMaxScale: number;
    /** Absolute reframe scale ceiling; stronger only for a key line. */
    maxScale: number;
    /** Active-speaker reframe switch delay (podcast, §7). */
    reframeSwitchDelayMs: number;
  };
  patternInterruptMinIntervalMs: number;
  sfxPerMinMax: number;
  /** Share of dialogue picture cuts that should be J or L cuts (§1.3). */
  jlCutShareTarget: number;
}

const CAPTION_BASE = {
  targetCps: 17, maxCps: 20, charsPerLine: 42, charsPerLineVertical: 25,
  maxLines: 2, maxLinesVertical: 3, minCueMs: 830, maxCueMs: 7000,
  emphasisWordsPerCue: 1,
};

export const TASTE_PRESETS: Record<PresetName, TastePreset> = {
  natural: {
    name: "natural", label: "Natural",
    description: "Default. Selective, motivated edits; breaths and some fillers kept, plain sentence-case captions, balance+match+gentle curve.",
    cutDensityPerMin: { min: 4, max: 12 }, minShotMs: 1500, shotLengthCvMin: 0.35,
    silence: { residualPauseFloorMs: 250, shortenPauseAboveMs: 1500, breathAttenuationDb: -8, fillerKeepPer45s: 1, fillerMaxRemovalRatio: 0.7 },
    captions: { style: "plain", caseStyle: "sentence", ...CAPTION_BASE },
    grade: { intensity: 0.5, lutIntensityDefault: 0.6, lutIntensityCap: 0.7, saturationDelta: -0.05, saturationCap: 1.1, contrastCap: 1.15, splitToneCap: 0.35 },
    music: { duckDb: -9, duckAttackMs: 100, duckReleaseMs: 500, lufsTargetSocial: -14, lufsTargetPodcast: -16, truePeakMaxDbtp: -1,
      humanisation: { kickAnchorMaxMs: 3, snareLaybackMs: 8, hatSwingMs: 9, hatVariationMs: 8, strumSpreadMs: 16, melodyMicroMs: 8, velocityContrast: 0.7 } },
    zoom: { maxPunchesPerMin: 4, punchInMinScale: 1.1, punchInMaxScale: 1.2, maxScale: 1.3, reframeSwitchDelayMs: 450 },
    patternInterruptMinIntervalMs: 10000, sfxPerMinMax: 2, jlCutShareTarget: 0.4,
  },
  punchy: {
    name: "punchy", label: "Punchy",
    description: "Tighter and bolder than Natural without going full retention: shorter pauses, stronger punch-ins and grade, still inside every hard QC gate.",
    cutDensityPerMin: { min: 8, max: 20 }, minShotMs: 1000, shotLengthCvMin: 0.35,
    silence: { residualPauseFloorMs: 180, shortenPauseAboveMs: 800, breathAttenuationDb: -9, fillerKeepPer45s: 0.5, fillerMaxRemovalRatio: 0.85 },
    captions: { style: "plain", caseStyle: "sentence-emphasis", ...CAPTION_BASE },
    grade: { intensity: 0.7, lutIntensityDefault: 0.65, lutIntensityCap: 0.8, saturationDelta: 0.05, saturationCap: 1.2, contrastCap: 1.25, splitToneCap: 0.5 },
    music: { duckDb: -8, duckAttackMs: 80, duckReleaseMs: 400, lufsTargetSocial: -14, lufsTargetPodcast: -16, truePeakMaxDbtp: -1,
      humanisation: { kickAnchorMaxMs: 3, snareLaybackMs: 9, hatSwingMs: 11, hatVariationMs: 9, strumSpreadMs: 18, melodyMicroMs: 9, velocityContrast: 0.8 } },
    zoom: { maxPunchesPerMin: 6, punchInMinScale: 1.1, punchInMaxScale: 1.3, maxScale: 1.4, reframeSwitchDelayMs: 350 },
    patternInterruptMinIntervalMs: 6000, sfxPerMinMax: 3, jlCutShareTarget: 0.4,
  },
  cinematic: {
    name: "cinematic", label: "Cinematic",
    description: "Longer holds, J/L emphasis, film-emulation chain with grain last, sparse beat cuts, minimal captions, desaturated palette concentrated in 1-2 hue families.",
    cutDensityPerMin: { min: 3, max: 10 }, minShotMs: 2500, shotLengthCvMin: 0.4,
    silence: { residualPauseFloorMs: 350, shortenPauseAboveMs: 2500, breathAttenuationDb: -6, fillerKeepPer45s: 1, fillerMaxRemovalRatio: 0.5 },
    captions: { style: "minimal", caseStyle: "sentence", ...CAPTION_BASE, targetCps: 15 },
    grade: { intensity: 0.65, lutIntensityDefault: 0.6, lutIntensityCap: 0.75, saturationDelta: -0.1, saturationCap: 1.05, contrastCap: 1.2, splitToneCap: 0.45 },
    music: { duckDb: -12, duckAttackMs: 150, duckReleaseMs: 800, lufsTargetSocial: -14, lufsTargetPodcast: -16, truePeakMaxDbtp: -1,
      humanisation: { kickAnchorMaxMs: 2, snareLaybackMs: 10, hatSwingMs: 7, hatVariationMs: 6, strumSpreadMs: 22, melodyMicroMs: 10, velocityContrast: 0.6 } },
    zoom: { maxPunchesPerMin: 1, punchInMinScale: 1.1, punchInMaxScale: 1.15, maxScale: 1.2, reframeSwitchDelayMs: 600 },
    patternInterruptMinIntervalMs: 20000, sfxPerMinMax: 1, jlCutShareTarget: 0.6,
  },
  retention: {
    name: "retention", label: "Retention",
    description: "Shorts, opt-in only. Hook-first, 120 ms pause floor, karaoke captions, pattern-interrupt budget — CPS/skin/loudness QC stays hard.",
    cutDensityPerMin: { min: 12, max: 30 }, minShotMs: 700, shotLengthCvMin: 0.3,
    silence: { residualPauseFloorMs: 120, shortenPauseAboveMs: 500, breathAttenuationDb: -10, fillerKeepPer45s: 0, fillerMaxRemovalRatio: 0.95 },
    captions: { style: "karaoke", caseStyle: "sentence-emphasis", ...CAPTION_BASE },
    grade: { intensity: 0.75, lutIntensityDefault: 0.7, lutIntensityCap: 0.85, saturationDelta: 0.08, saturationCap: 1.25, contrastCap: 1.3, splitToneCap: 0.55 },
    music: { duckDb: -9, duckAttackMs: 50, duckReleaseMs: 300, lufsTargetSocial: -14, lufsTargetPodcast: -16, truePeakMaxDbtp: -1,
      humanisation: { kickAnchorMaxMs: 4, snareLaybackMs: 7, hatSwingMs: 12, hatVariationMs: 10, strumSpreadMs: 14, melodyMicroMs: 7, velocityContrast: 0.85 } },
    zoom: { maxPunchesPerMin: 8, punchInMinScale: 1.1, punchInMaxScale: 1.3, maxScale: 1.4, reframeSwitchDelayMs: 300 },
    patternInterruptMinIntervalMs: 4000, sfxPerMinMax: 4, jlCutShareTarget: 0.3,
  },
};

/** Policy objects are shared constants: freeze them deeply so mutating
 *  one format/preset can never change another's QC (order-dependence). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
deepFreeze(TASTE_PRESETS);

export const DEFAULT_PRESET: PresetName = "natural";
export function getPreset(name: PresetName = DEFAULT_PRESET): TastePreset {
  return TASTE_PRESETS[name];
}

/* ------------------------- restraint budgets ------------------------- */

export interface RestraintBudget {
  format: FormatName;
  /** null = not applicable to this format (photo/music). */
  maxCutsPerMin: number | null;
  minCutsPerMin: number | null;
  minShotMs: number | null;
  maxZoomPunchesPerMin: number | null;
  patternInterruptMinIntervalMs: number | null;
  sfxPerMinMax: number | null;
  shotLengthCvMin: number;
  /** Max share of montage cuts landing exactly on a beat (§1.5). */
  beatCutShareMax: number;
  /** Max share of B-roll inserts whose only job is hiding a jump cut. */
  brollCoverShareMax: number;
  brollMinMs: number;
  jlCutShareMin: number;
  caption: {
    targetCps: number; maxCps: number;
    charsPerLineLandscape: number; charsPerLineVertical: number;
    maxLinesLandscape: number; maxLinesVertical: number;
    minCueMs: number; maxCueMs: number;
    /** Caption centre-Y safe band, % of frame height. Below maxY is
     *  platform UI (hard violation); above minY covers the picture. */
    safeZoneYPct: Record<Orientation, { min: number; max: number }>;
    /** Vertical only: caption centre-X beyond this hits the right rail. */
    safeZoneMaxXPctVertical: number;
  };
  filler: { maxRemovalRatio: number; keepPer45s: number };
  silence: {
    residualPauseFloorMs: number;
    prePunchlineFloorMs: number;
    /** Attenuation window for loud breaths, dB. Deleting is not allowed. */
    breathAttenuationDb: { min: number; max: number };
    breathDeleteAllowed: false;
    silenceRatioRange: { min: number; max: number } | null;
  };
  grade: {
    lutIntensityDefault: number; lutIntensityCap: number;
    saturationCap: number; contrastCap: number; splitToneCap: number;
    skinDeviationWarnDeg: number; skinDeviationHardDeg: number;
  };
  photo: {
    textureRetentionWarn: number; textureRetentionHard: number;
    skinHueShiftWarnDeg: number; skinHueShiftHardDeg: number;
    haloProxyWarn: number; haloProxyHard: number;
  };
  /** Talking-head speech rate QC band (§1.7); null elsewhere. */
  wpmRange: { min: number; max: number } | null;
}

const CAPTION_BUDGET: RestraintBudget["caption"] = {
  targetCps: 17, maxCps: 20,
  charsPerLineLandscape: 42, charsPerLineVertical: 25,
  maxLinesLandscape: 2, maxLinesVertical: 3,
  minCueMs: 830, maxCueMs: 7000,
  // 9:16: 55-75% height, clear of bottom 20-25% UI (§2). Landscape:
  // lower-third band, clear of the very bottom edge.
  safeZoneYPct: { vertical: { min: 55, max: 75 }, landscape: { min: 70, max: 92 } },
  safeZoneMaxXPctVertical: 85,
};
function captionBudget(): RestraintBudget["caption"] {
  return {
    ...CAPTION_BUDGET,
    safeZoneYPct: {
      vertical: { ...CAPTION_BUDGET.safeZoneYPct.vertical },
      landscape: { ...CAPTION_BUDGET.safeZoneYPct.landscape },
    },
  };
}
const PHOTO_BUDGET: RestraintBudget["photo"] = {
  textureRetentionWarn: 0.7, textureRetentionHard: 0.6,
  skinHueShiftWarnDeg: 5, skinHueShiftHardDeg: 10,
  haloProxyWarn: 0.15, haloProxyHard: 0.3,
};
const GRADE_BASE = { skinDeviationWarnDeg: 6, skinDeviationHardDeg: 12 };

export const RESTRAINT_BUDGETS: Record<FormatName, RestraintBudget> = {
  "talking-head": {
    format: "talking-head", maxCutsPerMin: 12, minCutsPerMin: 4, minShotMs: 1500,
    maxZoomPunchesPerMin: 4, patternInterruptMinIntervalMs: 10000, sfxPerMinMax: 2,
    shotLengthCvMin: 0.35, beatCutShareMax: 0.5, brollCoverShareMax: 0.3, brollMinMs: 1200,
    jlCutShareMin: 0.4, caption: captionBudget(),
    filler: { maxRemovalRatio: 0.7, keepPer45s: 1 },
    silence: { residualPauseFloorMs: 200, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: { min: 0.05, max: 0.12 } },
    grade: { lutIntensityDefault: 0.6, lutIntensityCap: 0.7, saturationCap: 1.1, contrastCap: 1.15, splitToneCap: 0.35, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: { min: 140, max: 210 },
  },
  podcast: {
    format: "podcast", maxCutsPerMin: 8, minCutsPerMin: 2, minShotMs: 2500,
    maxZoomPunchesPerMin: 2, patternInterruptMinIntervalMs: 20000, sfxPerMinMax: 1,
    shotLengthCvMin: 0.35, beatCutShareMax: 0.5, brollCoverShareMax: 0.3, brollMinMs: 1200,
    jlCutShareMin: 0.4, caption: captionBudget(),
    filler: { maxRemovalRatio: 0.6, keepPer45s: 1 },
    silence: { residualPauseFloorMs: 250, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: { min: 0.06, max: 0.14 } },
    grade: { lutIntensityDefault: 0.6, lutIntensityCap: 0.7, saturationCap: 1.1, contrastCap: 1.15, splitToneCap: 0.35, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: null,
  },
  "short-form": {
    format: "short-form", maxCutsPerMin: 30, minCutsPerMin: 12, minShotMs: 700,
    maxZoomPunchesPerMin: 8, patternInterruptMinIntervalMs: 4000, sfxPerMinMax: 4,
    shotLengthCvMin: 0.3, beatCutShareMax: 0.5, brollCoverShareMax: 0.3, brollMinMs: 1200,
    jlCutShareMin: 0.3, caption: captionBudget(),
    filler: { maxRemovalRatio: 0.95, keepPer45s: 0 },
    silence: { residualPauseFloorMs: 120, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: { min: 0.03, max: 0.08 } },
    grade: { lutIntensityDefault: 0.7, lutIntensityCap: 0.85, saturationCap: 1.25, contrastCap: 1.3, splitToneCap: 0.55, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: { min: 140, max: 230 },
  },
  montage: {
    format: "montage", maxCutsPerMin: 30, minCutsPerMin: 6, minShotMs: 600,
    maxZoomPunchesPerMin: 4, patternInterruptMinIntervalMs: 4000, sfxPerMinMax: 4,
    shotLengthCvMin: 0.35, beatCutShareMax: 0.5, brollCoverShareMax: 0.3, brollMinMs: 800,
    jlCutShareMin: 0, caption: captionBudget(),
    filler: { maxRemovalRatio: 1, keepPer45s: 0 },
    silence: { residualPauseFloorMs: 120, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: null },
    grade: { lutIntensityDefault: 0.6, lutIntensityCap: 0.8, saturationCap: 1.2, contrastCap: 1.25, splitToneCap: 0.5, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: null,
  },
  photo: {
    format: "photo", maxCutsPerMin: null, minCutsPerMin: null, minShotMs: null,
    maxZoomPunchesPerMin: null, patternInterruptMinIntervalMs: null, sfxPerMinMax: null,
    shotLengthCvMin: 0, beatCutShareMax: 1, brollCoverShareMax: 1, brollMinMs: 0,
    jlCutShareMin: 0, caption: captionBudget(),
    filler: { maxRemovalRatio: 1, keepPer45s: 0 },
    silence: { residualPauseFloorMs: 250, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: null },
    grade: { lutIntensityDefault: 0.6, lutIntensityCap: 0.7, saturationCap: 1.1, contrastCap: 1.15, splitToneCap: 0.35, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: null,
  },
  music: {
    format: "music", maxCutsPerMin: null, minCutsPerMin: null, minShotMs: null,
    maxZoomPunchesPerMin: null, patternInterruptMinIntervalMs: null, sfxPerMinMax: null,
    shotLengthCvMin: 0, beatCutShareMax: 1, brollCoverShareMax: 1, brollMinMs: 0,
    jlCutShareMin: 0, caption: captionBudget(),
    filler: { maxRemovalRatio: 1, keepPer45s: 0 },
    silence: { residualPauseFloorMs: 250, prePunchlineFloorMs: 400, breathAttenuationDb: { min: -10, max: -6 }, breathDeleteAllowed: false, silenceRatioRange: null },
    grade: { lutIntensityDefault: 0.6, lutIntensityCap: 0.7, saturationCap: 1.1, contrastCap: 1.15, splitToneCap: 0.35, ...GRADE_BASE },
    photo: { ...PHOTO_BUDGET }, wpmRange: null,
  },
};

deepFreeze(RESTRAINT_BUDGETS);

export function getBudget(format: FormatName): RestraintBudget {
  return RESTRAINT_BUDGETS[format];
}

/** Default format paired with each preset when the caller names only one. */
export const PRESET_DEFAULT_FORMAT: Record<PresetName, FormatName> = {
  natural: "talking-head", punchy: "talking-head",
  cinematic: "montage", retention: "short-form",
};
