/**
 * Grade node model extending core-ir ColourIR, and pure pixel application.
 *
 * Conventions (ColourIR leaves these open, so they are fixed here):
 * - Pixel channels are floats, nominally 0..1.
 * - Wheels: lift is additive and shadow-weighted (neutral [0,0,0]),
 *   gamma is an exponent (neutral [1,1,1]), gain is multiplicative
 *   (neutral [1,1,1]).
 * - temperature/tint are -100..100, 0 neutral. Positive temperature warms
 *   (red up, blue down); positive tint goes magenta (green down).
 * - CDL follows ASC: out = (slope * in + offset) ^ power, then saturation
 *   around Rec.709 luma.
 * Application order: temperature/tint -> exposure/contrast -> wheels ->
 * CDL (+saturation) -> curves -> HSL qualifiers -> vibrance.
 * Values are clamped to >= 0 before exponentiation; final output is
 * clamped to 0..1 unless { clamp: false }.
 */
import type { ColourIR, Rgb } from "../../core-ir/src/index.ts";

export type { Rgb };

export interface CurvePoint { x: number; y: number }
export interface GradeCurves {
  master?: CurvePoint[];
  red?: CurvePoint[];
  green?: CurvePoint[];
  blue?: CurvePoint[];
}

export interface HslQualifier {
  id?: string;
  name?: string;
  /** Hue range in degrees 0..360; may wrap (e.g. [350, 20] for reds). */
  hue: [number, number];
  saturation: [number, number];
  lightness: [number, number];
  /** Edge feather 0..1 (fraction of each range). Default 0.25. */
  softness?: number;
  adjustment: {
    hueShiftDeg?: number;
    saturationScale?: number;
    lightnessOffset?: number;
    /** Per-channel gain applied inside the mask, neutral [1,1,1]. */
    gain?: Rgb;
  };
}

/** A ColourIR plus the extra controls a node-graph grade carries. */
export interface GradeNode extends ColourIR {
  exposure?: number;
  contrast?: number;
  vibrance?: number;
  curves?: GradeCurves;
  hslQualifiers?: HslQualifier[];
}

export interface GradePipeline {
  id: string;
  name: string;
  nodes: GradeNode[];
}

export function identityGrade(id = "grade_identity", name = "Identity"): ColourIR {
  return {
    id, name,
    cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 },
    wheels: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1] },
    temperature: 0, tint: 0,
  };
}

/** Fill defaults so a partial grade is a complete, applicable node. */
export function createGradeNode(partial: Partial<GradeNode> & { id: string; name: string }): GradeNode {
  const base = identityGrade(partial.id, partial.name);
  return {
    ...base,
    ...partial,
    cdl: { ...base.cdl, ...(partial.cdl ?? {}) },
    wheels: {
      lift: partial.wheels?.lift ?? [0, 0, 0],
      gamma: partial.wheels?.gamma ?? [1, 1, 1],
      gain: partial.wheels?.gain ?? [1, 1, 1],
    },
  };
}

export function gradeNodeFromColourIR(grade: ColourIR): GradeNode {
  return createGradeNode({ ...grade });
}

/** Strip node-only fields for a colour.upsertGrade op / project storage. */
export function toColourIR(node: GradeNode): ColourIR {
  const { exposure: _e, contrast: _c, vibrance: _v, curves: _cu, hslQualifiers: _h, ...rest } = node;
  return rest;
}

export function isIdentityGrade(grade: GradeNode): boolean {
  const eq = (a: Rgb | undefined, b: Rgb) => !a || a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  return eq(grade.cdl.slope, [1, 1, 1]) && eq(grade.cdl.offset, [0, 0, 0])
    && eq(grade.cdl.power, [1, 1, 1]) && Math.abs(grade.cdl.saturation - 1) < 1e-9
    && eq(grade.wheels?.lift, [0, 0, 0]) && eq(grade.wheels?.gamma, [1, 1, 1])
    && eq(grade.wheels?.gain, [1, 1, 1])
    && !grade.temperature && !grade.tint && !grade.exposure && !grade.contrast
    && !grade.vibrance && !grade.curves && !(grade.hslQualifiers?.length) && !grade.lut;
}

