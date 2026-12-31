/**
 * Select-subject / select-background / flood select on RGBA buffers,
 * pure JS (no model download, works in the browser studio and daemon).
 *
 * Method (classical, deterministic): border colour model + local-contrast
 * saliency + saturation contrast + centre/seed prior -> Otsu threshold ->
 * connected-component cleanup + hole fill -> two GrabCut-style
 * foreground/background Gaussian re-scoring passes. This is genuinely
 * good on centred subjects against distinct backgrounds (product shots,
 * talking-head stills, thumbnails) and honestly weaker than a matting
 * model on hair/fur/complex scenes — `confidence` reports how separable
 * the subject was so callers can warn instead of pretending.
 */
import {
  assertImage, blurImage, cloneImage, createImage,
  type Rgb, type RgbaImage,
} from "./image.ts";
import { resizeImage } from "./transform.ts";

/** Soft mask, row-major, values 0..1 (1 = selected). */
export interface Mask { width: number; height: number; data: Float32Array }

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export function createMask(width: number, height: number, fill = 0): Mask {
  if (!(width > 0 && height > 0)) throw new Error(`Invalid mask size ${width}x${height}`);
  return { width, height, data: new Float32Array(width * height).fill(clamp01(fill)) };
}
export function assertMask(mask: Mask, img?: RgbaImage): void {
  if (!(mask.width > 0 && mask.height > 0) || mask.data.length !== mask.width * mask.height) {
    throw new Error(`Invalid mask ${mask.width}x${mask.height} with ${mask.data.length} values`);
  }
  if (img && (mask.width !== img.width || mask.height !== img.height)) {
    throw new Error(`Mask ${mask.width}x${mask.height} does not match image ${img.width}x${img.height}`);
  }
}
export const cloneMask = (m: Mask): Mask => ({ ...m, data: new Float32Array(m.data) });

export function rectMask(
  width: number, height: number,
  rect: { x: number; y: number; width: number; height: number },
): Mask {
  const mask = createMask(width, height);
  const x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask.data[y * width + x] = 1;
  return mask;
}

export function ellipseMask(
  width: number, height: number,
  ellipse: { cx: number; cy: number; rx: number; ry: number },
): Mask {
  const mask = createMask(width, height);
  const { cx, cy, rx, ry } = ellipse;
  if (!(rx > 0 && ry > 0)) return mask;
  const x0 = Math.max(0, Math.floor(cx - rx)), x1 = Math.min(width - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry)), y1 = Math.min(height - 1, Math.ceil(cy + ry));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
    if (d <= 1) mask.data[y * width + x] = 1;
  }
  return mask;
}

export interface BrushStroke {
  points: { x: number; y: number }[];
  radius: number;
  /** 0..1 edge softness, default 0.3. */
  hardness?: number;
  /** Paint (1) or erase (0), default paint. */
  value?: 0 | 1;
}

/** Rasterise brush strokes into a mask (segments are interpolated). */
export function brushMask(width: number, height: number, strokes: BrushStroke[]): Mask {
  const mask = createMask(width, height);
  for (const stroke of strokes) {
    const r = Math.max(0.5, stroke.radius);
    const hardness = clamp01(stroke.hardness ?? 0.3);
    const value = stroke.value ?? 1;
    const stamp = (cx: number, cy: number) => {
      const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(width - 1, Math.ceil(cx + r));
      const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(height - 1, Math.ceil(cy + r));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy) / r;
        if (d > 1) continue;
        const a = d <= hardness ? 1 : 1 - (d - hardness) / Math.max(1e-6, 1 - hardness);
        const i = y * width + x;
        mask.data[i] = value === 1
          ? Math.max(mask.data[i], a)
          : Math.min(mask.data[i], 1 - a);
      }
    };
    const pts = stroke.points;
    if (!pts.length) continue;
    stamp(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / Math.max(1, r / 2)));
      for (let s = 1; s <= steps; s++) {
        stamp(pts[i - 1].x + (dx * s) / steps, pts[i - 1].y + (dy * s) / steps);
      }
    }
  }
  return mask;
}

