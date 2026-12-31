/** Remix planner: club/radio structure, stem roles, chop points.
 * Dance music phrases in 8 bars; something changes every 8 bars.
 * Stem separation itself needs a model (Demucs/RoFormer) — this plans the
 * edit around stems and states licence caveats; it does not separate audio.
 */
import { buildArrangement, type Section } from "./arrangement.ts";
import { bpmCompatibility, camelotCode, keyCompatibility } from "./harmonic.ts";
import { requireBars, requireBpm } from "./validate.ts";

export type StemRole = "vocals" | "drums" | "bass" | "other" | "guitar" | "piano";
export const STEM_NOTES: Record<StemRole, string> = {
  vocals: "Hook carrier; formant-correct pitch shifts, keep consonants dry and upfront.",
  drums: "Groove identity; never pitch-shift, time-stretch smears transients worst here.",
  bass: "One source owns sub-bass (30-120 Hz); sidechain to kick, mono below ~120 Hz.",
  other: "Pads/chords; carve 200-500 Hz for vocal body, duck under speech/hook.",
  guitar: "Often bleeds into 'other' on 6-stem models; check phase before layering.",
  piano: "Weakest 6-stem separation; prefer re-playing chords from analysis.",
};

export interface RemixPlanOptions {
  bpm: number; key: string;
  /** Source length in bars (for chop planning). */
  sourceBars?: number;
  style?: "club" | "radio" | "mashup";
  targetBpm?: number; targetKey?: string;
}
export interface RemixPlan {
  style: string; bpm: number; key: string; camelot: string;
  sections: Section[]; totalBars: number; durationSec: number;
  stemRoles: { stem: StemRole; role: string }[];
  chopPoints: ChopPoint[];
  transition: { bpmPercent: number; verdict: string; keyScore: number; advice: string[] };
  warnings: string[];
}

export interface ChopPoint { bar: number; beat: number; atSec: number; kind: "bar" | "half-bar" | "beat" | "sixteenth"; fadeMs: number }

/** Grid chop points with click-prevention fades (snap to zero crossing in audio). */
export function chopPoints(bpm: number, bars: number, division: "bar" | "half-bar" | "beat" | "sixteenth" = "beat"): ChopPoint[] {
  requireBpm("bpm", bpm);
  requireBars("bars", bars, 100_000);
  if (!["bar", "half-bar", "beat", "sixteenth"].includes(division)) {
    throw new Error(`division must be bar|half-bar|beat|sixteenth, got ${String(division)}`);
  }
  const beatsPer = division === "bar" ? 4 : division === "half-bar" ? 2 : division === "beat" ? 1 : 0.25;
  if ((bars * 4) / beatsPer > 200_000) {
    throw new Error(`chopPoints would produce over 200000 points (${bars} bars at ${division}); reduce bars or use a coarser division`);
  }
  const out: ChopPoint[] = [];
  for (let beat = 0; beat < bars * 4; beat += beatsPer) {
    out.push({
      bar: Math.floor(beat / 4), beat,
      atSec: Math.round((beat * 60 / bpm) * 1000) / 1000,
      kind: division, fadeMs: 3, // 2-5ms fades + zero-crossing snap prevent clicks
    });
  }
  return out;
}

export function planRemix(opts: RemixPlanOptions): RemixPlan {
  requireBpm("bpm", opts.bpm);
  if (opts.targetBpm !== undefined) requireBpm("targetBpm", opts.targetBpm);
  if (opts.sourceBars !== undefined) requireBars("sourceBars", opts.sourceBars, 100_000);
  const style = opts.style ?? "club";
  if (!["club", "radio", "mashup"].includes(style)) {
    throw new Error(`style must be club|radio|mashup, got ${String(style)}`);
  }
  const sections = buildArrangement(style === "club" ? "club" : "radio-edit");
  const totalBars = sections.reduce((s, x) => s + x.bars, 0);
  const warnings = [
    "Stem separation needs an external model; HTDemucs weights are research-only/ambiguous — download-on-demand with licence notice, Mel-Band RoFormer (MIT weights) preferred for vocals.",
    "Separating a track grants no rights to release derivative work; keep provenance and rights basis in the project.",
  ];
  const advice: string[] = [];
  let bpmPercent = 0, verdict = "same tempo", keyScore = 100;
  if (opts.targetBpm) {
    const b = bpmCompatibility(opts.bpm, opts.targetBpm);
    bpmPercent = b.percent; verdict = b.verdict; advice.push(b.advice);
  }
  if (opts.targetKey) {
    const k = keyCompatibility(opts.key, opts.targetKey);
    keyScore = k.score; advice.push(`${k.move}: ${k.advice}`);
  }
  advice.push("Start phrases on bar 1 of 8-bar blocks; vary drop 2, never copy-paste drop 1.");
  return {
    style, bpm: opts.targetBpm ?? opts.bpm, key: opts.key, camelot: camelotCode(opts.key).code,
    sections, totalBars, durationSec: Math.round(totalBars * 240 / (opts.targetBpm ?? opts.bpm)),
    stemRoles: (Object.keys(STEM_NOTES) as StemRole[]).map((stem) => ({ stem, role: STEM_NOTES[stem] })),
    chopPoints: chopPoints(opts.bpm, opts.sourceBars ?? 8, "beat"),
    transition: { bpmPercent, verdict, keyScore, advice },
    warnings,
  };
}
