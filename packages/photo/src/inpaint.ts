/**
 * Object removal / healing by inpainting, pure JS on RGBA buffers.
 *
 * Two engines:
 *  - "diffusion": Telea-style fast-marching fill — pixels are filled in
 *    order of distance from known territory, weighted by neighbour
 *    confidence, then relaxed with harmonic (Laplace) iterations. Exact
 *    on smooth gradients, seamless on skies/walls/skin.
 *  - "patch": exemplar patch-match-lite — boundary patches are matched
 *    against fully-known patches elsewhere in the image (SSD over the
 *    known part) and copied in, highest-confidence boundary first.
 *    Reconstructs repeating texture (brick, fabric, grass) that
 *    diffusion would smear.
 * "auto" (default) measures gradient energy around the mask and picks
 * patch for textured surroundings, diffusion for smooth ones.
 *
 * This is classical inpainting, not generative fill: it cannot invent
 * occluded structure (a face behind the removed object stays invented
 * texture/gradient). Callers should say "remove / heal", not "AI fill".
 */
import { assertImage, cloneImage, type RgbaImage } from "./image.ts";
import {
  assertMask, dilateMask, ellipseMask, rectMask, type Mask,
} from "./subject.ts";

export type InpaintMethod = "auto" | "diffusion" | "patch";
export interface InpaintOptions {
  method?: InpaintMethod;
  /** Dilate the mask by this many px first to eat object fringe. Default 1. */
  expandPx?: number;
  /** Patch edge length (odd), patch method only. Default 7. */
  patchSize?: number;
  /** Max candidate distance px, patch method only. Default: whole image. */
  searchRadius?: number;
  /** Harmonic relaxation iterations, diffusion only. Default: auto. */
  iterations?: number;
}
export interface InpaintResult {
  image: RgbaImage;
  methodUsed: Exclude<InpaintMethod, "auto">;
  filledPixels: number;
  /** Why auto chose its method (or the forced method). */
  note: string;
}

/** BFS distance (px) from every masked pixel to the nearest known pixel. */
function distanceToKnown(hard: Uint8Array, width: number, height: number): Int32Array {
  const dist = new Int32Array(width * height).fill(-1);
  const queue: number[] = [];
  for (let p = 0; p < hard.length; p++) if (!hard[p]) { dist[p] = 0; queue.push(p); }
  for (let head = 0; head < queue.length; head++) {
    const p = queue[head];
    const x = p % width, y = Math.floor(p / width);
    const neighbours = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1,
      y > 0 ? p - width : -1, y < height - 1 ? p + width : -1];
    for (const n of neighbours) {
      if (n >= 0 && dist[n] < 0) { dist[n] = dist[p] + 1; queue.push(n); }
    }
  }
  return dist;
}

