/**
 * Caption, colour, photo and loudness QC (research §§2-5, 9).
 * Pure checks over plain inputs so seeded defects can be unit-tested
 * without media files. Severities follow §9: hard = block export or
 * require explicit override; warn = diff badge.
 */
import {
  getBudget, getPreset,
  type FormatName, type Orientation, type PresetName, type Violation,
} from "./presets.ts";
import type { Rgb } from "../../core-ir/src/index.ts";

/**
 * Non-finite probe values must fail the gate, never slip past threshold
 * comparisons (every comparison with NaN is false). Each invalid
 * measurement is a hard violation; its threshold check is then skipped.
 */
function flagNonFinite(
  violations: Violation[],
  fields: Array<[string, number | undefined]>,
  index?: number,
): void {
  for (const [field, value] of fields) {
    if (value !== undefined && !Number.isFinite(value)) {
      violations.push({
        code: "qc.invalid-measurement", severity: "hard", index,
        message: `Measurement ${field} is ${value}; a failed probe must not pass QC — re-measure before export.`,
        value,
      });
    }
  }
}
const isFiniteNum = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v);

/* ------------------------------ captions ------------------------------ */

export interface CaptionCue {
  text: string;
  startMs: number;
  endMs: number;
  /** Pre-wrapped lines; derived from text newlines when absent. */
  lines?: string[];
  /** Caption centre position, % of frame. Checked against safe zones. */
  xPct?: number;
  yPct?: number;
  /** Words given emphasis animation/highlight in this cue. */
  emphasisWords?: number;
}
export interface CaptionQcResult {
  violations: Violation[];
  metrics: { cueCount: number; maxCps: number; meanCps: number; maxCharsPerLine: number };
}

export function captionCps(cue: CaptionCue): number {
  if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs)) return NaN;
  const seconds = (cue.endMs - cue.startMs) / 1000;
  const chars = cue.text.replace(/\n/g, "").length;
  return seconds > 0 ? chars / seconds : Infinity;
}

/**
 * Caption QC vs Netflix/BBC-derived defaults (§2): target 15-17 CPS,
 * hard >20; ≤42 chars/line landscape, ≤25 vertical; ≤2 lines (3 vertical);
 * cue 0.83-7 s; 9:16 safe band 55-75% height, clear of bottom UI/right rail.
 */
