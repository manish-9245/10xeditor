/**
 * Clone-a-reel reference analysis: probe a reference video the user
 * supplied and distil a *profile* (pacing, aspect, loudness, colour,
 * caption style, tempo, structure) that the Director can match on the
 * user's OWN footage. Inspired-by, never a copy: the profile contains
 * measurements, not the reference's footage, music or words, and the
 * generated ops carry human-craft restraint (pause floors, caption CPS
 * caps, LUT/grade at partial strength) plus copyright warnings.
 */
import { readFile } from "node:fs/promises";
import { FFMPEG, assertReadableFile, hasFfmpeg, probe, run, type ProbeResult } from "../../engine/src/index.ts";
import type { ColourIR, Op } from "../../core-ir/src/index.ts";
import { IngestError } from "./types.ts";

export interface ReferenceProfile {
  version: 1;
  analysedAt: string;
  durationMs: number;
  width?: number;
  height?: number;
  aspect: string; // "9:16" | "16:9" | "1:1" | "4:5" | "other"
  fps?: number;
  cuts: { atMs: number[]; count: number; cutsPerMinute: number; medianShotMs: number };
  loudness: { integratedLufs?: number; truePeakDb?: number; meanVolumeDb?: number };
  colour: { meanRgb: [number, number, number]; saturation: number; warmth: number; contrast: number };
  captions: { present: boolean; style: string; charsPerSecond?: number; position: string };
  tempo: { bpm?: number; confidence: number; energy: "low" | "medium" | "high" };
  structure: { hookMs: number; beats: { label: string; atMs: number }[] };
  warnings: string[];
}

function aspectLabel(w?: number, h?: number): string {
  if (!w || !h) return "other";
  const r = w / h;
  const known: [string, number][] = [["9:16", 9 / 16], ["4:5", 4 / 5], ["1:1", 1], ["16:9", 16 / 9]];
  for (const [label, v] of known) if (Math.abs(r - v) < 0.04) return label;
  return "other";
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Scene-cut timestamps via ffmpeg scene detection (threshold 0.4). */
export async function detectCuts(path: string): Promise<number[]> {
  // Validate before ffmpeg sees it: an unvalidated "-i" argument can be a
  // URL or lavfi/device spec, turning analysis into a network fetch.
  const src = await assertReadableFile(path);
  const { stderr } = await run(FFMPEG, [
    "-hide_banner", "-i", src,
    "-filter:v", "select='gt(scene,0.4)',metadata=print",
    "-f", "null", "-",
  ], { timeoutMs: 10 * 60_000 }).catch((e: Error & { stderr?: string }) => ({ stdout: "", stderr: e.message }));
  const cuts: number[] = [];
  for (const m of stderr.matchAll(/pts_time:([0-9.]+)/g)) {
    const ms = Math.round(Number(m[1]) * 1000);
    if (ms > 120 && (cuts.length === 0 || ms - cuts[cuts.length - 1] > 240)) cuts.push(ms);
  }
  return cuts;
}

async function loudness(path: string): Promise<ReferenceProfile["loudness"]> {
  try {
    const { stderr } = await run(FFMPEG, [
      "-hide_banner", "-i", path, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-",
    ], { timeoutMs: 10 * 60_000 });
    const json = stderr.slice(stderr.lastIndexOf("{"));
    const data = JSON.parse(json) as Record<string, string>;
    return {
      integratedLufs: Number(data.input_i),
      truePeakDb: Number(data.input_tp),
    };
  } catch {
    return {};
  }
}

/** Mean colour / saturation / contrast from sampled frames (signalstats). */
export async function colourStats(path: string): Promise<ReferenceProfile["colour"]> {
  const fallback = { meanRgb: [128, 128, 128] as [number, number, number], saturation: 0.3, warmth: 0, contrast: 0.5 };
  try {
    const { stderr } = await run(FFMPEG, [
      "-hide_banner", "-i", path, "-vf", "fps=1,signalstats,metadata=print",
      "-f", "null", "-",
    ], { timeoutMs: 10 * 60_000 });
    const pick = (key: string): number[] =>
      [...stderr.matchAll(new RegExp(`${key}=([0-9.]+)`, "g"))].map((m) => Number(m[1]));
    const y = pick("YAVG"), u = pick("UAVG"), v = pick("VAVG"), sat = pick("SATAVG");
    if (!y.length) return fallback;
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const [my, mu, mv] = [mean(y), mean(u.length ? u : [128]), mean(v.length ? v : [128])];
    // YUV (BT.601, limited range approx) -> RGB 0..255
    const r = Math.max(0, Math.min(255, my + 1.402 * (mv - 128)));
    const g = Math.max(0, Math.min(255, my - 0.344 * (mu - 128) - 0.714 * (mv - 128)));
    const b = Math.max(0, Math.min(255, my + 1.772 * (mu - 128)));
    const contrast = y.length > 1
      ? Math.min(1, Math.sqrt(mean(y.map((v2) => (v2 - my) ** 2))) / 64)
      : 0.5;
    return {
      meanRgb: [Math.round(r), Math.round(g), Math.round(b)],
      saturation: sat.length ? Math.min(1, mean(sat) / 128) : 0.3,
      warmth: Math.max(-1, Math.min(1, (mv - mu) / 64)),
      contrast,
    };
  } catch {
    return fallback;
  }
}

/** Onset-autocorrelation tempo estimate from mono PCM. Pure + testable. */
export function estimateTempoBpm(pcm: Float32Array, sampleRate: number): { bpm?: number; confidence: number } {
  const hop = Math.floor(sampleRate / 100); // 10ms frames
  const frames = Math.floor(pcm.length / hop);
  if (frames < 400) return { confidence: 0 };
  const energy = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let j = 0; j < hop; j++) { const v = pcm[i * hop + j]; s += v * v; }
    energy[i] = Math.sqrt(s / hop);
  }
  const onset = new Float32Array(frames);
  for (let i = 1; i < frames; i++) onset[i] = Math.max(0, energy[i] - energy[i - 1]);
  let bestLag = 0, bestScore = 0;
  // 60..180 BPM at 100fps -> lag 33..100 frames
  for (let lag = 33; lag <= 100; lag++) {
    let score = 0;
    for (let i = 0; i + lag < frames; i++) score += onset[i] * onset[i + lag];
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }
  if (!bestLag || bestScore <= 0) return { confidence: 0 };
  const total = onset.reduce((a, b) => a + b * b, 0);
  return { bpm: Math.round(6000 / bestLag), confidence: Math.min(1, bestScore / (total || 1) * 4) };
}

