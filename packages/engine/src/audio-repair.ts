/**
 * Audio repair: ffmpeg filter builders for de-noise / de-hum / de-click /
 * de-ess / EQ presets / compression / limiting, plus a two-pass loudnorm
 * plan. Builders are pure string functions (unit-testable, no shell ever);
 * `applyAudioRepair` / `executeLoudnormTwoPass` run them through the
 * argument-array `run()` from ffmpeg.ts.
 *
 * Graceful degradation is explicit: every builder that depends on an
 * optional filter or model file takes `AudioRepairCapabilities` and
 * reports what it fell back to in `warnings` instead of failing or
 * silently pretending. Detect capabilities once with
 * `detectAudioRepairCapabilities()` and pass them in.
 */
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import {
  EngineError, FFMPEG, assertReadableFile, ensureParentDir,
  escapeFilterValue, localPath, run,
} from "./ffmpeg.ts";

const clamp = (v: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
const num = (v: number, digits = 3) => String(Number(v.toFixed(digits)));
export const dbToLinear = (db: number) => Math.pow(10, db / 20);
export const linearToDb = (lin: number) => 20 * Math.log10(Math.max(lin, 1e-12));

export interface FilterStep {
  id: string;
  /** Single ffmpeg audio filter (no commas at top level), or "" if skipped. */
  filter: string;
  note: string;
}
export interface BuiltFilter {
  /** Comma-joined chain ready for `-af`; "anull" when nothing applies. */
  filter: string;
  steps: FilterStep[];
  warnings: string[];
}

export interface AudioRepairCapabilities {
  /** Filter names reported by `ffmpeg -filters` (empty = ffmpeg missing). */
  filters: ReadonlySet<string>;
  hasFfmpeg: boolean;
  /** True only when the arnndn filter exists AND a model file was found. */
  arnndnModelPath?: string;
}

/** Parse `ffmpeg -filters` output into the set of filter names. */
export function parseFfmpegFilters(output: string): Set<string> {
  const names = new Set<string>();
  for (const line of output.split("\n")) {
    // " TS afftdn            A->A       Denoise audio samples using FFT."
    const m = line.match(/^\s*[A-Z.]{2,3}\s+([a-z0-9_]+)\s+\S+->\S+\s/);
    if (m) names.add(m[1]);
  }
  return names;
}

/**
 * Probe the local ffmpeg for the repair filters and (optionally) verify an
 * RNNoise model file for arnndn. arnndn ships without models, so the
 * filter existing is not enough — `arnndnModelPath` is only set when the
 * caller supplies a readable local `.rnnn` model.
 */
export async function detectAudioRepairCapabilities(
  opts: { arnndnModelPath?: string; signal?: AbortSignal } = {},
): Promise<AudioRepairCapabilities> {
  let filters = new Set<string>();
  let hasFfmpeg = false;
  try {
    const { stdout, stderr } = await run(FFMPEG, ["-hide_banner", "-filters"], {
      signal: opts.signal, timeoutMs: 15_000,
    });
    filters = parseFfmpegFilters(stdout + stderr);
    hasFfmpeg = filters.size > 0;
  } catch { /* ffmpeg missing: builders degrade with warnings */ }
  let modelPath: string | undefined;
  if (opts.arnndnModelPath && filters.has("arnndn")) {
    try {
      const p = localPath(opts.arnndnModelPath);
      await access(p, constants.R_OK);
      modelPath = p;
    } catch { /* unreadable model: fall back to afftdn */ }
  }
  return { filters, hasFfmpeg, arnndnModelPath: modelPath };
}

/** Assume a stock ffmpeg build when the caller has not probed. */
export const ASSUMED_CAPABILITIES: AudioRepairCapabilities = {
  hasFfmpeg: true,
  filters: new Set([
    "afftdn", "arnndn", "anlmdn", "adeclick", "adeclip", "deesser", "equalizer",
    "highpass", "lowpass", "bass", "treble", "acompressor", "alimiter",
    "loudnorm", "volume", "aresample", "anull",
  ]),
};

// ---------------------------------------------------------------- denoise

export type DenoiseMethod = "auto" | "afftdn" | "arnndn" | "anlmdn";
export interface DenoiseOptions {
  /** 0..1, default 0.5. Higher removes more noise and more signal. */
  strength?: number;
  method?: DenoiseMethod;
  /** afftdn noise floor dB, -80..-20, default -50. */
  noiseFloorDb?: number;
  /** afftdn: keep tracking the noise profile (room tone that drifts). */
  trackNoise?: boolean;
  /** arnndn output/input mix -1..1, default 1 (fully denoised). */
  mix?: number;
}

/**
 * De-noise. Preference order for "auto": arnndn (RNNoise, best on speech)
 * when a model file is present, then afftdn (FFT spectral gating, always
 * available in stock builds), then anlmdn (non-local means). Returns an
 * empty filter + warning when no denoiser exists in this ffmpeg build.
 */
export function denoiseFilter(
  opts: DenoiseOptions = {},
  caps: AudioRepairCapabilities = ASSUMED_CAPABILITIES,
): FilterStep & { method: Exclude<DenoiseMethod, "auto"> | "none"; warnings: string[] } {
  const strength = clamp(opts.strength ?? 0.5, 0, 1);
  const warnings: string[] = [];
  const want = opts.method ?? "auto";
  const canArnndn = caps.filters.has("arnndn") && Boolean(caps.arnndnModelPath);
  if (want === "arnndn" && !canArnndn) {
    warnings.push(caps.filters.has("arnndn")
      ? "arnndn requested but no readable RNNoise model file supplied; falling back"
      : "arnndn not in this ffmpeg build; falling back");
  }
  if ((want === "auto" || want === "arnndn") && canArnndn) {
    const mix = clamp(opts.mix ?? 1, -1, 1);
    return {
      id: "denoise", method: "arnndn", warnings,
      filter: `arnndn=m=${escapeFilterValue(caps.arnndnModelPath as string)}:mix=${num(mix)}`,
      note: "RNNoise speech denoise (arnndn + local model)",
    };
  }
  if (want !== "anlmdn" && caps.filters.has("afftdn")) {
    // Empirically tuned on synthetic noise+tone: afftdn's nr is not dB —
    // nr≈26 with nf≈-32 cuts a noise-only segment ~7dB while leaving a
    // tone intact; nr>40 gates almost everything. nf must sit near the
    // actual noise floor, so it rises with strength.
    const nr = 8 + strength * 36;
    const nf = clamp(opts.noiseFloorDb ?? (-42 + strength * 16), -80, -20);
    const tn = opts.trackNoise ? ":tn=1" : "";
    return {
      id: "denoise", method: "afftdn", warnings,
      filter: `afftdn=nr=${num(nr, 1)}:nf=${num(nf, 1)}:nt=w${tn}`,
      note: `FFT denoise (afftdn nr=${num(nr, 0)}, floor ${num(nf, 0)}dB)`,
    };
  }
  if (caps.filters.has("anlmdn")) {
    if (want === "afftdn") warnings.push("afftdn not in this ffmpeg build; using anlmdn");
    // anlmdn strength is roughly exponential in effect; map 0..1 onto it.
    const s = 0.0002 * Math.pow(200, strength);
    return {
      id: "denoise", method: "anlmdn", warnings,
      filter: `anlmdn=s=${num(s, 5)}:p=0.002:r=0.006:m=11`,
      note: "Non-local-means denoise (anlmdn)",
    };
  }
  warnings.push("no denoise filter (afftdn/arnndn/anlmdn) in this ffmpeg build; skipping denoise");
  return { id: "denoise", method: "none", filter: "", note: "denoise unavailable", warnings };
}

// ------------------------------------------------------------- hum / click

export interface DehumOptions {
  /** Mains frequency: 50 (EU/IN/UK…) or 60 (US…), default 50. */
  mainsHz?: 50 | 60;
  /** Harmonics to notch including the fundamental, 1..8, default 4. */
  harmonics?: number;
  /** Notch depth dB, default 24. */
  depthDb?: number;
  /** Notch Q (higher = narrower), default 18. */
  q?: number;
}

/** Mains-hum removal: narrow peaking-EQ notches at f, 2f, 3f, … */
export function dehumFilter(opts: DehumOptions = {}): FilterStep {
  const mains = opts.mainsHz === 60 ? 60 : 50;
  const harmonics = Math.round(clamp(opts.harmonics ?? 4, 1, 8));
  const depth = clamp(opts.depthDb ?? 24, 3, 60);
  const q = clamp(opts.q ?? 18, 2, 60);
  const notches: string[] = [];
  for (let k = 1; k <= harmonics; k++) {
    notches.push(`equalizer=f=${mains * k}:t=q:w=${num(q, 1)}:g=${num(-depth, 1)}`);
  }
  return {
    id: "dehum", filter: notches.join(","),
    note: `${mains}Hz hum notches x${harmonics} (-${num(depth, 0)}dB, Q${num(q, 0)})`,
  };
}

export interface DeclickOptions {
  /** Detection threshold 1..100 (lower = more sensitive), default 2. */
  threshold?: number;
  /** Analysis window ms 10..100, default 55. */
  windowMs?: number;
  /** Also run adeclip (repair clipped peaks) before declick. */
  declip?: boolean;
}

/** Remove impulsive clicks/pops (adeclick), optionally de-clip first. */
export function declickFilter(
  opts: DeclickOptions = {},
  caps: AudioRepairCapabilities = ASSUMED_CAPABILITIES,
): FilterStep & { warnings: string[] } {
  const warnings: string[] = [];
  const parts: string[] = [];
  if (opts.declip) {
    if (caps.filters.has("adeclip")) parts.push("adeclip");
    else warnings.push("adeclip not in this ffmpeg build; skipping declip");
  }
  if (caps.filters.has("adeclick")) {
    const t = clamp(opts.threshold ?? 2, 1, 100);
    const w = clamp(opts.windowMs ?? 55, 10, 100);
    parts.push(`adeclick=w=${num(w, 0)}:t=${num(t, 1)}`);
  } else {
    warnings.push("adeclick not in this ffmpeg build; skipping declick");
  }
  return {
    id: "declick", filter: parts.join(","), warnings,
    note: opts.declip ? "declip + declick" : "declick (impulsive-noise removal)",
  };
}

// ------------------------------------------------------------------ de-ess

export interface DeessOptions {
  /** 0..1, default 0.5. */
  intensity?: number;
  /** Sibilance centre Hz, 4000..10000, default 6500. */
  frequencyHz?: number;
}

/**
 * De-ess. Uses ffmpeg's `deesser` when present (its `f` option is a
 * normalised 0..1 frequency, mapped here from 4–10kHz); otherwise falls
 * back to a static peaking dip at the sibilance band — an approximation
 * that also dulls wanted air, reported in `warnings`.
 */
export function deessFilter(
  opts: DeessOptions = {},
  caps: AudioRepairCapabilities = ASSUMED_CAPABILITIES,
): FilterStep & { warnings: string[] } {
  const intensity = clamp(opts.intensity ?? 0.5, 0, 1);
  const freq = clamp(opts.frequencyHz ?? 6500, 4000, 10000);
  if (caps.filters.has("deesser")) {
    const f = (freq - 4000) / 6000;
    return {
      id: "deess", warnings: [],
      filter: `deesser=i=${num(intensity)}:m=${num(0.3 + intensity * 0.5)}:f=${num(f)}`,
      note: `de-esser @ ~${num(freq, 0)}Hz`,
    };
  }
  return {
    id: "deess",
    warnings: ["deesser filter unavailable; using static EQ dip approximation (may dull air)"],
    filter: `equalizer=f=${num(freq, 0)}:t=q:w=1.2:g=${num(-intensity * 7, 1)}`,
    note: `de-ess approximation: static dip @ ${num(freq, 0)}Hz`,
  };
}

// ---------------------------------------------------------------------- EQ

export interface EqBand {
  frequencyHz: number;
  gainDb: number;
  q?: number;
  type?: "peaking" | "highpass" | "lowpass" | "lowshelf" | "highshelf";
}

export function eqBandFilter(band: EqBand, intensity = 1): string {
  const f = clamp(band.frequencyHz, 10, 20000);
  const g = clamp(band.gainDb * clamp(intensity, 0, 1), -24, 24);
  const q = clamp(band.q ?? 1, 0.2, 18);
  switch (band.type ?? "peaking") {
    case "highpass": return `highpass=f=${num(f, 0)}:t=q:w=${num(q)}`;
    case "lowpass": return `lowpass=f=${num(f, 0)}:t=q:w=${num(q)}`;
    case "lowshelf": return `bass=f=${num(f, 0)}:t=q:w=${num(q)}:g=${num(g, 1)}`;
    case "highshelf": return `treble=f=${num(f, 0)}:t=q:w=${num(q)}:g=${num(g, 1)}`;
    default: return `equalizer=f=${num(f, 0)}:t=q:w=${num(q)}:g=${num(g, 1)}`;
  }
}

export type EqPresetId = "voice" | "podcast" | "music" | "warm" | "bright" | "telephone";
export const EQ_PRESETS: Record<EqPresetId, { label: string; description: string; bands: EqBand[] }> = {
  voice: {
    label: "Voice clarity",
    description: "Rumble cut, mud scoop, presence lift for talking-head audio.",
    bands: [
      { frequencyHz: 80, gainDb: 0, q: 0.7, type: "highpass" },
      { frequencyHz: 250, gainDb: -3, q: 1 },
      { frequencyHz: 3000, gainDb: 3.5, q: 0.9 },
      { frequencyHz: 8000, gainDb: 2, q: 0.8, type: "highshelf" },
    ],
  },
  podcast: {
    label: "Podcast",
    description: "Broadcast voice: tighter low cut, fuller lows, controlled top.",
    bands: [
      { frequencyHz: 70, gainDb: 0, q: 0.7, type: "highpass" },
      { frequencyHz: 120, gainDb: 2, q: 0.9, type: "lowshelf" },
      { frequencyHz: 350, gainDb: -2.5, q: 1.1 },
      { frequencyHz: 4500, gainDb: 3, q: 1 },
      { frequencyHz: 10000, gainDb: 1.5, q: 0.8, type: "highshelf" },
    ],
  },
  music: {
    label: "Music polish",
    description: "Gentle smile curve; leaves the mix mostly alone.",
    bands: [
      { frequencyHz: 60, gainDb: 2.5, q: 0.8, type: "lowshelf" },
      { frequencyHz: 400, gainDb: -1.5, q: 1 },
      { frequencyHz: 6000, gainDb: 2, q: 0.9 },
      { frequencyHz: 12000, gainDb: 2.5, q: 0.8, type: "highshelf" },
    ],
  },
  warm: {
    label: "Warm",
    description: "Low-mid body, softened top for harsh phone recordings.",
    bands: [
      { frequencyHz: 200, gainDb: 3, q: 0.9, type: "lowshelf" },
      { frequencyHz: 5000, gainDb: -2.5, q: 1 },
      { frequencyHz: 9000, gainDb: -3, q: 0.8, type: "highshelf" },
    ],
  },
  bright: {
    label: "Bright / airy",
    description: "Presence and air lift for dull recordings.",
    bands: [
      { frequencyHz: 300, gainDb: -2, q: 1 },
      { frequencyHz: 5000, gainDb: 3, q: 0.9 },
      { frequencyHz: 12000, gainDb: 4, q: 0.8, type: "highshelf" },
    ],
  },
  telephone: {
    label: "Telephone (effect)",
    description: "Band-limited lo-fi effect, 400Hz–3.2kHz.",
    bands: [
      { frequencyHz: 400, gainDb: 0, q: 0.7, type: "highpass" },
      { frequencyHz: 3200, gainDb: 0, q: 0.7, type: "lowpass" },
      { frequencyHz: 1200, gainDb: 4, q: 0.8 },
    ],
  },
};

export function eqPresetFilter(preset: EqPresetId, intensity = 1): FilterStep {
  const p = EQ_PRESETS[preset];
  if (!p) throw new EngineError("unknown_eq_preset", `unknown EQ preset "${preset}"`);
  return {
    id: "eq",
    filter: p.bands.map((b) => eqBandFilter(b, intensity)).join(","),
    note: `EQ preset ${p.label} @ ${Math.round(clamp(intensity, 0, 1) * 100)}%`,
  };
}

// ------------------------------------------------------- dynamics / limiter

export interface CompressorOptions {
  thresholdDb?: number; // default -18
  ratio?: number;       // default 3
  attackMs?: number;    // default 10
  releaseMs?: number;   // default 180
  makeupDb?: number;    // default 0
  knee?: number;        // default 2.83
}

export function compressorFilter(opts: CompressorOptions = {}): FilterStep {
  const threshold = dbToLinear(clamp(opts.thresholdDb ?? -18, -60, 0));
  const ratio = clamp(opts.ratio ?? 3, 1, 20);
  const attack = clamp(opts.attackMs ?? 10, 0.01, 2000);
  const release = clamp(opts.releaseMs ?? 180, 0.01, 9000);
  const makeup = dbToLinear(clamp(opts.makeupDb ?? 0, 0, 24));
  const knee = clamp(opts.knee ?? 2.83, 1, 8);
  return {
    id: "compressor",
    filter: `acompressor=threshold=${num(threshold, 4)}:ratio=${num(ratio, 1)}` +
      `:attack=${num(attack, 1)}:release=${num(release, 0)}:makeup=${num(makeup)}:knee=${num(knee)}`,
    note: `compressor ${num(opts.thresholdDb ?? -18, 0)}dB ${num(ratio, 1)}:1`,
  };
}

export interface LimiterOptions {
  /** Output ceiling dBFS, -12..0, default -1. */
  ceilingDb?: number;
  attackMs?: number;  // 0.1..80, default 5
  releaseMs?: number; // 1..8000, default 50
}

export function limiterFilter(opts: LimiterOptions = {}): FilterStep {
  const ceiling = clamp(opts.ceilingDb ?? -1, -12, 0);
  const limit = clamp(dbToLinear(ceiling), 0.0625, 1);
  return {
    id: "limiter",
    // level=0 stops alimiter auto-levelling back up to 0dBFS;
    // latency=1 compensates the lookahead delay for file renders.
    filter: `alimiter=limit=${num(limit, 4)}:attack=${num(clamp(opts.attackMs ?? 5, 0.1, 80), 1)}` +
      `:release=${num(clamp(opts.releaseMs ?? 50, 1, 8000), 0)}:level=0:latency=1`,
    note: `limiter ceiling ${num(ceiling, 1)}dBFS`,
  };
}

// ------------------------------------------------------------------- chain

export interface RepairChainOptions {
  denoise?: DenoiseOptions | false;
  dehum?: DehumOptions | false;
  declick?: DeclickOptions | false;
  deess?: DeessOptions | false;
  eqPreset?: EqPresetId;
  eqBands?: EqBand[];
  /** Scales EQ gains 0..1, default 1. */
  eqIntensity?: number;
  /** Extra rumble high-pass Hz (in addition to any EQ preset band). */
  highpassHz?: number;
  gainDb?: number;
  compressor?: CompressorOptions | false;
  limiter?: LimiterOptions | false;
}

/**
 * Assemble the repair chain in signal order:
 * declip/declick -> de-hum -> high-pass -> denoise -> de-ess -> EQ ->
 * gain -> compressor -> limiter (limiter always last so nothing after it
 * can re-clip).
 */
export function buildRepairChain(
  opts: RepairChainOptions = {},
  caps: AudioRepairCapabilities = ASSUMED_CAPABILITIES,
): BuiltFilter {
  const steps: FilterStep[] = [];
  const warnings: string[] = [];
  const push = (s: FilterStep & { warnings?: string[] }) => {
    if (s.filter) steps.push({ id: s.id, filter: s.filter, note: s.note });
    if (s.warnings) warnings.push(...s.warnings);
  };
  if (opts.declick) push(declickFilter(opts.declick, caps));
  if (opts.dehum) push(dehumFilter(opts.dehum));
  if (opts.highpassHz) {
    push({
      id: "highpass",
      filter: `highpass=f=${num(clamp(opts.highpassHz, 10, 1000), 0)}:t=q:w=0.7`,
      note: `high-pass ${num(opts.highpassHz, 0)}Hz`,
    });
  }
  if (opts.denoise) push(denoiseFilter(opts.denoise, caps));
  if (opts.deess) push(deessFilter(opts.deess, caps));
  if (opts.eqPreset) push(eqPresetFilter(opts.eqPreset, opts.eqIntensity ?? 1));
  if (opts.eqBands?.length) {
    push({
      id: "eq-custom",
      filter: opts.eqBands.map((b) => eqBandFilter(b, opts.eqIntensity ?? 1)).join(","),
      note: `custom EQ (${opts.eqBands.length} bands)`,
    });
  }
  if (opts.gainDb) {
    push({
      id: "gain",
      filter: `volume=${num(clamp(opts.gainDb, -60, 24), 2)}dB`,
      note: `gain ${opts.gainDb > 0 ? "+" : ""}${num(opts.gainDb, 1)}dB`,
    });
  }
  if (opts.compressor) push(compressorFilter(opts.compressor));
  if (opts.limiter) push(limiterFilter(opts.limiter));
  return {
    filter: steps.length ? steps.map((s) => s.filter).join(",") : "anull",
    steps, warnings,
  };
}

export type RepairPresetId = "voice-clean" | "podcast" | "noisy-room" | "music-polish" | "old-recording";
export const REPAIR_PRESETS: Record<RepairPresetId, { label: string; description: string; chain: RepairChainOptions }> = {
  "voice-clean": {
    label: "Clean voice",
    description: "Light denoise + voice EQ + gentle compression for talking-head.",
    chain: {
      highpassHz: 70, denoise: { strength: 0.45 }, deess: { intensity: 0.4 },
      eqPreset: "voice", compressor: { thresholdDb: -18, ratio: 3, makeupDb: 2 },
      limiter: { ceilingDb: -1 },
    },
  },
  podcast: {
    label: "Podcast ready",
    description: "Declick, denoise, podcast EQ, broadcast compression.",
    chain: {
      declick: {}, highpassHz: 60, denoise: { strength: 0.5 },
      deess: { intensity: 0.5 }, eqPreset: "podcast",
      compressor: { thresholdDb: -16, ratio: 4, attackMs: 8, releaseMs: 160, makeupDb: 3 },
      limiter: { ceilingDb: -1 },
    },
  },
  "noisy-room": {
    label: "Noisy room rescue",
    description: "Strong tracked denoise + hum notches; expect some artefacts.",
    chain: {
      dehum: { mainsHz: 50, harmonics: 4 }, highpassHz: 90,
      denoise: { strength: 0.85, trackNoise: true }, deess: { intensity: 0.5 },
      eqPreset: "voice", compressor: { thresholdDb: -20, ratio: 3, makeupDb: 3 },
      limiter: { ceilingDb: -1 },
    },
  },
  "music-polish": {
    label: "Music polish",
    description: "No denoise; smile EQ + glue compression + limiter.",
    chain: {
      eqPreset: "music",
      compressor: { thresholdDb: -14, ratio: 2, attackMs: 30, releaseMs: 250, makeupDb: 1 },
      limiter: { ceilingDb: -1 },
    },
  },
  "old-recording": {
    label: "Old recording restore",
    description: "Declip/declick, hum removal, warm EQ for archival audio.",
    chain: {
      declick: { declip: true, threshold: 1.5 }, dehum: { mainsHz: 50, harmonics: 6 },
      highpassHz: 60, denoise: { strength: 0.65 }, eqPreset: "warm",
      compressor: { thresholdDb: -20, ratio: 2.5, makeupDb: 2 },
      limiter: { ceilingDb: -1.5 },
    },
  },
};

export function getRepairPreset(id: RepairPresetId): RepairChainOptions {
  const p = REPAIR_PRESETS[id];
  if (!p) throw new EngineError("unknown_repair_preset", `unknown repair preset "${id}"`);
  // Deep copy so callers can tweak without mutating the preset table.
  return JSON.parse(JSON.stringify(p.chain)) as RepairChainOptions;
}

// ------------------------------------------------------- loudnorm two-pass

export interface LoudnormTarget {
  /** Integrated loudness LUFS, default -14 (social/video). Podcast: -16. */
  integratedLufs?: number;
  /** True-peak ceiling dBTP, default -1. */
  truePeakDbtp?: number;
  /** Loudness range target LU, default 11. */
  lra?: number;
  dualMono?: boolean;
}
export interface LoudnormMeasured {
  inputI: number; inputTp: number; inputLra: number;
  inputThresh: number; targetOffset: number;
}

const loudnormBase = (t: LoudnormTarget) =>
  `loudnorm=I=${num(clamp(t.integratedLufs ?? -14, -70, -5), 1)}` +
  `:TP=${num(clamp(t.truePeakDbtp ?? -1, -9, 0), 1)}` +
  `:LRA=${num(clamp(t.lra ?? 11, 1, 50), 1)}${t.dualMono ? ":dual_mono=true" : ""}`;

/** Pass 1: analyse only (print_format=json on stderr). */
export function loudnormMeasureFilter(target: LoudnormTarget = {}): string {
  return `${loudnormBase(target)}:print_format=json`;
}

/** Parse the JSON block loudnorm prints in pass 1. */
export function parseLoudnormMeasured(stderr: string): LoudnormMeasured | undefined {
  const match = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
  if (!match) return undefined;
  try {
    const j = JSON.parse(match[0]) as Record<string, string>;
    const n = (v: string | undefined) => Number(v);
    const measured: LoudnormMeasured = {
      inputI: n(j.input_i), inputTp: n(j.input_tp), inputLra: n(j.input_lra),
      inputThresh: n(j.input_thresh), targetOffset: n(j.target_offset),
    };
    return Object.values(measured).every(Number.isFinite) ? measured : undefined;
  } catch { return undefined; }
}

/**
 * Pass 2: apply with measured values. Linear mode (single gain, no
 * dynamics) is only possible when the required gain keeps true peak
 * under the ceiling; otherwise loudnorm must compress (linear=false).
 * `aresample=48000` undoes loudnorm's internal 192kHz upsampling.
 */
export function loudnormApplyFilter(
  target: LoudnormTarget, measured: LoudnormMeasured, sampleRate = 48000,
): { filter: string; linear: boolean } {
  const gainDb = (target.integratedLufs ?? -14) - measured.inputI;
  const linear = measured.inputTp + gainDb <= (target.truePeakDbtp ?? -1);
  const filter = `${loudnormBase(target)}` +
    `:measured_I=${num(measured.inputI, 2)}:measured_TP=${num(measured.inputTp, 2)}` +
    `:measured_LRA=${num(measured.inputLra, 2)}:measured_thresh=${num(measured.inputThresh, 2)}` +
    `:offset=${num(measured.targetOffset, 2)}:linear=${linear}:print_format=summary` +
    `,aresample=${Math.round(clamp(sampleRate, 8000, 192000))}`;
  return { filter, linear };
}

export interface LoudnormPlan {
  target: Required<Omit<LoudnormTarget, "dualMono">> & { dualMono: boolean };
  /** argv for pass 1 (analysis, discards audio). */
  measureArgs: string[];
  /** Build pass-2 argv once pass-1 measurements are known. */
  applyArgs: (measured: LoudnormMeasured) => { args: string[]; linear: boolean };
}

/**
 * Pure two-pass loudnorm plan. `preFilter` (e.g. a repair chain) runs
 * before loudnorm in BOTH passes so the measurement matches what will
 * actually be normalised.
 */
export function planLoudnormTwoPass(opts: {
  input: string; output: string; target?: LoudnormTarget;
  preFilter?: string; sampleRate?: number;
}): LoudnormPlan {
  const target = {
    integratedLufs: opts.target?.integratedLufs ?? -14,
    truePeakDbtp: opts.target?.truePeakDbtp ?? -1,
    lra: opts.target?.lra ?? 11,
    dualMono: opts.target?.dualMono ?? false,
  };
  const pre = opts.preFilter && opts.preFilter !== "anull" ? `${opts.preFilter},` : "";
  const codec = /\.wav$/i.test(opts.output) ? ["-c:a", "pcm_s16le"]
    : /\.flac$/i.test(opts.output) ? ["-c:a", "flac"]
    : ["-c:a", "aac", "-b:a", "192k"];
  return {
    target,
    measureArgs: ["-v", "info", "-i", opts.input, "-vn",
      "-af", `${pre}${loudnormMeasureFilter(target)}`, "-f", "null", "-"],
    applyArgs: (measured) => {
      const { filter, linear } = loudnormApplyFilter(target, measured, opts.sampleRate);
      return {
        linear,
        args: ["-y", "-v", "error", "-i", opts.input, "-vn",
          "-af", `${pre}${filter}`, ...codec, opts.output],
      };
    },
  };
}

export async function executeLoudnormTwoPass(opts: {
  input: string; output: string; target?: LoudnormTarget;
  preFilter?: string; sampleRate?: number; signal?: AbortSignal;
}): Promise<{ path: string; measured: LoudnormMeasured; linear: boolean }> {
  const src = await assertReadableFile(opts.input);
  const out = await ensureParentDir(opts.output);
  if (out === src) throw new EngineError("output_overwrites_input", "loudnorm output must differ from input");
  const plan = planLoudnormTwoPass({ ...opts, input: src, output: out });
  const { stderr } = await run(FFMPEG, plan.measureArgs, { signal: opts.signal });
  const measured = parseLoudnormMeasured(stderr);
  if (!measured) {
    throw new EngineError("loudnorm_measure_failed",
      "loudnorm produced no measurement (silent or too-short audio?)");
  }
  const { args, linear } = plan.applyArgs(measured);
  await run(FFMPEG, args, { signal: opts.signal });
  return { path: out, measured, linear };
}

// ------------------------------------------------------------- apply chain

export interface ApplyAudioRepairOptions {
  chain?: RepairChainOptions;
  preset?: RepairPresetId;
  /** Run two-pass loudnorm after the repair chain. */
  loudnorm?: LoudnormTarget | false;
  capabilities?: AudioRepairCapabilities;
  arnndnModelPath?: string;
  signal?: AbortSignal;
}

export interface ApplyAudioRepairResult {
  path: string;
  filter: string;
  steps: FilterStep[];
  warnings: string[];
  loudnorm?: { measured: LoudnormMeasured; linear: boolean };
}

/**
 * Repair one audio file end to end. Output codec follows the extension
 * (.wav PCM16, .flac, else AAC 192k). With `loudnorm`, the repair chain
 * becomes the pre-filter for both loudnorm passes.
 */
export async function applyAudioRepair(
  input: string, output: string, opts: ApplyAudioRepairOptions = {},
): Promise<ApplyAudioRepairResult> {
  const src = await assertReadableFile(input);
  const out = await ensureParentDir(output);
  if (out === src) throw new EngineError("output_overwrites_input", "repair output must differ from input");
  const caps = opts.capabilities
    ?? await detectAudioRepairCapabilities({ arnndnModelPath: opts.arnndnModelPath, signal: opts.signal });
  if (!caps.hasFfmpeg) {
    throw new EngineError("ffmpeg_missing", "ffmpeg not found on PATH (install ffmpeg or set TENX_FFMPEG)");
  }
  const chainOpts = opts.chain ?? (opts.preset ? getRepairPreset(opts.preset) : {});
  const built = buildRepairChain(chainOpts, caps);
  if (opts.loudnorm) {
    const res = await executeLoudnormTwoPass({
      input: src, output: out, target: opts.loudnorm,
      preFilter: built.filter, signal: opts.signal,
    });
    return { path: out, filter: built.filter, steps: built.steps, warnings: built.warnings, loudnorm: res };
  }
  const codec = /\.wav$/i.test(out) ? ["-c:a", "pcm_s16le"]
    : /\.flac$/i.test(out) ? ["-c:a", "flac"]
    : ["-c:a", "aac", "-b:a", "192k"];
  await run(FFMPEG, ["-y", "-v", "error", "-i", src, "-vn", "-af", built.filter, ...codec, out],
    { signal: opts.signal });
  return { path: out, filter: built.filter, steps: built.steps, warnings: built.warnings };
}
