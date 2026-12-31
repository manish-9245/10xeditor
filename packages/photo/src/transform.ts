/** Crop / resize (bilinear or nearest) / flip / rotate90, all pure. */
import { assertImage, createImage, type RgbaImage } from "./image.ts";

export function cropImage(img: RgbaImage, x: number, y: number, width: number, height: number): RgbaImage {
  assertImage(img);
  const x0 = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const w = Math.max(1, Math.min(img.width - x0, Math.round(width)));
  const h = Math.max(1, Math.min(img.height - y0, Math.round(height)));
  const out = createImage(w, h);
  for (let row = 0; row < h; row++)
    out.data.set(img.data.subarray(((y0 + row) * img.width + x0) * 4, ((y0 + row) * img.width + x0 + w) * 4), row * w * 4);
  return out;
}

/** Centre-crop to an aspect ratio (w/h), e.g. 16/9 or 1 for square. */
export function cropToAspect(img: RgbaImage, aspect: number): RgbaImage {
  assertImage(img);
  if (!Number.isFinite(aspect) || aspect <= 0) throw new Error(`aspect must be finite and > 0, got ${aspect}`);
  const current = img.width / img.height;
  if (Math.abs(current - aspect) < 1e-6) return cropImage(img, 0, 0, img.width, img.height);
  if (current > aspect) { const w = Math.floor(img.height * aspect); return cropImage(img, (img.width - w) / 2, 0, w, img.height); }
  const h = Math.floor(img.width / aspect); return cropImage(img, 0, (img.height - h) / 2, img.width, h);
}

export function resizeImage(img: RgbaImage, width: number, height: number, method: "bilinear" | "nearest" = "bilinear"): RgbaImage {
  assertImage(img);
  const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
  const out = createImage(w, h);
  const xRatio = img.width / w, yRatio = img.height / h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const oi = (y * w + x) * 4;
    if (method === "nearest") {
      const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * xRatio));
      const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * yRatio));
      out.data.set(img.data.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4), oi);
      continue;
    }
    const fx = Math.max(0, Math.min(img.width - 1, (x + 0.5) * xRatio - 0.5));
    const fy = Math.max(0, Math.min(img.height - 1, (y + 0.5) * yRatio - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(img.width - 1, x0 + 1), y1 = Math.min(img.height - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    for (let c = 0; c < 4; c++) {
      const top = img.data[(y0 * img.width + x0) * 4 + c] * (1 - tx) + img.data[(y0 * img.width + x1) * 4 + c] * tx;
      const bot = img.data[(y1 * img.width + x0) * 4 + c] * (1 - tx) + img.data[(y1 * img.width + x1) * 4 + c] * tx;
      out.data[oi + c] = top * (1 - ty) + bot * ty;
    }
  }
  return out;
}

/** Resize to fit inside maxWidth x maxHeight, preserving aspect; never upscales unless asked. */
export function resizeToFit(img: RgbaImage, maxWidth: number, maxHeight: number, opts: { upscale?: boolean } = {}): RgbaImage {
  assertImage(img);
  if (!Number.isFinite(maxWidth) || maxWidth < 1 || !Number.isFinite(maxHeight) || maxHeight < 1) {
    throw new Error(`maxWidth/maxHeight must be finite and >= 1, got ${maxWidth}x${maxHeight}`);
  }
  const scale = Math.min(maxWidth / img.width, maxHeight / img.height, opts.upscale ? Infinity : 1);
  // Floor (not round) so the result never exceeds the requested bounds.
  return resizeImage(img, Math.max(1, Math.floor(img.width * scale)), Math.max(1, Math.floor(img.height * scale)));
}

export function flipImage(img: RgbaImage, axis: "horizontal" | "vertical" = "horizontal"): RgbaImage {
  assertImage(img);
  const out = createImage(img.width, img.height);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const sx = axis === "horizontal" ? img.width - 1 - x : x;
    const sy = axis === "vertical" ? img.height - 1 - y : y;
    out.data.set(img.data.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4), (y * img.width + x) * 4);
  }
  return out;
}

export function rotate90(img: RgbaImage, turns = 1): RgbaImage {
  assertImage(img);
  let cur = img;
  for (let t = 0; t < ((turns % 4) + 4) % 4; t++) {
    const out = createImage(cur.height, cur.width);
    for (let y = 0; y < cur.height; y++) for (let x = 0; x < cur.width; x++)
      out.data.set(cur.data.subarray((y * cur.width + x) * 4, (y * cur.width + x) * 4 + 4), (x * out.width + (cur.height - 1 - y)) * 4);
    cur = out;
  }
  return cur === img ? cropImage(img, 0, 0, img.width, img.height) : cur;
}