export function invertMask(mask: Mask): Mask {
  assertMask(mask);
  const out = cloneMask(mask);
  for (let i = 0; i < out.data.length; i++) out.data[i] = 1 - out.data[i];
  return out;
}

export function combineMasks(a: Mask, b: Mask, op: "union" | "intersect" | "subtract" | "multiply"): Mask {
  assertMask(a); assertMask(b);
  if (a.width !== b.width || a.height !== b.height) throw new Error("combineMasks: size mismatch");
  const out = createMask(a.width, a.height);
  for (let i = 0; i < out.data.length; i++) {
    const x = a.data[i], y = b.data[i];
    out.data[i] = op === "union" ? Math.max(x, y)
      : op === "intersect" ? Math.min(x, y)
      : op === "subtract" ? clamp01(x - y)
      : x * y;
  }
  return out;
}

/** Fraction of pixels with value > threshold (default 0.5). */
export function maskCoverage(mask: Mask, threshold = 0.5): number {
  assertMask(mask);
  let n = 0;
  for (const v of mask.data) if (v > threshold) n++;
  return n / mask.data.length;
}

export function maskBounds(
  mask: Mask, threshold = 0.5,
): { x: number; y: number; width: number; height: number } | undefined {
  assertMask(mask);
  let x0 = mask.width, y0 = mask.height, x1 = -1, y1 = -1;
  for (let y = 0; y < mask.height; y++) for (let x = 0; x < mask.width; x++) {
    if (mask.data[y * mask.width + x] > threshold) {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y);
      x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  return x1 < 0 ? undefined : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

// ------------------------------------------------------------ mask refine

/** Separable box blur over a Float32 field (sliding window, edge-clamped). */
export function boxBlurField(
  src: Float32Array, width: number, height: number, radius: number,
): Float32Array<ArrayBuffer> {
  const r = Math.max(0, Math.round(radius));
  if (r === 0) return new Float32Array(src);
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const pass = (input: Float32Array, output: Float32Array, horizontal: boolean) => {
    const lines = horizontal ? height : width;
    const len = horizontal ? width : height;
    for (let line = 0; line < lines; line++) {
      const at = (i: number) => horizontal ? line * width + i : i * width + line;
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += input[at(Math.max(0, Math.min(len - 1, i)))];
      for (let i = 0; i < len; i++) {
        output[at(i)] = sum / (2 * r + 1);
        const leave = Math.max(0, Math.min(len - 1, i - r));
        const enter = Math.max(0, Math.min(len - 1, i + r + 1));
        sum += input[at(enter)] - input[at(leave)];
      }
    }
  };
  pass(src, tmp, true);
  pass(tmp, out, false);
  return out;
}

function morph(mask: Mask, radius: number, mode: "erode" | "dilate"): Mask {
  const r = Math.max(0, Math.round(radius));
  if (r === 0) return cloneMask(mask);
  const { width: w, height: h } = mask;
  // Separable square structuring element: horizontal then vertical min/max.
  const pass = (src: Float32Array, horizontal: boolean) => {
    const dst = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let best = mode === "erode" ? Infinity : -Infinity;
      for (let k = -r; k <= r; k++) {
        const sx = horizontal ? Math.max(0, Math.min(w - 1, x + k)) : x;
        const sy = horizontal ? y : Math.max(0, Math.min(h - 1, y + k));
        const v = src[sy * w + sx];
        best = mode === "erode" ? Math.min(best, v) : Math.max(best, v);
      }
      dst[y * w + x] = best;
    }
    return dst;
  };
  return { width: w, height: h, data: pass(pass(mask.data, true), false) };
}

export const erodeMask = (mask: Mask, radius: number): Mask => morph(mask, radius, "erode");
export const dilateMask = (mask: Mask, radius: number): Mask => morph(mask, radius, "dilate");

/** Feather (soften) mask edges by box-blur radius px (two passes ≈ gaussian). */
export function featherMask(mask: Mask, radius: number): Mask {
  assertMask(mask);
  const r = Math.max(0, Math.round(radius));
  if (r === 0) return cloneMask(mask);
  const once = boxBlurField(mask.data, mask.width, mask.height, r);
  return { width: mask.width, height: mask.height, data: boxBlurField(once, mask.width, mask.height, r) };
}

export interface RefineOptions {
  erode?: number;
  dilate?: number;
  feather?: number;
  /** Levels: values <= blackPoint -> 0, >= whitePoint -> 1. */
  blackPoint?: number;
  whitePoint?: number;
}

export function refineMask(mask: Mask, opts: RefineOptions = {}): Mask {
  assertMask(mask);
  let out = cloneMask(mask);
  if (opts.erode) out = erodeMask(out, opts.erode);
  if (opts.dilate) out = dilateMask(out, opts.dilate);
  const bp = clamp01(opts.blackPoint ?? 0), wp = clamp01(opts.whitePoint ?? 1);
  if (bp > 0 || wp < 1) {
    const range = Math.max(1e-6, wp - bp);
    for (let i = 0; i < out.data.length; i++) out.data[i] = clamp01((out.data[i] - bp) / range);
  }
  if (opts.feather) out = featherMask(out, opts.feather);
  return out;
}

// --------------------------------------------------------- subject select

function luminanceField(img: RgbaImage): Float32Array {
  const lum = new Float32Array(img.width * img.height);
  for (let i = 0, p = 0; i < img.data.length; i += 4, p++) {
    lum[p] = 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2];
  }
  return lum;
}