/* ---------------- curves ---------------- */

export function normalizeCurvePoints(points: readonly CurvePoint[]): CurvePoint[] {
  if (points.length === 0) return [{ x: 0, y: 0 }, { x: 1, y: 1 }];
  const sorted = points
    .map((p) => ({ x: clamp01(p.x), y: p.y }))
    .sort((a, b) => a.x - b.x);
  const deduped: CurvePoint[] = [];
  for (const p of sorted) {
    if (deduped.length && Math.abs(deduped[deduped.length - 1].x - p.x) < 1e-9) deduped[deduped.length - 1] = p;
    else deduped.push(p);
  }
  if (deduped[0].x > 0) deduped.unshift({ x: 0, y: deduped[0].y });
  if (deduped[deduped.length - 1].x < 1) deduped.push({ x: 1, y: deduped[deduped.length - 1].y });
  return deduped;
}

/**
 * Monotone cubic (Fritsch–Carlson) interpolation through curve points:
 * smooth like a grading UI, never overshoots between points.
 * `compileCurve` normalises points and precomputes tangents once, so
 * buffer application does not rebuild/sort curve data per pixel.
 */
export interface CompiledCurve {
  points: CurvePoint[];
  dx: number[];
  tangent: number[];
}

export function compileCurve(points: readonly CurvePoint[]): CompiledCurve {
  const pts = normalizeCurvePoints(points);
  const n = pts.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1].x - pts[i].x);
    slope.push((pts[i + 1].y - pts[i].y) / dx[i]);
  }
  const tangent: number[] = new Array(n).fill(0);
  tangent[0] = slope[0];
  tangent[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    tangent[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) { tangent[i] = 0; tangent[i + 1] = 0; continue; }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const s = a * a + b * b;
    if (s > 9) {
      const scale = 3 / Math.sqrt(s);
      tangent[i] = scale * a * slope[i];
      tangent[i + 1] = scale * b * slope[i];
    }
  }
  return { points: pts, dx, tangent };
}

export function evaluateCompiledCurve(curve: CompiledCurve, x: number): number {
  const { points: pts, dx, tangent } = curve;
  const cx = clamp01(x);
  if (cx <= pts[0].x) return pts[0].y;
  if (cx >= pts[pts.length - 1].x) return pts[pts.length - 1].y;
  let i = 0;
  while (i < pts.length - 2 && cx > pts[i + 1].x) i++;
  const h = dx[i];
  const u = (cx - pts[i].x) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * pts[i].y
    + (u3 - 2 * u2 + u) * h * tangent[i]
    + (-2 * u3 + 3 * u2) * pts[i + 1].y
    + (u3 - u2) * h * tangent[i + 1];
}

export function evaluateCurve(points: readonly CurvePoint[], x: number): number {
  return evaluateCompiledCurve(compileCurve(points), x);
}

/** Sample a curve into a LUT (default 256 entries, x = i/(size-1)). */
export function buildCurveLut(points: readonly CurvePoint[], size = 256): Float32Array {
  if (size < 2) throw new RangeError("curve LUT size must be >= 2");
  const lut = new Float32Array(size);
  const compiled = compileCurve(points);
  for (let i = 0; i < size; i++) lut[i] = evaluateCompiledCurve(compiled, i / (size - 1));
  return lut;
}

export function sampleCurveLut(lut: Float32Array, x: number): number {
  const pos = clamp01(x) * (lut.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lut.length - 1, lo + 1);
  return lut[lo] + (lut[hi] - lut[lo]) * (pos - lo);
}

/* ---------------- HSL ---------------- */

export function rgbToHsl([r, g, b]: Rgb): { h: number; s: number; l: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0)
    : max === g ? (b - r) / d + 2
    : (r - g) / d + 4;
  h *= 60;
  return { h, s, l };
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360 / 360;
  const sat = clamp01(s);
  const light = clamp01(l);
  if (sat === 0) return [light, light, light];
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
  const p = 2 * light - q;
  const channel = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [channel(hue + 1 / 3), channel(hue), channel(hue - 1 / 3)];
}

