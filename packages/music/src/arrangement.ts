/** Arrangement: sections in 4/8/16/32-bar blocks, energy curves, layer maps.
 * Contrast makes choruses/drops feel big — control density, not just volume.
 * Also fits an arrangement to a video duration (score-to-video structure).
 */
import type { MusicIR } from "../../core-ir/src/types.ts";
import type { Genre } from "./theory.ts";
import { fractionToVelocityLike, velocityToFraction } from "./velocity.ts";

export type EnergyCurve = "flat" | "rise" | "fall" | "riseExp" | "dropImpact" | "staircase";
export interface Section {
  name: string; bars: number; startBar: number;
  energy: [number, number]; curve: EnergyCurve; layers: string[];
}
export type ArrangementForm = "pop" | "club" | "hiphop" | "lofi-loop" | "trailer" | "radio-edit";

type Raw = [name: string, bars: number, e0: number, e1: number, curve: EnergyCurve, layers: string[]];
const FORMS: Record<ArrangementForm, Raw[]> = {
  pop: [
    ["intro", 4, 0.25, 0.3, "flat", ["chords", "melody"]],
    ["verse", 8, 0.45, 0.5, "flat", ["chords", "bass", "drums", "melody"]],
    ["pre-chorus", 4, 0.5, 0.75, "rise", ["chords", "bass", "drums", "melody"]],
    ["chorus", 8, 0.95, 0.95, "dropImpact", ["chords", "bass", "drums", "melody"]],
    ["verse-2", 8, 0.5, 0.55, "flat", ["chords", "bass", "drums", "melody"]],
    ["pre-chorus-2", 4, 0.55, 0.8, "rise", ["chords", "bass", "drums", "melody"]],
    ["chorus-2", 8, 0.95, 1, "flat", ["chords", "bass", "drums", "melody"]],
    ["bridge", 8, 0.35, 0.65, "rise", ["chords", "melody"]],
    ["final-chorus", 8, 1, 1, "dropImpact", ["chords", "bass", "drums", "melody"]],
    ["outro", 4, 0.6, 0.2, "fall", ["chords", "melody"]],
  ],
  club: [
    ["dj-intro", 16, 0.15, 0.4, "staircase", ["drums"]],
    ["groove", 16, 0.6, 0.65, "flat", ["drums", "bass", "chords"]],
    ["breakdown", 16, 0.35, 0.3, "fall", ["chords", "melody"]],
    ["build", 8, 0.45, 0.9, "riseExp", ["drums", "chords"]],
    ["drop", 16, 1, 0.95, "dropImpact", ["drums", "bass", "chords", "melody"]],
    ["breakdown-2", 16, 0.35, 0.45, "rise", ["chords", "melody"]],
    ["build-2", 8, 0.5, 0.95, "riseExp", ["drums", "chords"]],
    ["drop-2", 16, 1, 1, "flat", ["drums", "bass", "chords", "melody"]],
    ["dj-outro", 16, 0.4, 0.1, "staircase", ["drums"]],
  ],
  hiphop: [
    ["intro", 4, 0.3, 0.35, "flat", ["chords", "melody"]],
    ["hook", 8, 0.9, 0.9, "dropImpact", ["chords", "bass", "drums", "melody"]],
    ["verse", 16, 0.6, 0.65, "staircase", ["chords", "bass", "drums"]],
    ["hook-2", 8, 0.95, 0.95, "flat", ["chords", "bass", "drums", "melody"]],
    ["verse-2", 16, 0.65, 0.7, "staircase", ["chords", "bass", "drums"]],
    ["hook-3", 8, 1, 1, "flat", ["chords", "bass", "drums", "melody"]],
    ["outro", 4, 0.4, 0.2, "fall", ["chords"]],
  ],
  "lofi-loop": [
    ["intro", 4, 0.35, 0.45, "rise", ["chords", "drums"]],
    ["loop-a", 8, 0.5, 0.55, "flat", ["chords", "bass", "drums", "melody"]],
    ["loop-b", 8, 0.45, 0.5, "flat", ["chords", "bass", "drums"]],
    ["loop-a2", 8, 0.55, 0.5, "flat", ["chords", "bass", "drums", "melody"]],
    ["outro", 4, 0.4, 0.25, "fall", ["chords", "drums"]],
  ],
  trailer: [
    ["intro", 8, 0.15, 0.2, "flat", ["chords"]],
    ["act-1", 8, 0.35, 0.45, "rise", ["chords", "bass", "drums"]],
    ["act-2", 8, 0.65, 0.85, "riseExp", ["chords", "bass", "drums", "melody"]],
    ["stop-down", 2, 0.05, 0.05, "flat", []],
    ["act-3", 8, 1, 1, "dropImpact", ["chords", "bass", "drums", "melody"]],
    ["button", 2, 0.9, 0.1, "fall", ["chords"]],
  ],
  "radio-edit": [
    ["intro", 4, 0.3, 0.45, "rise", ["drums", "chords"]],
    ["groove", 8, 0.65, 0.7, "flat", ["drums", "bass", "chords", "melody"]],
    ["breakdown", 8, 0.35, 0.4, "rise", ["chords", "melody"]],
    ["build", 4, 0.5, 0.9, "riseExp", ["drums", "chords"]],
    ["drop", 16, 1, 0.95, "dropImpact", ["drums", "bass", "chords", "melody"]],
    ["outro", 4, 0.5, 0.2, "fall", ["drums", "chords"]],
  ],
};

