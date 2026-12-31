/** Pure pixel pipeline on RGBA buffers. Every op returns a new image. */

export interface RgbaImage { width: number; height: number; /** RGBA, row-major, length w*h*4 */ data: Uint8ClampedArray }
export type Rgb = [number, number, number];

export function createImage(width: number, height: number, fill: [number, number, number, number] = [0, 0, 0, 255]): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2]; data[i + 3] = fill[3]; }
  return { width, height, data };
}
export function cloneImage(img: RgbaImage): RgbaImage {
  return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
}
export function assertImage(img: RgbaImage): void {
  if (!(img.width > 0 && img.height > 0) || img.data.length !== img.width * img.height * 4)
    throw new Error(`Invalid RGBA image ${img.width}x${img.height} with ${img.data.length} bytes`);
}

export interface ImageStats {
  mean: Rgb; meanLuminance: number; minLuminance: number; maxLuminance: number;
  /** Mean saturation 0..1 (HSL-style chroma / lightness range). */
  meanSaturation: number; clippedBlackPct: number; clippedWhitePct: number;
}
export function imageStats(img: RgbaImage): ImageStats {
  assertImage(img);
  let r = 0, g = 0, b = 0, lum = 0, sat = 0, min = 255, max = 0, black = 0, white = 0;
  const px = img.width * img.height;
  for (let i = 0; i < img.data.length; i += 4) {
    const R = img.data[i], G = img.data[i + 1], B = img.data[i + 2];
    r += R; g += G; b += B;
    const l = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    lum += l; min = Math.min(min, l); max = Math.max(max, l);
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    sat += mx === 0 ? 0 : (mx - mn) / mx;
    if (l < 4) black++; if (l > 251) white++;
  }
  return {
    mean: [r / px, g / px, b / px], meanLuminance: lum / px,
    minLuminance: min, maxLuminance: max, meanSaturation: sat / px,
    clippedBlackPct: (black / px) * 100, clippedWhitePct: (white / px) * 100,
  };
}

export interface Adjustments {
  /** Stops, -3..3 (0 neutral). */
  exposure?: number;
  /** -1..1 (0 neutral). */
  contrast?: number;
  /** -1 (mono) .. 2 (0 neutral). */
  saturation?: number;
  /** -1 cool .. 1 warm. */
  temperature?: number;
  /** -1 green .. 1 magenta. */
  tint?: number;
  /** Lift shadows / roll off highlights, -1..1 each. */
  shadows?: number; highlights?: number;
  /** Fade: lift black point 0..1. */
  fade?: number;
  /** 3x3 channel mixer rows for R,G,B outputs (mono, teal-orange, film…). */
  channelMix?: [Rgb, Rgb, Rgb];
  /** Split tone: colour pushed into shadows / highlights, strength 0..1. */
  splitShadow?: { color: Rgb; strength: number };
  splitHighlight?: { color: Rgb; strength: number };
  /** Sharpen amount 0..2 (unsharp-style convolution). */
  sharpen?: number;
  /** Box-blur radius in px (0 = off). */
  blur?: number;
  /** Vignette strength 0..1. */
  vignette?: number;
  /** Film grain strength 0..1, deterministic via grainSeed. */
  grain?: number; grainSeed?: number;
}

const clamp255 = (v: number) => Math.max(0, Math.min(255, v));

/** 3x3 convolution (edge-clamped), alpha preserved. */
export function convolve(img: RgbaImage, kernel: number[]): RgbaImage {
  assertImage(img);
  const { width: w, height: h } = img;
  const out = cloneImage(img);
  const kSum = kernel.reduce((s, k) => s + k, 0) || 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let ky = -1; ky <= 1; ky++) for (let kx = -1; kx <= 1; kx++) {
        const sx = Math.max(0, Math.min(w - 1, x + kx)), sy = Math.max(0, Math.min(h - 1, y + ky));
        sum += img.data[(sy * w + sx) * 4 + c] * kernel[(ky + 1) * 3 + kx + 1];
      }
      out.data[(y * w + x) * 4 + c] = clamp255(sum / kSum);
    }
  }
  return out;
}

export function sharpenImage(img: RgbaImage, amount = 0.6): RgbaImage {
  const a = amount;
  return convolve(img, [0, -a, 0, -a, 1 + 4 * a, -a, 0, -a, 0]);
}

