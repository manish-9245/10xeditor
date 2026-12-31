/**
 * Stabilisation + crop detection via ffmpeg.
 *
 * Preferred path is the two-pass vid.stab filters (vidstabdetect ->
 * vidstabtransform), which many distro ffmpeg builds omit (it needs
 * libvidstab at build time). So availability is probed from
 * `ffmpeg -filters` and the plan degrades gracefully:
 *   vidstab -> deshake (single-pass, weaker) -> cropdetect-only advice
 *   -> nothing (plan says so, runStabilise returns skipped, no throw).
 * The builder functions are pure argv constructors so plans can be
 * shown in a diff/approval UI before anything runs.
 */
import { dirname, join } from "node:path";
import {
  EngineError, FFMPEG, assertReadableFile, ensureParentDir, escapeFilterValue, run,
  type RunOptions,
} from "./ffmpeg.ts";

export interface StabiliseSupport {
  ffmpeg: boolean;
  vidstabDetect: boolean;
  vidstabTransform: boolean;
  deshake: boolean;
  cropdetect: boolean;
  /** Human-readable reason when something is missing. */
  reason?: string;
}

/** Pure: filter names from `ffmpeg -hide_banner -filters` output. */
export function parseStabiliseFilters(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    // " T. cropdetect        V->V       Auto-detect crop size." (2-3 flag chars)
    const m = line.match(/^\s[A-Z.]{2,3}\s+([a-z0-9_]+)\s+\S+->\S+/);
    if (m) names.add(m[1]);
  }
  return names;
}

export function supportFromFilters(filters: Set<string>): StabiliseSupport {
  const vidstabDetect = filters.has("vidstabdetect");
  const vidstabTransform = filters.has("vidstabtransform");
  const support: StabiliseSupport = {
    ffmpeg: true,
    vidstabDetect, vidstabTransform,
    deshake: filters.has("deshake"),
    cropdetect: filters.has("cropdetect"),
  };
  if (!vidstabDetect || !vidstabTransform) {
    support.reason = "this ffmpeg build has no vidstab (libvidstab) filters"
      + (support.deshake ? "; falling back to single-pass deshake" : "; no stabiliser available");
  }
  return support;
}

let cachedSupport: StabiliseSupport | undefined;

/** Probe the local ffmpeg. Never throws: absence is a plan input. */
export async function checkStabiliseSupport(
  opts: { refresh?: boolean; runner?: (args: string[]) => Promise<string> } = {},
): Promise<StabiliseSupport> {
  if (cachedSupport && !opts.refresh && !opts.runner) return cachedSupport;
  try {
    const text = opts.runner
      ? await opts.runner(["-hide_banner", "-filters"])
      : (await run(FFMPEG, ["-hide_banner", "-filters"], { timeoutMs: 10_000 })).stdout;
    const support = supportFromFilters(parseStabiliseFilters(text));
    if (!opts.runner) cachedSupport = support;
    return support;
  } catch (e) {
    const support: StabiliseSupport = {
      ffmpeg: false, vidstabDetect: false, vidstabTransform: false,
      deshake: false, cropdetect: false,
      reason: e instanceof EngineError && e.code === "ffmpeg_missing"
        ? "ffmpeg not found on PATH (install ffmpeg or set TENX_FFMPEG)"
        : `could not probe ffmpeg filters: ${e instanceof Error ? e.message : String(e)}`,
    };
    if (!opts.runner) cachedSupport = support;
    return support;
  }
}

const clampInt = (v: number | undefined, lo: number, hi: number, dflt: number) =>
  Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? (v as number) : dflt)));

export interface VidstabDetectOptions {
  /** 1..10, default 5. Higher = more sensitive to shake. */
  shakiness?: number;
  /** 1..15, default 15. Higher = slower, more accurate. */
  accuracy?: number;
  stepsize?: number;
  /** 0..1 local contrast floor, default 0.25. */
  mincontrast?: number;
}

export function buildVidstabDetectArgs(
  input: string, transformsPath: string, opts: VidstabDetectOptions = {},
): string[] {
  const filter = [
    `vidstabdetect=result=${escapeFilterValue(transformsPath)}`,
    `shakiness=${clampInt(opts.shakiness, 1, 10, 5)}`,
    `accuracy=${clampInt(opts.accuracy, 1, 15, 15)}`,
    `stepsize=${clampInt(opts.stepsize, 1, 32, 6)}`,
    `mincontrast=${Math.max(0, Math.min(1, opts.mincontrast ?? 0.25))}`,
  ].join(":");
  return ["-y", "-v", "error", "-i", input, "-an", "-vf", filter, "-f", "null", "-"];
}