async function tempo(path: string): Promise<ReferenceProfile["tempo"]> {
  try {
    const tmp = `${path}.tempo.f32le`;
    await run(FFMPEG, [
      "-hide_banner", "-y", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", tmp,
    ], { timeoutMs: 10 * 60_000 });
    const { readFile: rf, rm: rmf } = await import("node:fs/promises");
    const buf = await rf(tmp);
    await rmf(tmp, { force: true }).catch(() => {});
    const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
    const est = estimateTempoBpm(pcm, 8000);
    const rms = Math.sqrt(pcm.reduce((a, b) => a + b * b, 0) / Math.max(1, pcm.length));
    return { ...est, energy: rms > 0.18 ? "high" : rms > 0.07 ? "medium" : "low" };
  } catch {
    return { confidence: 0, energy: "medium" };
  }
}

/** Caption style estimate from a sidecar .srt when one was downloaded. */
export async function captionStyle(srtPath?: string): Promise<ReferenceProfile["captions"]> {
  if (!srtPath) return { present: false, style: "unknown (no subtitle track supplied)", position: "unknown" };
  try {
    const text = await readFile(srtPath, "utf8");
    const cues = [...text.matchAll(/(\d+):(\d+):(\d+),(\d+)\s*-->\s*(\d+):(\d+):(\d+),(\d+)\n([^\n]+)/g)];
    if (!cues.length) return { present: false, style: "unknown", position: "unknown" };
    let chars = 0, secs = 0;
    for (const c of cues) {
      const start = (+c[1]) * 3600 + (+c[2]) * 60 + (+c[3]) + (+c[4]) / 1000;
      const end = (+c[5]) * 3600 + (+c[6]) * 60 + (+c[7]) + (+c[8]) / 1000;
      chars += c[9].replace(/<[^>]+>/g, "").length;
      secs += Math.max(0.1, end - start);
    }
    const cps = chars / secs;
    return {
      present: true,
      style: cps > 17 ? "fast karaoke-style captions" : "standard sentence captions",
      charsPerSecond: Math.round(cps * 10) / 10,
      position: "lower-third (assumed; verify visually)",
    };
  } catch {
    return { present: false, style: "unknown", position: "unknown" };
  }
}

