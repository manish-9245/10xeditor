/**
 * Music humanisation (research §5.1): systematic, patterned timing and
 * velocity — NOT uniform random jitter. Blind randomisers sound drunk;
 * human timing is structured: kick anchored, snare laid back, hats swing,
 * chords strum, melody breathes by phrase position, accents vs ghosts.
 *
 * Deterministic for a given seed so plans are reproducible in diffs.
 * Works on core-ir MidiNote[] (startBeat may become fractional; the
 * report carries the millisecond offsets actually applied).
 */
import { getPreset, type HumanisationAmounts, type PresetName, type Violation } from "./presets.ts";
import type { MidiNote } from "../../core-ir/src/index.ts";

export type NoteRole = "kick" | "snare" | "hat" | "chord" | "melody" | "bass";

/** General-MIDI drum pitches used for role inference in "auto" mode. */
const KICK_PITCHES = new Set([35, 36]);
const SNARE_PITCHES = new Set([38, 40]);
const HAT_PITCHES = new Set([42, 44, 46]);

export function inferRole(note: MidiNote, simultaneous: number): NoteRole {
  if (KICK_PITCHES.has(note.pitch)) return "kick";
  if (SNARE_PITCHES.has(note.pitch)) return "snare";
  if (HAT_PITCHES.has(note.pitch)) return "hat";
  if (simultaneous >= 3) return "chord";
  if (note.pitch < 45) return "bass";
  return "melody";
}

/** mulberry32: tiny seeded PRNG, stable across runs/platforms. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface HumaniseOptions {
  bpm?: number;
  seed?: number;
  preset?: PresetName;
  /** Override preset amounts (partial merge). */
  amounts?: Partial<HumanisationAmounts>;
  /** Force a role for every note; default "auto" (pitch + simultaneity). */
  role?: NoteRole | "auto";
  beatsPerBar?: number;
}
export interface HumaniseReport {
  seed: number;
  bpm: number;
  amounts: HumanisationAmounts;
  /** Millisecond offset applied to each note, aligned with output order. */
  offsetsMs: number[];
  roles: NoteRole[];
  notesShifted: number;
  maxAbsOffsetMs: number;
  meanAbsOffsetMs: number;
  timingStdDevMs: number;
  velocityStdDev: number;
  byRole: Partial<Record<NoteRole, number>>;
}

const clampVel = (v: number) => Math.max(1, Math.min(127, Math.round(v)));
function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / xs.length);
}

/**
 * Humanise notes, returning new notes (input untouched) plus a report.
 * Pattern rules (amounts from the taste preset):
 * - kick: 0..+kickAnchorMaxMs (anchored, never early)
 * - snare: +snareLaybackMs ±2 ms seeded (laid-back backbeat)
 * - hat: offbeat 8ths delayed by swing; 16th ghosts quieter; down hats
 *   louder than off hats (velocity contrast)
 * - chord: strum spread low→high across strumSpreadMs, top voice loudest
 * - melody/bass: phrase-position microtiming — pickups (last beat of a
 *   bar) anticipate, long phrase-ending notes delay, else ±melodyMicroMs
 *   seeded; accents on bar starts, ghosts on weak 16ths
 */
