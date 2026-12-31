/** Remix helpers: transpose, tempo change, reharmonisation. All pure. */
import type { MusicIR } from "../../core-ir/src/types.ts";
import { NOTE_NAMES, chordPitches, diatonicChord, parseKey, progressionFor, scaleIndex, seededRng, type Genre, type Mood } from "./theory.ts";
import { requireBpm, requireFinite } from "./validate.ts";

const clone = (m: MusicIR): MusicIR => JSON.parse(JSON.stringify(m)) as MusicIR;
const isDrumTrack = (t: MusicIR["tracks"][number]) => t.id === "drums" || /drum|perc/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase());

/** Shift pitched tracks by semitones (drums untouched unless asked). Updates key. */
export function transposeMusic(music: MusicIR, semitones: number, opts: { transposeDrums?: boolean } = {}): MusicIR {
  requireFinite("semitones", semitones);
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
  requireFinite(opts.factor ? "tempo factor" : "bpm", bpmOrFactor);
  if (opts.factor) requireBpm("music.bpm", music.bpm);
  const out = clone(music);
  out.bpm = opts.factor ? Math.round(out.bpm * bpmOrFactor * 100) / 100 : bpmOrFactor;
  requireBpm("bpm", out.bpm);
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
  if (degrees !== undefined && (!Array.isArray(degrees) || degrees.length === 0 ||
      degrees.some((d) => !Number.isFinite(d)))) {
    throw new Error("degrees must be a non-empty array of finite scale degrees");
  }
  if (!degrees && opts.genre) { const p = progressionFor(opts.genre, opts.mood); degrees = p.degrees; seventh = p.seventh; }
  if (!degrees) {
    const rng = seededRng(opts.seed ?? 7);
    degrees = [0, 5, 3, 4].map((d) => (rng() < 0.5 ? d : [1, 2, 5, 3][Math.floor(rng() * 4)]));
  }
  const chords = out.tracks.find((t) => t.id === "chords" || /chord|rhodes|piano|string|pad|stab/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase()));
  if (!chords) throw new Error("No chords track to reharmonise");
  const beatsPerBar = Number.isFinite(out.timeSignature?.[0]) && (out.timeSignature?.[0] ?? 0) > 0
    ? out.timeSignature![0] : 4;
  const barOf = (beat: number) => Math.floor(beat / beatsPerBar);
  const degreeForBar = (bar: number) => degrees![((bar % degrees!.length) + degrees!.length) % degrees!.length];
  // Group by chord EVENT, not whole bar: pop comping (quarter notes) and
  // house stabs (off-beats) are distinct events whose voicing shape must
  // survive. Notes starting within 0.3 beats of the event start belong to
  // it, which keeps lofi arpeggios (0.06-beat stagger) one chord.
  const sortedNotes = [...chords.notes].sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
  const groups: { bar: number; notes: typeof chords.notes }[] = [];
  for (const n of sortedNotes) {
    const last = groups[groups.length - 1];
    if (last && barOf(n.startBeat) === last.bar && n.startBeat - last.notes[0].startBeat <= 0.3) {
      last.notes.push(n);
    } else {
      groups.push({ bar: barOf(n.startBeat), notes: [n] });
    }
  }
  const bassRoots = new Map<number, number>();
  const newNotes: typeof chords.notes = [];
  // Fold by octaves into MIDI range, preserving pitch class (a hard clamp
  // would change the note, e.g. a low G root becoming C).
  const clampPitch = (pitch: number) => {
    // Infinity would fold by octaves forever; NaN would slip through.
    if (!Number.isFinite(pitch)) throw new Error(`note pitch must be finite, got ${pitch}`);
    let p = pitch;
    while (p < 0) p += 12;
    while (p > 127) p -= 12;
    return p;
  };
  for (const { bar, notes: group } of groups) {
    const degree = degreeForBar(bar);
    const centroid = group.reduce((s, n) => s + n.pitch, 0) / group.length;
    const pitches = chordPitches(key, diatonicChord(key, degree, seventh), Math.round(centroid));
    bassRoots.set(bar, key.scale[scaleIndex(key, degree)]);
    // Preserve each original note's timing/duration, cycling new pitches.
    const sorted = [...group].sort((a, b) => a.pitch - b.pitch || a.startBeat - b.startBeat);
    sorted.forEach((n, i) => newNotes.push({
      ...n,
      pitch: clampPitch(pitches[i % pitches.length] + 12 * Math.floor(i / pitches.length)),
    }));
  }
  chords.notes = newNotes.sort((a, b) => a.startBeat - b.startBeat);
  const bass = out.tracks.find((t) => t.id === "bass" || /bass/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase()));
  if (bass) for (const n of bass.notes) {
    const barPos = ((n.startBeat % beatsPerBar) + beatsPerBar) % beatsPerBar;
    if (barPos > 1e-6 && beatsPerBar - barPos > 1e-6) continue; // barline notes only
    const pc = bassRoots.get(barOf(n.startBeat));
    if (pc === undefined) continue;
    let p = n.pitch - (((n.pitch % 12) + 12) % 12) + pc;
    if (p > n.pitch + 6) p -= 12; if (p < n.pitch - 6) p += 12;
    n.pitch = clampPitch(p);
  }
  return out;
}
