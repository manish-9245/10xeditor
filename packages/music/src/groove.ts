/** Groove: per-lane swing + systematic offsets + seeded jitter.
 * Swing is stored MPC-style (50 = straight, 66.7 = triplet). Humanisation is
 * systematic first (snare late, hats early), random second — equal random
 * jitter on everything reads as inaccurate playing, not feel.
 */
import { seededRng, type Genre } from "./theory.ts";
import { fractionToVelocityLike, velocityToFraction } from "./velocity.ts";
import type { MidiNote } from "../../core-ir/src/types.ts";

export interface LaneGroove { swingPct: number; offsetMs: number; jitterSigmaMs: number; velocityJitter: number }
export interface GrooveProfile { bpm: [number, number]; lanes: Record<string, LaneGroove>; hatVel16?: number[] }

const lane = (swingPct: number, offsetMs: number, jitterSigmaMs: number, velocityJitter = 0.04): LaneGroove =>
  ({ swingPct, offsetMs, jitterSigmaMs, velocityJitter });

export const GROOVE_PROFILES: Record<string, GrooveProfile> = {
  lofi: { bpm: [70, 90], lanes: { kick: lane(56, 0, 2), snare: lane(58, 13, 3), hat: lane(62, -6, 3.5), shaker: lane(62, 18, 4), chords: lane(60, 6, 5), melody: lane(60, 4, 4), bass: lane(56, 8, 3) } },
  hiphop: { bpm: [82, 102], lanes: { kick: lane(57, 0, 2), snare: lane(59, 8, 2.5), hat: lane(60, 0, 2.5), chords: lane(58, 4, 4), melody: lane(58, 2, 3), bass: lane(57, 5, 2.5) },
    hatVel16: [100, 71, 84, 71, 100, 71, 84, 71, 100, 71, 84, 71, 100, 71, 84, 75] },
  trap: { bpm: [128, 155], lanes: { kick: lane(50, 0, 0.5, 0.02), snare: lane(50, 0, 0.5, 0.02), hat: lane(50, 0, 0.8, 0.08), chords: lane(50, 0, 1), melody: lane(50, 0, 1), bass: lane(50, 0, 0.5, 0.02) } },
  house: { bpm: [118, 130], lanes: { kick: lane(50, 0, 0.5, 0.01), bass: lane(50, 0, 0.5, 0.02), snare: lane(50, 0, 1, 0.02), hat: lane(57, 0, 1.5, 0.06), shaker: lane(57, 2, 2.5, 0.06), chords: lane(54, 0, 1.5), melody: lane(54, 0, 2) },
    hatVel16: [102, 58, 86, 48, 98, 60, 90, 50, 102, 58, 86, 48, 98, 62, 92, 52] },
  pop: { bpm: [96, 128], lanes: { kick: lane(50, 0, 1, 0.02), snare: lane(50, 2, 1.5, 0.03), hat: lane(52, 0, 2, 0.05), chords: lane(50, 0, 2), melody: lane(50, 0, 2), bass: lane(50, 0, 1.5, 0.03) } },
  cinematic: { bpm: [56, 92], lanes: { kick: lane(50, 0, 2), snare: lane(50, 4, 3), hat: lane(50, 0, 3), chords: lane(50, 8, 5), melody: lane(50, 6, 4), bass: lane(50, 4, 3) } },
  jazz: { bpm: [90, 200], lanes: { kick: lane(64, 0, 3), snare: lane(64, 2, 4, 0.1), hat: lane(64, 0, 3, 0.08), chords: lane(60, 4, 5), melody: lane(58, 2, 4), bass: lane(56, -4, 3) } },
  folk: { bpm: [84, 128], lanes: { kick: lane(50, 0, 2), snare: lane(52, 3, 2.5), hat: lane(52, 0, 2.5), chords: lane(50, 3, 4), melody: lane(50, 2, 3), bass: lane(50, -3, 2.5) } },
  dilla: { bpm: [80, 96], lanes: { kick: lane(50, 16, 2), snare: lane(50, -22, 2), hat: lane(50, 0, 2), chords: lane(60, 10, 5), melody: lane(58, 6, 4), bass: lane(50, 26, 3) } },
  funk: { bpm: [85, 115], lanes: { kick: lane(53, -5, 2), snare: lane(55, 4, 2.5), hat: lane(55, 0, 2.5, 0.09), chords: lane(54, 0, 3), melody: lane(54, 0, 3), bass: lane(53, -7, 2) },
    hatVel16: [108, 44, 82, 46, 106, 44, 82, 46, 108, 44, 84, 48, 106, 44, 82, 52] },
};