function otsuThreshold(scores: Float32Array): number {
  const bins = new Float64Array(256);
  for (const s of scores) bins[Math.min(255, Math.floor(clamp01(s) * 256))]++;
  const total = scores.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * bins[i];
  let sumB = 0, weightB = 0, best = 0, threshold = 128;
  for (let i = 0; i < 256; i++) {
    weightB += bins[i];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;
    sumB += i * bins[i];
    const meanB = sumB / weightB, meanF = (sum - sumB) / weightF;
    const between = weightB * weightF * (meanB - meanF) ** 2;
    if (between > best) { best = between; threshold = i; }
  }
  return threshold / 255;
}

/** Keep plausible subject components, drop specks, fill interior holes. */
function cleanupComponents(
  hard: Uint8Array, width: number, height: number,
  seed?: { x: number; y: number },
): Uint8Array<ArrayBuffer> {
  const labels = new Int32Array(width * height).fill(-1);
  const components: { pixels: number[]; cx: number; cy: number; touchesBorder: boolean }[] = [];
  const stack: number[] = [];
  for (let start = 0; start < hard.length; start++) {
    if (!hard[start] || labels[start] >= 0) continue;
    const id = components.length;
    const pixels: number[] = [];
    let sx = 0, sy = 0, touchesBorder = false;
    stack.length = 0;
    stack.push(start);
    labels[start] = id;
    while (stack.length) {
      const p = stack.pop() as number;
      pixels.push(p);
      const x = p % width, y = Math.floor(p / width);
      sx += x; sy += y;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesBorder = true;
      const neighbours = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1,
        y > 0 ? p - width : -1, y < height - 1 ? p + width : -1];
      for (const n of neighbours) {
        if (n >= 0 && hard[n] && labels[n] < 0) { labels[n] = id; stack.push(n); }
      }
    }
    components.push({ pixels, cx: sx / pixels.length, cy: sy / pixels.length, touchesBorder });
  }
  const out = new Uint8Array(hard.length);
  if (!components.length) return out;
  const largest = Math.max(...components.map((c) => c.pixels.length));
  const seedLabel = seed
    ? labels[Math.max(0, Math.min(height - 1, Math.round(seed.y))) * width
        + Math.max(0, Math.min(width - 1, Math.round(seed.x)))]
    : -1;
  components.forEach((c, id) => {
    const area = c.pixels.length;
    const central = c.cx > width * 0.15 && c.cx < width * 0.85
      && c.cy > height * 0.1 && c.cy < height * 0.9;
    const keep = id === seedLabel
      || area === largest
      || (central && area > largest * 0.08 && area > width * height * 0.002);
    if (keep) for (const p of c.pixels) out[p] = 1;
  });
  // Fill holes: background reachable from the border stays 0, the rest
  // (enclosed non-subject) becomes subject.
  const reached = new Uint8Array(hard.length);
  const queue: number[] = [];
  const seedBorder = (p: number) => { if (!out[p] && !reached[p]) { reached[p] = 1; queue.push(p); } };
  for (let x = 0; x < width; x++) { seedBorder(x); seedBorder((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { seedBorder(y * width); seedBorder(y * width + width - 1); }
  while (queue.length) {
    const p = queue.pop() as number;
    const x = p % width, y = Math.floor(p / width);
    const neighbours = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1,
      y > 0 ? p - width : -1, y < height - 1 ? p + width : -1];
    for (const n of neighbours) if (n >= 0 && !out[n] && !reached[n]) { reached[n] = 1; queue.push(n); }
  }
  for (let p = 0; p < out.length; p++) if (!out[p] && !reached[p]) out[p] = 1;
  return out;
}

export interface SelectSubjectOptions {
  /** 0..1, default 0.5. Higher selects more (looser threshold). */
  sensitivity?: number;
  /** Feather radius px applied to the final mask, default 1. */
  feather?: number;
  /** Bias selection toward this point instead of the image centre. */
  seedPoint?: { x: number; y: number };
  /** 0..1 strength of the centre/seed prior, default 0.55. */
  centreBias?: number;
}

export interface SelectSubjectResult {
  mask: Mask;
  coverage: number;
  bounds?: { x: number; y: number; width: number; height: number };
  /** 0..1 separability of subject vs background scores. Low = warn user. */
  confidence: number;
  method: string;
}

export function selectSubject(img: RgbaImage, opts: SelectSubjectOptions = {}): SelectSubjectResult {
  assertImage(img);
  const { width: w, height: h } = img;
  const n = w * h;
  const sensitivity = clamp01(opts.sensitivity ?? 0.5);
  const centreBias = clamp01(opts.centreBias ?? 0.55);
  const focus = opts.seedPoint ?? { x: w / 2, y: h / 2 };

  // Border background model (mean/std per channel + mean saturation).
  const band = Math.max(1, Math.min(12, Math.floor(Math.min(w, h) / 24)));
  const sums = [0, 0, 0], sqSums = [0, 0, 0];
  let borderCount = 0, borderSat = 0;
  const sampleBorder = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) { sums[c] += img.data[i + c]; sqSums[c] += img.data[i + c] ** 2; }
    const mx = Math.max(img.data[i], img.data[i + 1], img.data[i + 2]);
    const mn = Math.min(img.data[i], img.data[i + 1], img.data[i + 2]);
    borderSat += mx === 0 ? 0 : (mx - mn) / mx;
    borderCount++;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x < band || y < band || x >= w - band || y >= h - band) sampleBorder(x, y);
  }
  const bgMean = sums.map((s) => s / borderCount);
  const bgStd = sqSums.map((s, c) => Math.sqrt(Math.max(0, s / borderCount - bgMean[c] ** 2)));
  const bgSat = borderSat / borderCount;

  // Saliency: |luminance - blurred luminance| (local contrast), smoothed.
  const lum = luminanceField(img);
  const blurRadius = Math.max(2, Math.round(Math.min(w, h) / 14));
  const lumBlur = boxBlurField(lum, w, h, blurRadius);
  let saliency = new Float32Array(n);
  for (let p = 0; p < n; p++) saliency[p] = clamp01(Math.abs(lum[p] - lumBlur[p]) / 56);
  saliency = boxBlurField(saliency, w, h, Math.max(1, Math.round(blurRadius / 2)));

  const sigma = Math.max(w, h) * 0.42;
  const scores = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, i = p * 4;
    let distSq = 0;
    for (let c = 0; c < 3; c++) {
      const d = (img.data[i + c] - bgMean[c]) / (bgStd[c] + 14);
      distSq += d * d;
    }
    const colourDist = 1 - Math.exp(-Math.sqrt(distSq) / 2.2);
    const mx = Math.max(img.data[i], img.data[i + 1], img.data[i + 2]);
    const mn = Math.min(img.data[i], img.data[i + 1], img.data[i + 2]);
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    const satDiff = clamp01(Math.abs(sat - bgSat) * 1.6);
    const prior = Math.exp(-(((x - focus.x) ** 2 + (y - focus.y) ** 2) / (2 * sigma * sigma)));
    scores[p] = clamp01(
      0.52 * colourDist + 0.18 * saliency[p] + 0.1 * satDiff
      + 0.2 * centreBias * prior + 0.08 * prior * colourDist,
    );
  }

  const threshold = clamp01(otsuThreshold(scores) * (1.18 - sensitivity * 0.36));
  let hard = new Uint8Array(n);
  for (let p = 0; p < n; p++) hard[p] = scores[p] > threshold ? 1 : 0;
  hard = cleanupComponents(hard, w, h, opts.seedPoint);

  // GrabCut-style passes: fit fg/bg Gaussians to the current split and
  // re-score with a spatial-coherence prior from the blurred mask.
  for (let pass = 0; pass < 2; pass++) {
    const fg = { sum: [0, 0, 0], sq: [0, 0, 0], count: 0 };
    const bg = { sum: [0, 0, 0], sq: [0, 0, 0], count: 0 };
    for (let p = 0; p < n; p++) {
      const bucket = hard[p] ? fg : bg;
      bucket.count++;
      for (let c = 0; c < 3; c++) {
        bucket.sum[c] += img.data[p * 4 + c];
        bucket.sq[c] += img.data[p * 4 + c] ** 2;
      }
    }
    if (!fg.count || !bg.count) break;
    const stats = (b: typeof fg) => ({
      mean: b.sum.map((s) => s / b.count),
      std: b.sq.map((s, c) => Math.sqrt(Math.max(64, s / b.count - (b.sum[c] / b.count) ** 2))),
    });
    const fgS = stats(fg), bgS = stats(bg);
    const priorField = boxBlurField(Float32Array.from(hard), w, h, 2);
    const next = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      let dFg = 0, dBg = 0;
      for (let c = 0; c < 3; c++) {
        dFg += ((img.data[p * 4 + c] - fgS.mean[c]) / fgS.std[c]) ** 2;
        dBg += ((img.data[p * 4 + c] - bgS.mean[c]) / bgS.std[c]) ** 2;
      }
      const colourVote = 1 / (1 + Math.exp(-(Math.sqrt(dBg) - Math.sqrt(dFg)) / 1.4));
      const score = 0.72 * colourVote + 0.28 * priorField[p];
      next[p] = score > 0.5 - (sensitivity - 0.5) * 0.18 ? 1 : 0;
    }
    hard = cleanupComponents(next, w, h, opts.seedPoint);
  }

  // Confidence: separation of original scores inside vs outside.
  let inSum = 0, inCount = 0, outSum = 0, outCount = 0;
  for (let p = 0; p < n; p++) {
    if (hard[p]) { inSum += scores[p]; inCount++; } else { outSum += scores[p]; outCount++; }
  }
  const confidence = inCount && outCount
    ? clamp01((inSum / inCount - outSum / outCount) * 1.7) : 0;

  let mask: Mask = { width: w, height: h, data: Float32Array.from(hard) };
  const feather = opts.feather ?? 1;
  if (feather > 0) mask = featherMask(mask, feather);
  return {
    mask, coverage: maskCoverage(mask), bounds: maskBounds(mask), confidence,
    method: "border-model + saliency + centre prior, Otsu, component cleanup, 2x fg/bg Gaussian re-score (no ML model)",
  };
}