function rangeWeight(value: number, range: [number, number], softness: number): number {
  const [lo, hi] = range;
  const width = Math.max(1e-9, hi - lo);
  const feather = Math.max(1e-9, softness * width);
  const smooth = (t: number) => { const c = clamp01(t); return c * c * (3 - 2 * c); };
  return smooth((value - (lo - feather)) / feather) * (1 - smooth((value - hi) / feather));
}

function hueWeight(hue: number, range: [number, number], softness: number): number {
  const [lo, hi] = range;
  if (lo <= hi) return rangeWeight(hue, range, softness);
  // Wrapped range, e.g. reds [350, 20]: measure distance into the wrap.
  const shifted = hue < lo ? hue + 360 : hue;
  return rangeWeight(shifted, [lo, hi + 360], softness);
}

/** 0..1 mask weight of a qualifier for a pixel. */
export function qualifierWeight(pixel: Rgb, qualifier: HslQualifier): number {
  const { h, s, l } = rgbToHsl(pixel.map(clamp01) as Rgb);
  const softness = qualifier.softness ?? 0.25;
  return hueWeight(h, qualifier.hue, softness)
    * rangeWeight(s, qualifier.saturation, softness)
    * rangeWeight(l, qualifier.lightness, softness);
}

function applyQualifier(pixel: Rgb, qualifier: HslQualifier): Rgb {
  const weight = qualifierWeight(pixel, qualifier);
  if (weight <= 0) return pixel;
  const adj = qualifier.adjustment;
  let out = pixel;
  if (adj.hueShiftDeg || adj.saturationScale !== undefined || adj.lightnessOffset) {
    const { h, s, l } = rgbToHsl(pixel.map(clamp01) as Rgb);
    out = hslToRgb(
      h + (adj.hueShiftDeg ?? 0),
      s * (adj.saturationScale ?? 1),
      l + (adj.lightnessOffset ?? 0),
    );
  }
  if (adj.gain) out = out.map((v, i) => v * adj.gain![i]) as Rgb;
  return pixel.map((v, i) => v + (out[i] - v) * weight) as Rgb;
}

/* ---------------- apply ---------------- */

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function luma709([r, g, b]: Rgb): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export interface ApplyGradeOptions { clamp?: boolean }

interface CompiledCurves {
  master?: CompiledCurve; red?: CompiledCurve; green?: CompiledCurve; blue?: CompiledCurve;
}

function compileGradeCurves(grade: GradeNode): CompiledCurves | undefined {
  if (!grade.curves) return undefined;
  const { master, red, green, blue } = grade.curves;
  return {
    ...(master ? { master: compileCurve(master) } : {}),
    ...(red ? { red: compileCurve(red) } : {}),
    ...(green ? { green: compileCurve(green) } : {}),
    ...(blue ? { blue: compileCurve(blue) } : {}),
  };
}

