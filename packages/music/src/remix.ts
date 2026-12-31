/** Remix helpers: transpose, tempo change, reharmonisation. All pure. */
import type { MusicIR } from "../../core-ir/src/types.ts";
import { NOTE_NAMES, chordPitches, diatonicChord, parseKey, progressionFor, seededRng, type Genre, type Mood } from "./theory.ts";

const clone = (m: MusicIR): MusicIR => JSON.parse(JSON.stringify(m)) as MusicIR;
const isDrumTrack = (t: MusicIR["tracks"][number]) => t.id === "drums" || /drum|perc/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase());

/** Shift pitched tracks by semitones (drums untouched unless asked). Updates key. */
export function transposeMusic(music: MusicIR, semitones: number, opts: { transposeDrums?: boolean } = {}): MusicIR {
  const out = clone(music);
  for (const track of out.tracks) {
    if (isDrumTrack(track) && !opts.transposeDrums) continue;
    for (const note of track.notes) note.pitch = Math.max(0, Math.min(127, note.pitch + semitones));
  }
  if (out.key) {
    const k = parseKey(out.key);
    out.key = `${NOTE_NAMES[(((k.tonic + semitones) % 12) + 12) % 12]} ${k.mode}`;
  }
  return out;
}

/** Set a new bpm (notes are in beats, so only the tempo field changes). */
export function changeTempo(music: MusicIR, bpmOrFactor: number, opts: { factor?: boolean } = {}): MusicIR {
  const out = clone(music);
  out.bpm = opts.factor ? Math.round(out.bpm * bpmOrFactor * 100) / 100 : bpmOrFactor;
  if (!(out.bpm > 0)) throw new Error("bpm must be positive");
  return out;
}

/**
 * Reharmonise: keep rhythm/voicing shape of the chords track but swap in a
 * different progression (another genre/mood, or a seeded shuffle of degrees).
 * Melody/bass/drums are left alone; bass roots follow the new chords when a
 * bass note starts on a bar line.
 */
export function reharmonise(music: MusicIR, opts: { genre?: Genre; mood?: Mood; seed?: number | string; degrees?: number[] } = {}): MusicIR {
  const out = clone(music);
  const key = parseKey(out.key ?? "C major");
  let degrees = opts.degrees;
  let seventh = true;
  if (!degrees && opts.genre) { const p = progressionFor(opts.genre, opts.mood); degrees = p.degrees; seventh = p.seventh; }
  if (!degrees) {
    const rng = seededRng(opts.seed ?? 7);
    degrees = [0, 5, 3, 4].map((d) => (rng() < 0.5 ? d : [1, 2, 5, 3][Math.floor(rng() * 4)]));
  }
  const chords = out.tracks.find((t) => t.id === "chords" || /chord|rhodes|piano|string|pad|stab/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase()));
  if (!chords) throw new Error("No chords track to reharmonise");
  // Group existing chord notes by start beat; replace each group (one per bar
  // in generated scores) with the new chord voiced near the old centroid.
  const groups = new Map<number, typeof chords.notes>();
  for (const n of chords.notes) {
    const barKey = Math.floor(n.startBeat / 4);
    if (!groups.has(barKey)) groups.set(barKey, []);
    groups.get(barKey)!.push(n);
  }
  const bassRoots = new Map<number, number>();
  const newNotes: typeof chords.notes = [];
  for (const [bar, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    const degree = degrees[bar % degrees.length];
    const centroid = group.reduce((s, n) => s + n.pitch, 0) / group.length;
    const pitches = chordPitches(key, diatonicChord(key, degree, seventh), Math.round(centroid));
    bassRoots.set(bar, key.scale[((degree % 7) + 7) % 7]);
    // Preserve each original note's timing/duration, cycling new pitches.
    const sorted = [...group].sort((a, b) => a.pitch - b.pitch || a.startBeat - b.startBeat);
    sorted.forEach((n, i) => newNotes.push({ ...n, pitch: pitches[i % pitches.length] + 12 * Math.floor(i / pitches.length) }));
  }
  chords.notes = newNotes.sort((a, b) => a.startBeat - b.startBeat);
  const bass = out.tracks.find((t) => t.id === "bass" || /bass/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase()));
  if (bass) for (const n of bass.notes) {
    if (n.startBeat % 4 !== 0) continue;
    const pc = bassRoots.get(Math.floor(n.startBeat / 4));
    if (pc === undefined) continue;
    let p = n.pitch - (n.pitch % 12) + pc;
    if (p > n.pitch + 6) p -= 12; if (p < n.pitch - 6) p += 12;
    n.pitch = p;
  }
  return out;
}