export function humaniseNotes(
  notes: MidiNote[], opts: HumaniseOptions = {},
): { notes: MidiNote[]; report: HumaniseReport } {
  const bpm = opts.bpm ?? 120;
  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new RangeError(`humaniseNotes: bpm must be a positive finite number, got ${bpm}`);
  }
  const seed = opts.seed ?? 1;
  const amounts: HumanisationAmounts = {
    ...getPreset(opts.preset).music.humanisation, ...opts.amounts,
  };
  const beatsPerBar = opts.beatsPerBar ?? 4;
  if (!Number.isFinite(beatsPerBar) || beatsPerBar <= 0) {
    throw new RangeError(`humaniseNotes: beatsPerBar must be positive, got ${beatsPerBar}`);
  }
  const rng = seededRng(seed);
  const msPerBeat = 60000 / bpm;
  const contrast = amounts.velocityContrast;

  // Simultaneity groups (same startBeat within a 64th) for chord/strum.
  const groups = new Map<string, number[]>();
  notes.forEach((n, i) => {
    const key = String(Math.round(n.startBeat * 64));
    const g = groups.get(key) ?? [];
    g.push(i); groups.set(key, g);
  });
  const chordRank = new Map<number, { rank: number; size: number }>();
  for (const g of groups.values()) {
    if (g.length >= 3) {
      [...g].sort((a, b) => notes[a].pitch - notes[b].pitch)
        .forEach((idx, rank) => chordRank.set(idx, { rank, size: g.length }));
    }
  }

  const offsetsMs: number[] = [];
  const roles: NoteRole[] = [];
  const byRole: Partial<Record<NoteRole, number>> = {};
  const out = notes.map((note, i) => {
    const simultaneous = groups.get(String(Math.round(note.startBeat * 64)))?.length ?? 1;
    const role: NoteRole = opts.role && opts.role !== "auto"
      ? opts.role : inferRole(note, simultaneous);
    roles.push(role);
    byRole[role] = (byRole[role] ?? 0) + 1;
    const baseVel = note.velocity ?? 100;
    const beatInBar = ((note.startBeat % beatsPerBar) + beatsPerBar) % beatsPerBar;
    const sixteenth = Math.round(note.startBeat * 4);
    const onBeat = Math.abs(note.startBeat - Math.round(note.startBeat)) < 1e-6;
    const offbeat8th = Math.abs((note.startBeat % 1) - 0.5) < 1e-6;
    const weak16th = sixteenth % 2 === 1;
    let offset = 0;
    let vel = baseVel;

    switch (role) {
      case "kick":
        offset = rng() * amounts.kickAnchorMaxMs; // anchored: 0..+max
        vel = baseVel + contrast * (onBeat && beatInBar === 0 ? 12 : 6) * (0.7 + rng() * 0.3);
        break;
      case "snare": {
        const ghost = !onBeat || weak16th;
        offset = amounts.snareLaybackMs + (rng() * 4 - 2);
        vel = ghost
          ? baseVel - contrast * (45 + rng() * 15)   // ghost snare ~28-52
          : baseVel + contrast * (8 + rng() * 8);    // backbeat accent
        break;
      }
      case "hat": {
        // Swing lives on the offbeat; variation is patterned by 16th slot.
        const slotPattern = [0, 0.6, 0.25, 0.85][sixteenth % 4];
        offset = (offbeat8th ? amounts.hatSwingMs : 0)
          + (slotPattern - 0.4) * amounts.hatVariationMs
          + (rng() * 2 - 1) * 1.5;
        vel = onBeat ? baseVel + contrast * 2
          : offbeat8th ? baseVel - contrast * (18 + rng() * 8)
          : baseVel - contrast * (32 + rng() * 12);  // 16th ghost hats
        break;
      }
      case "chord": {
        const c = chordRank.get(i);
        const frac = c && c.size > 1 ? c.rank / (c.size - 1) : 0;
        offset = frac * amounts.strumSpreadMs + (rng() * 2 - 1);
        vel = baseVel + contrast * (frac * 14 - 6);   // top voice loudest
        break;
      }
      case "bass":
        offset = rng() * amounts.kickAnchorMaxMs + 1; // locked near kick
        vel = baseVel + contrast * (beatInBar === 0 ? 8 : -4) * (0.7 + rng() * 0.3);
        break;
      case "melody": {
        const pickup = beatInBar >= beatsPerBar - 1 && !onBeat || beatInBar === beatsPerBar - 0.5;
        const phraseEnd = note.durationBeats >= 1.5;
        if (pickup) offset = -amounts.melodyMicroMs * (0.5 + rng() * 0.5);
        else if (phraseEnd) offset = amounts.melodyMicroMs * (0.6 + rng() * 0.6);
        else offset = (rng() * 2 - 1) * amounts.melodyMicroMs * 0.7;
        vel = baseVel + contrast * (beatInBar === 0 ? 10 : weak16th ? -16 : 0) * (0.7 + rng() * 0.3);
        break;
      }
    }
    // Never emit a negative startBeat (core-IR rejects it): clamp the
    // applied offset at the timeline start and report the clamped value.
    const clampedOffset = Math.max(offset, -note.startBeat * msPerBeat);
    offsetsMs.push(clampedOffset);
    return {
      ...note,
      startBeat: Math.max(0, note.startBeat + clampedOffset / msPerBeat),
      velocity: clampVel(vel),
    };
  });

  return {
    notes: out,
    report: {
      seed, bpm, amounts, offsetsMs, roles,
      notesShifted: offsetsMs.filter((o) => Math.abs(o) > 0.5).length,
      maxAbsOffsetMs: Math.max(0, ...offsetsMs.map(Math.abs)),
      meanAbsOffsetMs: offsetsMs.length
        ? offsetsMs.reduce((a, o) => a + Math.abs(o), 0) / offsetsMs.length : 0,
      timingStdDevMs: stdDev(offsetsMs),
      velocityStdDev: stdDev(out.map((n) => n.velocity ?? 100)),
      byRole,
    },
  };
}

export interface HumanisationAssessment {
  /** Every note on the 16th grid and velocity (near-)flat: a robot. */
  quantised: boolean;
  timingStdDevMs: number;
  velocityStdDev: number;
  flatVelocity: boolean;
  violations: Violation[];
}

/** Detect flat-MIDI tells (§6): grid timing + velocity ~100 everywhere. */
export function assessHumanisation(notes: MidiNote[], bpm = 120): HumanisationAssessment {
  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new RangeError(`assessHumanisation: bpm must be a positive finite number, got ${bpm}`);
  }
  const msPerBeat = 60000 / bpm;
  const gridOffsets = notes.map((n) => {
    const nearest16th = Math.round(n.startBeat * 4) / 4;
    return (n.startBeat - nearest16th) * msPerBeat;
  });
  const timingStdDevMs = stdDev(gridOffsets);
  const velocityStdDev = stdDev(notes.map((n) => n.velocity ?? 100));
  const flatVelocity = notes.length >= 4 && velocityStdDev < 3;
  const onGrid = notes.length >= 4 && gridOffsets.every((o) => Math.abs(o) < 1);
  const quantised = onGrid && flatVelocity;
  const violations: Violation[] = [];
  if (quantised) violations.push({
    code: "music.quantised-robot", severity: "warn",
    message: "Notes sit exactly on the grid at flat velocity; apply systematic humanisation (anchored kick, laid-back snare, hat swing, accent/ghost contrast).",
    value: timingStdDevMs, limit: 1 });
  else {
    if (onGrid) violations.push({ code: "music.grid-timing", severity: "warn",
      message: "All notes exactly on the 16th grid; human timing is patterned, not gridded.",
      value: timingStdDevMs, limit: 1 });
    if (flatVelocity) violations.push({ code: "music.flat-velocity", severity: "warn",
      message: `Velocity std-dev ${velocityStdDev.toFixed(1)}; flat velocity reads as machine — add accent/ghost contrast.`,
      value: velocityStdDev, limit: 3 });
  }
  return { quantised, timingStdDevMs, velocityStdDev, flatVelocity, violations };
}