export function formForGenre(genre: Genre): ArrangementForm {
  return genre === "house" ? "club" : genre === "hiphop" || genre === "trap" ? "hiphop"
    : genre === "cinematic" ? "trailer" : genre === "lofi" ? "lofi-loop" : "pop";
}

/** Build sections; optionally scale proportionally to a target bar count (multiples of 2). */
export function buildArrangement(form: ArrangementForm, targetBars?: number): Section[] {
  const raw = FORMS[form];
  if (targetBars !== undefined && (!Number.isFinite(targetBars) || targetBars < 1)) {
    throw new Error(`targetBars must be a finite number >= 1, got ${String(targetBars)}`);
  }
  const total = raw.reduce((s, r) => s + r[1], 0);
  let formRaw: Raw[] = raw;
  let barsList = raw.map((r) => r[1]);
  if (targetBars && targetBars !== total) {
    const target = Math.round(targetBars);
    // A target shorter than the section count cannot give every section
    // even 1 bar: drop the least essential sections (repeats, outro,
    // pre-chorus, bridge) so the returned arrangement honours the target
    // instead of silently returning a far longer one.
    if (target < formRaw.length) {
      const keepRank = (name: string): number =>
        name === "intro" ? 0 : name === "verse" ? 1 : name === "chorus" ? 2 : name === "final-chorus" ? 3 : 10;
      const kept = formRaw
        .map((r, i) => ({ r, i, rank: keepRank(r[0]) }))
        .sort((a, b) => a.rank - b.rank || a.i - b.i)
        .slice(0, target)
        .sort((a, b) => a.i - b.i)
        .map((x) => x.r);
      formRaw = kept;
    }
    const formTotal = formRaw.reduce((s, r) => s + r[1], 0);
    // Sections are 2-bar blocks normally; collapse to 1-bar sections when
    // the target is shorter than 2 bars per remaining section.
    const minBar = target >= formRaw.length * 2 ? 2 : 1;
    barsList = minBar === 2
      ? formRaw.map((r) => Math.max(2, Math.round((r[1] / formTotal) * target / 2) * 2))
      : formRaw.map((r) => Math.max(1, Math.round((r[1] / formTotal) * target)));
    // Fix rounding drift (2-bar steps normally, 1-bar when collapsed),
    // largest sections first, never below the minimum.
    let drift = target - barsList.reduce((a, b) => a + b, 0);
    const order = barsList.map((b, i) => i).sort((a, b) => barsList[b] - barsList[a]);
    const unit = minBar === 2 ? 2 : 1;
    let guard = 0;
    while (drift !== 0 && guard++ < 1000) {
      for (const i of order) {
        if (drift === 0) break;
        const step = drift > 0 ? Math.min(unit, drift) : Math.max(-unit, drift);
        if (barsList[i] + step >= minBar) { barsList[i] += step; drift -= step; }
      }
    }
  }
  let start = 0;
  return formRaw.map((r, i) => {
    const s: Section = { name: r[0], bars: barsList[i], startBar: start, energy: [r[2], r[3]], curve: r[4], layers: r[5] };
    start += barsList[i];
    return s;
  });
}

export function energyAtBar(sections: Section[], bar: number): number {
  const s = sections.find((x) => bar >= x.startBar && bar < x.startBar + x.bars) ?? sections[sections.length - 1];
  const t = Math.min(1, Math.max(0, (bar - s.startBar) / Math.max(1, s.bars - 1)));
  const [a, b] = s.energy;
  switch (s.curve) {
    case "riseExp": return a + (b - a) * t * t;
    case "dropImpact": return t === 0 ? b : a + (b - a) * t;
    case "staircase": return a + (b - a) * (Math.floor(t * 4) / 3);
    default: return a + (b - a) * t;
  }
}

/** Arrangement fitted to a video duration at a given bpm (whole bars). */
export function arrangementForDuration(form: ArrangementForm, durationMs: number, bpm: number): { sections: Section[]; bars: number } {
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error(`durationMs must be finite and > 0, got ${String(durationMs)}`);
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error(`bpm must be finite and > 0, got ${String(bpm)}`);
  const bars = Math.max(4, Math.round(durationMs / (240000 / bpm) / 2) * 2);
  const sections = buildArrangement(form, bars);
  // Report the arrangement's ACTUAL bar count (short targets collapse
  // sections to 1 bar; the requested figure can differ after rounding).
  return { sections, bars: sections.reduce((a, s) => a + s.bars, 0) };
}

/**
 * Apply an arrangement to generated music: notes outside a section's layer map
 * are dropped, velocities scale with section energy. Track ids are layer names.
 */
export function applyArrangement(music: MusicIR, sections: Section[]): MusicIR {
  const out: MusicIR = JSON.parse(JSON.stringify(music));
  for (const track of out.tracks) {
    track.notes = track.notes.filter((n) => {
      const bar = Math.floor(n.startBeat / 4);
      const s = sections.find((x) => bar >= x.startBar && bar < x.startBar + x.bars);
      return !s || s.layers.includes(track.id) || track.id === "hits";
    }).map((n) => {
      const e = energyAtBar(sections, Math.floor(n.startBeat / 4));
      return { ...n, velocity: fractionToVelocityLike(n.velocity, Math.max(0.05, Math.min(1, velocityToFraction(n.velocity ?? 0.7) * (0.55 + 0.55 * e)))) };
    });
  }
  return out;
}
