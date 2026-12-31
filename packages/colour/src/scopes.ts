/**
 * Scopes computed from an 8-bit pixel buffer as plain count arrays the
 * studio can render however it likes (canvas, WebGL, terminal).
 * Every scope's counts sum to the pixel count — the tests pin that down.
 */
import { luma709 } from "./grade.ts";

export interface ScopeBufferOptions { channels?: 3 | 4 }

function maxOf(...arrays: Uint32Array[]): number {
  let max = 0;
  for (const arr of arrays) for (const v of arr) if (v > max) max = v;
  return max;
}

function pixelCount(buffer: Uint8ClampedArray, channels: number): number {
  if (buffer.length % channels !== 0) {
    throw new RangeError(`buffer length ${buffer.length} not divisible by ${channels} channels`);
  }
  return buffer.length / channels;
}

export interface Histogram {
  bins: number;
  pixelCount: number;
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  /** Largest bin across all channels (for normalising a render). */
  max: number;
}

export function histogram(
  buffer: Uint8ClampedArray, options: ScopeBufferOptions & { bins?: number } = {},
): Histogram {
  const channels = options.channels ?? 4;
  const bins = options.bins ?? 256;
  if (!Number.isInteger(bins) || bins < 2 || bins > 1024) throw new RangeError("histogram bins must be an integer in 2..1024");
  const count = pixelCount(buffer, channels);
  const r = new Uint32Array(bins);
  const g = new Uint32Array(bins);
  const b = new Uint32Array(bins);
  const luma = new Uint32Array(bins);
  const binOf = (v255: number) => Math.min(bins - 1, Math.floor((v255 / 256) * bins));
  for (let i = 0; i < buffer.length; i += channels) {
    r[binOf(buffer[i])]++;
    g[binOf(buffer[i + 1])]++;
    b[binOf(buffer[i + 2])]++;
    luma[binOf(Math.round(luma709([buffer[i] / 255, buffer[i + 1] / 255, buffer[i + 2] / 255]) * 255))]++;
  }
  const max = maxOf(r, g, b, luma);
  return { bins, pixelCount: count, r, g, b, luma, max };
}

export interface Waveform {
  /** Image width (columns). */
  width: number;
  height: number;
  /** Value bins per column; row 0 is black, row bins-1 is white. */
  bins: number;
  pixelCount: number;
  /** Row-major [column * bins + valueBin] counts per channel. */
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  max: number;
}

/** Waveform: for each image column, distribution of values in that column. */
export function waveform(
  buffer: Uint8ClampedArray, width: number, height: number,
  options: ScopeBufferOptions & { bins?: number } = {},
): Waveform {
  const channels = options.channels ?? 4;
  const bins = options.bins ?? 256;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`waveform width/height must be positive integers, got ${width}x${height}`);
  }
  if (!Number.isInteger(bins) || bins < 2 || bins > 1024) {
    throw new RangeError("waveform bins must be an integer in 2..1024");
  }
  const count = pixelCount(buffer, channels);
  if (count !== width * height) {
    throw new RangeError(`buffer holds ${count} pixels, expected ${width}x${height}=${width * height}`);
  }
  const r = new Uint32Array(width * bins);
  const g = new Uint32Array(width * bins);
  const b = new Uint32Array(width * bins);
  const luma = new Uint32Array(width * bins);
  const binOf = (v255: number) => Math.min(bins - 1, Math.floor((v255 / 256) * bins));
  for (let p = 0; p < count; p++) {
    const i = p * channels;
    const column = p % width;
    const base = column * bins;
    r[base + binOf(buffer[i])]++;
    g[base + binOf(buffer[i + 1])]++;
    b[base + binOf(buffer[i + 2])]++;
    luma[base + binOf(Math.round(luma709([buffer[i] / 255, buffer[i + 1] / 255, buffer[i + 2] / 255]) * 255))]++;
  }
  const max = maxOf(r, g, b, luma);
  return { width, height, bins, pixelCount: count, r, g, b, luma, max };
}

export interface Vectorscope {
  /** Grid is size x size; centre is neutral grey. */
  size: number;
  pixelCount: number;
  /** Row-major counts; row 0 is +Cr (red direction), col size-1 is +Cb. */
  counts: Uint32Array;
  max: number;
}

/**
 * Vectorscope from BT.601 Cb/Cr: x = Cb, y = Cr, each in -0.5..0.5
 * mapped onto the grid. Neutral pixels land in the centre cell.
 */
export function vectorscope(
  buffer: Uint8ClampedArray, options: ScopeBufferOptions & { size?: number } = {},
): Vectorscope {
  const channels = options.channels ?? 4;
  const size = options.size ?? 256;
  if (!Number.isInteger(size) || size < 3 || size > 1024) throw new RangeError("vectorscope size must be an integer in 3..1024");
  const count = pixelCount(buffer, channels);
  const counts = new Uint32Array(size * size);
  for (let i = 0; i < buffer.length; i += channels) {
    const r = buffer[i] / 255;
    const g = buffer[i + 1] / 255;
    const b = buffer[i + 2] / 255;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const cb = (b - y) * 0.564; // ~ -0.5..0.5
    const cr = (r - y) * 0.713;
    const col = Math.min(size - 1, Math.max(0, Math.floor((cb + 0.5) * size)));
    const row = Math.min(size - 1, Math.max(0, Math.floor((0.5 - cr) * size)));
    counts[row * size + col]++;
  }
  return { size, pixelCount: count, counts, max: maxOf(counts) };
}

/** Sum helper (scopes tests + UI sanity checks). */
export function scopeSum(counts: Uint32Array): number {
  let sum = 0;
  for (const n of counts) sum += n;
  return sum;
}
