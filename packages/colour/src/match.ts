/**
 * Grade matching from image statistics (Reinhard-style mean/std transfer
 * expressed as ASC CDL): slope = targetStd/sourceStd per channel and
 * offset = targetMean - slope*sourceMean, so applying the grade to the
 * source moves its mean/std onto the reference's (before clamping).
 * Saturation is left at 1 by default; per-channel slope already carries
 * most of the colour cast. The transfer is exact only before clamping:
 * slope is bounded by `slopeRange` and normal application clamps
 * out-of-range pixels, so exact reference mean/std is not guaranteed
 * for all inputs.
 */
import type { ColourIR, Rgb } from "../../core-ir/src/index.ts";
import { applyGradeToPixel, type GradeNode } from "./grade.ts";

export interface ImageStats {
  count: number;
  mean: Rgb;
  std: Rgb;
  min: Rgb;
  max: Rgb;
}

export type PixelInput = readonly Rgb[] | Uint8ClampedArray;

/** Mean/std/min/max per channel. Buffers are 8-bit, normalised to 0..1. */
export function imageStats(input: PixelInput, options: { channels?: 3 | 4 } = {}): ImageStats {
  const pixels: Rgb[] = [];
  if (input instanceof Uint8ClampedArray) {
    const channels = options.channels ?? 4;
    if (input.length % channels !== 0) throw new RangeError(`buffer length ${input.length} not divisible by ${channels} channels`);
    for (let i = 0; i < input.length; i += channels) {
      pixels.push([input[i] / 255, input[i + 1] / 255, input[i + 2] / 255]);
    }
  } else {
    pixels.push(...input);
  }
  if (pixels.length === 0) throw new RangeError("imageStats needs at least one pixel");
  const mean: Rgb = [0, 0, 0];
  const min: Rgb = [Infinity, Infinity, Infinity];
  const max: Rgb = [-Infinity, -Infinity, -Infinity];
  for (const p of pixels) {
    for (let i = 0; i < 3; i++) {
      mean[i] += p[i];
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  }
  for (let i = 0; i < 3; i++) mean[i] /= pixels.length;
  const variance: Rgb = [0, 0, 0];
  for (const p of pixels) for (let i = 0; i < 3; i++) variance[i] += (p[i] - mean[i]) ** 2;
  const std = variance.map((v) => Math.sqrt(v / pixels.length)) as Rgb;
  return { count: pixels.length, mean, std, min, max };
}

function asStats(input: PixelInput | ImageStats, options: { channels?: 3 | 4 }): ImageStats {
  return !Array.isArray(input) && !(input instanceof Uint8ClampedArray) && "mean" in input
    ? input as ImageStats
    : imageStats(input as PixelInput, options);
}

/** RMS distance between two stat sets (mean + std, all channels). */
export function statsError(a: ImageStats, b: ImageStats): number {
  let sum = 0;
  for (let i = 0; i < 3; i++) {
    sum += (a.mean[i] - b.mean[i]) ** 2 + (a.std[i] - b.std[i]) ** 2;
  }
  return Math.sqrt(sum / 6);
}

export interface MatchGradeOptions {
  id?: string;
  name?: string;
  channels?: 3 | 4;
  /** 0..1: blend the match toward identity. Default 1 (full match). */
  strength?: number;
  /** Clamp slope into this range to avoid explosions on flat sources. */
  slopeRange?: [number, number];
}

/**
 * ColourIR that makes `source` statistically match `reference`.
 * Accepts pixels/buffers or precomputed ImageStats for either side.
 */
export function matchGrade(
  source: PixelInput | ImageStats,
  reference: PixelInput | ImageStats,
  options: MatchGradeOptions = {},
): ColourIR {
  const src = asStats(source, options);
  const ref = asStats(reference, options);
  const strength = Math.min(1, Math.max(0, options.strength ?? 1));
  const [lo, hi] = options.slopeRange ?? [0.25, 4];
  const slope = [0, 0, 0] as Rgb;
  const offset = [0, 0, 0] as Rgb;
  for (let i = 0; i < 3; i++) {
    const raw = src.std[i] > 1e-9 ? ref.std[i] / src.std[i] : 1;
    const clamped = Math.min(hi, Math.max(lo, raw));
    slope[i] = 1 + (clamped - 1) * strength;
    const fullOffset = ref.mean[i] - clamped * src.mean[i];
    offset[i] = fullOffset * strength;
    // Re-derive so partial strength still lands mean part-way:
    if (strength > 0 && strength < 1) {
      offset[i] = (src.mean[i] + (ref.mean[i] - src.mean[i]) * strength) - slope[i] * src.mean[i];
    }
  }
  return {
    id: options.id ?? "grade_match",
    name: options.name ?? "Grade match",
    cdl: { slope, offset, power: [1, 1, 1], saturation: 1 },
    wheels: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1] },
    temperature: 0, tint: 0,
  };
}

/** Convenience: stats of pixels after applying a grade (unclamped). */
export function statsAfterGrade(pixels: readonly Rgb[], grade: GradeNode): ImageStats {
  return imageStats(pixels.map((p) => applyGradeToPixel(p, grade, { clamp: false })));
}