export interface VidstabTransformOptions {
  /** Smoothing window in frames; 0 = static camera. Default 30. */
  smoothing?: number;
  /** Extra zoom % to hide borders; negative = zoom out. Default 0 (optzoom decides). */
  zoom?: number;
  /** 0 off, 1 optimal static zoom, 2 optimal adaptive zoom. Default 1. */
  optzoom?: 0 | 1 | 2;
  /** 'black' keeps frame size with black borders; 'keep' leaves border pixels. */
  crop?: "black" | "keep";
  maxShift?: number;
  maxAngle?: number;
  /** Mild sharpening after the warp; stabilised footage reads soft. Default true. */
  unsharp?: boolean;
  crf?: number;
}

export function buildVidstabTransformArgs(
  input: string, output: string, transformsPath: string, opts: VidstabTransformOptions = {},
): string[] {
  const parts = [
    `vidstabtransform=input=${escapeFilterValue(transformsPath)}`,
    `smoothing=${clampInt(opts.smoothing, 0, 1000, 30)}`,
    `optzoom=${opts.optzoom ?? 1}`,
    `crop=${opts.crop ?? "black"}`,
    "interpol=bicubic",
  ];
  if (opts.zoom !== undefined) parts.push(`zoom=${clampInt(opts.zoom, -50, 50, 0)}`);
  if (opts.maxShift !== undefined) parts.push(`maxshift=${clampInt(opts.maxShift, -1, 10000, -1)}`);
  if (opts.maxAngle !== undefined) parts.push(`maxangle=${Math.max(-1, Math.min(1, opts.maxAngle))}`);
  // vidstab options are colon-separated inside ONE filter; only the
  // trailing unsharp is a separate filter in the chain.
  const chain = parts.join(":")
    + (opts.unsharp !== false ? ",unsharp=5:5:0.8:3:3:0.4" : "");
  return [
    "-y", "-v", "error", "-progress", "pipe:1", "-i", input,
    "-vf", chain,
    "-c:v", "libx264", "-preset", "medium", "-crf", String(clampInt(opts.crf, 10, 40, 18)),
    "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", output,
  ];
}

export function buildDeshakeArgs(input: string, output: string, opts: { crf?: number } = {}): string[] {
  return [
    "-y", "-v", "error", "-progress", "pipe:1", "-i", input,
    "-vf", "deshake=rx=64:ry=64",
    "-c:v", "libx264", "-preset", "medium", "-crf", String(clampInt(opts.crf, 10, 40, 18)),
    "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", output,
  ];
}

export interface CropRectPx { width: number; height: number; x: number; y: number }

export function buildCropdetectArgs(
  input: string, opts: { limit?: number; round?: number; maxFrames?: number } = {},
): string[] {
  const limit = clampInt(opts.limit, 0, 255, 24);
  const round = clampInt(opts.round, 2, 64, 16);
  return [
    "-v", "info", "-i", input, "-an",
    "-vf", `cropdetect=limit=${limit}:round=${round}:reset=0`,
    "-frames:v", String(clampInt(opts.maxFrames, 1, 100000, 300)),
    "-f", "null", "-",
  ];
}

/**
 * Pure: parse cropdetect stderr. Returns the modal (most frequent)
 * crop — a single frame with a dark scene edge shouldn't decide the
 * crop for the whole clip — plus how many samples agreed.
 */
export function parseCropdetect(stderr: string): (CropRectPx & { samples: number; agreement: number }) | undefined {
  const counts = new Map<string, { rect: CropRectPx; n: number }>();
  let total = 0;
  for (const m of stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)) {
    const rect = { width: Number(m[1]), height: Number(m[2]), x: Number(m[3]), y: Number(m[4]) };
    if (rect.width <= 0 || rect.height <= 0) continue;
    const key = `${rect.width}:${rect.height}:${rect.x}:${rect.y}`;
    const entry = counts.get(key) ?? { rect, n: 0 };
    entry.n++; counts.set(key, entry); total++;
  }
  if (total === 0) return undefined;
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return { ...best.rect, samples: total, agreement: Math.round((best.n / total) * 1000) / 1000 };
}