export function checkCaptions(
  cues: CaptionCue[],
  opts: { format?: FormatName; preset?: PresetName; orientation?: Orientation } = {},
): CaptionQcResult {
  const budget = getBudget(opts.format ?? "talking-head").caption;
  const preset = getPreset(opts.preset).captions;
  const orientation = opts.orientation ?? "landscape";
  const maxCps = Math.min(budget.maxCps, preset.maxCps);
  const targetCps = Math.min(budget.targetCps, preset.targetCps);
  const charsLimit = orientation === "vertical"
    ? budget.charsPerLineVertical : budget.charsPerLineLandscape;
  const linesLimit = orientation === "vertical"
    ? budget.maxLinesVertical : budget.maxLinesLandscape;
  const safeY = budget.safeZoneYPct[orientation];
  const violations: Violation[] = [];
  let maxSeenCps = 0, sumCps = 0, cpsCount = 0, maxChars = 0;

  // Chronological order for overlap/gap checks; violation indices refer
  // to this sorted order. Unsorted-but-valid cues must not false-block.
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs);
  sorted.forEach((cue, index) => {
    flagNonFinite(violations, [
      ["caption.startMs", cue.startMs], ["caption.endMs", cue.endMs],
      ["caption.xPct", cue.xPct], ["caption.yPct", cue.yPct],
      ["caption.emphasisWords", cue.emphasisWords],
    ], index);
    const durationMs = cue.endMs - cue.startMs;
    const cps = captionCps(cue);
    // Invalid-duration cues have infinite CPS: keep aggregate metrics
    // consistent with the hard violation instead of reporting maxCps 0.
    if (!Number.isNaN(cps)) {
      maxSeenCps = Math.max(maxSeenCps, cps); sumCps += cps; cpsCount++;
    }
    if (cps > maxCps) violations.push({ code: "caption.cps", severity: "hard", index, atMs: cue.startMs,
      message: `Cue ${index} reads at ${Number.isFinite(cps) ? cps.toFixed(1) : "infinite"} CPS (hard limit ${maxCps}); split or extend it.`, value: cps, limit: maxCps });
    else if (cps > targetCps) violations.push({ code: "caption.cps-target", severity: "warn", index, atMs: cue.startMs,
      message: `Cue ${index} reads at ${cps.toFixed(1)} CPS (target ≤${targetCps}).`, value: cps, limit: targetCps });
    if (durationMs < budget.minCueMs) violations.push({ code: "caption.too-short", severity: "hard", index, atMs: cue.startMs,
      message: `Cue ${index} is ${durationMs} ms (min ${budget.minCueMs} ms).`, value: durationMs, limit: budget.minCueMs });
    if (durationMs > budget.maxCueMs) violations.push({ code: "caption.too-long", severity: "hard", index, atMs: cue.startMs,
      message: `Cue ${index} is ${durationMs} ms (max ${budget.maxCueMs} ms); viewers re-read stale captions.`, value: durationMs, limit: budget.maxCueMs });
    const lines = cue.lines ?? cue.text.split("\n");
    if (lines.length > linesLimit) violations.push({ code: "caption.lines", severity: "hard", index, atMs: cue.startMs,
      message: `Cue ${index} has ${lines.length} lines (max ${linesLimit} ${orientation}).`, value: lines.length, limit: linesLimit });
    for (const line of lines) {
      maxChars = Math.max(maxChars, line.length);
      if (line.length > charsLimit) violations.push({ code: "caption.chars-per-line", severity: "hard", index, atMs: cue.startMs,
        message: `Cue ${index} line is ${line.length} chars (max ${charsLimit} ${orientation}).`, value: line.length, limit: charsLimit });
    }
    if (cue.yPct !== undefined) {
      if (cue.yPct > safeY.max) violations.push({ code: "caption.safe-zone", severity: "hard", index, atMs: cue.startMs,
        message: `Cue ${index} centre at ${cue.yPct}% height is in platform UI (safe ≤${safeY.max}% ${orientation}).`, value: cue.yPct, limit: safeY.max });
      else if (cue.yPct < safeY.min) violations.push({ code: "caption.safe-zone-high", severity: "warn", index, atMs: cue.startMs,
        message: `Cue ${index} centre at ${cue.yPct}% height sits over the picture (safe band ${safeY.min}-${safeY.max}%).`, value: cue.yPct, limit: safeY.min });
    }
    if (orientation === "vertical" && cue.xPct !== undefined && cue.xPct > budget.safeZoneMaxXPctVertical) {
      violations.push({ code: "caption.safe-zone-rail", severity: "hard", index, atMs: cue.startMs,
        message: `Cue ${index} centre at ${cue.xPct}% width hits the right rail (safe ≤${budget.safeZoneMaxXPctVertical}%).`, value: cue.xPct, limit: budget.safeZoneMaxXPctVertical });
    }
    if ((cue.emphasisWords ?? 0) > preset.emphasisWordsPerCue) violations.push({
      code: "caption.emphasis-budget", severity: "warn", index, atMs: cue.startMs,
      message: `Cue ${index} emphasises ${cue.emphasisWords} words (budget ${preset.emphasisWordsPerCue}/cue); bouncing every word is an AI tell.`,
      value: cue.emphasisWords, limit: preset.emphasisWordsPerCue });
    const next = sorted[index + 1];
    if (next) {
      const gap = next.startMs - cue.endMs;
      if (gap < 0) violations.push({ code: "caption.overlap", severity: "hard", index, atMs: cue.startMs,
        message: `Cue ${index} overlaps the next cue by ${-gap} ms.`, value: gap, limit: 0 });
      else if (gap > 0 && gap < 67) violations.push({ code: "caption.gap", severity: "warn", index, atMs: cue.startMs,
        message: `Cue ${index} gap to next is ${gap} ms (<2 frames); close it or leave a real gap.`, value: gap, limit: 67 });
    }
  });
  return { violations, metrics: {
    cueCount: cues.length, maxCps: maxSeenCps,
    meanCps: cpsCount ? sumCps / cpsCount : 0, maxCharsPerLine: maxChars } };
}

