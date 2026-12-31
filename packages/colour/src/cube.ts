/**
 * .cube 3D LUT parse/serialise/apply (Adobe/IRIDAS cube format).
 * Data order is red-fastest: index = ((b*size + g)*size + r)*3.
 * 1D LUTs are rejected with a clear error rather than silently misread.
 */
import type { Rgb } from "../../core-ir/src/index.ts";
import { applyGradeToPixel, clamp01, type GradeNode } from "./grade.ts";

export interface CubeLut {
  title?: string;
  size: number;
  domainMin: Rgb;
  domainMax: Rgb;
  data: Float32Array;
}

export class CubeParseError extends Error {
  constructor(message: string) { super(message); this.name = "CubeParseError"; }
}

export function parseCube(text: string): CubeLut {
  let title: string | undefined;
  let size = 0;
  let domainMin: Rgb = [0, 0, 0];
  let domainMax: Rgb = [1, 1, 1];
  let explicitDomainMin = false;
  let explicitDomainMax = false;
  const values: number[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const upper = line.toUpperCase();
    if (upper.startsWith("TITLE")) {
      title = line.replace(/^TITLE\s*/i, "").replace(/^"|"$/g, "");
    } else if (upper.startsWith("LUT_3D_SIZE")) {
      size = Number(line.split(/\s+/)[1]);
      if (!Number.isInteger(size) || size < 2 || size > 256) {
        throw new CubeParseError(`invalid LUT_3D_SIZE on line ${i + 1}: "${line}"`);
      }
    } else if (upper.startsWith("LUT_1D_SIZE")) {
      throw new CubeParseError("1D .cube LUTs are not supported; convert to a 3D LUT");
    } else if (upper.startsWith("DOMAIN_MIN") || upper.startsWith("DOMAIN_MAX")) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
        throw new CubeParseError(`invalid domain on line ${i + 1}: "${line}"`);
      }
      if (upper.startsWith("DOMAIN_MIN")) { domainMin = parts as Rgb; explicitDomainMin = true; }
      else { domainMax = parts as Rgb; explicitDomainMax = true; }
    } else if (upper.startsWith("LUT_3D_INPUT_RANGE")) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n)) || parts[1] <= parts[0]) {
        throw new CubeParseError(`invalid LUT_3D_INPUT_RANGE on line ${i + 1}: "${line}"`);
      }
      // Scalar input domain; explicit DOMAIN_MIN/MAX take precedence.
      if (!explicitDomainMin) domainMin = [parts[0], parts[0], parts[0]];
      if (!explicitDomainMax) domainMax = [parts[1], parts[1], parts[1]];
    } else if (/^[A-Z_]+/.test(upper) && !/^[-\d.]/.test(line)) {
      // Unknown keyword: ignore, data still parses.
      return;
    } else {
      const parts = line.split(/\s+/).map(Number);
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
        throw new CubeParseError(`invalid LUT data on line ${i + 1}: "${line}"`);
      }
      values.push(...parts);
    }
  });
  if (!size) throw new CubeParseError("missing LUT_3D_SIZE");
  const expected = size * size * size * 3;
  if (values.length !== expected) {
    throw new CubeParseError(`expected ${expected / 3} RGB entries for size ${size}, got ${values.length / 3}`);
  }
  return { ...(title ? { title } : {}), size, domainMin, domainMax, data: Float32Array.from(values) };
}

export function serializeCube(lut: CubeLut, options: { precision?: number } = {}): string {
  const precision = options.precision ?? 6;
  const fmt = (n: number) => n.toFixed(precision);
  const lines: string[] = [];
  if (lut.title) lines.push(`TITLE "${lut.title.replace(/["\r\n\u0000-\u001f\u007f]/g, " ")}"`);
  lines.push(`LUT_3D_SIZE ${lut.size}`);
  if (lut.domainMin.some((v) => v !== 0)) lines.push(`DOMAIN_MIN ${lut.domainMin.map(fmt).join(" ")}`);
  if (lut.domainMax.some((v) => v !== 1)) lines.push(`DOMAIN_MAX ${lut.domainMax.map(fmt).join(" ")}`);
  for (let i = 0; i < lut.data.length; i += 3) {
    lines.push(`${fmt(lut.data[i])} ${fmt(lut.data[i + 1])} ${fmt(lut.data[i + 2])}`);
  }
  return lines.join("\n") + "\n";
}

