/** Score-to-video: fit whole bars exactly to a duration, align hits to cuts. */
import type { MusicIR, MusicTrack } from "../../core-ir/src/types.ts";
import { generateMusic } from "./generate.ts";
import { GENRE_DEFAULTS, chordPitches, diatonicChord, parseKey, progressionFor, type Genre, type Mood } from "./theory.ts";
import { fractionToMidiVelocity } from "./velocity.ts";

export interface ScoreToVideoOptions {
  durationMs: number;
  /** Cut times (ms from start) the score should accent. */
  cutsMs?: number[];
  genre?: Genre; mood?: Mood; seed?: number | string; key?: string;
  /** Preferred tempo; bpm is nudged (within bpmRange) so bars fit exactly. */
  targetBpm?: number;
  bpmRange?: [number, number];
  melody?: boolean;
}
export interface HitPoint { cutMs: number; beat: number; bar: number; atMs: number; offsetMs: number; /** "endpoint": cut snaps to the final bar line; reported, but no accent note can sound after it. */ kind: "bar" | "beat" | "endpoint" }
export interface ScoreToVideoResult {
  music: MusicIR; bpm: number; bars: number; durationMs: number; hitPoints: HitPoint[];
}

/**
 * Choose a whole number of 4/4 bars and a bpm inside the genre range such that
 * bars * 4 beats lasts exactly `durationMs`, preferring bpm near the target.
 * Cuts snap to the nearest beat (bar starts preferred) and get an accent note
 * on a "hits" track voiced from the chord sounding at that bar.
 */
export function scoreToVideo(opts: ScoreToVideoOptions): ScoreToVideoResult {
  if (!(opts.durationMs > 0)) throw new Error("durationMs must be positive");
  const genre = opts.genre ?? "lofi";
  const defaults = GENRE_DEFAULTS[genre];
  const [lo, hi] = opts.bpmRange ?? defaults.bpmRange;
  const target = opts.targetBpm ?? defaults.bpm;
  let best: { bars: number; bpm: number; cost: number } | null = null;
  for (let bars = 1; bars <= 512; bars++) {
    const bpm = (bars * 4 * 60000) / opts.durationMs;
    if (bpm < lo || bpm > hi) continue;
    const cost = Math.abs(bpm - target) + (bars % 4 === 0 ? 0 : bars % 2 === 0 ? 0.5 : 2);
    if (!best || cost < best.cost) best = { bars, bpm, cost };
  }
  if (!best) throw new Error(`No whole-bar fit for ${opts.durationMs}ms within ${lo}-${hi} bpm`);
  // Keep the exact bpm: rounding it breaks the exact bar fit and can push
  // it outside a narrow custom bpmRange.
  const bpm = best.bpm;
  const music = generateMusic({ genre, mood: opts.mood, seed: opts.seed, key: opts.key, bars: best.bars, bpm, melody: opts.melody });
  const msPerBeat = 60000 / bpm;
  const key = parseKey(music.key);
  const prog = progressionFor(genre, opts.mood);
  const hitPoints: HitPoint[] = [];
  const hitNotes: MusicTrack["notes"] = [];
  const totalBeats = best.bars * 4;
  for (const cutMs of [...(opts.cutsMs ?? [])].sort((a, b) => a - b)) {
    if (!Number.isFinite(cutMs) || cutMs < 0 || cutMs > opts.durationMs) continue;
    const exactBeat = cutMs / msPerBeat;
    const nearestBeat = Math.round(exactBeat);
    const nearestBarBeat = Math.round(exactBeat / 4) * 4;
    // Prefer a bar line when it is nearly as close as the nearest beat.
    const useBar = Math.abs(nearestBarBeat - exactBeat) <= Math.abs(nearestBeat - exactBeat) + 0.5;
    const snapped = useBar ? nearestBarBeat : nearestBeat;
    const atMs = snapped * msPerBeat;
    if (snapped >= totalBeats) {
      // Endpoint bar line: report it exactly instead of clamping to the
      // previous beat (almost a full beat early). No accent note: nothing
      // can sound after the final bar line.
      hitPoints.push({ cutMs, beat: totalBeats, bar: best.bars, atMs, offsetMs: atMs - cutMs, kind: "endpoint" });
      continue;
    }
    const beat = snapped;
    hitPoints.push({ cutMs, beat, bar: Math.floor(beat / 4), atMs, offsetMs: atMs - cutMs, kind: beat % 4 === 0 ? "bar" : "beat" });
    const degree = prog.degrees[Math.floor(beat / 4) % prog.degrees.length];
    const pitches = chordPitches(key, diatonicChord(key, degree, prog.seventh), 65);
    for (const p of pitches.slice(0, 3)) hitNotes.push({ pitch: p, startBeat: beat, durationBeats: 0.9, velocity: fractionToMidiVelocity(0.85) });
  }
  if (hitNotes.length) music.tracks.push({ id: "hits", name: "Hits", kind: "midi", instrument: "piano", gainDb: -7, notes: hitNotes });
  return { music, bpm, bars: best.bars, durationMs: best.bars * 4 * msPerBeat, hitPoints };
}
