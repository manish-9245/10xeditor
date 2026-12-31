/**
 * Export bridges: an OCIO-ready config structure and an ffmpeg filter
 * string for a grade. Both are pure data/string builders.
 *
 * OCIO: this is NOT a full OpenColorIO implementation. It produces a
 * plain, JSON-serialisable object shaped like an OCIO v2 config
 * (roles / colorspaces / displays / views / looks) plus a minimal YAML
 * rendering of that subset, so a project can carry its colour intent in
 * a form a real OCIO pipeline (or a future native binding) can consume.
 * Transforms are the OCIO names: FileTransform, CDLTransform,
 * ExposureContrastTransform, MatrixTransform.
 *
 * ffmpeg: wheels map to colorbalance (lift->shadows, gamma->midtones,
 * gain->highlights), temperature/tint to colorchannelmixer gains,
 * exposure/contrast/saturation/vibrance to eq, and the per-channel
 * CDL+curves composition is sampled into a curves filter (exact at the
 * sample points, interpolated between). A LUT grade uses lut3d when a
 * file path is supplied. HSL qualifiers have no ffmpeg equivalent and
 * are reported in `approximations` instead of silently dropped.
 */
import type { Rgb } from "../../core-ir/src/index.ts";
import { evaluateCurve, isIdentityGrade, type GradeNode } from "./grade.ts";

/* ---------------- OCIO-ready structure ---------------- */

export type OcioTransform =
  | { type: "FileTransform"; src: string; interpolation: "linear" | "tetrahedral" | "nearest" }
  | { type: "CDLTransform"; slope: Rgb; offset: Rgb; power: Rgb; saturation: number }
  | { type: "ExposureContrastTransform"; exposure: number; contrast: number }
  | { type: "MatrixTransform"; matrix: number[] };

export interface OcioColorSpace {
  name: string;
  family: string;
  bitDepth: "8ui" | "10ui" | "16f" | "32f";
  isData: boolean;
  toReference?: OcioTransform[];
  fromReference?: OcioTransform[];
}

export interface OcioLook {
  name: string;
  processSpace: string;
  transform: OcioTransform[];
}

export interface OcioConfig {
  ocioProfileVersion: 2;
  name: string;
  roles: Record<string, string>;
  colorspaces: OcioColorSpace[];
  displays: Record<string, { name: string; colorspace: string; looks?: string[] }[]>;
  activeDisplays: string[];
  activeViews: string[];
  looks: OcioLook[];
}

export function gradeToOcioTransforms(grade: GradeNode): OcioTransform[] {
  const transforms: OcioTransform[] = [];
  if (grade.exposure || grade.contrast) {
    transforms.push({
      type: "ExposureContrastTransform",
      exposure: grade.exposure ?? 0, contrast: grade.contrast ?? 0,
    });
  }
  const { slope, offset, power, saturation } = grade.cdl;
  if (slope.some((v) => v !== 1) || offset.some((v) => v !== 0)
    || power.some((v) => v !== 1) || saturation !== 1) {
    transforms.push({ type: "CDLTransform", slope, offset, power, saturation });
  }
  if (grade.lut) {
    transforms.push({ type: "FileTransform", src: grade.lut.name, interpolation: "tetrahedral" });
  }
  return transforms;
}

export interface CreateOcioConfigOptions {
  name?: string;
  /** Working/reference space name. Default "ACEScg" (scene-linear). */
  workingSpace?: string;
  inputSpace?: string;
  display?: string;
  view?: string;
  grade?: GradeNode;
}

export function createOcioConfig(options: CreateOcioConfigOptions = {}): OcioConfig {
  const working = options.workingSpace ?? "ACEScg";
  const input = options.inputSpace ?? "sRGB - Texture";
  const display = options.display ?? "sRGB - Display";
  const view = options.view ?? "ACES 1.0 - SDR Video";
  const colorspaces: OcioColorSpace[] = [
    { name: working, family: "ACES", bitDepth: "32f", isData: false },
    { name: input, family: "sRGB", bitDepth: "8ui", isData: false },
    { name: display, family: "sRGB", bitDepth: "8ui", isData: false },
    { name: "Raw", family: "Raw", bitDepth: "32f", isData: true },
  ];
  const looks: OcioLook[] = options.grade
    ? [{ name: options.grade.name, processSpace: working, transform: gradeToOcioTransforms(options.grade) }]
    : [];
  return {
    ocioProfileVersion: 2,
    name: options.name ?? "10xeditor",
    roles: {
      scene_linear: working,
      compositing_log: working,
      color_picking: input,
      texture_paint: input,
      default_byte: input,
      default_float: working,
      data: "Raw",
    },
    colorspaces,
    displays: { [display]: [{ name: view, colorspace: display, ...(looks.length ? { looks: looks.map((l) => l.name) } : {}) }] },
    activeDisplays: [display],
    activeViews: [view],
    looks,
  };
}

