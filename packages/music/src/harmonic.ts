/** Harmonic mixing: Camelot wheel, BPM compatibility, mashup scoring,
 * time-stretch/pitch-shift planning (ffmpeg), streaming mastering targets.
 * Key detection is an estimate — surface confidence and allow override.
 */
import { NOTE_NAMES, parseKey } from "./theory.ts";
import { requireBpm, requireFinite } from "./validate.ts";

export interface CamelotCode { number: number; letter: "A" | "B"; code: string; openKey: string }

/** Camelot code for a key like "A minor" / "C major" (modes map to nearest). */
export function camelotCode(key: string): CamelotCode {
  const k = parseKey(key);
  const minorish = ["minor", "dorian", "phrygian", "locrian", "harmonic-minor", "melodic-minor", "minor-pentatonic"].includes(k.mode);
  const p = minorish ? (k.tonic + 3) % 12 : k.tonic; // relative major pitch class
  const number = ((7 * p) % 12 + 7) % 12 + 1;
  const letter = minorish ? "A" : "B";
  const openNum = ((number + 4) % 12) + 1;
  return { number, letter, code: `${number}${letter}`, openKey: `${openNum}${minorish ? "m" : "d"}` };
}

export function parseCamelot(code: string): { number: number; letter: "A" | "B" } {
  if (typeof code !== "string") throw new Error(`Bad Camelot code: ${String(code)}`);
  const m = code.trim().toUpperCase().match(/^(1[0-2]|[1-9])([AB])$/);
  if (!m) throw new Error(`Bad Camelot code: ${code}`);
  return { number: Number(m[1]), letter: m[2] as "A" | "B" };
}

const wrapDiff = (a: number, b: number) => ((b - a + 18) % 12) - 6; // -6..5

export interface KeyCompatibility { score: number; move: string; advice: string }
export function keyCompatibility(fromKey: string, toKey: string): KeyCompatibility {
  const a = camelotCode(fromKey), b = camelotCode(toKey);
  const d = wrapDiff(a.number, b.number);
  const sameLetter = a.letter === b.letter;
  if (d === 0 && sameLetter) return { score: 100, move: "same key", advice: "Safest blend, no colour change." };
  if (d === 0) return { score: 95, move: "relative major/minor", advice: "Same notes, mood shift." };
  if (Math.abs(d) === 1 && sameLetter) return { score: 90, move: d > 0 ? "+1 fifth up" : "-1 fifth down", advice: d > 0 ? "Lifts energy." : "Settles energy." };
  if (d === 2 && sameLetter) return { score: 70, move: "+2 energy boost", advice: "Whole-tone lift; short blend or drop." };
  if (Math.abs(d) === 1) return { score: 60, move: "diagonal", advice: "Bolder; keep the blend short." };
  if (d === -5 && sameLetter) return { score: 50, move: "+7 semitone lift", advice: "Climax/cut only, not a long blend." };
  return { score: Math.max(0, 40 - Math.abs(d) * 8), move: "distant keys", advice: "Use a cut, drum-only section, FX mask, or pitch-shift." };
}

/** All keys compatible with `key`, best first (for harmonic-mixing suggestions). */
export function compatibleKeys(key: string): { key: string; camelot: string; score: number; move: string }[] {
  const out = [];
  for (let pc = 0; pc < 12; pc++) for (const mode of ["major", "minor"] as const) {
    const candidate = `${NOTE_NAMES[pc]} ${mode}`;
    const c = keyCompatibility(key, candidate);
    if (c.score >= 60) out.push({ key: candidate, camelot: camelotCode(candidate).code, score: c.score, move: c.move });
  }
  return out.sort((x, y) => y.score - x.score);
}

/** Smallest semitone shift that moves `fromKey` onto `toKey`'s tonic/mode family. */
export function semitoneShiftToKey(fromKey: string, toKey: string): number {
  const a = parseKey(fromKey), b = parseKey(toKey);
  let d = ((b.tonic - a.tonic) % 12 + 12) % 12;
  if (d > 6) d -= 12;
  return d;
}

export interface BpmCompatibility {
  ratio: number; percent: number; semitonesIfVarispeed: number;
  verdict: "transparent" | "comfortable" | "key-lock-ok" | "artefacts" | "wide" | "half-double";
  advice: string;
}
export function bpmCompatibility(sourceBpm: number, targetBpm: number): BpmCompatibility {
  requireBpm("sourceBpm", sourceBpm);
  requireBpm("targetBpm", targetBpm);
  // Check half/double-time first: 70<->140 needs no stretch at all.
  const candidates = [targetBpm, targetBpm * 2, targetBpm / 2];
  const best = candidates.reduce((a, b) => Math.abs(Math.log(b / sourceBpm)) < Math.abs(Math.log(a / sourceBpm)) ? b : a);
  const ratio = best / sourceBpm, percent = (ratio - 1) * 100;
  const abs = Math.abs(percent);
  const halfDouble = best !== targetBpm && abs <= 6;
  const verdict = halfDouble ? "half-double" : abs <= 3 ? "transparent" : abs <= 6 ? "comfortable"
    : abs <= 8 ? "key-lock-ok" : abs <= 10 ? "artefacts" : abs <= 16 ? "wide" : "half-double";
  const advice = halfDouble ? "Half/double-time match; minimal stretch."
    : abs <= 6 ? "Comfortable DJ/mashup range."
    : abs <= 8 ? "Use key-lock; vocals still usually fine."
    : abs <= 10 ? "Key-lock artefacts audible on vocals/pads."
    : "Prefer half/double-time or re-arrange rather than stretch.";
  return { ratio, percent, semitonesIfVarispeed: 12 * Math.log2(ratio), verdict, advice };
}

