/** Music theory: keys, scales, diatonic chords and genre/mood progressions. */

export type Genre = "lofi" | "pop" | "cinematic" | "house" | "hiphop" | "trap" | "jazz" | "folk";
export type Mood = "warm" | "nostalgic" | "calm" | "happy" | "sad" | "dark" | "epic" | "energetic" | "dreamy" | "uplifting";
export type Mode = "major" | "minor" | "dorian" | "mixolydian" | "lydian" | "phrygian" | "locrian" | "harmonic-minor" | "melodic-minor" | "major-pentatonic" | "minor-pentatonic";

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLATS: Record<string, number> = { Db: 1, Eb: 3, Gb: 6, Ab: 8, Bb: 10 };

export const SCALES: Record<Mode, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10], // natural minor
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  "harmonic-minor": [0, 2, 3, 5, 7, 8, 11],
  "melodic-minor": [0, 2, 3, 5, 7, 9, 11],
  "major-pentatonic": [0, 2, 4, 7, 9],
  "minor-pentatonic": [0, 3, 5, 7, 10],
};

export interface KeyInfo { tonic: number; tonicName: string; mode: Mode; name: string; scale: number[] }

/** Parse "F major", "A minor", "C# dorian", "Bb", "Am" (bare letter = major). */
export function parseKey(key = "C major"): KeyInfo {
  if (typeof key !== "string") throw new Error(`Unrecognised key: ${String(key)}`);
  // Normalise spaced compound modes ("A minor pentatonic",
  // "A harmonic minor") to the hyphenated spellings, and bare
  // "pentatonic" to major-pentatonic, before matching.
  const normalised = key.trim().replace(/\s+/g, " ")
    .replace(/\b(major|minor) pentatonic\b/i, "$1-pentatonic")
    .replace(/\b(harmonic|melodic) minor\b/i, "$1-minor")
    .replace(/(?<![-\w])pentatonic\b/i, "major-pentatonic");
  const m = normalised.match(/^([A-G](?:#|b)?)(m|min|minor|maj|major|dorian|mixolydian|lydian|phrygian|locrian)?(?:\s+(major|minor|dorian|mixolydian|lydian|phrygian|locrian|harmonic-minor|melodic-minor|major-pentatonic|minor-pentatonic))?$/i);
  if (!m) throw new Error(`Unrecognised key: ${key}`);
  const raw = m[1][0].toUpperCase() + (m[1][1] ?? "");
  const tonic = FLATS[raw] ?? NOTE_NAMES.indexOf(raw as typeof NOTE_NAMES[number]);
  if (tonic < 0) throw new Error(`Unrecognised key: ${key}`);
  let mode: Mode = "major";
  const word = (m[3] ?? m[2] ?? "").toLowerCase();
  if (word === "m" || word === "min" || word === "minor") mode = "minor";
  else if (word === "maj") mode = "major";
  else if (word) mode = word as Mode;
  const tonicName = NOTE_NAMES[tonic];
  return { tonic, tonicName, mode, name: `${tonicName} ${mode}`, scale: SCALES[mode].map((s) => (tonic + s) % 12) };
}

export function pitchName(pitch: number): string {
  return `${NOTE_NAMES[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`;
}
export function midiToFreq(pitch: number): number { return 440 * Math.pow(2, (pitch - 69) / 12); }
export function isInKey(pitch: number, key: string | KeyInfo): boolean {
  const k = typeof key === "string" ? parseKey(key) : key;
  return k.scale.includes(((pitch % 12) + 12) % 12);
}

/** Pitch for a (possibly out-of-range / negative) scale degree above a root pitch. */
export function scaleDegreePitch(rootPitch: number, degree: number, mode: Mode): number {
  if (!Number.isFinite(rootPitch)) throw new Error(`rootPitch must be finite, got ${rootPitch}`);
  if (!Number.isInteger(degree)) throw new Error(`scale degree must be an integer, got ${degree}`);
  // Own-property: SCALES["toString"] is an inherited function, not a scale.
  if (!Object.hasOwn(SCALES, mode)) throw new Error(`unknown mode "${String(mode)}"`);
  const steps = SCALES[mode];
  const oct = Math.floor(degree / steps.length);
  return rootPitch + oct * 12 + steps[degree - oct * steps.length];
}

export interface ChordSpec { degree: number; /** scale-degree offsets from root, e.g. [0,2,4,6] = seventh */ tones: number[]; roman: string }

/** Diatonic chord on a scale degree. Seventh chords stay inside the key. */
export function diatonicChord(key: KeyInfo, degree: number, seventh = true): ChordSpec {
  if (!Number.isInteger(degree)) throw new Error(`chord degree must be an integer, got ${degree}`);
  const romans = ["minor","dorian","phrygian","locrian","harmonic-minor","melodic-minor","minor-pentatonic"].includes(key.mode)
    ? ["i", "ii°", "III", "iv", "v", "VI", "VII"] : ["I", "ii", "iii", "IV", "V", "vi", "vii°"];
  // Roman numerals follow the 7-note degree system; pentatonic keys wrap
  // the degree into their 5-note scale in chordPitches.
  return { degree, tones: seventh ? [0, 2, 4, 6] : [0, 2, 4], roman: romans[((degree % 7) + 7) % 7] };
}

/** Scale index for a progression degree in this key (wraps pentatonic 5). */
export function scaleIndex(key: KeyInfo, degree: number): number {
  const n = key.scale.length;
  return ((Math.round(degree) % n) + n) % n;
}

/** Chord pitches voiced around `centre`, root position, ascending. */
export function chordPitches(key: KeyInfo, chord: ChordSpec, centre = 57): number[] {
  if (!Number.isInteger(chord.degree)) throw new Error(`chord degree must be an integer, got ${chord.degree}`);
  // A NaN centre (or an empty/invalid scale) makes the root search below
  // loop forever: NaN never equals the target pitch class.
  if (!Number.isFinite(centre)) throw new Error(`centre must be finite, got ${centre}`);
  if (!Array.isArray(key.scale) || key.scale.length === 0
    || key.scale.some((pc) => !Number.isInteger(pc) || pc < 0 || pc > 11)
    || !Object.hasOwn(SCALES, key.mode)) {
    throw new Error("key must carry a valid scale (pitch classes 0-11) and mode; use parseKey");
  }
  // Use the key's own scale (5 notes for pentatonic modes): progression
  // degrees 5/6 wrap into the scale instead of indexing past it (which
  // hung the root search) or forcing major (which left the key).
  const idx = scaleIndex(key, chord.degree);
  const rootPc = key.scale[idx];
  let root = centre - 9;
  while (((root % 12) + 12) % 12 !== rootPc) root++;
  // Degree offsets are relative to the tonic scale, so walk from the tonic.
  const tonicPitch = root - SCALES[key.mode][idx];
  return chord.tones.map((t) => scaleDegreePitch(tonicPitch, idx + t, key.mode));
}

export interface Progression { name: string; degrees: number[]; seventh: boolean }

/**
 * Progressions as scale degrees (0 = tonic). Mood picks a variant; the first
 * entry per genre is the default. All chords are diatonic to the key.
 */
export const PROGRESSIONS: Record<Genre, Partial<Record<Mood | "default", Progression>>> = {
  lofi: {
    default: { name: "dusty-descent", degrees: [0, 2, 1, 5], seventh: true }, // I iii ii vi (Fmaj7 Am7 Gm7 Dm7 in F)
    nostalgic: { name: "dusty-descent", degrees: [0, 2, 1, 5], seventh: true },
    warm: { name: "sunset", degrees: [3, 0, 5, 1], seventh: true },
    calm: { name: "slow-loop", degrees: [5, 3, 0, 4], seventh: true },
    dreamy: { name: "float", degrees: [0, 5, 3, 4], seventh: true },
    sad: { name: "rainy-window", degrees: [5, 1, 3, 0], seventh: true },
  },
  pop: {
    default: { name: "four-chord", degrees: [0, 4, 5, 3], seventh: false }, // I V vi IV
    happy: { name: "four-chord", degrees: [0, 4, 5, 3], seventh: false },
    uplifting: { name: "lift", degrees: [3, 0, 4, 5], seventh: false },
    sad: { name: "sensitive", degrees: [5, 3, 0, 4], seventh: false }, // vi IV I V
    energetic: { name: "drive", degrees: [0, 3, 5, 4], seventh: false },
  },
  cinematic: {
    default: { name: "minor-arc", degrees: [0, 5, 2, 6], seventh: true }, // i VI III VII in minor
    epic: { name: "minor-arc", degrees: [0, 5, 2, 6], seventh: true },
    dark: { name: "abyss", degrees: [0, 1, 5, 4], seventh: true },
    sad: { name: "elegy", degrees: [0, 3, 5, 4], seventh: true },
    dreamy: { name: "horizon", degrees: [0, 2, 5, 3], seventh: true },
    calm: { name: "still-water", degrees: [0, 6, 5, 3], seventh: true },
  },
  house: {
    default: { name: "deep-loop", degrees: [0, 0, 5, 3], seventh: true },
    energetic: { name: "warehouse", degrees: [0, 6, 5, 6], seventh: false },
    uplifting: { name: "sunrise", degrees: [5, 3, 0, 4], seventh: true },
    dark: { name: "basement", degrees: [0, 0, 1, 6], seventh: false },
    happy: { name: "disco-house", degrees: [0, 3, 5, 4], seventh: true },
  },
  hiphop: { // degrees read in a minor key
    default: { name: "boom-bap-loop", degrees: [0, 6, 5, 6], seventh: true }, // i VII VI VII
    dark: { name: "menace", degrees: [0, 0, 1, 0], seventh: false },
    nostalgic: { name: "soul-sample", degrees: [0, 3, 6, 2], seventh: true },
    energetic: { name: "bounce", degrees: [0, 6, 0, 3], seventh: false },
  },
  trap: {
    default: { name: "brooding", degrees: [0, 5, 0, 5], seventh: false }, // i VI
    dark: { name: "phrygian-bells", degrees: [0, 1, 0, 6], seventh: false },
    epic: { name: "orchestral-trap", degrees: [0, 5, 3, 4], seventh: false },
    sad: { name: "melodic-trap", degrees: [0, 5, 2, 6], seventh: true },
  },
  jazz: {
    default: { name: "ii-v-i", degrees: [1, 4, 0, 0], seventh: true },
    warm: { name: "turnaround", degrees: [0, 5, 1, 4], seventh: true },
    calm: { name: "modal-vamp", degrees: [0, 0, 3, 3], seventh: true },
    dreamy: { name: "lydian-float", degrees: [3, 0, 5, 1], seventh: true },
  },
  folk: {
    default: { name: "three-chord", degrees: [0, 3, 4, 0], seventh: false }, // I IV V I
    happy: { name: "front-porch", degrees: [0, 4, 3, 0], seventh: false },
    nostalgic: { name: "singer-songwriter", degrees: [0, 5, 3, 4], seventh: false },
    calm: { name: "modal-drone", degrees: [0, 6, 3, 0], seventh: false },
  },
};

export function progressionFor(genre: Genre, mood?: Mood): Progression {
  if (!Object.hasOwn(PROGRESSIONS, genre)) {
    throw new Error(`unknown genre "${String(genre)}" (expected ${Object.keys(PROGRESSIONS).join("|")})`);
  }
  const table = PROGRESSIONS[genre];
  return (mood && table[mood]) || table.default!;
}

export interface GenreDefaults { bpm: number; bpmRange: [number, number]; key: string; swing: number; instruments: Record<string, string> }
export const GENRE_DEFAULTS: Record<Genre, GenreDefaults> = {
  lofi: { bpm: 82, bpmRange: [70, 92], key: "F major", swing: 0.14, instruments: { chords: "rhodes", melody: "sine-lead", bass: "upright-bass", drums: "boom-bap-drums" } },
  pop: { bpm: 112, bpmRange: [96, 128], key: "C major", swing: 0, instruments: { chords: "piano", melody: "saw-lead", bass: "synth-bass", drums: "pop-drums" } },
  cinematic: { bpm: 72, bpmRange: [56, 92], key: "D minor", swing: 0, instruments: { chords: "strings", melody: "sine-lead", bass: "cello-bass", drums: "taiko-drums" } },
  house: { bpm: 124, bpmRange: [118, 130], key: "A minor", swing: 0.02, instruments: { chords: "house-stab", melody: "saw-lead", bass: "synth-bass", drums: "house-drums" } },
  hiphop: { bpm: 92, bpmRange: [82, 102], key: "C minor", swing: 0.12, instruments: { chords: "rhodes", melody: "sine-lead", bass: "upright-bass", drums: "boom-bap-drums" } },
  trap: { bpm: 140, bpmRange: [128, 155], key: "D minor", swing: 0, instruments: { chords: "piano", melody: "sine-lead", bass: "synth-bass", drums: "trap-drums" } },
  jazz: { bpm: 132, bpmRange: [90, 200], key: "F major", swing: 0.2, instruments: { chords: "piano", melody: "sine-lead", bass: "upright-bass", drums: "jazz-drums" } },
  folk: { bpm: 104, bpmRange: [84, 128], key: "G major", swing: 0, instruments: { chords: "piano", melody: "sine-lead", bass: "upright-bass", drums: "pop-drums" } },
};

/** Mode character: brightness -3 (locrian) .. +3 (lydian), characteristic degree. */
export const MODE_INFO: Record<Mode, { brightness: number; character: string; characteristic: string; vamp: string }> = {
  lydian: { brightness: 3, character: "brightest, dreamy, floating, wonder", characteristic: "#4", vamp: "I-II" },
  major: { brightness: 2, character: "bright, stable, resolved", characteristic: "none", vamp: "I-V-vi-IV" },
  mixolydian: { brightness: 1, character: "relaxed major, bluesy, swaggering", characteristic: "b7", vamp: "I-bVII-IV-I" },
  dorian: { brightness: 0, character: "minor but hopeful, soulful, funky", characteristic: "natural 6", vamp: "i-IV" },
  minor: { brightness: -1, character: "sad, serious, epic, melancholic", characteristic: "b6", vamp: "i-VI-III-VII" },
  phrygian: { brightness: -2, character: "dark, tense, ominous, ancient", characteristic: "b2", vamp: "i-bII" },
  locrian: { brightness: -3, character: "unstable, anxious, hollow", characteristic: "b5/b2", vamp: "rare as tonic; use as iiø7" },
  "harmonic-minor": { brightness: -1, character: "dramatic, classical, fateful (leading tone)", characteristic: "natural 7 over b6", vamp: "i-V" },
  "melodic-minor": { brightness: 0, character: "smooth minor, sophisticated, lyrical", characteristic: "natural 6+7", vamp: "i(maj7)" },
  "major-pentatonic": { brightness: 2, character: "open, happy, folk, safe", characteristic: "no 4/7", vamp: "I-V-vi" },
  "minor-pentatonic": { brightness: -1, character: "direct, soulful, blues/rock/hip-hop", characteristic: "b3/b7", vamp: "i-VII" },
};

/** Extra scales that are not 7-note modes (melody colour, not chord roots). */
export const SCALE_LIBRARY: Record<string, { steps: number[]; character: string }> = {
  blues: { steps: [0, 3, 5, 6, 7, 10], character: "gritty, vocal; resolve b5 to 5 or 4" },
  "phrygian-dominant": { steps: [0, 1, 4, 5, 7, 8, 10], character: "flamenco / menacing major" },
  "whole-tone": { steps: [0, 2, 4, 6, 8, 10], character: "dreamlike, rootless; transitions only" },
  "half-whole-diminished": { steps: [0, 1, 3, 4, 6, 7, 9, 10], character: "dense dominant tension over dom7" },
};

/** Harmonic function of a scale degree: tonic / predominant / dominant / modal. */
export function chordFunction(degree: number): "T" | "PD" | "D" | "modal" {
  const d = ((degree % 7) + 7) % 7;
  return d === 0 || d === 5 || d === 2 ? "T" : d === 3 || d === 1 ? "PD" : "D";
}

/** Tension 0..1 of a chord in context (function + quality colour). */
export function chordTension(degree: number, seventh = true): number {
  const base = { T: 0.15, PD: 0.45, D: 0.85, modal: 0.35 }[chordFunction(degree)];
  return Math.min(1, base + (seventh ? 0.05 : 0));
}

/** Closure 0..1 of ending a progression on `last` after `prev` (loop = low). */
export function cadenceClosure(prev: number, last: number): number {
  const p = ((prev % 7) + 7) % 7, l = ((last % 7) + 7) % 7;
  if (p === 4 && l === 0) return 1;        // perfect authentic V-I
  if (p === 4 && l === 5) return 0.4;      // deceptive V-vi
  if (p === 3 && l === 0) return 0.65;     // plagal IV-I
  if (l === 4) return 0.25;                // half cadence
  if (l === 0) return 0.7;
  return 0.45;                             // open loop
}

/** Deterministic PRNG (mulberry32) seeded from a number or string. */
export function seededRng(seed: number | string = 1): () => number {
  let h = 2166136261 >>> 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function pick<T>(rng: () => number, arr: readonly T[]): T { return arr[Math.floor(rng() * arr.length)]; }