export function validateOcioConfig(config: OcioConfig): string[] {
  const issues: string[] = [];
  const names = new Set(config.colorspaces.map((c) => c.name));
  if (names.size !== config.colorspaces.length) issues.push("duplicate colorspace names");
  for (const [role, space] of Object.entries(config.roles)) {
    if (!names.has(space)) issues.push(`role "${role}" references unknown colorspace "${space}"`);
  }
  for (const display of config.activeDisplays) {
    if (!config.displays[display]) issues.push(`active display "${display}" is not defined`);
  }
  for (const [display, views] of Object.entries(config.displays)) {
    for (const view of views) {
      if (!names.has(view.colorspace)) issues.push(`view "${view.name}" on "${display}" references unknown colorspace "${view.colorspace}"`);
      for (const look of view.looks ?? []) {
        if (!config.looks.some((l) => l.name === look)) issues.push(`view "${view.name}" references unknown look "${look}"`);
      }
    }
  }
  for (const look of config.looks) {
    if (!names.has(look.processSpace)) issues.push(`look "${look.name}" processSpace "${look.processSpace}" is not a colorspace`);
  }
  return issues;
}

/** Minimal YAML rendering of the config subset above (not a YAML library). */
export function ocioConfigToYaml(config: OcioConfig): string {
  const q = (s: string) => JSON.stringify(s);
  const lines: string[] = [
    `ocio_profile_version: ${config.ocioProfileVersion}`,
    `name: ${q(config.name)}`,
    "roles:",
    ...Object.entries(config.roles).map(([k, v]) => `  ${k}: ${q(v)}`),
    "colorspaces:",
  ];
  for (const cs of config.colorspaces) {
    lines.push(`  - name: ${q(cs.name)}`, `    family: ${q(cs.family)}`,
      `    bitdepth: ${cs.bitDepth}`, `    isdata: ${cs.isData}`);
  }
  lines.push("displays:");
  for (const [display, views] of Object.entries(config.displays)) {
    lines.push(`  ${q(display)}:`);
    for (const view of views) {
      lines.push(`    - name: ${q(view.name)}`, `      colorspace: ${q(view.colorspace)}`);
      if (view.looks?.length) lines.push(`      looks: ${q(view.looks.join(", "))}`);
    }
  }
  lines.push(`active_displays: [${config.activeDisplays.map(q).join(", ")}]`);
  lines.push(`active_views: [${config.activeViews.map(q).join(", ")}]`);
  if (config.looks.length) {
    lines.push("looks:");
    for (const look of config.looks) {
      lines.push(`  - name: ${q(look.name)}`, `    process_space: ${q(look.processSpace)}`);
      // Real OCIO transform field (GroupTransform of the look's transforms),
      // so loading the YAML applies the grade instead of dropping it.
      lines.push("    transform: !<GroupTransform>", "      children:");
      if (look.transform.length === 0) lines.push("        []");
      for (const t of look.transform) {
        lines.push(`        - !<${t.type}>`);
        if (t.type === "FileTransform") {
          lines.push(`          src: ${q(t.src)}`, `          interpolation: ${t.interpolation}`);
        } else if (t.type === "CDLTransform") {
          lines.push(
            `          slope: [${t.slope.join(", ")}]`,
            `          offset: [${t.offset.join(", ")}]`,
            `          power: [${t.power.join(", ")}]`,
            `          saturation: ${t.saturation}`,
          );
        } else if (t.type === "ExposureContrastTransform") {
          lines.push(
            "          style: linear",
            `          exposure: ${t.exposure}`,
            `          contrast: ${t.contrast}`,
          );
        } else if (t.type === "MatrixTransform") {
          lines.push(`          matrix: [${t.matrix.join(", ")}]`);
        }
      }
    }
  }
  return lines.join("\n") + "\n";
}

/* ---------------- ffmpeg filter ---------------- */

export interface FfmpegFilterResult {
  filter: string;
  approximations: string[];
}

function num(n: number): string {
  return String(Math.round(n * 10000) / 10000);
}

