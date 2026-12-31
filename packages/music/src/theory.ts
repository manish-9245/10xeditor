/** Music theory: keys, scales, diatonic chords and genre/mood progressions. */

export type Genre = "lofi" | "pop" | "cinematic" | "house";
export type Mood = "warm" | "nostalgic" | "calm" | "happy" | "sad" | "dark" | "epic" | "energetic" | "dreamy" | "uplifting";
export type Mode = "major" | "minor" | "dorian" | "mixolydian" | "major-pentatonic" | "minor-pentatonic";

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLATS: Record<string, number> = { Db: 1, Eb: 3, Gb: 6, Ab: 8, Bb: 10 };

export const SCALES: Record<Mode, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10], // natural minor
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  "major-pentatonic": [0, 2, 4, 7, 9],
  "minor-pentatonic": [0, 3, 5, 7, 10],
};

export interface KeyInfo { tonic: number; tonicName: string; mode: Mode; name: string; scale: number[] }

/** Parse "F major", "A minor", "C# dorian", "Bb", "Am" (bare letter = major). */
export function parseKey(key = "C major"): KeyInfo {
  const m = key.trim().match(/^([A-G](?:#|b)?)(m|min|minor|maj|major|dorian|mixolydian)?(?:\s+(major|minor|dorian|mixolydian|major-pentatonic|minor-pentatonic))?$/i);
  if (!m) throw new Error(`Unrecognised key: ${key}`);
  const raw = m[1][0].toUpperCase() + (m[1][1] ?? "");
  const tonic = FLATS[raw] ?? NOTE_NAMES.indexOf(raw as typeof NOTE_NAMES[number]);
  if (tonic < 0) throw new Error(`Unrecognised key: ${key}`);
  let mode: Mode = "major";
  const word = (m[3] ?? m[2] ?? "").toLowerCase();
  if (word === "m" || word === "min" || word === "minor") mode = "minor";
  else if (word === "dorian" || word === "mixolydian" || word.includes("pentatonic")) mode = word as Mode;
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
  const steps = SCALES[mode];
  const oct = Math.floor(degree / steps.length);
  return rootPitch + oct * 12 + steps[degree - oct * steps.length];
}

export interface ChordSpec { degree: number; /** scale-degree offsets from root, e.g. [0,2,4,6] = seventh */ tones: number[]; roman: string }

/** Diatonic chord on a scale degree. Seventh chords stay inside the key. */
export function diatonicChord(key: KeyInfo, degree: number, seventh = true): ChordSpec {
  const romans = key.mode === "minor" || key.mode === "dorian"
    ? ["i", "ii°", "III", "iv", "v", "VI", "VII"] : ["I", "ii", "iii", "IV", "V", "vi", "vii°"];
  return { degree, tones: seventh ? [0, 2, 4, 6] : [0, 2, 4], roman: romans[((degree % 7) + 7) % 7] };
}

/** Chord pitches voiced around `centre`, root position, ascending. */
export function chordPitches(key: KeyInfo, chord: ChordSpec, centre = 57): number[] {
  // Root pitch: nearest pitch >= centre-9 whose pitch class is the chord root.
  const rootPc = key.scale[((chord.degree % 7) + 7) % 7];
  let root = centre - 9;
  while (((root % 12) + 12) % 12 !== rootPc) root++;
  const mode: Mode = key.mode.includes("pentatonic") ? "major" : key.mode;
  // Degree offsets are relative to the tonic scale, so walk from the tonic.
  const tonicPitch = root - SCALES[mode][((chord.degree % 7) + 7) % 7];
  return chord.tones.map((t) => scaleDegreePitch(tonicPitch, chord.degree + t, mode));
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
};

export function progressionFor(genre: Genre, mood?: Mood): Progression {
  const table = PROGRESSIONS[genre];
  return (mood && table[mood]) || table.default!;
}

export interface GenreDefaults { bpm: number; bpmRange: [number, number]; key: string; swing: number; instruments: Record<string, string> }
export const GENRE_DEFAULTS: Record<Genre, GenreDefaults> = {
  lofi: { bpm: 82, bpmRange: [70, 92], key: "F major", swing: 0.14, instruments: { chords: "rhodes", melody: "sine-lead", bass: "upright-bass", drums: "boom-bap-drums" } },
  pop: { bpm: 112, bpmRange: [96, 128], key: "C major", swing: 0, instruments: { chords: "piano", melody: "saw-lead", bass: "synth-bass", drums: "pop-drums" } },
  cinematic: { bpm: 72, bpmRange: [56, 92], key: "D minor", swing: 0, instruments: { chords: "strings", melody: "sine-lead", bass: "cello-bass", drums: "taiko-drums" } },
  house: { bpm: 124, bpmRange: [118, 130], key: "A minor", swing: 0.02, instruments: { chords: "house-stab", melody: "saw-lead", bass: "synth-bass", drums: "house-drums" } },
};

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