export function selectBackground(img: RgbaImage, opts: SelectSubjectOptions = {}): SelectSubjectResult {
  const subject = selectSubject(img, opts);
  const mask = invertMask(subject.mask);
  return { ...subject, mask, coverage: maskCoverage(mask), bounds: maskBounds(mask) };
}

/**
 * Magic-wand flood select from a seed pixel by colour distance.
 * Contiguous (default) only grows through similar neighbours; the local
 * step limit stops it leaking across a soft gradient into a new colour.
 */
export function floodSelect(
  img: RgbaImage, seed: { x: number; y: number },
  opts: { tolerance?: number; contiguous?: boolean; feather?: number } = {},
): Mask {
  assertImage(img);
  const { width: w, height: h } = img;
  const sx = Math.max(0, Math.min(w - 1, Math.round(seed.x)));
  const sy = Math.max(0, Math.min(h - 1, Math.round(seed.y)));
  const tolerance = Math.max(0, opts.tolerance ?? 48);
  const si = (sy * w + sx) * 4;
  const seedColour = [img.data[si], img.data[si + 1], img.data[si + 2]];
  const distToSeed = (p: number) => Math.hypot(
    img.data[p * 4] - seedColour[0],
    img.data[p * 4 + 1] - seedColour[1],
    img.data[p * 4 + 2] - seedColour[2],
  );
  const mask = createMask(w, h);
  if (opts.contiguous === false) {
    for (let p = 0; p < w * h; p++) if (distToSeed(p) <= tolerance) mask.data[p] = 1;
  } else {
    const stepLimit = Math.max(12, tolerance * 0.65);
    const seen = new Uint8Array(w * h);
    const stack = [sy * w + sx];
    seen[sy * w + sx] = 1;
    while (stack.length) {
      const p = stack.pop() as number;
      if (distToSeed(p) > tolerance) continue;
      mask.data[p] = 1;
      const x = p % w, y = Math.floor(p / w);
      const neighbours = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1,
        y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const nb of neighbours) {
        if (nb < 0 || seen[nb]) continue;
        const step = Math.hypot(
          img.data[nb * 4] - img.data[p * 4],
          img.data[nb * 4 + 1] - img.data[p * 4 + 1],
          img.data[nb * 4 + 2] - img.data[p * 4 + 2],
        );
        if (step <= stepLimit) { seen[nb] = 1; stack.push(nb); }
      }
    }
  }
  return opts.feather ? featherMask(mask, opts.feather) : mask;
}

