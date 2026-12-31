/** Deterministic seeded generation: chords + melody + bass + drums -> MusicIR. */
import type { MidiNote, MusicIR, MusicTrack } from "../../core-ir/src/types.ts";
import {
  GENRE_DEFAULTS, SCALES, chordPitches, diatonicChord, parseKey, pick, progressionFor,
  scaleDegreePitch, scaleIndex, seededRng, type Genre, type KeyInfo, type Mood,
} from "./theory.ts";
import { voiceLeadProgression } from "./voicing.ts";
import { humaniseNotes } from "./groove.ts";
import { fractionToMidiVelocity } from "./velocity.ts";
import { applyArrangement, buildArrangement, formForGenre, type ArrangementForm } from "./arrangement.ts";
import { requireBpm, requireFinite } from "./validate.ts";

export interface GenerateOptions {
  genre?: Genre; mood?: Mood; seed?: number | string;
  bpm?: number; key?: string; bars?: number;
  /** 0..0.4 delay applied to off-beat 8ths/16ths. Defaults per genre. */
  swing?: number;
  /** Include a sparse melody (default true). */
  melody?: boolean;
  /** Voice-lead chord voicings (common tones, no parallel perfects). */
  voiceLeading?: boolean;
  /** Per-lane groove/humanisation profile for the genre. */
  groove?: boolean;
  /** Arrange into sections (intro/verse/chorus or club form) with energy curve. */
  arrangement?: ArrangementForm | true;
}

export const DRUM = { kick: 36, snare: 38, clap: 39, closedHat: 42, openHat: 46, shaker: 70 } as const;
const BEATS = 4; // 4/4 throughout

function swung(beat: number, swing: number): number {
  const frac = beat - Math.floor(beat);
  // Delay the second 8th of each beat (frac .5) and odd 16ths a little less.
  if (Math.abs(frac - 0.5) < 1e-6) return beat + swing * 0.5;
  if (Math.abs(frac - 0.25) < 1e-6 || Math.abs(frac - 0.75) < 1e-6) return beat + swing * 0.25;
  return beat;
}

function chordTrack(key: KeyInfo, genre: Genre, degrees: number[], seventh: boolean, bars: number, swing: number, voiceLeading = false): MidiNote[] {
  const notes: MidiNote[] = [];
  const led = voiceLeading
    ? voiceLeadProgression(key, Array.from({ length: bars }, (_, b) => degrees[b % degrees.length]),
        { centre: genre === "cinematic" ? 53 : 57, seventh, strictness: genre === "house" ? 0.15 : 0.75, rootless: genre === "jazz" || genre === "lofi" })
    : null;
  for (let bar = 0; bar < bars; bar++) {
    const pitches = led ? led.chords[bar].pitches : chordPitches(key, diatonicChord(key, degrees[bar % degrees.length], seventh), genre === "cinematic" ? 53 : 57);
    const at = bar * BEATS;
    if (genre === "house") { // off-beat stabs
      for (const off of [0.5, 1.5, 2.5, 3.5]) for (const p of pitches) notes.push({ pitch: p, startBeat: swung(at + off, swing), durationBeats: 0.4, velocity: fractionToMidiVelocity(0.62) });
    } else if (genre === "pop") { // quarter-note comping, top note re-struck
      for (let q = 0; q < 4; q++) for (const p of pitches) notes.push({ pitch: p, startBeat: at + q, durationBeats: 0.95, velocity: fractionToMidiVelocity(q === 0 ? 0.7 : 0.55) });
    } else { // lofi / cinematic: one sustained voicing per bar, gentle arpeggio in lofi
      pitches.forEach((p, i) => notes.push({
        pitch: p, startBeat: at + (genre === "lofi" ? i * 0.06 : 0),
        durationBeats: BEATS - (genre === "lofi" ? i * 0.06 : 0), velocity: fractionToMidiVelocity(0.58),
      }));
    }
  }
  return notes;
}

function bassTrack(key: KeyInfo, genre: Genre, degrees: number[], bars: number, swing: number, rng: () => number): MidiNote[] {
  const notes: MidiNote[] = [];
  for (let bar = 0; bar < bars; bar++) {
    const degree = degrees[bar % degrees.length];
    const idx = scaleIndex(key, degree);
    const rootPc = key.scale[idx];
    let root = 36; while (root % 12 !== rootPc) root++; // 36..47
    // Chord's top triad tone, folded into the octave above the root.
    let fifth = scaleDegreePitch(root - SCALES[key.mode][idx], idx + 4, key.mode);
    while (fifth > root + 11) fifth -= 12;
    while (fifth < root) fifth += 12;
    const at = bar * BEATS;
    const add = (pitch: number, off: number, dur: number, vel: number) =>
      notes.push({ pitch, startBeat: swung(at + off, swing), durationBeats: dur, velocity: fractionToMidiVelocity(vel) });
    if (genre === "house") { for (let q = 0; q < 4; q++) add(root + 12, q + 0.5, 0.45, 0.8); } // off-beat bass
    else if (genre === "pop") { for (let e = 0; e < 8; e++) add(e % 4 === 3 ? fifth : root, e * 0.5, 0.45, e % 2 ? 0.6 : 0.78); }
    else if (genre === "cinematic") { add(root, 0, 3.8, 0.75); if (rng() < 0.5) add(fifth - 12, 2, 1.8, 0.5); }
    else { add(root, 0, 1.4, 0.8); add(root, 1.5, 0.9, 0.62); if (rng() < 0.7) add(fifth, 2.5, 0.9, 0.6); if (rng() < 0.4) add(root + 12, 3.5, 0.45, 0.5); }
  }
  return notes;
}