export function grooveFor(genre: Genre | string): GrooveProfile {
  return GROOVE_PROFILES[genre] ?? GROOVE_PROFILES.pop;
}

/** Delay (ms) applied to off-beat 16ths at a given MPC swing percentage. */
export function swingDelayMs(bpm: number, swingPct: number, grid: "8th" | "16th" = "16th"): number {
  const pairMs = grid === "16th" ? 30000 / bpm : 60000 / bpm;
  return ((swingPct - 50) / 100) * pairMs;
}
/** Jazz 8th-note swing is tempo-dependent: wide when slow, near-straight fast. */
export function jazzSwingPct(bpm: number): number {
  if (bpm <= 90) return 72; if (bpm <= 120) return 68; if (bpm <= 160) return 64;
  if (bpm <= 200) return 60; if (bpm <= 260) return 55; return 52;
}

function gaussian(rng: () => number): number {
  const u = Math.max(1e-9, rng()), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const DRUM_LANE: Record<number, string> = { 36: "kick", 38: "snare", 39: "snare", 42: "hat", 46: "hat", 70: "shaker" };

/**
 * Apply a groove profile to notes of one track. `laneName` for pitched tracks
 * (chords/melody/bass); drum tracks route per pitch. Deterministic per seed.
 * Downbeat kicks stay anchored (offset/jitter suppressed on beat 1 of a bar).
 */
export function humaniseNotes(notes: MidiNote[], opts: {
  bpm: number; genre?: Genre | string; profile?: GrooveProfile; laneName?: string;
  seed?: number | string; amount?: number; // 0..1 scales offsets+jitter
}): MidiNote[] {
  const profile = opts.profile ?? grooveFor(opts.genre ?? "pop");
  const rng = seededRng(opts.seed ?? 1);
  const amount = opts.amount ?? 1;
  const msPerBeat = 60000 / opts.bpm;
  return notes.map((n) => {
    const laneName = opts.laneName ?? DRUM_LANE[n.pitch] ?? "melody";
    const g = profile.lanes[laneName] ?? lane(50, 0, 2);
    const step16 = Math.round(n.startBeat * 4);
    const isOff16 = Math.abs(n.startBeat * 4 - step16) < 1e-6 && step16 % 2 === 1;
    const anchored = laneName === "kick" && Math.abs(n.startBeat % 4) < 1e-6;
    let delayMs = isOff16 ? swingDelayMs(opts.bpm, g.swingPct) : 0;
    if (!anchored) {
      delayMs += g.offsetMs * amount;
      const clamp = Math.max(4, g.jitterSigmaMs * 3);
      delayMs += Math.max(-clamp, Math.min(clamp, gaussian(rng) * g.jitterSigmaMs * amount));
    }
    const vel = fractionToVelocityLike(n.velocity, Math.max(0.05, Math.min(1, velocityToFraction(n.velocity ?? 0.7) + gaussian(rng) * g.velocityJitter * amount)));
    return { ...n, startBeat: Math.max(0, n.startBeat + delayMs / msPerBeat), velocity: vel };
  }).sort((a, b) => a.startBeat - b.startBeat);
}
