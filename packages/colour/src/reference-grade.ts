/**
 * Grade-from-reference: turn a reference picture's colour statistics and
 * palette into a skin-safe grade node (and optional baked .cube LUT) that
 * moves the user's footage toward the reference look at partial strength
 * (default ~60%, human-craft restraint). Measurements only — the grade is
 * inspired by the reference, it does not embed or copy the image.
 */
import type { ColourIR, Rgb } from "../../core-ir/src/index.ts";
import { cubeFromGrade, serializeCube } from "./cube.ts";
import { applyGradeToPixel, createGradeNode, rgbToHsl, toColourIR, type GradeNode } from "./grade.ts";
import { imageStats, matchGrade, statsError, type ImageStats, type PixelInput } from "./match.ts";

export interface ReferenceColourProfile {
  stats: ImageStats;
  /** Dominant palette, most frequent first (0..1 RGB + share). */
  palette: { rgb: Rgb; share: number }[];
  meanSaturation: number;
  /** Fraction of pixels clipped at black/white in any channel. */
  clippedFraction: number;
  warmth: number; // -1 cool .. +1 warm
}

export function referenceColourProfile(input: PixelInput, channels: 3 | 4 = 4): ReferenceColourProfile {
  const stats = imageStats(input, { channels });
  const pixels: Rgb[] = input instanceof Uint8ClampedArray
    ? Array.from({ length: input.length / channels }, (_, i) =>
        [input[i * channels] / 255, input[i * channels + 1] / 255, input[i * channels + 2] / 255] as Rgb)
    : [...input];
  const buckets = new Map<string, { sum: Rgb; n: number }>();
  let satSum = 0, clipped = 0;
  for (const p of pixels) {
    satSum += rgbToHsl(p).s;
    if (p.some((v) => v <= 0.01 || v >= 0.99)) clipped += 1;
    const key = p.map((v) => Math.min(7, Math.floor(v * 8))).join(",");
    const b = buckets.get(key) ?? { sum: [0, 0, 0] as Rgb, n: 0 };
    b.sum = [b.sum[0] + p[0], b.sum[1] + p[1], b.sum[2] + p[2]]; b.n += 1;
    buckets.set(key, b);
  }
  const palette = [...buckets.values()]
    .sort((a, b) => b.n - a.n).slice(0, 6)
    .map((b) => ({ rgb: b.sum.map((v) => v / b.n) as Rgb, share: b.n / pixels.length }));
  return {
    stats, palette,
    meanSaturation: satSum / pixels.length,
    clippedFraction: clipped / pixels.length,
    warmth: Math.max(-1, Math.min(1, (stats.mean[0] - stats.mean[2]) * 2)),
  };
}

export interface GradeFromReferenceOptions {
  id?: string;
  name?: string;
  /** 0..1 blend toward reference. Default 0.6 (restraint). */
  intensity?: number;
  channels?: 3 | 4;
  /** Bake a .cube LUT of the grade. Default true. */
  bakeLut?: boolean;
  lutSize?: number;
}

export interface GradeFromReferenceResult {
  grade: ColourIR;
  node: GradeNode;
  profile: ReferenceColourProfile;
  intensity: number;
  confidence: number; // 0..1
  warnings: string[];
  /** Serialized .cube text when bakeLut, else undefined. */
  cubeText?: string;
  /** Before/after swatches for UI preview (source samples -> graded). */
  preview: { before: Rgb; after: Rgb }[];
}

/**
 * Build a grade that moves `source` toward `reference`. When source pixels
 * are unknown, a neutral mid-grey source is assumed (grade still carries
 * the reference cast/palette direction, confidence is lower).
 */
export function gradeFromReference(
  reference: PixelInput,
  source?: PixelInput | ImageStats,
  opts: GradeFromReferenceOptions = {},
): GradeFromReferenceResult {
  const intensity = Math.min(1, Math.max(0, opts.intensity ?? 0.6));
  const profile = referenceColourProfile(reference, opts.channels ?? 4);
  const warnings: string[] = [];
  let confidence = 0.85;
  if (!source) { confidence -= 0.2; warnings.push("No source frame supplied; grade assumes a neutral source — preview on your footage and adjust intensity."); }
  if (profile.clippedFraction > 0.18) {
    confidence -= 0.25;
    warnings.push(`Reference is heavily clipped (${Math.round(profile.clippedFraction * 100)}% of pixels at black/white); matching it can crush your highlights/shadows.`);
  }
  if (profile.meanSaturation > 0.55) {
    confidence -= 0.2;
    warnings.push("Reference is heavily stylised/saturated; grade is restrained toward natural skin — raise intensity only if that look is intentional.");
  }
  if (Math.abs(profile.warmth) > 0.45) {
    warnings.push(`Reference has a strong ${profile.warmth > 0 ? "warm" : "cool"} cast; white balance your source first for a cleaner match.`);
  }
  const neutral: ImageStats = {
    count: 1, mean: [0.45, 0.45, 0.45], std: [0.22, 0.22, 0.22], min: [0, 0, 0], max: [1, 1, 1],
  };
  const matched = matchGrade(source ?? neutral, profile.stats, {
    id: opts.id ?? "grade_reference_picture",
    name: opts.name ?? "Reference picture match",
    strength: intensity,
    channels: opts.channels ?? 4,
    slopeRange: [0.6, 1.7], // restraint: never explode channels from one still
  });
  const node = createGradeNode({
    ...matched,
    // Skin-safe: pull saturation back inside skin hues (~15-45deg) so the
    // reference cast does not turn faces orange/green.
    hslQualifiers: [{
      name: "skin-protect", hue: [12, 48], saturation: [0.08, 1], lightness: [0.08, 0.95], softness: 0.35,
      adjustment: { saturationScale: 0.82, hueShiftDeg: -profile.warmth * 4 },
    }],
    vibrance: Math.round((profile.meanSaturation - 0.3) * intensity * 40) / 100,
    temperature: Math.round(profile.warmth * intensity * 500),
  });
  const previewSource: Rgb[] = [[0.72, 0.52, 0.42], [0.45, 0.45, 0.45], [0.2, 0.35, 0.6], [0.3, 0.55, 0.3], [0.85, 0.8, 0.7]];
  const preview = previewSource.map((before) => ({ before, after: applyGradeToPixel(before, node) }));
  // Bake the FULL node (skin-protect qualifier, vibrance, temperature),
  // not just the matched CDL: baking `matched` silently dropped those
  // adjustments, so the exported LUT disagreed with the preview.
  const cubeText = opts.bakeLut === false ? undefined
    : serializeCube(cubeFromGrade(node, opts.lutSize ?? 33));
  if (opts.bakeLut === false) {
    warnings.push("LUT baking is off: the returned grade carries CDL/temperature only; the skin-protect qualifier and vibrance live in the node/LUT and are not in the grade.");
  }
  return {
    grade: toColourIR(node),
    node, profile, intensity,
    confidence: Math.max(0.1, Math.min(0.95, confidence)),
    warnings, cubeText, preview,
  };
}

export { statsError };