/** Mashup pair score 0..100: vocal of A over instrumental of B. */
export function mashupScore(a: { key: string; bpm: number }, b: { key: string; bpm: number }): {
  score: number; keyScore: number; tempoPercent: number; semitoneShift: number; advice: string[];
} {
  const keyScore = keyCompatibility(a.key, b.key).score;
  const bpm = bpmCompatibility(a.bpm, b.bpm);
  const shift = keyScore >= 90 ? 0 : semitoneShiftToKey(a.key, b.key);
  const score = Math.max(0, Math.min(100,
    keyScore - 8 * Math.abs(bpm.percent) - 15 * Math.max(0, Math.abs(shift) - 2)));
  const advice: string[] = [bpm.advice];
  if (shift !== 0) advice.push(`Pitch-shift the vocal ${shift > 0 ? "+" : ""}${shift} semitones (formant-corrected); leave drums unshifted.`);
  if (Math.abs(shift) > 2) advice.push("Shift over 2 semitones changes singer identity — consider meeting in the middle.");
  advice.push("Align vocal phrase to bar 1 of an 8-bar block; one source owns sub-bass (30-120 Hz).");
  return { score: Math.round(score), keyScore, tempoPercent: bpm.percent, semitoneShift: shift, advice };
}

/**
 * ffmpeg filter plan for tempo/pitch work. Rubber Band is higher quality but
 * GPL — only use when the user's ffmpeg build has it and licence allows.
 */
export function ffmpegStretchPlan(opts: {
  fromBpm?: number; toBpm?: number; semitones?: number; sampleRate?: number; rubberband?: boolean;
}): { filter: string; notes: string[] } {
  const notes: string[] = [];
  if (opts.semitones !== undefined) requireFinite("semitones", opts.semitones);
  if (opts.fromBpm !== undefined) requireBpm("fromBpm", opts.fromBpm);
  if (opts.toBpm !== undefined) requireBpm("toBpm", opts.toBpm);
  if (opts.sampleRate !== undefined
    && (!Number.isFinite(opts.sampleRate) || opts.sampleRate <= 0)) {
    throw new Error(`sampleRate must be a positive finite number, got ${opts.sampleRate}`);
  }
  if (opts.semitones) {
    if (Math.abs(opts.semitones) > 48) {
      throw new Error(`semitones must be within ±48, got ${opts.semitones}`);
    }
    const f = Math.pow(2, opts.semitones / 12);
    if (opts.rubberband) return { filter: `rubberband=pitch=${f.toFixed(6)}:formant=preserved`, notes: ["Rubber Band is GPL-2.0+; check distribution licence."] };
    const sr = opts.sampleRate ?? 44100;
    notes.push("asetrate must use the file's real sample rate (ffprobe it).");
    return { filter: `asetrate=${Math.round(sr * f)},aresample=${sr},atempo=${(1 / f).toFixed(6)}`, notes };
  }
  const ratio = (opts.toBpm ?? 120) / (opts.fromBpm ?? 120);
  if (opts.rubberband) return { filter: `rubberband=tempo=${ratio.toFixed(6)}:channels=together`, notes: ["Rubber Band is GPL-2.0+; check distribution licence."] };
  // atempo degrades beyond 2x per stage; chain stages for extreme ratios.
  const stages: string[] = [];
  let r = ratio;
  // Bounded chain: ratio is finite/positive (bpm-validated above), and the
  // stage cap guarantees termination even if that ever changes.
  while (r > 2 && stages.length < 32) { stages.push("atempo=2.0"); r /= 2; }
  while (r < 0.5 && stages.length < 32) { stages.push("atempo=0.5"); r /= 0.5; }
  stages.push(`atempo=${r.toFixed(6)}`);
  notes.push("atempo (WSOLA): fine for drums/speech, phasier on pads; rubberband preferred for full mixes.");
  return { filter: stages.join(","), notes };
}

/** Streaming mastering targets (integrated LUFS / true-peak ceiling). */
export const MASTERING_PRESETS = {
  streaming: { lufs: -14, truePeakDb: -1, note: "Spotify/YouTube/Tidal normalisation target; one master for all." },
  loud: { lufs: -10, truePeakDb: -2, note: "Turned down by platforms; buys density, not playback level. Keep TP <= -2." },
  dynamic: { lufs: -16, truePeakDb: -1, note: "Apple Music / acoustic / podcast-adjacent." },
  podcast: { lufs: -16, truePeakDb: -1, note: "Speech intelligibility over loudness." },
  club: { lufs: -9, truePeakDb: -0.3, note: "No normalisation in clubs; separate export." },
} as const;

/** Sidechain settings by intent, tempo-synced release. */
export function sidechainSettings(bpm: number, intent: "transparent" | "pump"): {
  attackMs: number; ratio: number; releaseMs: number; gainReductionDb: [number, number];
} {
  requireBpm("bpm", bpm);
  if (intent !== "transparent" && intent !== "pump") {
    throw new Error(`intent must be transparent|pump, got ${String(intent)}`);
  }
  const beatMs = 60000 / bpm;
  return intent === "transparent"
    ? { attackMs: 1, ratio: 3, releaseMs: Math.round(beatMs * 0.3), gainReductionDb: [2, 4] }
    : { attackMs: 1, ratio: 8, releaseMs: Math.round(beatMs * 0.8), gainReductionDb: [6, 12] };
}