function diffusionFill(
  img: RgbaImage, hard: Uint8Array, iterationsOpt?: number,
): RgbaImage {
  const { width: w, height: h } = img;
  const out = cloneImage(img);
  const dist = distanceToKnown(hard, w, h);
  const masked: number[] = [];
  for (let p = 0; p < hard.length; p++) if (hard[p]) masked.push(p);
  masked.sort((a, b) => dist[a] - dist[b]);
  const confidence = new Float32Array(w * h);
  for (let p = 0; p < hard.length; p++) confidence[p] = hard[p] ? 0 : 1;
  const filled = new Uint8Array(w * h);
  for (let p = 0; p < hard.length; p++) filled[p] = hard[p] ? 0 : 1;

  // Fast-marching order: nearest-to-known first, so every fill has
  // already-filled neighbours to draw from (Telea's core idea).
  for (const p of masked) {
    const x = p % w, y = Math.floor(p / w);
    let weightSum = 0;
    const acc = [0, 0, 0];
    const radius = 2;
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      if (!dx && !dy) continue;
      const sx = x + dx, sy = y + dy;
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const q = sy * w + sx;
      if (!filled[q]) continue;
      const d = Math.hypot(dx, dy);
      // Telea-like weights: nearer, higher-confidence, and shallower
      // (closer to the known frontier) neighbours count more.
      const weight = (confidence[q] + 0.05) / (d * d) / (1 + Math.abs(dist[q] - dist[p]));
      weightSum += weight;
      for (let c = 0; c < 3; c++) acc[c] += out.data[q * 4 + c] * weight;
    }
    if (weightSum > 0) {
      for (let c = 0; c < 3; c++) out.data[p * 4 + c] = acc[c] / weightSum;
      confidence[p] = Math.min(1, weightSum / 4);
    }
    filled[p] = 1;
  }

  // Harmonic relaxation inside the mask only: solves Laplace's equation
  // with the surrounding pixels as boundary, removing marching seams.
  const maxDist = masked.length ? dist[masked[masked.length - 1]] : 0;
  const iterations = iterationsOpt ?? Math.min(400, Math.max(40, maxDist * 14));
  const current = new Float32Array(w * h * 3);
  for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) current[p * 3 + c] = out.data[p * 4 + c];
  // In-place Gauss-Seidel with successive over-relaxation (omega 1.7):
  // converges several times faster than Jacobi for the same sweep count.
  const omega = 1.7;
  for (let iter = 0; iter < iterations; iter++) {
    let maxDelta = 0;
    for (const p of masked) {
      const x = p % w, y = Math.floor(p / w);
      let count = 0;
      const acc = [0, 0, 0];
      const neighbours = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1,
        y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of neighbours) {
        if (q < 0) continue;
        count++;
        for (let c = 0; c < 3; c++) acc[c] += current[q * 3 + c];
      }
      if (count) for (let c = 0; c < 3; c++) {
        const target = acc[c] / count;
        const delta = (target - current[p * 3 + c]) * omega;
        current[p * 3 + c] += delta;
        maxDelta = Math.max(maxDelta, Math.abs(delta));
      }
    }
    if (maxDelta < 0.02) break; // converged to sub-quantisation change
  }
  for (const p of masked) for (let c = 0; c < 3; c++) out.data[p * 4 + c] = current[p * 3 + c];
  return out;
}

function patchFill(
  img: RgbaImage, hard: Uint8Array, patchSizeOpt?: number, searchRadius?: number,
): RgbaImage {
  const { width: w, height: h } = img;
  const out = cloneImage(img);
  const patch = Math.max(3, (patchSizeOpt ?? 7) | 1); // force odd
  const half = Math.floor(patch / 2);
  const known = new Uint8Array(w * h);
  for (let p = 0; p < hard.length; p++) known[p] = hard[p] ? 0 : 1;
  // Candidate patch centres must be fully originally-known so copied
  // texture never contains the object being removed.
  const stride = Math.max(1, Math.ceil(Math.sqrt((w * h) / 6000)));
  const candidates: { x: number; y: number }[] = [];
  for (let y = half; y < h - half; y += stride) {
    for (let x = half; x < w - half; x += stride) {
      let ok = true;
      for (let dy = -half; dy <= half && ok; dy++) {
        for (let dx = -half; dx <= half; dx++) {
          if (hard[(y + dy) * w + x + dx]) { ok = false; break; }
        }
      }
      if (ok) candidates.push({ x, y });
    }
  }
  if (!candidates.length) return diffusionFill(img, hard);

  let remaining = 0;
  for (const v of hard) remaining += v;
  const confidence = new Float32Array(w * h);
  for (let p = 0; p < hard.length; p++) confidence[p] = known[p] ? 1 : 0;

  while (remaining > 0) {
    // Pick the boundary pixel whose patch is most known (exemplar fill
    // priority); ties break toward the top-left for determinism.
    let target = -1, bestConfidence = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (known[p]) continue;
      const touchesKnown = (x > 0 && known[p - 1]) || (x < w - 1 && known[p + 1])
        || (y > 0 && known[p - w]) || (y < h - 1 && known[p + w]);
      if (!touchesKnown) continue;
      let sum = 0, count = 0;
      for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) {
        const sx = x + dx, sy = y + dy;
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
        sum += confidence[sy * w + sx]; count++;
      }
      const c = count ? sum / count : 0;
      if (c > bestConfidence) { bestConfidence = c; target = p; }
    }
    if (target < 0) break; // unreachable unless mask covers everything
    const tx = target % w, ty = Math.floor(target / w);

    let best: { x: number; y: number } | undefined;
    let bestSsd = Infinity;
    for (const cand of candidates) {
      if (searchRadius !== undefined
        && Math.hypot(cand.x - tx, cand.y - ty) > searchRadius) continue;
      let ssd = 0, compared = 0;
      for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) {
        const sx = tx + dx, sy = ty + dy;
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
        const tp = sy * w + sx;
        if (!known[tp]) continue;
        const cp = (cand.y + dy) * w + cand.x + dx;
        for (let c = 0; c < 3; c++) {
          const d = out.data[tp * 4 + c] - img.data[cp * 4 + c];
          ssd += d * d;
        }
        compared++;
        if (ssd >= bestSsd) break;
      }
      if (compared && ssd < bestSsd) { bestSsd = ssd; best = cand; }
    }
    if (!best) return diffusionFill(img, hard); // search radius excluded everything

    for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) {
      const sx = tx + dx, sy = ty + dy;
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const tp = sy * w + sx;
      if (known[tp]) continue;
      const cp = (best.y + dy) * w + best.x + dx;
      for (let c = 0; c < 3; c++) out.data[tp * 4 + c] = img.data[cp * 4 + c];
      known[tp] = 1;
      confidence[tp] = bestConfidence;
      remaining--;
    }
  }
  return out;
}