/** Separable box blur, radius in px. */
export function blurImage(img: RgbaImage, radius = 2): RgbaImage {
  assertImage(img);
  const r = Math.max(1, Math.round(radius)), { width: w, height: h } = img;
  const pass = (src: Uint8ClampedArray, horizontal: boolean) => {
    const dst = new Uint8ClampedArray(src);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
      let sum = 0, count = 0;
      for (let k = -r; k <= r; k++) {
        const sx = horizontal ? Math.max(0, Math.min(w - 1, x + k)) : x;
        const sy = horizontal ? y : Math.max(0, Math.min(h - 1, y + k));
        sum += src[(sy * w + sx) * 4 + c]; count++;
      }
      dst[(y * w + x) * 4 + c] = sum / count;
    }
    return dst;
  };
  return { width: w, height: h, data: pass(pass(img.data, true), false) };
}

/** Apply a full adjustment stack. Order: exposure/WB -> tone -> colour -> spatial -> vignette/grain. */
export function applyAdjustments(img: RgbaImage, adj: Adjustments): RgbaImage {
  assertImage(img);
  const out = cloneImage(img);
  const gain = Math.pow(2, adj.exposure ?? 0);
  const temp = adj.temperature ?? 0, tint = adj.tint ?? 0;
  const wb: Rgb = [gain * (1 + temp * 0.18), gain * (1 - tint * 0.12), gain * (1 - temp * 0.18)];
  const cSlope = 1 + (adj.contrast ?? 0) * 0.9;
  const sat = 1 + (adj.saturation ?? 0);
  const fade = (adj.fade ?? 0) * 64;
  const d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i] * wb[0], g = d[i + 1] * wb[1], b = d[i + 2] * wb[2];
    // shadows/highlights: luminance-weighted lift/pull
    const lum0 = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const lift = ((adj.shadows ?? 0) * (1 - lum0) * (1 - lum0) + (adj.highlights ?? 0) * lum0 * lum0) * 64;
    r += lift; g += lift; b += lift;
    r = (r - 128) * cSlope + 128; g = (g - 128) * cSlope + 128; b = (b - 128) * cSlope + 128;
    if (adj.channelMix) {
      const m = adj.channelMix;
      [r, g, b] = [
        m[0][0] * r + m[0][1] * g + m[0][2] * b,
        m[1][0] * r + m[1][1] * g + m[1][2] * b,
        m[2][0] * r + m[2][1] * g + m[2][2] * b,
      ];
    }
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = lum + (r - lum) * sat; g = lum + (g - lum) * sat; b = lum + (b - lum) * sat;
    const t = Math.max(0, Math.min(1, lum / 255));
    if (adj.splitShadow) {
      const s = adj.splitShadow, wgt = (1 - t) * (1 - t) * s.strength;
      r += (s.color[0] - r) * wgt * 0.5; g += (s.color[1] - g) * wgt * 0.5; b += (s.color[2] - b) * wgt * 0.5;
    }
    if (adj.splitHighlight) {
      const s = adj.splitHighlight, wgt = t * t * s.strength;
      r += (s.color[0] - r) * wgt * 0.5; g += (s.color[1] - g) * wgt * 0.5; b += (s.color[2] - b) * wgt * 0.5;
    }
    const fadeScale = 1 - fade / 255;
    d[i] = clamp255(r * fadeScale + fade);
    d[i + 1] = clamp255(g * fadeScale + fade);
    d[i + 2] = clamp255(b * fadeScale + fade);
  }
  let result = out;
  if (adj.blur) result = blurImage(result, adj.blur);
  if (adj.sharpen) result = sharpenImage(result, adj.sharpen);
  if (adj.vignette || adj.grain) {
    const { width: w, height: h } = result;
    let state = (adj.grainSeed ?? 12345) >>> 0;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
    const cx = w / 2, cy = h / 2, maxDist = Math.hypot(cx, cy) || 1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const dist = Math.hypot(x - cx, y - cy) / maxDist;
      const v = 1 - (adj.vignette ?? 0) * Math.pow(Math.max(0, dist - 0.35) / 0.65, 2);
      const grain = adj.grain ? (rand() - 0.5) * 2 * adj.grain * 36 : 0;
      result.data[i] = clamp255(result.data[i] * v + grain);
      result.data[i + 1] = clamp255(result.data[i + 1] * v + grain);
      result.data[i + 2] = clamp255(result.data[i + 2] * v + grain);
    }
  }
  return result;
}

/** Blend two same-size images: out = a*(1-t) + b*t (used for preset intensity / layer opacity). */
export function blendImages(a: RgbaImage, b: RgbaImage, t: number): RgbaImage {
  assertImage(a); assertImage(b);
  if (a.width !== b.width || a.height !== b.height) throw new Error("blendImages: size mismatch");
  const out = cloneImage(a);
  for (let i = 0; i < out.data.length; i++) out.data[i] = a.data[i] * (1 - t) + b.data[i] * t;
  return out;
}