export async function analyseReference(
  path: string,
  opts: { subtitlesPath?: string; probeResult?: ProbeResult } = {},
): Promise<ReferenceProfile> {
  if (!(await hasFfmpeg())) {
    throw new IngestError("ffmpeg_missing", "ffmpeg is required for reference analysis (install ffmpeg or set TENX_FFMPEG)");
  }
  // Validate even when a probe result is supplied: the path still reaches
  // ffmpeg argv below, so it must be a readable local file, never a URL.
  const src = await assertReadableFile(path);
  const p = opts.probeResult ?? (await probe(src));
  const [cuts, loud, colour, tmp, caps] = await Promise.all([
    p.hasVideo ? detectCuts(src) : Promise.resolve([] as number[]),
    p.hasAudio ? loudness(src) : Promise.resolve({} as ReferenceProfile["loudness"]),
    p.hasVideo ? colourStats(src) : Promise.resolve({ meanRgb: [128, 128, 128] as [number, number, number], saturation: 0.3, warmth: 0, contrast: 0.5 }),
    p.hasAudio ? tempo(src) : Promise.resolve({ confidence: 0, energy: "medium" } as ReferenceProfile["tempo"]),
    captionStyle(opts.subtitlesPath),
  ]);
  const boundaries = [0, ...cuts, p.durationMs];
  const shots = boundaries.slice(1).map((end, i) => end - boundaries[i]).filter((d) => d > 0);
  const hookMs = shots[0] ?? Math.min(3000, p.durationMs);
  const warnings = [
    "Reference profile is measurements only — match the feel on your own footage; do not reuse the reference's footage, music or script without rights.",
  ];
  if (tmp.bpm) warnings.push(`Tempo ~${tmp.bpm} BPM detected: generate/licence your own track at that energy instead of lifting the reference audio.`);
  return {
    version: 1,
    analysedAt: new Date().toISOString(),
    durationMs: p.durationMs,
    width: p.width, height: p.height,
    aspect: aspectLabel(p.width, p.height),
    fps: p.fps,
    cuts: {
      atMs: cuts,
      count: cuts.length,
      cutsPerMinute: p.durationMs ? Math.round((cuts.length / (p.durationMs / 60000)) * 10) / 10 : 0,
      medianShotMs: median(shots),
    },
    loudness: loud,
    colour,
    captions: caps,
    tempo: tmp,
    structure: {
      hookMs,
      beats: [
        { label: "hook", atMs: 0 },
        { label: "setup", atMs: hookMs },
        { label: "payoff", atMs: Math.max(hookMs, Math.round(p.durationMs * 0.8)) },
      ],
    },
    warnings,
  };
}

export interface ReferenceMatchPlan {
  /** Ops the Director may apply to the user's project (diff-approve first). */
  ops: Op[];
  /** Human-readable matching notes incl. restraint decisions. */
  notes: string[];
  warnings: string[];
}

/**
 * Turn a profile into restrained matching ops: a partial-strength grade
 * toward the reference colour, tempo for generated music, and pacing /
 * caption guidance as notes (cutting the user's footage stays a Director
 * plan with diff approval, never an automatic copy of reference cuts).
 */
export function profileToMatchPlan(
  profile: ReferenceProfile,
  opts: { /** Emit music.setTempo only when the project already has music;
            * the op throws `no_music` otherwise and would fail the batch. */
          hasMusic?: boolean } = {},
): ReferenceMatchPlan {
  const notes: string[] = [];
  const warnings = [...profile.warnings];
  const grade: ColourIR = {
    id: "grade_reference_match",
    name: "Reference match (inspired-by)",
    cdl: {
      slope: [1, 1, 1],
      offset: [0, 0, 0],
      power: [1, 1, 1],
      // Human-craft restraint: match at ~60% strength, saturation capped.
      saturation: Math.max(0.7, Math.min(1.25, 1 + (profile.colour.saturation - 0.3) * 0.6)),
    },
    temperature: Math.round(profile.colour.warmth * 600), // partial warmth shift
  };
  const ops: Op[] = [{ type: "colour.upsertGrade", grade }];
  notes.push(`Grade toward reference colour at partial strength (saturation ${grade.cdl.saturation.toFixed(2)}, warmth ${grade.temperature}K); protect skin tones, check scopes.`);
  const bpm = profile.tempo.bpm;
  if (bpm !== undefined && Number.isFinite(bpm) && bpm >= 30 && bpm <= 300
    && profile.tempo.confidence >= 0.15) {
    if (opts.hasMusic) ops.push({ type: "music.setTempo", bpm: Math.round(bpm) });
    notes.push(`Generate/licence music at ~${Math.round(bpm)} BPM, ${profile.tempo.energy} energy, ducked under speech.${opts.hasMusic ? "" : " (No music in the project yet, so no tempo op was emitted; set it when music is added.)"}`);
  }
  const cpm = Math.min(profile.cuts.cutsPerMinute, 30); // restraint cap
  notes.push(`Pacing target ~${cpm} cuts/min (median shot ${(profile.cuts.medianShotMs / 1000).toFixed(1)}s), hook inside ${(profile.structure.hookMs / 1000).toFixed(1)}s; keep residual pauses (never zero silence), vary shot lengths.`);
  if (profile.captions.present) {
    const cps = Math.min(profile.captions.charsPerSecond ?? 15, 17);
    notes.push(`Captions: ${profile.captions.style}, capped at ${cps} CPS for readability, inside safe areas.`);
  }
  if (profile.loudness.integratedLufs !== undefined) {
    notes.push(`Loudness: reference ${profile.loudness.integratedLufs.toFixed(1)} LUFS; deliver to platform target (-14 social / -16 podcast), true peak <= -1 dBTP.`);
  }
  notes.push(`Aspect: reference is ${profile.aspect}; reframe variants keep subject in safe area.`);
  return { ops, notes, warnings };
}
