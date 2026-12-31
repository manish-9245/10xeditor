/** Batch apply + before/after stats reporting. */
import { applyAdjustments, imageStats, type Adjustments, type ImageStats, type RgbaImage } from "./image.ts";
import { applyPreset, getPreset } from "./presets.ts";

export interface BeforeAfter { before: ImageStats; after: ImageStats; deltaLuminance: number; deltaSaturation: number }
export function beforeAfterStats(before: RgbaImage, after: RgbaImage): BeforeAfter {
  const b = imageStats(before), a = imageStats(after);
  return { before: b, after: a, deltaLuminance: a.meanLuminance - b.meanLuminance, deltaSaturation: a.meanSaturation - b.meanSaturation };
}

export interface BatchItem { name: string; image: RgbaImage }
export interface BatchResultItem extends BeforeAfter { name: string; image: RgbaImage; width: number; height: number }
export interface BatchReport {
  count: number; preset?: string;
  meanDeltaLuminance: number; meanDeltaSaturation: number;
  items: { name: string; width: number; height: number; deltaLuminance: number; deltaSaturation: number }[];
}

/** Apply one preset or adjustment set to many images; returns images + report. */
export function batchApply(
  items: BatchItem[],
  recipe: string | Adjustments,
  opts: { intensity?: number } = {},
): { results: BatchResultItem[]; report: BatchReport } {
  if (typeof recipe === "string") getPreset(recipe); // validate even for an empty batch
  const results = items.map(({ name, image }) => {
    const graded = typeof recipe === "string"
      ? applyPreset(image, recipe, opts.intensity ?? 1)
      : applyAdjustments(image, recipe);
    return { name, image: graded, width: image.width, height: image.height, ...beforeAfterStats(image, graded) };
  });
  const mean = (f: (r: BatchResultItem) => number) => results.length ? results.reduce((s, r) => s + f(r), 0) / results.length : 0;
  return {
    results,
    report: {
      count: results.length,
      preset: typeof recipe === "string" ? recipe : undefined,
      meanDeltaLuminance: mean((r) => r.deltaLuminance),
      meanDeltaSaturation: mean((r) => r.deltaSaturation),
      items: results.map((r) => ({ name: r.name, width: r.width, height: r.height, deltaLuminance: r.deltaLuminance, deltaSaturation: r.deltaSaturation })),
    },
  };
}
