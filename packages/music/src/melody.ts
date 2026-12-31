/** Motif-based melody: a short idea, developed — not a random walk.
 * Motifs live in scale-degree space so sequence/inversion stay in key.
 * Contour: one climax, placed ~2/3 through the phrase; leaps recover by step.
 */
import { pick, scaleDegreePitch, seededRng, type Genre, type KeyInfo } from "./theory.ts";
import type { MidiNote } from "../../core-ir/src/types.ts";
import { fractionToMidiVelocity } from "./velocity.ts";
import { requireBars, requireDegrees, requireFinite } from "./validate.ts";

export interface MotifNote { degree: number; offsetBeats: number; durationBeats: number; accent?: number }
export type Motif = MotifNote[];
export type Contour = "arch" | "inverted-arch" | "ascending" | "descending" | "wave" | "plateau-peak";

const STEP_PROB: Record<string, number> = { folk: 0.75, lofi: 0.7, pop: 0.65, house: 0.6, jazz: 0.6, cinematic: 0.55, hiphop: 0.6, trap: 0.45 };

/** Generate a 2-bar motif landing on chord tones on strong beats. */
export function generateMotif(opts: {
  genre?: Genre; seed?: number | string; chordDegrees: number[]; contour?: Contour; density?: number;
}): Motif {
  const genre = opts.genre ?? "pop";
  requireDegrees("chordDegrees", opts.chordDegrees);
  if (opts.density !== undefined) requireFinite("density", opts.density);
  const rng = seededRng(opts.seed ?? 1);
  const density = Math.max(0, Math.min(1,
    opts.density ?? (genre === "trap" ? 0.5 : genre === "lofi" ? 0.55 : 0.7)));
  const stepP = STEP_PROB[genre] ?? 0.65;
  const contour = opts.contour ?? "arch";
  const motif: Motif = [];
  let degree = 7, lastLeap = 0;
  for (let step = 0; step < 16; step++) {
    const bar = Math.floor(step / 8), pos = (step % 8) / 2; // beat in bar
    if (rng() > density && step % 4 !== 0) continue;
    const chordDegree = opts.chordDegrees[bar % opts.chordDegrees.length];
    if (step % 4 === 0) {
      degree = chordDegree + pick(rng, [0, 2, 4, 7]);
      lastLeap = 0;
    } else if (lastLeap !== 0 && rng() < 0.8) {
      degree -= Math.sign(lastLeap); // leap recovery by contrary step
      lastLeap = 0;
    } else {
      const t = step / 15;
      const bias = contour === "arch" ? (t < 0.66 ? 0.25 : -0.45)
        : contour === "ascending" ? 0.35 : contour === "descending" ? -0.35
        : contour === "inverted-arch" ? (t < 0.5 ? -0.35 : 0.3) : 0;
      const r = rng();
      const move = r < stepP ? pick(rng, [-1, -1, 0, 1, 1]) + (rng() < Math.abs(bias) ? Math.sign(bias) : 0)
        : r < stepP + 0.25 ? pick(rng, [-2, 2]) : pick(rng, [-4, -3, 3, 4]);
      degree += move;
      lastLeap = Math.abs(move) >= 3 ? move : 0;
    }
    degree = Math.max(0, Math.min(14, degree));
    motif.push({ degree, offsetBeats: bar * 4 + pos, durationBeats: pick(rng, [0.45, 0.45, 0.9]), accent: step % 4 === 0 ? 1 : 0.7 });
  }
  return motif;
}

export const motifTransforms = {
  repeat: (m: Motif): Motif => m.map((n) => ({ ...n })),
  variedEnding: (m: Motif, rng: () => number): Motif =>
    m.map((n, i) => i >= m.length - 2 ? { ...n, degree: Math.max(0, n.degree + pick(rng, [-2, -1, 1])) } : { ...n }),
  sequence: (m: Motif, steps: number): Motif => m.map((n) => ({ ...n, degree: Math.max(0, Math.min(16, n.degree + steps)) })),
  invert: (m: Motif): Motif => { const a = m[0]?.degree ?? 7; return m.map((n) => ({ ...n, degree: Math.max(0, 2 * a - n.degree) })); },
  retrograde: (m: Motif): Motif => {
    const span = Math.max(...m.map((n) => n.offsetBeats + n.durationBeats), 0);
    return [...m].reverse().map((n) => ({ ...n, offsetBeats: span - n.offsetBeats - n.durationBeats }));
  },
  augment: (m: Motif): Motif => m.map((n) => ({ ...n, offsetBeats: n.offsetBeats * 2, durationBeats: n.durationBeats * 2 })),
  fragment: (m: Motif, keep = 3): Motif => m.slice(0, keep).map((n) => ({ ...n })),
  displace: (m: Motif, beats: number): Motif => m.map((n) => ({ ...n, offsetBeats: n.offsetBeats + beats })),
};

/**
 * Develop a motif over `bars`: statement, varied repeat, sequence, inversion/
 * fragmentation to a climax, return with cadential ending (degree 0 or 2).
 */
export function developMotif(motif: Motif, bars: number, seed: number | string = 1): { motif: Motif; bar: number; technique: string }[] {
  if (!Array.isArray(motif)) throw new Error("motif must be an array of motif notes");
  requireBars("bars", bars);
  const rng = seededRng(seed);
  const plan: { technique: string; make: () => Motif }[] = [
    { technique: "statement", make: () => motifTransforms.repeat(motif) },
    { technique: "varied-ending", make: () => motifTransforms.variedEnding(motif, rng) },
    { technique: "sequence-up", make: () => motifTransforms.sequence(motif, 1) },
    { technique: "sequence-down", make: () => motifTransforms.sequence(motif, -1) },
    { technique: "fragmentation", make: () => motifTransforms.fragment(motif) },
    { technique: "inversion", make: () => motifTransforms.invert(motif) },
    { technique: "extension-climax", make: () => motifTransforms.sequence(motif, 2) },
    { technique: "return-cadence", make: () => motif.map((n, i) => i === motif.length - 1 ? { ...n, degree: 7 } : { ...n }) },
  ];
  const out = [];
  for (let bar = 0; bar < bars; bar += 2) {
    const slot = plan[Math.min(plan.length - 1, Math.floor((bar / Math.max(2, bars)) * plan.length))];
    out.push({ motif: slot.make(), bar, technique: slot.technique });
  }
  return out;
}

/** Render a developed motif to notes in a key. */
export function motifToNotes(key: KeyInfo, developed: { motif: Motif; bar: number }[], baseVelocity = 0.72): MidiNote[] {
  const mode = key.mode;
  // An out-of-range tonic would make the search below loop forever.
  if (!Number.isInteger(key.tonic) || key.tonic < 0 || key.tonic > 11) {
    throw new Error(`key.tonic must be a pitch class 0-11, got ${String(key.tonic)}`);
  }
  requireFinite("baseVelocity", baseVelocity);
  let tonic = 60; while (tonic % 12 !== key.tonic) tonic++;
  const notes: MidiNote[] = [];
  for (const { motif, bar } of developed) for (const n of motif) {
    notes.push({
      pitch: scaleDegreePitch(tonic, n.degree, mode),
      startBeat: bar * 4 + n.offsetBeats,
      durationBeats: n.durationBeats,
      velocity: fractionToMidiVelocity(Math.min(1, baseVelocity * (n.accent ?? 0.8))),
    });
  }
  return notes.sort((a, b) => a.startBeat - b.startBeat);
}
