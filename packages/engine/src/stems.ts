/**
 * Stem separation: Demucs / BS-RoFormer (via audio-separator) command
 * builders with graceful absence detection, a centre-channel (mid/side)
 * fallback that always works with stock ffmpeg, and stem mix/duck
 * integration for the renderer.
 *
 * Honesty contract: the centre-channel fallback is NOT source separation.
 * It exploits the convention that lead vocals sit in the stereo centre
 * while much of the backing is panned wide — it leaks backing into the
 * "vocals" and removes centred bass/kick from the "instrumental". Results
 * always name the backend that actually ran, and requesting a model
 * backend that is not installed either falls back with a warning
 * (default) or throws with install guidance (`strict: true`).
 */
import { accessSync, constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { basename, delimiter, extname, join } from "node:path";
import {
  EngineError, FFMPEG, assertReadableFile, ensureParentDir, localPath, run,
} from "./ffmpeg.ts";
import { dbToLinear, limiterFilter } from "./audio-repair.ts";

const clamp = (v: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
const num = (v: number, digits = 3) => String(Number(v.toFixed(digits)));

export type StemKind = "vocals" | "drums" | "bass" | "other" | "guitar" | "piano" | "instrumental";
export type StemBackend = "demucs" | "roformer" | "centre";

/** Interleaved float samples in [-1, 1] (structurally music's AudioBuffer). */
export interface StemBuffer { sampleRate: number; channels: number; samples: Float32Array }

// -------------------------------------------------------------- detection

/** Find an executable on a PATH string. Injectable `exists` for tests. */
export function findExecutable(
  name: string,
  pathEnv: string = process.env.PATH ?? "",
  exists: (p: string) => boolean = (p) => {
    try { accessSync(p, constants.X_OK); return true; } catch { return false; }
  },
): string | undefined {
  if (name.includes("/")) return exists(name) ? name : undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

export interface StemToolStatus {
  demucs: { available: boolean; path?: string; installHint: string };
  roformer: { available: boolean; path?: string; via?: string; installHint: string };
  centre: { available: true; note: string };
  /** Best backend that will actually run right now. */
  recommended: StemBackend;
}

export function detectStemTools(
  opts: { pathEnv?: string; exists?: (p: string) => boolean } = {},
): StemToolStatus {
  const demucsPath = findExecutable("demucs", opts.pathEnv, opts.exists);
  const separatorPath = findExecutable("audio-separator", opts.pathEnv, opts.exists);
  return {
    demucs: {
      available: Boolean(demucsPath), path: demucsPath,
      installHint: "pip install demucs (downloads model weights on first run; ~80MB+)",
    },
    roformer: {
      available: Boolean(separatorPath), path: separatorPath,
      via: separatorPath ? "audio-separator" : undefined,
      installHint: "pip install audio-separator (BS-RoFormer weights download on first run)",
    },
    centre: {
      available: true,
      note: "mid/side centre-channel isolation via ffmpeg; always available, leaks backing",
    },
    recommended: demucsPath ? "demucs" : separatorPath ? "roformer" : "centre",
  };
}

// --------------------------------------------------------- command builders

export interface StemCommand {
  bin: string;
  args: string[];
  /** Expected output files by stem kind (verified after the run). */
  expectedOutputs: Partial<Record<StemKind, string>>;
  backend: StemBackend;
}

const SAFE_MODEL = /^[A-Za-z0-9._-]+$/;

export interface DemucsOptions {
  /** Model name, default htdemucs (vocals/drums/bass/other). */
  model?: string;
  /** Only split vocals vs the rest (faster). */
  twoStems?: boolean;
  device?: "cpu" | "cuda" | "mps";
  /** Segment seconds (lower = less RAM). */
  segmentSec?: number;
  bin?: string;
}

/** `demucs -n <model> -o <outDir> [--two-stems=vocals] <input>` (argv only). */
export function buildDemucsCommand(
  input: string, outDir: string, opts: DemucsOptions = {},
): StemCommand {
  const model = opts.model ?? "htdemucs";
  if (!SAFE_MODEL.test(model)) {
    throw new EngineError("invalid_model", `invalid demucs model name "${model}"`);
  }
  const track = basename(input, extname(input));
  const stemDir = join(outDir, model, track);
  const kinds: StemKind[] = opts.twoStems
    ? ["vocals", "instrumental"] // demucs names the rest "no_vocals"
    : model.includes("6s")
      ? ["vocals", "drums", "bass", "other", "guitar", "piano"]
      : ["vocals", "drums", "bass", "other"];
  const expectedOutputs: Partial<Record<StemKind, string>> = {};
  for (const kind of kinds) {
    expectedOutputs[kind] = join(stemDir, `${kind === "instrumental" ? "no_vocals" : kind}.wav`);
  }
  const args = ["-n", model, "-o", outDir];
  if (opts.twoStems) args.push("--two-stems=vocals");
  if (opts.device) args.push("-d", opts.device);
  if (opts.segmentSec) args.push("--segment", String(Math.round(clamp(opts.segmentSec, 1, 60))));
  args.push(input);
  return { bin: opts.bin ?? "demucs", args, expectedOutputs, backend: "demucs" };
}

export interface RoformerOptions {
  /**
   * BS-RoFormer checkpoint filename known to audio-separator, e.g.
   * "model_bs_roformer_ep_317_sdr_12.9755.ckpt". Downloaded on first use
   * by audio-separator into its model dir.
   */
  modelFilename?: string;
  bin?: string;
}

/**
 * `audio-separator <input> --model_filename <ckpt> --output_dir <dir>`.
 * Output filenames embed the model name, so expected outputs are matched
 * by stem suffix after the run rather than predicted exactly.
 */
export function buildRoformerCommand(
  input: string, outDir: string, opts: RoformerOptions = {},
): StemCommand {
  const model = opts.modelFilename ?? "model_bs_roformer_ep_317_sdr_12.9755.ckpt";
  if (!SAFE_MODEL.test(model)) {
    throw new EngineError("invalid_model", `invalid RoFormer model filename "${model}"`);
  }
  return {
    bin: opts.bin ?? "audio-separator",
    args: [input, "--model_filename", model, "--output_dir", outDir,
      "--output_format", "WAV"],
    expectedOutputs: {}, // resolved by suffix scan in separateStems
    backend: "roformer",
  };
}

// ------------------------------------------------- centre-channel fallback

/**
 * Mid/side filters. Vocals ≈ mid (L+R)/2 band-limited to the voice range;
 * instrumental ≈ side (L−R) re-widened to stereo (classic OOPS karaoke).
 */
export function centreChannelFilters(
  opts: { vocalHighpassHz?: number; vocalLowpassHz?: number } = {},
): { vocals: string; instrumental: string } {
  const hp = Math.round(clamp(opts.vocalHighpassHz ?? 90, 20, 500));
  const lp = Math.round(clamp(opts.vocalLowpassHz ?? 9000, 2000, 18000));
  return {
    vocals: `pan=mono|c0=0.5*c0+0.5*c1,highpass=f=${hp}:t=q:w=0.7,lowpass=f=${lp}:t=q:w=0.7`,
    instrumental: "pan=stereo|c0=c0-c1|c1=c1-c0",
  };
}

/** filter_complex graph splitting one stereo input into both stems. */
export function buildCentreStemGraph(
  opts: { vocalHighpassHz?: number; vocalLowpassHz?: number } = {},
): string {
  const f = centreChannelFilters(opts);
  return `[0:a]asplit=2[mid][side];[mid]${f.vocals}[vocals];[side]${f.instrumental}[instrumental]`;
}

/** Pure JS mid/side split of a stereo buffer into two mono buffers. */
export function midSideStereo(buffer: StemBuffer): { mid: StemBuffer; side: StemBuffer } {
  if (buffer.channels !== 2) {
    throw new EngineError("stems_need_stereo",
      `mid/side needs a stereo buffer, got ${buffer.channels} channel(s)`);
  }
  const frames = Math.floor(buffer.samples.length / 2);
  const mid = new Float32Array(frames), side = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const l = buffer.samples[i * 2], r = buffer.samples[i * 2 + 1];
    mid[i] = (l + r) / 2;
    side[i] = (l - r) / 2;
  }
  return {
    mid: { sampleRate: buffer.sampleRate, channels: 1, samples: mid },
    side: { sampleRate: buffer.sampleRate, channels: 1, samples: side },
  };
}

/**
 * Pure JS centre-vocal isolation. Mono input degrades honestly: vocals =
 * the input, instrumental = silence, with a warning (there is no stereo
 * information to separate with).
 */
export function centreVocalIsolation(buffer: StemBuffer): {
  vocals: StemBuffer; instrumental: StemBuffer; warnings: string[];
} {
  if (buffer.channels === 1) {
    return {
      vocals: { ...buffer, samples: new Float32Array(buffer.samples) },
      instrumental: { ...buffer, samples: new Float32Array(buffer.samples.length) },
      warnings: ["mono input: centre isolation impossible, vocals = input, instrumental = silence"],
    };
  }
  const { mid, side } = midSideStereo(buffer);
  const frames = mid.samples.length;
  const instrumental = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    instrumental[i * 2] = side.samples[i] * 2;     // L−R
    instrumental[i * 2 + 1] = -side.samples[i] * 2; // R−L
  }
  return {
    vocals: mid,
    instrumental: { sampleRate: buffer.sampleRate, channels: 2, samples: instrumental },
    warnings: ["centre-channel isolation leaks centred backing into vocals and drops centred bass/kick from instrumental"],
  };
}

// -------------------------------------------------------------- separation

export interface SeparateStemsOptions {
  /** "auto" picks the best installed backend. Default "auto". */
  backend?: StemBackend | "auto";
  /** Throw instead of falling back to centre when a model is missing. */
  strict?: boolean;
  demucs?: DemucsOptions;
  roformer?: RoformerOptions;
  tools?: StemToolStatus;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SeparateStemsResult {
  backend: StemBackend;
  stems: Partial<Record<StemKind, string>>;
  warnings: string[];
}

async function existingOutputs(
  expected: Partial<Record<StemKind, string>>,
): Promise<Partial<Record<StemKind, string>>> {
  const found: Partial<Record<StemKind, string>> = {};
  for (const [kind, path] of Object.entries(expected)) {
    try { await access(path as string, constants.R_OK); found[kind as StemKind] = path; }
    catch { /* missing stem reported by caller */ }
  }
  return found;
}

/**
 * Separate `input` into stems under `outDir`. Model backends run their
 * CLI via argv (never a shell) and outputs are verified on disk; the
 * centre fallback writes vocals.wav + instrumental.wav with ffmpeg.
 */
export async function separateStems(
  input: string, outDir: string, opts: SeparateStemsOptions = {},
): Promise<SeparateStemsResult> {
  const src = await assertReadableFile(input);
  const dir = localPath(outDir);
  await mkdir(dir, { recursive: true });
  const tools = opts.tools ?? detectStemTools();
  const warnings: string[] = [];
  let backend: StemBackend = !opts.backend || opts.backend === "auto"
    ? tools.recommended : opts.backend;

  if (backend !== "centre" && !tools[backend].available) {
    const hint = tools[backend].installHint;
    if (opts.strict) {
      throw new EngineError("stem_backend_missing",
        `${backend} is not installed. Install: ${hint}. Or use backend "centre" for mid/side isolation.`);
    }
    warnings.push(`${backend} not installed (${hint}); falling back to centre-channel isolation`);
    backend = "centre";
  }

  if (backend === "centre") {
    const vocals = join(dir, "vocals.wav");
    const instrumental = join(dir, "instrumental.wav");
    await ensureParentDir(vocals);
    await run(FFMPEG, [
      "-y", "-v", "error", "-i", src,
      "-filter_complex", buildCentreStemGraph(),
      "-map", "[vocals]", "-c:a", "pcm_s16le", vocals,
      "-map", "[instrumental]", "-c:a", "pcm_s16le", instrumental,
    ], { signal: opts.signal, timeoutMs: opts.timeoutMs });
    warnings.push("centre-channel isolation: vocals leak centred backing; instrumental loses centred bass/kick");
    return { backend, stems: { vocals, instrumental }, warnings };
  }

  const cmd = backend === "demucs"
    ? buildDemucsCommand(src, dir, { ...opts.demucs, bin: tools.demucs.path ?? opts.demucs?.bin })
    : buildRoformerCommand(src, dir, { ...opts.roformer, bin: tools.roformer.path ?? opts.roformer?.bin });
  await run(cmd.bin, cmd.args, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 30 * 60_000 });

  if (backend === "roformer") {
    // audio-separator names files "<track>_(Vocals)_<model>.wav" etc.
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(dir).catch(() => [] as string[]);
    const stems: Partial<Record<StemKind, string>> = {};
    for (const file of files) {
      if (/\(vocals\)/i.test(file)) stems.vocals = join(dir, file);
      else if (/\(instrumental\)/i.test(file)) stems.instrumental = join(dir, file);
    }
    if (!stems.vocals && !stems.instrumental) {
      throw new EngineError("stem_outputs_missing",
        `audio-separator finished but no (Vocals)/(Instrumental) files appeared in ${dir}`);
    }
    return { backend, stems, warnings };
  }

  const stems = await existingOutputs(cmd.expectedOutputs);
  const missing = Object.keys(cmd.expectedOutputs).filter((k) => !(k in stems));
  if (missing.length) {
    throw new EngineError("stem_outputs_missing",
      `demucs finished but stem file(s) missing: ${missing.join(", ")}`);
  }
  return { backend, stems, warnings };
}

// ------------------------------------------------------------ mix / ducking

export interface StemTrack {
  id: string;
  buffer: StemBuffer;
  gainDb?: number;
  muted?: boolean;
  solo?: boolean;
  /** -1 left .. 1 right (stereo output only). */
  pan?: number;
}

/**
 * Mix stem buffers (pure JS). Solo wins over mute like a DAW: if any
 * track is soloed only soloed tracks sound. Mono tracks are centred in
 * a stereo mix; output length = longest track; no normalisation (add a
 * limiter downstream) but samples are not clipped either.
 */
export function mixStemBuffers(
  tracks: StemTrack[], opts: { channels?: 1 | 2 } = {},
): StemBuffer {
  if (!tracks.length) throw new EngineError("no_stems", "mixStemBuffers needs at least one track");
  const sampleRate = tracks[0].buffer.sampleRate;
  for (const t of tracks) {
    if (t.buffer.sampleRate !== sampleRate) {
      throw new EngineError("stem_rate_mismatch",
        `stem "${t.id}" is ${t.buffer.sampleRate}Hz, expected ${sampleRate}Hz`);
    }
  }
  const channels = opts.channels ?? (tracks.some((t) => t.buffer.channels === 2) ? 2 : 1);
  const anySolo = tracks.some((t) => t.solo);
  const frames = Math.max(...tracks.map((t) => Math.floor(t.buffer.samples.length / t.buffer.channels)));
  const out = new Float32Array(frames * channels);
  for (const track of tracks) {
    if (anySolo ? !track.solo : track.muted) continue;
    const gain = dbToLinear(clamp(track.gainDb ?? 0, -60, 24));
    const pan = clamp(track.pan ?? 0, -1, 1);
    // Constant-power pan law.
    const panL = Math.cos(((pan + 1) * Math.PI) / 4);
    const panR = Math.sin(((pan + 1) * Math.PI) / 4);
    const srcFrames = Math.floor(track.buffer.samples.length / track.buffer.channels);
    for (let i = 0; i < srcFrames; i++) {
      if (channels === 1) {
        let v = 0;
        for (let c = 0; c < track.buffer.channels; c++) v += track.buffer.samples[i * track.buffer.channels + c];
        out[i] += (v / track.buffer.channels) * gain;
      } else if (track.buffer.channels === 1) {
        const v = track.buffer.samples[i] * gain;
        out[i * 2] += v * panL * Math.SQRT2;
        out[i * 2 + 1] += v * panR * Math.SQRT2;
      } else {
        out[i * 2] += track.buffer.samples[i * 2] * gain * (pan <= 0 ? 1 : 1 - pan);
        out[i * 2 + 1] += track.buffer.samples[i * 2 + 1] * gain * (pan >= 0 ? 1 : 1 + pan);
      }
    }
  }
  return { sampleRate, channels, samples: out };
}

export interface DuckStemOptions {
  /** How far the music drops under vocals, dB (negative), default -9. */
  duckDb?: number;
  /** Vocal RMS above this dBFS counts as singing/speaking, default -35. */
  thresholdDb?: number;
  attackMs?: number;  // default 60
  releaseMs?: number; // default 300
  hopMs?: number;     // default 10
}

/**
 * Duck a music/instrumental stem under a vocal stem (pure JS): vocal RMS
 * per hop drives a smoothed gain envelope on the music. Returns a new
 * buffer; the vocal stem itself is mixed separately at full level.
 */
export function duckStemBuffer(
  music: StemBuffer, vocal: StemBuffer, opts: DuckStemOptions = {},
): StemBuffer {
  if (music.sampleRate !== vocal.sampleRate) {
    throw new EngineError("stem_rate_mismatch", "music and vocal stems must share a sample rate");
  }
  const duckGain = dbToLinear(clamp(opts.duckDb ?? -9, -40, 0));
  const threshold = dbToLinear(clamp(opts.thresholdDb ?? -35, -80, 0));
  const hopMs = clamp(opts.hopMs ?? 10, 1, 100);
  const hop = Math.max(1, Math.round((music.sampleRate * hopMs) / 1000));
  const musicFrames = Math.floor(music.samples.length / music.channels);
  const vocalFrames = Math.floor(vocal.samples.length / vocal.channels);
  const hops = Math.max(1, Math.ceil(musicFrames / hop));
  const gains = new Float32Array(hops);
  let g = 1;
  for (let h = 0; h < hops; h++) {
    let sum = 0, count = 0;
    const from = h * hop, to = Math.min(vocalFrames, from + hop);
    for (let i = from; i < to; i++) {
      for (let c = 0; c < vocal.channels; c++) {
        const v = vocal.samples[i * vocal.channels + c];
        sum += v * v; count++;
      }
    }
    const rms = count ? Math.sqrt(sum / count) : 0;
    const target = rms > threshold ? duckGain : 1;
    const tau = target < g ? (opts.attackMs ?? 60) : (opts.releaseMs ?? 300);
    const alpha = 1 - Math.exp(-hopMs / Math.max(1, tau / 3));
    g += alpha * (target - g);
    gains[h] = g;
  }
  const samples = new Float32Array(music.samples);
  for (let i = 0; i < musicFrames; i++) {
    const pos = i / hop;
    const h = Math.min(hops - 1, Math.floor(pos));
    const next = Math.min(hops - 1, h + 1);
    const gain = gains[h] + (gains[next] - gains[h]) * (pos - h);
    for (let c = 0; c < music.channels; c++) samples[i * music.channels + c] *= gain;
  }
  return { sampleRate: music.sampleRate, channels: music.channels, samples };
}

export interface StemGraphInput {
  /** Input label without brackets, e.g. "1:a" or "vocals". */
  label: string;
  kind: StemKind | string;
  gainDb?: number;
  muted?: boolean;
  solo?: boolean;
}

/**
 * filter_complex graph for the renderer: per-stem gain, optional
 * sidechain ducking of the instrumental/music stem under vocals, amix
 * (normalize=0 so levels stay as authored) and a final limiter.
 * Output label is [aout]. Returns "" when every stem is muted.
 */
export function buildStemMixGraph(
  inputs: StemGraphInput[],
  opts: {
    duck?: { duckDb?: number; thresholdDb?: number; attackMs?: number; releaseMs?: number } | false;
    limiterCeilingDb?: number | false;
  } = {},
): string {
  const anySolo = inputs.some((i) => i.solo);
  const active = inputs.filter((i) => (anySolo ? i.solo : !i.muted));
  if (!active.length) return "";
  const parts: string[] = [];
  const mixLabels: string[] = [];
  const vocal = active.find((i) => i.kind === "vocals");
  const duckTarget = opts.duck && vocal
    ? active.find((i) => i.kind === "instrumental" || i.kind === "other")
    : undefined;

  if (duckTarget && vocal && opts.duck) {
    const d = opts.duck;
    // sidechaincompress ratio chosen so sustained vocals ≈ duckDb.
    const ratio = clamp(1 + Math.abs(d.duckDb ?? -9) / 3, 1.5, 12);
    parts.push(`[${vocal.label}]asplit=2[vocalmix][vocalside]`);
    parts.push(
      `[${duckTarget.label}][vocalside]sidechaincompress=` +
      `threshold=${num(dbToLinear(clamp(d.thresholdDb ?? -30, -60, 0)), 4)}` +
      `:ratio=${num(ratio, 1)}:attack=${num(clamp(d.attackMs ?? 60, 0.01, 2000), 0)}` +
      `:release=${num(clamp(d.releaseMs ?? 300, 0.01, 9000), 0)}[ducked]`,
    );
  }
  active.forEach((input, i) => {
    const gain = input.gainDb ? `volume=${num(clamp(input.gainDb, -60, 24), 2)}dB` : "anull";
    if (duckTarget && input === duckTarget) {
      parts.push(`[ducked]${gain}[stem${i}]`);
    } else if (duckTarget && input === vocal) {
      parts.push(`[vocalmix]${gain}[stem${i}]`);
    } else {
      parts.push(`[${input.label}]${gain}[stem${i}]`);
    }
    mixLabels.push(`[stem${i}]`);
  });
  const limiter = opts.limiterCeilingDb === false
    ? "" : `,${limiterFilter({ ceilingDb: opts.limiterCeilingDb ?? -1 }).filter}`;
  if (mixLabels.length === 1) {
    parts.push(`${mixLabels[0]}anull${limiter}[aout]`);
  } else {
    parts.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=longest:normalize=0${limiter}[aout]`);
  }
  return parts.join(";");
}
