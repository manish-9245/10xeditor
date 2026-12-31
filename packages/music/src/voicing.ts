/** Voice leading: choose chord voicings that move like a human player's hands.
 * Candidate voicings per chord are scored with a transition cost (common tones,
 * stepwise inner voices, parallel perfect 5ths/octaves penalised by strictness)
 * and the cheapest path through the progression is found by dynamic programming.
 * House/trap planing is idiomatic, so strictness is a 0..1 dial, not a rule.
 */
import { chordPitches, diatonicChord, type KeyInfo } from "./theory.ts";

export interface VoiceLeadOptions {
  centre?: number;
  seventh?: boolean;
  /** 0 = free planing (house stabs), 1 = strict chorale. Default 0.7. */
  strictness?: number;
  /** Drop the root from upper voicing (bass plays it) — jazz/lofi/house. */
  rootless?: boolean;
}
export interface VoiceLedChord { degree: number; pitches: number[]; cost: number }
export interface VoiceLeadResult { chords: VoiceLedChord[]; totalCost: number; parallelPerfects: number }

function candidates(key: KeyInfo, degree: number, centre: number, seventh: boolean, rootless: boolean): number[][] {
  const base = chordPitches(key, diatonicChord(key, degree, seventh), centre);
  const out = new Map<string, number[]>();
  const add = (ps: number[]) => {
    const sorted = [...new Set(ps)].sort((a, b) => a - b);
    if (sorted.length >= 3 && sorted[sorted.length - 1] - sorted[0] <= 19) out.set(sorted.join(","), sorted);
  };
  for (const shift of [-12, 0, 12]) {
    add(base.map((p) => p + shift));
    // Inversions: lift the lowest 1-2 notes an octave.
    add(base.map((p, i) => p + shift + (i === 0 ? 12 : 0)));
    add(base.map((p, i) => p + shift + (i < 2 ? 12 : 0)));
    // Drop-2: second voice from top down an octave (open, guitar/piano-like).
    if (base.length >= 4) add(base.map((p, i) => p + shift - (i === base.length - 2 ? 12 : 0)));
  }
  let list = [...out.values()];
  if (rootless) list = list.map((ps) => ps.slice(1)).filter((ps) => ps.length >= 3);
  // Keep voicings near the centre register.
  return list.filter((ps) => Math.abs(ps.reduce((a, b) => a + b, 0) / ps.length - centre) <= 9);
}

export function transitionCost(prev: number[], next: number[], strictness = 0.7): { cost: number; parallels: number } {
  let cost = 0, parallels = 0;
  const n = Math.min(prev.length, next.length);
  for (let v = 0; v < n; v++) {
    const d = Math.abs(next[v] - prev[v]);
    cost += d * (v === 0 ? 0.35 : 1); // bass may leap
    if (d === 0) cost -= 1.5; // common tone
    if (d > 7 && v > 0) cost += 6; // large upper-voice leap
  }
  cost += Math.abs(next.length - prev.length) * 2;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    const i1 = Math.abs(prev[b] - prev[a]) % 12, i2 = Math.abs(next[b] - next[a]) % 12;
    if (prev[a] !== next[a] && prev[b] !== next[b] && i1 === i2 && (i1 === 0 || i1 === 7)) {
      parallels++; cost += 100 * strictness;
    }
  }
  const bassDir = Math.sign(next[0] - prev[0]);
  const sopDir = Math.sign(next[next.length - 1] - prev[prev.length - 1]);
  if (bassDir !== 0 && sopDir === -bassDir) cost -= 2; // contrary outer voices
  // Spacing: adjacent upper voices wider than an octave sounds hollow.
  for (let v = 1; v + 1 < next.length; v++) if (next[v + 1] - next[v] > 12) cost += 3;
  return { cost, parallels };
}

/** Voice-lead a whole progression (degrees, one chord per entry). */
export function voiceLeadProgression(key: KeyInfo, degrees: number[], opts: VoiceLeadOptions = {}): VoiceLeadResult {
  const centre = opts.centre ?? 57, seventh = opts.seventh ?? true, strictness = opts.strictness ?? 0.7;
  const cand = degrees.map((d) => candidates(key, d, centre, seventh, opts.rootless ?? false));
  // Viterbi DP over candidate voicings.
  let dp = cand[0].map(() => 0);
  const back: number[][] = [];
  for (let i = 1; i < degrees.length; i++) {
    const ndp: number[] = [], nb: number[] = [];
    for (const next of cand[i]) {
      let best = Infinity, arg = 0;
      cand[i - 1].forEach((prev, j) => {
        const c = dp[j] + transitionCost(prev, next, strictness).cost;
        if (c < best) { best = c; arg = j; }
      });
      ndp.push(best); nb.push(arg);
    }
    dp = ndp; back.push(nb);
  }
  let idx = dp.indexOf(Math.min(...dp));
  const chosen: number[][] = new Array(degrees.length);
  for (let i = degrees.length - 1; i >= 0; i--) {
    chosen[i] = cand[i][idx];
    if (i > 0) idx = back[i - 1][idx];
  }
  let parallels = 0;
  const chords = degrees.map((degree, i) => {
    const c = i === 0 ? { cost: 0, parallels: 0 } : transitionCost(chosen[i - 1], chosen[i], strictness);
    parallels += c.parallels;
    return { degree, pitches: chosen[i], cost: c.cost };
  });
  return { chords, totalCost: dp.length ? Math.min(...dp) : 0, parallelPerfects: parallels };
}

/** Secondary dominant V/X: root a fifth above target, dom7 quality. */
export function secondaryDominant(targetRootOffset: number): { rootOffset: number; quality: "dom7"; roman: string } {
  return { rootOffset: (targetRootOffset + 7) % 12, quality: "dom7", roman: "V/X" };
}
/** Tritone substitution: dom7 a semitone above the target, bass falls by semitone. */
export function tritoneSub(targetRootOffset: number): { rootOffset: number; quality: "dom7"; roman: string } {
  return { rootOffset: (targetRootOffset + 1) % 12, quality: "dom7", roman: "subV/X" };
}
/** Borrowed chords from the parallel minor, by colour. Root offsets above tonic. */
export const BORROWED_CHORDS = [
  { roman: "iv", rootOffset: 5, quality: "min", effect: "nostalgic ache", placement: "I-IV-iv-I turnaround" },
  { roman: "bVI", rootOffset: 8, quality: "maj7", effect: "epic, cinematic weight", placement: "bVI-bVII-I heroic lift" },
  { roman: "bVII", rootOffset: 10, quality: "maj", effect: "rock swagger", placement: "I-bVII-IV-I" },
  { roman: "bIII", rootOffset: 3, quality: "maj", effect: "broad mediant colour", placement: "I-bIII-IV" },
  { roman: "bII", rootOffset: 1, quality: "maj", effect: "Neapolitan doom", placement: "bII6-V-i" },
] as const;
