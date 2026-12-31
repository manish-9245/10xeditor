/** PhotoIR layer flatten: adjustment layers applied in order over a base image. */
import type { PhotoIR, PhotoLayer } from "../../core-ir/src/types.ts";
import { applyAdjustments, blendImages, cloneImage, type Adjustments, type RgbaImage } from "./image.ts";
import { applyPreset } from "./presets.ts";
import { resizeImage as resizeImageSafe } from "./transform.ts";

export interface FlattenOptions {
  /** Resolve an image layer's asset to pixels (already decoded). */
  resolveImage?: (layer: PhotoLayer) => RgbaImage | undefined;
  /** gradeId -> preset id or adjustments, for adjustment layers referencing a grade. */
  grades?: Record<string, string | Adjustments>;
}
export interface FlattenResult { image: RgbaImage; appliedLayers: string[]; skippedLayers: { id: string; reason: string }[] }

/**
 * Composite a PhotoIR over `base` (the bottom image). Visible adjustment
 * layers apply in stack order, blended by layer opacity; visible image layers
 * composite (normal blend, alpha x opacity) when a resolver supplies pixels.
 * Text/mask layers are reported as skipped (rendering them is the studio's job).
 */
export function flattenPhotoIR(photo: PhotoIR, base: RgbaImage, opts: FlattenOptions = {}): FlattenResult {
  let current = base.width === photo.width && base.height === photo.height
    ? cloneImage(base) : resizeImageSafe(base, photo.width, photo.height);
  const appliedLayers: string[] = [];
  const skippedLayers: FlattenResult["skippedLayers"] = [];
  for (const layer of photo.layers) {
    if (!layer.visible) { skippedLayers.push({ id: layer.id, reason: "hidden" }); continue; }
    const opacity = Math.max(0, Math.min(1, layer.opacity ?? 1));
    if (layer.kind === "adjustment") {
      const adj = layer.adjustment ?? {};
      const grade = adj.gradeId ? opts.grades?.[adj.gradeId] : undefined;
      if (adj.gradeId && !grade) { skippedLayers.push({ id: layer.id, reason: `unknown grade ${adj.gradeId}` }); continue; }
      const graded = typeof grade === "string"
        ? applyPreset(current, grade)
        : applyAdjustments(current, { ...(grade ?? {}), exposure: adj.exposure, contrast: adj.contrast, saturation: adj.saturation, temperature: adj.temperature });
      current = opacity >= 1 ? graded : blendImages(current, graded, opacity);
      appliedLayers.push(layer.id);
    } else if (layer.kind === "image") {
      const pixels = opts.resolveImage?.(layer);
      if (!pixels) { skippedLayers.push({ id: layer.id, reason: "no image resolver/pixels" }); continue; }
      const sized = pixels.width === current.width && pixels.height === current.height
        ? pixels : resizeImageSafe(pixels, current.width, current.height);
      const out = cloneImage(current);
      for (let i = 0; i < out.data.length; i += 4) {
        // Source-over compositing on unpremultiplied RGBA.
        const sa = (sized.data[i + 3] / 255) * opacity;
        const da = out.data[i + 3] / 255;
        const outAlpha = sa + da * (1 - sa);
        for (let c = 0; c < 3; c++) {
          out.data[i + c] = outAlpha > 0
            ? (sized.data[i + c] * sa + out.data[i + c] * da * (1 - sa)) / outAlpha
            : 0;
        }
        out.data[i + 3] = outAlpha * 255;
      }
      current = out;
      appliedLayers.push(layer.id);
    } else {
      skippedLayers.push({ id: layer.id, reason: `${layer.kind} layers are not rasterised here` });
    }
  }
  return { image: current, appliedLayers, skippedLayers };
}