// ------------------------------------------------------- cutout / replace

/** Subject cutout: alpha *= mask, RGB preserved. */
export function cutout(img: RgbaImage, mask: Mask): RgbaImage {
  assertImage(img); assertMask(mask, img);
  const out = cloneImage(img);
  for (let p = 0; p < mask.data.length; p++) {
    out.data[p * 4 + 3] = Math.round(img.data[p * 4 + 3] * clamp01(mask.data[p]));
  }
  return out;
}

export type BackgroundSpec =
  | { kind: "transparent" }
  | { kind: "colour"; color: Rgb }
  | { kind: "gradient"; from: Rgb; to: Rgb; angleDeg?: number }
  | { kind: "blur"; radius?: number; brightness?: number }
  | { kind: "image"; image: RgbaImage; fit?: "cover" | "contain" | "stretch"; padColor?: Rgb };

function backgroundImage(img: RgbaImage, bg: BackgroundSpec): RgbaImage {
  const { width: w, height: h } = img;
  switch (bg.kind) {
    case "transparent":
    case "colour": {
      const c = bg.kind === "colour" ? bg.color : [0, 0, 0] as Rgb;
      return createImage(w, h, [c[0], c[1], c[2], 255]);
    }
    case "gradient": {
      const out = createImage(w, h);
      const angle = ((bg.angleDeg ?? 90) * Math.PI) / 180;
      const dx = Math.cos(angle), dy = Math.sin(angle);
      const extent = Math.abs(dx) * w + Math.abs(dy) * h || 1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const t = clamp01(((x - w / 2) * dx + (y - h / 2) * dy) / extent + 0.5);
        const i = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) out.data[i + c] = bg.from[c] + (bg.to[c] - bg.from[c]) * t;
      }
      return out;
    }
    case "blur": {
      const blurred = blurImage(img, bg.radius ?? Math.max(4, Math.round(Math.min(w, h) / 24)));
      const brightness = bg.brightness ?? 1;
      if (brightness !== 1) {
        for (let i = 0; i < blurred.data.length; i += 4) {
          blurred.data[i] *= brightness;
          blurred.data[i + 1] *= brightness;
          blurred.data[i + 2] *= brightness;
        }
      }
      return blurred;
    }
    case "image": {
      assertImage(bg.image);
      const fit = bg.fit ?? "cover";
      if (fit === "stretch") return resizeImage(bg.image, w, h);
      const scale = fit === "cover"
        ? Math.max(w / bg.image.width, h / bg.image.height)
        : Math.min(w / bg.image.width, h / bg.image.height);
      const sw = Math.max(1, Math.round(bg.image.width * scale));
      const sh = Math.max(1, Math.round(bg.image.height * scale));
      const scaled = resizeImage(bg.image, sw, sh);
      const pad = bg.padColor ?? [0, 0, 0];
      const out = createImage(w, h, [pad[0], pad[1], pad[2], 255]);
      const ox = Math.round((w - sw) / 2), oy = Math.round((h - sh) / 2);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const tx = x + ox, ty = y + oy;
        if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
        const si = (y * sw + x) * 4, ti = (ty * w + tx) * 4;
        out.data[ti] = scaled.data[si];
        out.data[ti + 1] = scaled.data[si + 1];
        out.data[ti + 2] = scaled.data[si + 2];
        out.data[ti + 3] = 255;
      }
      return out;
    }
  }
}