function drumTrack(genre: Genre, bars: number, swing: number, rng: () => number): MidiNote[] {
  const notes: MidiNote[] = [];
  const hit = (pitch: number, beat: number, vel: number) =>
    notes.push({ pitch, startBeat: swung(beat, swing), durationBeats: 0.25, velocity: fractionToMidiVelocity(vel) });
  for (let bar = 0; bar < bars; bar++) {
    const at = bar * BEATS, last = bar === bars - 1;
    if (genre === "house") {
      for (let q = 0; q < 4; q++) { hit(DRUM.kick, at + q, 0.95); hit(DRUM.openHat, at + q + 0.5, 0.5); }
      hit(DRUM.clap, at + 1, 0.8); hit(DRUM.clap, at + 3, 0.8);
      for (let s = 0; s < 16; s += 2) hit(DRUM.closedHat, at + s * 0.25, s % 4 ? 0.3 : 0.45);
    } else if (genre === "pop") {
      hit(DRUM.kick, at, 0.95); hit(DRUM.kick, at + 2, 0.9); if (rng() < 0.6) hit(DRUM.kick, at + 3.5, 0.7);
      hit(DRUM.snare, at + 1, 0.9); hit(DRUM.snare, at + 3, 0.9);
      for (let e = 0; e < 8; e++) hit(DRUM.closedHat, at + e * 0.5, e % 2 ? 0.4 : 0.55);
    } else if (genre === "cinematic") {
      hit(DRUM.kick, at, 0.9); hit(DRUM.kick, at + 2.5, 0.65);
      if (bar % 2 === 1) hit(DRUM.snare, at + 3, 0.55);
      for (let q = 0; q < 4; q++) hit(DRUM.shaker, at + q, 0.22);
    } else if (genre === "trap") { // half-time: snare on beat 3, straight hats + rolls
      hit(DRUM.kick, at, 0.95); hit(DRUM.kick, at + 1.5, 0.75); hit(DRUM.kick, at + 2.75, 0.8);
      hit(DRUM.snare, at + 2, 0.92);
      for (let e = 0; e < 8; e++) hit(DRUM.closedHat, at + e * 0.5, e % 2 ? 0.45 : 0.72);
      if (bar % 2 === 1) for (let r = 0; r < 4; r++) hit(DRUM.closedHat, at + 3.5 + r * 0.125, 0.4 + r * 0.12); // 32nd roll into barline
    } else if (genre === "jazz") { // ride spang-a-lang, pedal hat 2&4, feathered kick
      for (const off of [0, 1, 1.667, 2, 3, 3.667]) hit(DRUM.shaker, at + off, 0.5);
      hit(DRUM.closedHat, at + 1, 0.55); hit(DRUM.closedHat, at + 3, 0.55);
      for (let q = 0; q < 4; q++) hit(DRUM.kick, at + q, 0.3);
      if (rng() < 0.6) hit(DRUM.snare, at + pick(rng, [1.667, 2.667, 3.667]), 0.4);
    } else { // lofi / hiphop boom-bap, folk fallback
      hit(DRUM.kick, at, 0.92); hit(DRUM.kick, at + 1.75, 0.7); hit(DRUM.kick, at + 2.5, 0.8);
      hit(DRUM.snare, at + 1, 0.85); hit(DRUM.snare, at + 3, 0.88);
      for (let e = 0; e < 8; e++) hit(DRUM.closedHat, at + e * 0.5, (e % 2 ? 0.34 : 0.5) + rng() * 0.08);
      if (last) hit(DRUM.openHat, at + 3.5, 0.4);
    }
  }
  return notes.sort((a, b) => a.startBeat - b.startBeat);
}