function applyGradeInternal(
  pixel: Rgb, grade: GradeNode, options: ApplyGradeOptions, curves: CompiledCurves | undefined,
): Rgb {
  let [r, g, b] = pixel;
  const temp = grade.temperature ?? 0;
  const tint = grade.tint ?? 0;
  if (temp || tint) {
    r *= 1 + temp * 0.002 + tint * 0.0005;
    g *= 1 - tint * 0.0015;
    b *= 1 - temp * 0.002 + tint * 0.0005;
  }
  if (grade.exposure) {
    const factor = Math.pow(2, grade.exposure);
    r *= factor; g *= factor; b *= factor;
  }
  if (grade.contrast) {
    const c = 1 + grade.contrast;
    r = (r - 0.5) * c + 0.5; g = (g - 0.5) * c + 0.5; b = (b - 0.5) * c + 0.5;
  }
  const wheels = grade.wheels;
  if (wheels) {
    const lift = (v: number, i: number) => v + wheels.lift[i] * (1 - clamp01(v));
    r = lift(r, 0); g = lift(g, 1); b = lift(b, 2);
    const gamma = (v: number, i: number) => Math.pow(Math.max(0, v), 1 / Math.max(1e-6, wheels.gamma[i]));
    r = gamma(r, 0); g = gamma(g, 1); b = gamma(b, 2);
    r *= wheels.gain[0]; g *= wheels.gain[1]; b *= wheels.gain[2];
  }
  const { slope, offset, power, saturation } = grade.cdl;
  const cdl = (v: number, i: number) => Math.pow(Math.max(0, slope[i] * v + offset[i]), power[i]);
  r = cdl(r, 0); g = cdl(g, 1); b = cdl(b, 2);
  if (saturation !== 1) {
    const l = luma709([r, g, b]);
    r = l + (r - l) * saturation;
    g = l + (g - l) * saturation;
    b = l + (b - l) * saturation;
  }
  let out: Rgb = [r, g, b];
  if (curves) {
    if (curves.master) out = out.map((v) => evaluateCompiledCurve(curves.master as CompiledCurve, v)) as Rgb;
    if (curves.red) out[0] = evaluateCompiledCurve(curves.red, out[0]);
    if (curves.green) out[1] = evaluateCompiledCurve(curves.green, out[1]);
    if (curves.blue) out[2] = evaluateCompiledCurve(curves.blue, out[2]);
  }
  for (const qualifier of grade.hslQualifiers ?? []) out = applyQualifier(out, qualifier);
  if (grade.vibrance) {
    // Saturation boost that protects already-saturated pixels.
    const max = Math.max(...out);
    const min = Math.min(...out);
    const amount = grade.vibrance * (1 - (max - min));
    const l = luma709(out);
    out = out.map((v) => l + (v - l) * (1 + amount)) as Rgb;
  }
  return options.clamp === false ? out : out.map(clamp01) as Rgb;
}

export function applyGradeToPixel(pixel: Rgb, grade: GradeNode, options: ApplyGradeOptions = {}): Rgb {
  return applyGradeInternal(pixel, grade, options, compileGradeCurves(grade));
}

export interface ApplyBufferOptions extends ApplyGradeOptions {
  channels?: 3 | 4;
  inPlace?: boolean;
}

/**
 * Apply to an 8-bit RGB/RGBA buffer. Returns a new buffer unless inPlace.
 * `channels` may be omitted only when the length is unambiguous (divisible
 * by exactly one of 3/4); a length divisible by both could be RGB or RGBA
 * and must say which, rather than being silently treated as RGBA.
 */
export function applyGradeToBuffer(
  buffer: Uint8ClampedArray, grade: GradeNode, options: ApplyBufferOptions = {},
): Uint8ClampedArray {
  let channels = options.channels;
  if (channels === undefined) {
    const by3 = buffer.length % 3 === 0;
    const by4 = buffer.length % 4 === 0;
    if (by3 && by4 && buffer.length > 0) {
      throw new RangeError(
        `buffer length ${buffer.length} is divisible by both 3 and 4; pass channels: 3 or 4 explicitly`,
      );
    }
    channels = by3 && !by4 ? 3 : 4;
  }
  if (buffer.length % channels !== 0) throw new RangeError(`buffer length ${buffer.length} not divisible by ${channels} channels`);
  const out = options.inPlace ? buffer : new Uint8ClampedArray(buffer);
  const curves = compileGradeCurves(grade); // compiled once, not per pixel
  for (let i = 0; i < out.length; i += channels) {
    const [r, g, b] = applyGradeInternal(
      [out[i] / 255, out[i + 1] / 255, out[i + 2] / 255], grade, options, curves,
    );
    out[i] = Math.round(clamp01(r) * 255);
    out[i + 1] = Math.round(clamp01(g) * 255);
    out[i + 2] = Math.round(clamp01(b) * 255);
    // alpha untouched
  }
  return out;
}

export function applyPipelineToPixel(pixel: Rgb, pipeline: GradePipeline, options: ApplyGradeOptions = {}): Rgb {
  return pipeline.nodes.reduce((p, node) => applyGradeToPixel(p, node, options), pixel);
}

export function applyPipelineToBuffer(
  buffer: Uint8ClampedArray, pipeline: GradePipeline, options: ApplyBufferOptions = {},
): Uint8ClampedArray {
  let out = options.inPlace ? buffer : new Uint8ClampedArray(buffer);
  for (const node of pipeline.nodes) out = applyGradeToBuffer(out, node, { ...options, inPlace: true });
  return out;
}