/**
 * Replace everything outside the subject mask. Feathered masks blend
 * cleanly; "transparent" returns a cutout (alpha = mask).
 */
export function replaceBackground(img: RgbaImage, mask: Mask, bg: BackgroundSpec): RgbaImage {
  assertImage(img); assertMask(mask, img);
  if (bg.kind === "transparent") return cutout(img, mask);
  const background = backgroundImage(img, bg);
  const out = cloneImage(img);
  for (let p = 0; p < mask.data.length; p++) {
    const m = clamp01(mask.data[p]), i = p * 4;
    for (let c = 0; c < 3; c++) {
      out.data[i + c] = img.data[i + c] * m + background.data[i + c] * (1 - m);
    }
    out.data[i + 3] = 255;
  }
  return out;
}

/** Tint selected pixels for mask preview in the studio. */
export function overlayMask(
  img: RgbaImage, mask: Mask,
  opts: { color?: Rgb; opacity?: number } = {},
): RgbaImage {
  assertImage(img); assertMask(mask, img);
  const color = opts.color ?? [212, 255, 58];
  const opacity = clamp01(opts.opacity ?? 0.55);
  const out = cloneImage(img);
  for (let p = 0; p < mask.data.length; p++) {
    const a = clamp01(mask.data[p]) * opacity, i = p * 4;
    for (let c = 0; c < 3; c++) out.data[i + c] = img.data[i + c] * (1 - a) + color[c] * a;
  }
  return out;
}