function melodyTrack(key: KeyInfo, genre: Genre, degrees: number[], bars: number, swing: number, rng: () => number): MidiNote[] {
  const notes: MidiNote[] = [];
  const mode = key.mode;
  let tonic = 60; while (tonic % 12 !== key.tonic) tonic++; // tonic at/above middle C
  if (genre === "cinematic") tonic -= 12;
  const density = genre === "house" ? 0.45 : genre === "cinematic" ? 0.5 : genre === "pop" ? 0.75 : 0.55;
  let degree = 7; // tonic, one octave up
  // Two-bar phrase generated once, then repeated with seeded variation.
  const phraseBars = Math.min(2, bars);
  const phrase: { degree: number; off: number; dur: number }[] = [];
  for (let bar = 0; bar < phraseBars; bar++) {
    const chordDegree = degrees[bar % degrees.length];
    for (let step = 0; step < 8; step++) {
      if (rng() > density) continue;
      // Land on chord tones on strong beats, walk the scale otherwise.
      if (step % 4 === 0) degree = chordDegree + pick(rng, [0, 2, 4, 7]);
      else degree += pick(rng, [-2, -1, -1, 0, 1, 1, 2]);
      degree = Math.max(0, Math.min(14, degree));
      phrase.push({ degree, off: bar * BEATS + step * 0.5, dur: genre === "cinematic" ? 1.4 : pick(rng, [0.45, 0.45, 0.9]) });
    }
  }
  for (let bar = 0; bar < bars; bar += phraseBars) {
    const vary = bar > 0;
    for (const n of phrase) {
      const at = bar * BEATS + n.off;
      if (at >= bars * BEATS) continue;
      if (vary && rng() < 0.18) continue; // drop a note
      const deg = vary && rng() < 0.25 ? Math.max(0, Math.min(14, n.degree + pick(rng, [-1, 1]))) : n.degree;
      notes.push({ pitch: scaleDegreePitch(tonic, deg, mode), startBeat: swung(at, swing), durationBeats: n.dur, velocity: fractionToMidiVelocity(0.72) });
    }
  }
  return notes;
}

/** Generate a complete, deterministic score. Same seed+options => identical MusicIR. */
export function generateMusic(opts: GenerateOptions = {}): MusicIR {
  const genre = opts.genre ?? "lofi";
  if (!Object.hasOwn(GENRE_DEFAULTS, genre)) {
    throw new Error(`unknown genre "${String(genre)}" (expected ${Object.keys(GENRE_DEFAULTS).join("|")})`);
  }
  const defaults = GENRE_DEFAULTS[genre];
  const key = parseKey(opts.key ?? defaults.key);
  if (opts.bars !== undefined && !Number.isFinite(opts.bars)) {
    throw new Error(`bars must be a finite number, got ${opts.bars}`);
  }
  if (opts.bpm !== undefined) requireBpm("bpm", opts.bpm);
  if (opts.swing !== undefined) requireFinite("swing", opts.swing);
  const bars = Math.max(1, Math.round(opts.bars ?? 8));
  if (bars > 1024) throw new Error(`bars must be at most 1024, got ${bars}`);
  const swing = Math.max(0, Math.min(0.4, opts.swing ?? defaults.swing));
  const prog = progressionFor(genre, opts.mood);
  const rng = seededRng(opts.seed ?? 1);
  const inst = defaults.instruments;
  const track = (id: string, name: string, instrument: string, notes: MidiNote[], gainDb: number, pan = 0): MusicTrack =>
    ({ id, name, kind: "midi", instrument, gainDb, pan, notes });
  const tracks: MusicTrack[] = [
    track("chords", "Chords", inst.chords, chordTrack(key, genre, prog.degrees, prog.seventh, bars, swing, opts.voiceLeading), -6),
    track("bass", "Bass", inst.bass, bassTrack(key, genre, prog.degrees, bars, swing, rng), -4),
    track("drums", "Drums", inst.drums, drumTrack(genre, bars, swing, rng), -3),
  ];
  if (opts.melody !== false) tracks.splice(1, 0, track("melody", "Melody", inst.melody, melodyTrack(key, genre, prog.degrees, bars, swing, rng), -8, 0.1));
  let music: MusicIR = { bpm: opts.bpm ?? defaults.bpm, key: key.name, timeSignature: [4, 4], tracks };
  if (opts.groove) {
    for (const t of music.tracks) {
      t.notes = humaniseNotes(t.notes, { bpm: music.bpm, genre, laneName: t.id === "drums" ? undefined : t.id, seed: `${opts.seed ?? 1}-${t.id}` });
    }
  }
  if (opts.arrangement) {
    const form = opts.arrangement === true ? formForGenre(genre) : opts.arrangement;
    music = applyArrangement(music, buildArrangement(form, bars));
  }
  return music;
}

export function musicDurationBeats(music: MusicIR): number {
  let end = 0;
  for (const t of music.tracks) for (const n of t.notes) end = Math.max(end, n.startBeat + n.durationBeats);
  return end;
}
export function musicDurationMs(music: MusicIR): number { return (musicDurationBeats(music) * 60000) / music.bpm; }