/* ------------------------------- colour ------------------------------- */

/** Skin-tone line hue in HSV space (skin sits between red and yellow). */
export const SKIN_LINE_HUE_DEG = 25;
/** Same line on a vectorscope (U/V plane), ~123° from +U axis. */
export const SKIN_LINE_VECTORSCOPE_DEG = 123;

export function rgbHueDeg([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return 0;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}
function angularDeviation(a: number, b: number): number {
  const d = Math.abs(((a - b) % 360 + 360) % 360);
  return d > 180 ? 360 - d : d;
}

export type SkinSample = Rgb | { hueDeg: number; space?: "hsv" | "vectorscope" };
export interface SkinDeviation { hueDeg: number; lineDeg: number; deviationDeg: number }

/** Deviation of a skin sample from the skin-tone line (§3). Guidepost,
 *  not a target: warn >6°, fail >12°. Sample forehead/cheek, avoid
 *  makeup/blush/specular highlights. */
export function skinToneDeviation(sample: SkinSample): SkinDeviation {
  if (Array.isArray(sample)) {
    const hueDeg = rgbHueDeg(sample);
    return { hueDeg, lineDeg: SKIN_LINE_HUE_DEG, deviationDeg: angularDeviation(hueDeg, SKIN_LINE_HUE_DEG) };
  }
  const lineDeg = sample.space === "vectorscope" ? SKIN_LINE_VECTORSCOPE_DEG : SKIN_LINE_HUE_DEG;
  return { hueDeg: sample.hueDeg, lineDeg, deviationDeg: angularDeviation(sample.hueDeg, lineDeg) };
}

export interface ColourQcInput {
  skinSamples?: SkinSample[];
  lutIntensity?: number;        // 0-1
  saturation?: number;          // multiplier, 1 = neutral
  contrast?: number;            // multiplier, 1 = neutral
  splitToneStrength?: number;   // 0-1
  /** % of pixels beyond 90% vectorscope radius. */
  saturatedPixelPct?: number;
  /** % of pixels clipped at 0/100 IRE (excl. speculars/sky). */
  clippedPixelPct?: number;
  /** Adjacent matched-shot skin exposure step, % IRE. */
  shotMatchDeltaL?: number;
}
export interface ColourQcResult {
  violations: Violation[];
  metrics: { skinDeviationDeg: number | null; lutIntensity: number | null; saturation: number | null };
}

export function checkColour(
  input: ColourQcInput,
  opts: { format?: FormatName; preset?: PresetName } = {},
): ColourQcResult {
  const budget = getBudget(opts.format ?? "talking-head").grade;
  const preset = getPreset(opts.preset).grade;
  const lutCap = Math.min(budget.lutIntensityCap, preset.lutIntensityCap);
  const satCap = Math.min(budget.saturationCap, preset.saturationCap);
  const contrastCap = Math.min(budget.contrastCap, preset.contrastCap);
  const splitCap = Math.min(budget.splitToneCap, preset.splitToneCap);
  const violations: Violation[] = [];
  let skinDeviationDeg: number | null = null;
  flagNonFinite(violations, [
    ["colour.lutIntensity", input.lutIntensity],
    ["colour.saturation", input.saturation],
    ["colour.contrast", input.contrast],
    ["colour.splitToneStrength", input.splitToneStrength],
    ["colour.saturatedPixelPct", input.saturatedPixelPct],
    ["colour.clippedPixelPct", input.clippedPixelPct],
    ["colour.shotMatchDeltaL", input.shotMatchDeltaL],
  ]);

  (input.skinSamples ?? []).forEach((sample, index) => {
    const sampleValues = Array.isArray(sample) ? sample : [sample.hueDeg];
    if (sampleValues.some((v) => !Number.isFinite(v))) {
      flagNonFinite(violations, [["colour.skinSample", NaN]], index);
      return;
    }
    const { deviationDeg, hueDeg } = skinToneDeviation(sample);
    skinDeviationDeg = Math.max(skinDeviationDeg ?? 0, deviationDeg);
    if (deviationDeg > budget.skinDeviationHardDeg) violations.push({
      code: "colour.skin-off-line", severity: "hard", index,
      message: `Skin sample ${index} hue ${hueDeg.toFixed(0)}° is ${deviationDeg.toFixed(1)}° off the skin-tone line (fail >${budget.skinDeviationHardDeg}°); fix white balance on neutrals first.`,
      value: deviationDeg, limit: budget.skinDeviationHardDeg });
    else if (deviationDeg > budget.skinDeviationWarnDeg) violations.push({
      code: "colour.skin-off-line", severity: "warn", index,
      message: `Skin sample ${index} is ${deviationDeg.toFixed(1)}° off the skin-tone line (warn >${budget.skinDeviationWarnDeg}°).`,
      value: deviationDeg, limit: budget.skinDeviationWarnDeg });
  });
  if (isFiniteNum(input.lutIntensity)) {
    if (input.lutIntensity >= 0.95) violations.push({ code: "colour.lut-full-strength", severity: "hard",
      message: `LUT at ${(input.lutIntensity * 100).toFixed(0)}% strength; full-strength LUTs are the preset tell — default ~60%, re-balance exposure after.`,
      value: input.lutIntensity, limit: lutCap });
    else if (input.lutIntensity > lutCap) violations.push({ code: "colour.lut-over-cap", severity: "warn",
      message: `LUT at ${(input.lutIntensity * 100).toFixed(0)}% exceeds the ${(lutCap * 100).toFixed(0)}% cap; needs diff approval.`,
      value: input.lutIntensity, limit: lutCap });
  }
  if (isFiniteNum(input.saturation)) {
    if (input.saturation > satCap * 1.15) violations.push({ code: "colour.oversaturated", severity: "hard",
      message: `Saturation ×${input.saturation.toFixed(2)} far over the ×${satCap.toFixed(2)} cap; global boosts push skin orange.`,
      value: input.saturation, limit: satCap });
    else if (input.saturation > satCap) violations.push({ code: "colour.saturation-over-cap", severity: "warn",
      message: `Saturation ×${input.saturation.toFixed(2)} over the ×${satCap.toFixed(2)} cap.`,
      value: input.saturation, limit: satCap });
  }
  if (isFiniteNum(input.contrast) && input.contrast > contrastCap) violations.push({
    code: "colour.contrast-over-cap", severity: input.contrast > contrastCap * 1.2 ? "hard" : "warn",
    message: `Contrast ×${input.contrast.toFixed(2)} over the ×${contrastCap.toFixed(2)} cap; shape contrast with a gentle S-curve instead.`,
    value: input.contrast, limit: contrastCap });
  if (isFiniteNum(input.splitToneStrength) && input.splitToneStrength > splitCap) violations.push({
    code: "colour.split-tone-cliche", severity: "warn",
    message: `Split-tone strength ${input.splitToneStrength.toFixed(2)} over the ${splitCap.toFixed(2)} cap (teal-orange cliché risk); protect skin from the palette.`,
    value: input.splitToneStrength, limit: splitCap });
  if (isFiniteNum(input.saturatedPixelPct) && input.saturatedPixelPct > 5) violations.push({
    code: "colour.saturation-clipping", severity: input.saturatedPixelPct > 15 ? "hard" : "warn",
    message: `${input.saturatedPixelPct.toFixed(1)}% of pixels beyond 90% vectorscope radius (warn >5%).`,
    value: input.saturatedPixelPct, limit: 5 });
  if (isFiniteNum(input.clippedPixelPct) && input.clippedPixelPct > 1) violations.push({
    code: "colour.clipping", severity: input.clippedPixelPct > 5 ? "hard" : "warn",
    message: `${input.clippedPixelPct.toFixed(1)}% of pixels clipped at 0/100 IRE (warn >1%, excl. speculars/sky).`,
    value: input.clippedPixelPct, limit: 1 });
  if (isFiniteNum(input.shotMatchDeltaL) && input.shotMatchDeltaL > 4) violations.push({
    code: "colour.shot-mismatch", severity: "warn",
    message: `Adjacent-shot skin ΔL ${input.shotMatchDeltaL.toFixed(1)}% IRE; match shots to the hero before applying a look.`,
    value: input.shotMatchDeltaL, limit: 4 });
  return { violations, metrics: {
    skinDeviationDeg, lutIntensity: input.lutIntensity ?? null,
    saturation: input.saturation ?? null } };
}

export interface GradeRestraintInput {
  lutIntensity?: number; saturation?: number; contrast?: number; splitToneStrength?: number;
}
export interface GradeAdjustment { field: keyof GradeRestraintInput; from: number; to: number; reason: string }

/** Clamp a grade into preset restraint, reporting every adjustment so the
 *  diff UI can show what was pulled back and why. */
export function clampGradeRestraint<T extends GradeRestraintInput>(
  grade: T, opts: { format?: FormatName; preset?: PresetName } = {},
): { grade: T; adjustments: GradeAdjustment[] } {
  const budget = getBudget(opts.format ?? "talking-head").grade;
  const preset = getPreset(opts.preset).grade;
  const caps: Record<keyof GradeRestraintInput, number> = {
    lutIntensity: Math.min(budget.lutIntensityCap, preset.lutIntensityCap),
    saturation: Math.min(budget.saturationCap, preset.saturationCap),
    contrast: Math.min(budget.contrastCap, preset.contrastCap),
    splitToneStrength: Math.min(budget.splitToneCap, preset.splitToneCap),
  };
  const out = { ...grade };
  const adjustments: GradeAdjustment[] = [];
  (Object.keys(caps) as Array<keyof GradeRestraintInput>).forEach((field) => {
    const v = grade[field];
    if (v !== undefined && !Number.isFinite(v)) {
      throw new RangeError(`clampGradeRestraint: ${field} must be finite, got ${v}`);
    }
    if (v !== undefined && v > caps[field]) {
      out[field] = caps[field];
      adjustments.push({ field, from: v, to: caps[field],
        reason: `${field} ${v.toFixed(2)} exceeds restraint cap ${caps[field].toFixed(2)}` });
    }
  });
  return { grade: out, adjustments };
}

/* ------------------------------- photo -------------------------------- */

/** High-frequency energy of a 1-D sample strip (mean squared difference).
 *  Pores/fine lines live here; smoothing destroys it (§4). */
export function highFrequencyEnergy(samples: number[]): number {
  if (samples.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < samples.length; i++) sum += (samples[i] - samples[i - 1]) ** 2;
  return sum / (samples.length - 1);
}

export type TextureInput = number | number[] | { highFrequencyEnergy: number };
function hfEnergy(x: TextureInput): number {
  if (typeof x === "number") return x;
  if (Array.isArray(x)) return highFrequencyEnergy(x);
  return x.highFrequencyEnergy;
}

/** Texture retention = HF energy after / before, in the skin region. */
export function textureRetention(before: TextureInput, after: TextureInput): number {
  const b = hfEnergy(before);
  return b > 0 ? hfEnergy(after) / b : 1;
}

/** Oversharpen/halo proxy from sample strips: growth in peak edge
 *  overshoot (max |second derivative|) after vs before, minus 1. */
export function haloProxy(before: number[], after: number[]): number {
  const peak = (s: number[]) => {
    let m = 0;
    for (let i = 1; i + 1 < s.length; i++) m = Math.max(m, Math.abs(s[i - 1] - 2 * s[i] + s[i + 1]));
    return m;
  };
  const b = peak(before);
  return b > 0 ? Math.max(0, peak(after) / b - 1) : 0;
}

export interface PhotoQcInput {
  before: TextureInput;
  after: TextureInput;
  /** Sample strips for the halo proxy, when available. */
  beforeSamples?: number[];
  afterSamples?: number[];
  haloProxy?: number;
  skinHueBeforeDeg?: number;
  skinHueAfterDeg?: number;
  skinSamples?: SkinSample[];
  saturation?: number;
  lutIntensity?: number;
}
export interface PhotoQcResult {
  violations: Violation[];
  metrics: {
    textureRetention: number; haloProxy: number | null;
    skinHueShiftDeg: number | null; skinDeviationDeg: number | null;
  };
}

/** Photo QC (§4): keep the permanent (pores, lines, identity), remove only
 *  the temporary. Retention ≥0.7, hard fail <0.6; skin hue shift ≤5°. */
export function checkPhoto(
  input: PhotoQcInput,
  opts: { format?: FormatName; preset?: PresetName } = {},
): PhotoQcResult {
  const budget = getBudget(opts.format ?? "photo").photo;
  const violations: Violation[] = [];
  flagNonFinite(violations, [
    ["photo.haloProxy", input.haloProxy],
    ["photo.skinHueBeforeDeg", input.skinHueBeforeDeg],
    ["photo.skinHueAfterDeg", input.skinHueAfterDeg],
    ["photo.saturation", input.saturation],
    ["photo.lutIntensity", input.lutIntensity],
  ]);
  const retention = textureRetention(input.before, input.after);
  if (!Number.isFinite(retention)) {
    flagNonFinite(violations, [["photo.textureRetention", retention]]);
  }
  if (retention < budget.textureRetentionHard) violations.push({
    code: "photo.over-smoothed", severity: "hard",
    message: `Texture retention ${retention.toFixed(2)} (hard floor ${budget.textureRetentionHard}); skin reads plastic/waxy — blend back the original or lower strength.`,
    value: retention, limit: budget.textureRetentionHard });
  else if (retention < budget.textureRetentionWarn) violations.push({
    code: "photo.texture-loss", severity: "warn",
    message: `Texture retention ${retention.toFixed(2)} below the ${budget.textureRetentionWarn} target.`,
    value: retention, limit: budget.textureRetentionWarn });
  if (retention > 1.8) violations.push({
    code: "photo.oversharpened", severity: "hard",
    message: `High-frequency energy ×${retention.toFixed(2)} after edit; oversharpening halos are likely.`,
    value: retention, limit: 1.8 });
  else if (retention > 1.4) violations.push({
    code: "photo.sharpening-high", severity: "warn",
    message: `High-frequency energy ×${retention.toFixed(2)} after edit; check edges for halos at fit-view.`,
    value: retention, limit: 1.4 });

  let halo: number | null = input.haloProxy ?? null;
  if (halo === null && input.beforeSamples && input.afterSamples) {
    halo = haloProxy(input.beforeSamples, input.afterSamples);
  }
  if (halo !== null && !Number.isFinite(halo)) {
    flagNonFinite(violations, [["photo.haloProxy", halo]]);
  } else if (halo !== null && halo > budget.haloProxyWarn) violations.push({
    code: "photo.halo", severity: halo > budget.haloProxyHard ? "hard" : "warn",
    message: `Halo/oversharpen proxy ${halo.toFixed(2)} (warn >${budget.haloProxyWarn}); reduce clarity/sharpening on skin.`,
    value: halo, limit: budget.haloProxyWarn });

  let shift: number | null = null;
  if (isFiniteNum(input.skinHueBeforeDeg) && isFiniteNum(input.skinHueAfterDeg)) {
    shift = angularDeviation(input.skinHueAfterDeg, input.skinHueBeforeDeg);
    if (shift > budget.skinHueShiftWarnDeg) violations.push({
      code: "photo.skin-hue-shift", severity: shift > budget.skinHueShiftHardDeg ? "hard" : "warn",
      message: `Skin hue shifted ${shift.toFixed(1)}° (target ≤${budget.skinHueShiftWarnDeg}°).`,
      value: shift, limit: budget.skinHueShiftWarnDeg });
  }
  // Reuse colour checks for skin line / saturation / LUT on the still.
  const colour = checkColour(
    { skinSamples: input.skinSamples, saturation: input.saturation, lutIntensity: input.lutIntensity },
    { format: opts.format ?? "photo", preset: opts.preset });
  violations.push(...colour.violations);
  return { violations, metrics: {
    textureRetention: retention, haloProxy: halo, skinHueShiftDeg: shift,
    skinDeviationDeg: colour.metrics.skinDeviationDeg } };
}

/* ------------------------------ loudness ------------------------------ */

export type LoudnessPlatform =
  | "youtube" | "tiktok" | "reels" | "social" | "spotify" | "spotify-loud"
  | "spotify-quiet" | "apple-music" | "apple-podcasts" | "apple-podcasts-mono"
  | "podcast" | "ebu-r128" | "atsc-a85";

/** Integrated loudness targets (BS.1770), research §5.4. Re-verify before
 *  contractual delivery; social figures are measured, not published. */
export const LUFS_TARGETS: Record<LoudnessPlatform, { integratedLufs: number; truePeakMaxDbtp: number; note: string }> = {
  youtube: { integratedLufs: -14, truePeakMaxDbtp: -1, note: "Turns down only; quiet is not boosted." },
  tiktok: { integratedLufs: -14, truePeakMaxDbtp: -1, note: "Measured, not officially published." },
  reels: { integratedLufs: -14, truePeakMaxDbtp: -1, note: "Measured, not officially published." },
  social: { integratedLufs: -14, truePeakMaxDbtp: -1, note: "One -14 LUFS / -1 dBTP master serves social." },
  spotify: { integratedLufs: -14, truePeakMaxDbtp: -1, note: "-2 dBTP if master is hotter than -14." },
  "spotify-loud": { integratedLufs: -11, truePeakMaxDbtp: -2, note: "Spotify Loud setting." },
  "spotify-quiet": { integratedLufs: -19, truePeakMaxDbtp: -1, note: "Spotify Quiet setting." },
  "apple-music": { integratedLufs: -16, truePeakMaxDbtp: -1, note: "Sound Check normalisation." },
  "apple-podcasts": { integratedLufs: -16, truePeakMaxDbtp: -1, note: "Stereo, ±1 LU." },
  "apple-podcasts-mono": { integratedLufs: -19, truePeakMaxDbtp: -1, note: "Mono, ±1 LU." },
  podcast: { integratedLufs: -16, truePeakMaxDbtp: -1, note: "Podcast master default." },
  "ebu-r128": { integratedLufs: -23, truePeakMaxDbtp: -1, note: "Broadcast." },
  "atsc-a85": { integratedLufs: -24, truePeakMaxDbtp: -2, note: "US TV, LKFS." },
};

export interface LoudnessInput {
  integratedLufs: number;
  truePeakDbtp: number;
  platform?: LoudnessPlatform;
  /** Loudness range; <4 LU on music reads squashed (§5.4). */
  lraLu?: number;
  isMusic?: boolean;
}
export interface LoudnessResult {
  violations: Violation[];
  metrics: { integratedLufs: number; truePeakDbtp: number; targetLufs: number; deviationLu: number };
}

/** Hard gate (§9): integrated >1 LU from target, or true peak over the
 *  platform ceiling, blocks export. Mastering hotter only adds limiting
 *  damage — platforms turn loud masters down. */
export function checkLoudness(input: LoudnessInput): LoudnessResult {
  const target = LUFS_TARGETS[input.platform ?? "social"];
  const deviation = input.integratedLufs - target.integratedLufs;
  const violations: Violation[] = [];
  flagNonFinite(violations, [
    ["loudness.integratedLufs", input.integratedLufs],
    ["loudness.truePeakDbtp", input.truePeakDbtp],
    ["loudness.lraLu", input.lraLu],
  ]);
  if (Math.abs(deviation) > 1) violations.push({
    code: "loudness.off-target", severity: "hard",
    message: `Integrated ${input.integratedLufs.toFixed(1)} LUFS is ${Math.abs(deviation).toFixed(1)} LU ${deviation > 0 ? "hotter" : "quieter"} than the ${target.integratedLufs} LUFS target; normalise instead of limiting harder.`,
    value: input.integratedLufs, limit: target.integratedLufs });
  if (input.truePeakDbtp > target.truePeakMaxDbtp) violations.push({
    code: "loudness.true-peak", severity: "hard",
    message: `True peak ${input.truePeakDbtp.toFixed(1)} dBTP exceeds ${target.truePeakMaxDbtp} dBTP; intersample peaks will clip on encode.`,
    value: input.truePeakDbtp, limit: target.truePeakMaxDbtp });
  if (input.isMusic && isFiniteNum(input.lraLu) && input.lraLu < 4) violations.push({
    code: "loudness.squashed", severity: "warn",
    message: `Loudness range ${input.lraLu.toFixed(1)} LU (<4); dynamics come from arrangement before compression.`,
    value: input.lraLu, limit: 4 });
  return { violations, metrics: {
    integratedLufs: input.integratedLufs, truePeakDbtp: input.truePeakDbtp,
    targetLufs: target.integratedLufs, deviationLu: deviation } };
}