/** Run cropdetect; undefined (not a throw) when unavailable or no crop found. */
export async function detectCrop(
  input: string, opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<(CropRectPx & { samples: number; agreement: number }) | undefined> {
  const support = await checkStabiliseSupport();
  if (!support.cropdetect) return undefined;
  const src = await assertReadableFile(input);
  // cropdetect logs to stderr at info level; run() rejects on non-zero
  // exit, but a successful null-mux exits 0 with the log in stderr.
  const { stderr } = await run(FFMPEG, buildCropdetectArgs(src, opts), { signal: opts.signal });
  return parseCropdetect(stderr);
}

export type StabiliseMethod = "vidstab" | "deshake" | "none";

export interface StabiliseStep { name: "detect" | "transform" | "deshake" | "cropdetect"; args: string[] }

export interface StabilisePlan {
  method: StabiliseMethod;
  available: boolean;
  input: string;
  output: string;
  transformsPath?: string;
  steps: StabiliseStep[];
  /** Suggested follow-up: crop black borders the warp introduced. */
  cropdetectArgs?: string[];
  warnings: string[];
  /** Why not, when method is 'none'. */
  reason?: string;
}

export interface StabiliseOptions extends VidstabDetectOptions, VidstabTransformOptions {
  transformsPath?: string;
  /** Refuse the weaker deshake fallback. Default false. */
  requireVidstab?: boolean;
}

/**
 * Build a stabilise job plan against probed support. Pure given
 * `support` — pass checkStabiliseSupport() output, or a fixture.
 */
export function planStabilise(
  input: string, output: string, support: StabiliseSupport, opts: StabiliseOptions = {},
): StabilisePlan {
  const warnings: string[] = [];
  const cropdetectArgs = support.cropdetect ? buildCropdetectArgs(output) : undefined;
  if (support.vidstabDetect && support.vidstabTransform) {
    const transformsPath = opts.transformsPath
      ?? join(dirname(output), ".10xeditor-stabilise.trf");
    if ((opts.smoothing ?? 30) === 0) {
      warnings.push("smoothing=0 locks the camera static; handheld footage will crop hard — use only for tripod drift");
    }
    return {
      method: "vidstab", available: true, input, output, transformsPath,
      steps: [
        { name: "detect", args: buildVidstabDetectArgs(input, transformsPath, opts) },
        { name: "transform", args: buildVidstabTransformArgs(input, output, transformsPath, opts) },
      ],
      cropdetectArgs, warnings,
    };
  }
  if (support.deshake && !opts.requireVidstab) {
    warnings.push("vidstab unavailable in this ffmpeg build; deshake is single-pass and noticeably weaker");
    return {
      method: "deshake", available: true, input, output,
      steps: [{ name: "deshake", args: buildDeshakeArgs(input, output, opts) }],
      cropdetectArgs, warnings,
    };
  }
  return {
    method: "none", available: false, input, output, steps: [],
    cropdetectArgs: support.cropdetect ? buildCropdetectArgs(input) : undefined,
    warnings,
    reason: support.reason ?? "no stabilisation filter available in this ffmpeg build",
  };
}

export interface StabiliseResult {
  ok: boolean;
  skipped: boolean;
  method: StabiliseMethod;
  output?: string;
  /** Black-border crop suggested for the stabilised output, if detected. */
  suggestedCrop?: CropRectPx & { samples: number; agreement: number };
  reason?: string;
  warnings: string[];
}

/**
 * Execute a plan. Graceful absence: an unavailable plan returns
 * { ok:false, skipped:true, reason } instead of throwing, so a
 * pipeline can carry on with the unstabilised clip and surface the
 * reason in the UI. Real ffmpeg failures still throw EngineError.
 */
export async function runStabilise(
  plan: StabilisePlan,
  opts: RunOptions & { detectCropAfter?: boolean } = {},
): Promise<StabiliseResult> {
  if (!plan.available) {
    return { ok: false, skipped: true, method: plan.method, reason: plan.reason, warnings: plan.warnings };
  }
  const src = await assertReadableFile(plan.input);
  if (src === plan.output) {
    throw new EngineError("output_overwrites_input", "stabilise output must differ from the input file");
  }
  await ensureParentDir(plan.output);
  if (plan.transformsPath) await ensureParentDir(plan.transformsPath);
  for (const step of plan.steps) {
    await run(FFMPEG, step.args, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  }
  const suggestedCrop = opts.detectCropAfter === false ? undefined : await detectCrop(plan.output, { signal: opts.signal });
  return {
    ok: true, skipped: false, method: plan.method, output: plan.output,
    suggestedCrop, warnings: plan.warnings,
  };
}

/** Convenience: probe + plan + run in one call. */
export async function stabilise(
  input: string, output: string,
  opts: StabiliseOptions & RunOptions & { detectCropAfter?: boolean } = {},
): Promise<StabiliseResult> {
  const support = await checkStabiliseSupport();
  const plan = planStabilise(input, output, support, opts);
  return runStabilise(plan, opts);
}