function escapeFilterPath(path: string): string {
  // Same filtergraph escaping as the engine's escapeFilterValue.
  return path.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'")
    .replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

/** Sample CDL (per channel) composed with that channel's curve. */
function channelCurvePoints(grade: GradeNode, channel: 0 | 1 | 2, samples = 9): string {
  const curve = [grade.curves?.red, grade.curves?.green, grade.curves?.blue][channel];
  const master = grade.curves?.master;
  const points: string[] = [];
  for (let i = 0; i < samples; i++) {
    const x = i / (samples - 1);
    let y = Math.pow(Math.max(0, grade.cdl.slope[channel] * x + grade.cdl.offset[channel]), grade.cdl.power[channel]);
    if (master) y = evaluateCurve(master, y);
    if (curve) y = evaluateCurve(curve, y);
    points.push(`${num(x)}/${num(Math.min(1, Math.max(0, y)))}`);
  }
  return points.join(" ");
}

export function ffmpegFilterForGrade(
  grade: GradeNode, options: { lutPath?: string } = {},
): FfmpegFilterResult {
  const approximations: string[] = [];
  if (isIdentityGrade(grade) && !options.lutPath) return { filter: "null", approximations };
  const parts: string[] = [];
  const temp = grade.temperature ?? 0;
  const tint = grade.tint ?? 0;
  if (temp || tint) {
    const rr = 1 + temp * 0.002 + tint * 0.0005;
    const gg = 1 - tint * 0.0015;
    const bb = 1 - temp * 0.002 + tint * 0.0005;
    parts.push(`colorchannelmixer=rr=${num(rr)}:gg=${num(gg)}:bb=${num(bb)}`);
  }
  const wheels = grade.wheels;
  if (wheels && (wheels.lift.some((v) => v !== 0) || wheels.gamma.some((v) => v !== 1) || wheels.gain.some((v) => v !== 1))) {
    const clamp = (v: number) => Math.min(1, Math.max(-1, v));
    const [lr, lg, lb] = wheels.lift.map(clamp);
    const [mr, mg, mb] = wheels.gamma.map((v) => clamp(v - 1));
    const [hr, hg, hb] = wheels.gain.map((v) => clamp(v - 1));
    parts.push(`colorbalance=rs=${num(lr)}:gs=${num(lg)}:bs=${num(lb)}:rm=${num(mr)}:gm=${num(mg)}:bm=${num(mb)}:rh=${num(hr)}:gh=${num(hg)}:bh=${num(hb)}`);
    approximations.push("lift/gamma/gain wheels approximated by colorbalance shadows/midtones/highlights");
  }
  const eq: string[] = [];
  if (grade.exposure) eq.push(`brightness=${num(Math.min(1, Math.max(-1, grade.exposure * 0.25)))}`);
  if (grade.contrast) eq.push(`contrast=${num(1 + grade.contrast)}`);
  const saturation = grade.cdl.saturation * (1 + (grade.vibrance ?? 0) * 0.5);
  if (saturation !== 1) eq.push(`saturation=${num(Math.max(0, saturation))}`);
  if (grade.vibrance) approximations.push("vibrance approximated as saturation in eq");
  if (eq.length) parts.push(`eq=${eq.join(":")}`);

  if (options.lutPath) {
    parts.push(`lut3d=file='${escapeFilterPath(options.lutPath)}':interp=trilinear`);
    if (grade.lut && grade.lut.intensity !== 1) {
      approximations.push("lut3d has no intensity; bake intensity into the .cube or blend in the studio");
    }
  } else {
    if (grade.lut) approximations.push(`grade references LUT "${grade.lut.name}" but no lutPath was supplied; LUT not applied`);
    const cdlActive = grade.cdl.slope.some((v) => v !== 1) || grade.cdl.offset.some((v) => v !== 0)
      || grade.cdl.power.some((v) => v !== 1) || grade.curves;
    if (cdlActive) {
      parts.push(`curves=r='${channelCurvePoints(grade, 0)}':g='${channelCurvePoints(grade, 1)}':b='${channelCurvePoints(grade, 2)}'`);
      approximations.push("CDL+curves sampled into ffmpeg curves (9 points/channel)");
    }
  }
  if (grade.hslQualifiers?.length) {
    approximations.push("HSL qualifiers have no ffmpeg equivalent and are not in this filter; bake a .cube with cubeFromGrade instead");
  }
  return { filter: parts.length ? parts.join(",") : "null", approximations };
}

export function ffmpegFilterForCube(cubePath: string): string {
  return `lut3d=file='${escapeFilterPath(cubePath)}':interp=trilinear`;
}