/** Mean gradient magnitude in the ring just outside the mask. */
function surroundingTexture(img: RgbaImage, hard: Uint8Array): number {
  const { width: w, height: h } = img;
  const dist = distanceToKnown(hard, w, h);
  let sum = 0, count = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const p = y * w + x;
    if (hard[p] || dist[p] > 4) continue;
    const gx = img.data[(p + 1) * 4] - img.data[(p - 1) * 4];
    const gy = img.data[(p + w) * 4] - img.data[(p - w) * 4];
    sum += Math.hypot(gx, gy);
    count++;
  }
  return count ? sum / count : 0;
}

/**
 * Remove whatever the mask covers (mask > 0.5 is removed; soft edges
 * blend). Throws when the mask covers the whole image — there is no
 * known territory to reconstruct from.
 */
export function removeObject(
  img: RgbaImage, mask: Mask, opts: InpaintOptions = {},
): InpaintResult {
  assertImage(img); assertMask(mask, img);
  const expand = Math.max(0, Math.round(opts.expandPx ?? 1));
  const effective = expand > 0 ? dilateMask(mask, expand) : mask;
  const hard = new Uint8Array(img.width * img.height);
  let filledPixels = 0;
  for (let p = 0; p < hard.length; p++) {
    hard[p] = effective.data[p] > 0.5 ? 1 : 0;
    filledPixels += hard[p];
  }
  if (filledPixels === 0) {
    return { image: cloneImage(img), methodUsed: "diffusion", filledPixels: 0, note: "empty mask: nothing removed" };
  }
  if (filledPixels >= hard.length) {
    throw new Error("removeObject: mask covers the whole image; nothing to reconstruct from");
  }
  let method = opts.method ?? "auto";
  let note = `forced ${method}`;
  if (method === "auto") {
    const texture = surroundingTexture(img, hard);
    method = texture > 16 && Math.min(img.width, img.height) >= 32 ? "patch" : "diffusion";
    note = `auto: surrounding gradient energy ${texture.toFixed(1)} -> ${method}`;
  }
  const filled = method === "patch"
    ? patchFill(img, hard, opts.patchSize, opts.searchRadius)
    : diffusionFill(img, hard, opts.iterations);
  // Blend soft mask edges back toward the original for a seamless seam.
  const out = cloneImage(img);
  for (let p = 0; p < hard.length; p++) {
    const m = Math.max(0, Math.min(1, effective.data[p]));
    if (m === 0) continue;
    for (let c = 0; c < 3; c++) {
      out.data[p * 4 + c] = filled.data[p * 4 + c] * m + img.data[p * 4 + c] * (1 - m);
    }
  }
  return { image: out, methodUsed: method, filledPixels, note };
}

export function removeRect(
  img: RgbaImage,
  rect: { x: number; y: number; width: number; height: number },
  opts: InpaintOptions = {},
): InpaintResult {
  return removeObject(img, rectMask(img.width, img.height, rect), opts);
}

/** Spot-heal a circular blemish. */
export function healSpot(
  img: RgbaImage, spot: { x: number; y: number; radius: number },
  opts: InpaintOptions = {},
): InpaintResult {
  const mask = ellipseMask(img.width, img.height, {
    cx: spot.x, cy: spot.y, rx: spot.radius, ry: spot.radius,
  });
  return removeObject(img, mask, opts);
}