export function identityCube(size = 17, title = "Identity"): CubeLut {
  if (!Number.isInteger(size) || size < 2 || size > 256) {
    throw new RangeError(`identityCube size must be an integer in 2..256, got ${size}`);
  }
  const data = new Float32Array(size * size * size * 3);
  let i = 0;
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    data[i++] = r / (size - 1);
    data[i++] = g / (size - 1);
    data[i++] = b / (size - 1);
  }
  return { title, size, domainMin: [0, 0, 0], domainMax: [1, 1, 1], data };
}

/** Bake a grade node into a 3D LUT (curves/qualifiers included). */
export function cubeFromGrade(grade: GradeNode, size = 33): CubeLut {
  const lut = identityCube(size, grade.name);
  for (let i = 0; i < lut.data.length; i += 3) {
    const [r, g, b] = applyGradeToPixel([lut.data[i], lut.data[i + 1], lut.data[i + 2]], grade);
    lut.data[i] = r; lut.data[i + 1] = g; lut.data[i + 2] = b;
  }
  return lut;
}

function lattice(lut: CubeLut, r: number, g: number, b: number): Rgb {
  const idx = ((b * lut.size + g) * lut.size + r) * 3;
  return [lut.data[idx], lut.data[idx + 1], lut.data[idx + 2]];
}

/** Trilinear interpolation. intensity 0..1 blends with the input. */
export function applyCubeToPixel(pixel: Rgb, lut: CubeLut, intensity = 1): Rgb {
  const scaled = pixel.map((v, i) => {
    const span = lut.domainMax[i] - lut.domainMin[i] || 1;
    return clamp01((v - lut.domainMin[i]) / span) * (lut.size - 1);
  }) as Rgb;
  const lo = scaled.map((v) => Math.min(lut.size - 2, Math.floor(v))) as unknown as [number, number, number];
  const frac = scaled.map((v, i) => v - lo[i]) as unknown as Rgb;
  const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((v, i) => v + (b[i] - v) * t) as Rgb;
  const c000 = lattice(lut, lo[0], lo[1], lo[2]);
  const c100 = lattice(lut, lo[0] + 1, lo[1], lo[2]);
  const c010 = lattice(lut, lo[0], lo[1] + 1, lo[2]);
  const c110 = lattice(lut, lo[0] + 1, lo[1] + 1, lo[2]);
  const c001 = lattice(lut, lo[0], lo[1], lo[2] + 1);
  const c101 = lattice(lut, lo[0] + 1, lo[1], lo[2] + 1);
  const c011 = lattice(lut, lo[0], lo[1] + 1, lo[2] + 1);
  const c111 = lattice(lut, lo[0] + 1, lo[1] + 1, lo[2] + 1);
  const graded = mix(
    mix(mix(c000, c100, frac[0]), mix(c010, c110, frac[0]), frac[1]),
    mix(mix(c001, c101, frac[0]), mix(c011, c111, frac[0]), frac[1]),
    frac[2],
  );
  const t = clamp01(intensity);
  return pixel.map((v, i) => clamp01(v + (graded[i] - v) * t)) as Rgb;
}

export function applyCubeToBuffer(
  buffer: Uint8ClampedArray, lut: CubeLut,
  options: { channels?: 3 | 4; intensity?: number; inPlace?: boolean } = {},
): Uint8ClampedArray {
  const channels = options.channels ?? 4;
  if (buffer.length % channels !== 0) throw new RangeError(`buffer length ${buffer.length} not divisible by ${channels} channels`);
  const out = options.inPlace ? buffer : new Uint8ClampedArray(buffer);
  for (let i = 0; i < out.length; i += channels) {
    const [r, g, b] = applyCubeToPixel(
      [out[i] / 255, out[i + 1] / 255, out[i + 2] / 255], lut, options.intensity ?? 1,
    );
    out[i] = Math.round(r * 255);
    out[i + 1] = Math.round(g * 255);
    out[i + 2] = Math.round(b * 255);
  }
  return out;
}
