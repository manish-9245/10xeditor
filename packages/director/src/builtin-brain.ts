/**
 * Builtin rule-based brain: no API key, no model, fully deterministic.
 * It reads prompt keywords + project state and emits real core-ir ops for
 * talking-head cleanup (silence/filler cuts from word timings), captions,
 * punch-ins, colour grade, reframe variants and a generated music score.
 * Anything it cannot honestly do (transcription, loudness rendering) becomes
 * a deferred step naming the capability it needs — never a fake op.
 */
import type { Clip, ColourIR, MusicIR, Op } from "../../core-ir/src/index.ts";
import type { Brain, PlanStep, ProjectSummary, SummaryClip, SummaryTrack } from "./types.ts";
import { resolveCraft, type CraftOptions, type ResolvedCraft, type TastePreset } from "./craft.ts";
import { segmentWordsIntoCues } from "../../captions/src/craft.ts";

export interface BuiltinBrainOptions {
  minSilenceMs?: number;
  padMs?: number;
  fillerWords?: string[];
  punchInScale?: number;
  targetLufs?: number;
  /** Human-craft taste/restraint options (see craft.ts). Natural by default. */
  craft?: CraftOptions;
  preset?: TastePreset;
  /** Recipes that explicitly remove filler words override density preservation. */
  removeAllFiller?: boolean;
}

interface Interval { start: number; end: number }
interface WorkingClip { trackId: string; clipId: string; startMs: number; durationMs: number; hasScaleKf: boolean; hasCaption?: boolean; hasFocalKf?: boolean }

const GRADE_PRESETS: Record<string, ColourIR> = {
  "teal-orange": {
    id: "grade_director_teal_orange", name: "Teal & Orange (Director)",
    cdl: { slope: [1.08, 1.0, 0.92], offset: [-0.01, 0, 0.02], power: [0.98, 1.0, 1.04], saturation: 1.18 },
    wheels: { lift: [0, 0.02, 0.05], gamma: [1, 1, 1], gain: [1.06, 1.0, 0.94] }, temperature: 250,
  },
  warm: {
    id: "grade_director_warm", name: "Warm (Director)",
    cdl: { slope: [1.06, 1.0, 0.9], offset: [0.01, 0, -0.01], power: [1, 1, 1], saturation: 1.08 }, temperature: 400,
  },
  cool: {
    id: "grade_director_cool", name: "Cool (Director)",
    cdl: { slope: [0.92, 1.0, 1.08], offset: [-0.01, 0, 0.01], power: [1, 1, 1], saturation: 1.02 }, temperature: -350,
  },
  mono: {
    id: "grade_director_mono", name: "Mono (Director)",
    cdl: { slope: [1.05, 1.05, 1.05], offset: [0, 0, 0], power: [0.95, 0.95, 0.95], saturation: 0.02 },
  },
  vivid: {
    id: "grade_director_vivid", name: "Vivid (Director)",
    cdl: { slope: [1.04, 1.04, 1.04], offset: [0, 0, 0], power: [0.97, 0.97, 0.97], saturation: 1.25 },
  },
  natural: {
    id: "grade_director_natural", name: "Natural (Director)",
    cdl: { slope: [1.0, 1.0, 1.0], offset: [0, 0, 0], power: [1.0, 1.0, 1.0], saturation: 0.95 },
  },
  cinematic: {
    id: "grade_director_cinematic", name: "Cinematic (Director)",
    cdl: { slope: [1.02, 1.0, 0.98], offset: [-0.015, -0.01, 0], power: [1.03, 1.03, 1.03], saturation: 0.92 },
  },
};

const GENRES: Record<string, { bpm: number; key: string; instrument: string; chords: number[][] }> = {
  lofi: { bpm: 82, key: "F major", instrument: "rhodes", chords: [[53, 57, 60, 64], [52, 55, 59, 62], [50, 53, 57, 60], [48, 52, 55, 59]] },
  cinematic: { bpm: 72, key: "D minor", instrument: "strings", chords: [[50, 53, 57], [46, 50, 53], [48, 52, 55], [45, 49, 52]] },
  upbeat: { bpm: 120, key: "C major", instrument: "synth-pluck", chords: [[48, 52, 55], [43, 47, 50], [45, 48, 52], [41, 45, 48]] },
  ambient: { bpm: 60, key: "A minor", instrument: "pad", chords: [[45, 52, 57], [41, 48, 53], [43, 50, 55], [40, 47, 52]] },
};

function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else merged.push({ ...iv });
  }
  return merged;
}

/** Map an original timeline time to post-cut time. Times inside a cut clamp
 *  to the cut's mapped start. */
function mapTime(t: number, cuts: Interval[]): number {
  let shift = 0;
  for (const cut of cuts) {
    if (t >= cut.end) shift += cut.end - cut.start;
    else if (t > cut.start) return cut.start - shift;
    else break;
  }
  return t - shift;
}

export class BuiltinBrain implements Brain {
  name = "builtin-rules";
  kind = "builtin" as const;
  status = { available: true, invoked: true, detail: "Rule-based, on-device, no key or model required." };
  #opts: Required<Omit<BuiltinBrainOptions, "craft" | "preset">>;
  #craft: ResolvedCraft;
  constructor(opts: BuiltinBrainOptions = {}) {
    this.#craft = resolveCraft({ ...opts.craft, preset: opts.preset ?? opts.craft?.preset });
    this.#opts = {
      minSilenceMs: opts.minSilenceMs ?? 400,
      // Pause floor: keep a human breath (120-450ms residual), never zero.
      padMs: Math.max(60, Math.min(225, opts.padMs ?? this.#craft.pauseFloorMs / 2)),
      fillerWords: (opts.fillerWords ?? ["um", "uh", "erm"]).map((w) => w.toLowerCase()),
      punchInScale: Math.max(1.1, Math.min(1.3, opts.punchInScale ?? 1.15)),
      targetLufs: opts.targetLufs ?? this.#craft.socialLufs,
      removeAllFiller: opts.removeAllFiller ?? false,
    };
  }

  get craft(): ResolvedCraft {
    return this.#craft;
  }

  plan(prompt: string, summary: ProjectSummary): PlanStep[] {
    const p = ` ${prompt.toLowerCase()} `;
    const has = (...words: string[]) => words.some((w) => p.includes(w));
    const wantCleanup = has("clean", "talking head", "talking-head", "podcast", "silence", "filler", "tighten", "remove pauses", "cut pauses");
    const wantCaptions = has("caption", "subtitle", "karaoke");
    const wantPunch = has("punch", "zoom") || wantCleanup;
    const wantGrade = has("grade", "colour", "color", "look", "teal", "warm", "cool", "mono", "vivid", "cinematic", "lut");
    const wantMusic = has("music", "score", "soundtrack", "lofi", "lo-fi", "beat", "ambient");
    const wantLoudness = has("loud", "normali", "lufs") || wantCleanup;
    const variants = this.#variants(p, has);
    const steps: PlanStep[] = [];

    const videoTracks = summary.tracks.filter((t) => t.kind === "video");
    const existingIds = new Set<string>();
    for (const t of summary.tracks) { existingIds.add(t.id); for (const c of t.clips) existingIds.add(c.id); }
    const freshId = (base: string) => {
      let id = base;
      while (existingIds.has(id)) id += "_d";
      existingIds.add(id);
      return id;
    };

    // ---- Cleanup: derive cut intervals, transform every track. ----
    let cuts: Interval[] = [];
    let working: WorkingClip[] = videoTracks.flatMap((t) =>
      t.clips.map((c) => ({
        trackId: t.id, clipId: c.id, startMs: c.startMs, durationMs: c.durationMs,
        hasScaleKf: (c.keyframes ?? []).some((k) => k.property === "scale"),
        hasCaption: c.captionText !== undefined,
        hasFocalKf: (c.keyframes ?? []).some((k) => k.property === "reframe.focalX" || k.property === "reframe.focalY"),
      })),
    );
    let newDurationMs = summary.durationMs;

    // When captions will be regenerated from the transcript, cleanup must
    // not also transform the old caption clips: regeneration removes the
    // originals by id and adds fresh cues, so transforming them first
    // would make the captions step remove ids that no longer exist.
    const regenerateCaptions = wantCaptions && /regenerate|redo|replace/.test(p)
      && summary.tracks.some((tr) => tr.kind === "video"
        && tr.clips.some((c) => (c.words?.length ?? 0) > 0 || c.captionText));
    if (wantCleanup) {
      const removeAllFiller = this.#opts.removeAllFiller || has("remove filler", "cut filler", "no filler");
      cuts = this.#cutIntervals(summary, videoTracks, removeAllFiller);
      // Restraint budget: over-cutting is the loudest AI tell. Keep the
      // longest cuts, drop the rest, and flag the step for review.
      const budget = Math.max(1, Math.ceil(this.#craft.maxCutsPerMinute * (summary.durationMs / 60_000)));
      let droppedCuts = 0;
      if (cuts.length > budget) {
        droppedCuts = cuts.length - budget;
        cuts = [...cuts].sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, budget)
          .sort((a, b) => a.start - b.start);
      }
      if (cuts.length === 0) {
        steps.push({
          id: "cleanup", title: "Talking-head cleanup", ops: [],
          requires: ["asr"],
          deferredReason: "No word timings or labelled silence/filler clips found, so there is nothing safe to cut yet. Transcribe first (ASR), then re-run cleanup.",
          params: { minSilenceMs: this.#opts.minSilenceMs, padMs: this.#opts.padMs, preset: this.#craft.preset },
          confidence: 0,
        });
      } else {
        const { ops, working: after } = this.#applyCuts(summary, cuts, freshId, { skipCaptionTracks: regenerateCaptions });
        working = after;
        newDurationMs = mapTime(summary.durationMs, cuts);
        const cutMs = cuts.reduce((n, c) => n + (c.end - c.start), 0);
        steps.push({
          id: "cleanup", title: "Talking-head cleanup: cut silence & filler", ops,
          rationale: `${cuts.length} cut(s) remove ${cutMs}ms, keeping a ${this.#opts.padMs * 2}ms breath at each join; every track is re-timed so captions/audio stay in sync.${droppedCuts ? ` Restraint budget (${this.#craft.maxCutsPerMinute} cuts/min, ${this.#craft.preset}) dropped ${droppedCuts} smaller cut(s).` : ""}`,
          params: {
            cuts, cutMs, minSilenceMs: this.#opts.minSilenceMs, padMs: this.#opts.padMs,
            pauseFloorMs: this.#opts.padMs * 2, preset: this.#craft.preset,
            restraint: { maxCutsPerMinute: this.#craft.maxCutsPerMinute, budget, droppedCuts },
            jlCutMs: 240,
          },
          confidence: droppedCuts ? 0.6 : 0.9,
          needsReview: droppedCuts > 0,
        });
      }
    }

    // ---- Captions from word timings (re-timed through any cuts). ----
    if (wantCaptions) steps.push(this.#captionsStep(p, summary, cuts, freshId, working, newDurationMs));

    // ---- Punch-in keyframes on the working video clips. ----
    if (wantPunch && working.length > 0) {
      const ops: Op[] = [];
      // Restraint: punch-ins are emphasis, not wallpaper. Budget per minute,
      // and vary the scale so every cut is not the same zoom.
      const punchBudget = Math.max(2, Math.ceil(this.#craft.maxPunchInsPerMinute * (newDurationMs / 60_000)));
      const scales = [this.#opts.punchInScale - 0.05, this.#opts.punchInScale, this.#opts.punchInScale + 0.05]
        .map((v) => Math.max(1.1, Math.min(1.3, Number(v.toFixed(2)))));
      let punched = 0;
      for (const clip of working) {
        if (clip.hasScaleKf || clip.durationMs < 4000 || punched >= punchBudget) continue;
        const scale = scales[punched % scales.length];
        punched += 1;
        const inAt = Math.min(2000, Math.floor(clip.durationMs / 3));
        const outAt = Math.min(4000, clip.durationMs - 500);
        ops.push(
          { type: "timeline.addKeyframe", trackId: clip.trackId, clipId: clip.clipId, keyframe: { atMs: 0, property: "scale", value: 1, easing: "ease-in-out" } },
          { type: "timeline.addKeyframe", trackId: clip.trackId, clipId: clip.clipId, keyframe: { atMs: inAt, property: "scale", value: scale, easing: "ease-in-out" } },
          { type: "timeline.addKeyframe", trackId: clip.trackId, clipId: clip.clipId, keyframe: { atMs: outAt, property: "scale", value: 1, easing: "ease-in-out" } },
        );
      }
      steps.push(ops.length > 0
        ? {
            id: "punch-in", title: `Punch in on emphasis (${punched} clip(s), varied 110-120%)`, ops,
            params: { scale: this.#opts.punchInScale, punchIns: punched, maxPunchInsPerMinute: this.#craft.maxPunchInsPerMinute },
            confidence: 0.75,
          }
        : { id: "punch-in", title: "Punch in on emphasis", ops: [], deferredReason: "No video clip is long enough (>=4s) without existing scale keyframes.", confidence: 0 });
    }

    // ---- Colour grade. ----
    if (wantGrade) {
      const presetName = ["teal", "warm", "cool", "mono", "vivid", "cinematic", "natural"].find((n) => p.includes(n));
      const base = GRADE_PRESETS[presetName === "teal" ? "teal-orange"
        : presetName ?? (this.#craft.preset === "cinematic" ? "cinematic" : "natural")];
      // Skin protection: cap global saturation so skin never goes orange.
      const grade: ColourIR = {
        ...base,
        cdl: { ...base.cdl, saturation: Math.min(base.cdl.saturation, this.#craft.maxGradeSaturation) },
        lut: base.lut ? { ...base.lut, intensity: Math.min(base.lut.intensity, this.#craft.maxLutIntensity) } : undefined,
      };
      const ops: Op[] = [{ type: "colour.upsertGrade", grade }];
      for (const clip of working) ops.push({ type: "colour.applyToClip", trackId: clip.trackId, clipId: clip.clipId, gradeId: grade.id });
      steps.push({
        id: "grade", title: `Apply ${grade.name} grade`, ops,
        rationale: working.length ? `Applied to ${working.length} video clip(s). Saturation capped at ${this.#craft.maxGradeSaturation} to protect skin tones; balance/match shots before judging the look.` : "Grade added; no video clips to apply it to yet.",
        params: { gradeId: grade.id, skinToneProtection: true, maxSaturation: this.#craft.maxGradeSaturation, maxLutIntensity: this.#craft.maxLutIntensity },
        confidence: 0.65, needsReview: true,
      });
    }

    // ---- Reframe variants: focal keyframes on the picture clips, which
    // is what the renderer actually reads for crop fit. ----
    if (variants.length > 0) {
      const ops: Op[] = [];
      const variantParams: Record<string, unknown>[] = [];
      for (const v of variants) {
        const targetAspect = v.width / v.height;
        const cropScale = targetAspect < summary.timeline.aspect
          ? Number((summary.timeline.aspect / targetAspect).toFixed(3)) : 1;
        variantParams.push({ variant: v.label, width: v.width, height: v.height, cropScale });
      }
      for (const clip of working) {
        if (clip.hasFocalKf) continue;
        ops.push(
          { type: "timeline.addKeyframe", trackId: clip.trackId, clipId: clip.clipId, keyframe: { atMs: 0, property: "reframe.focalX", value: 0.5 } },
          { type: "timeline.addKeyframe", trackId: clip.trackId, clipId: clip.clipId, keyframe: { atMs: 0, property: "reframe.focalY", value: 0.5 } },
        );
      }
      steps.push(ops.length > 0
        ? {
            id: "reframe", title: `Reframe variants (${variants.map((v) => v.label).join(", ")})`, ops,
            rationale: "Centre focal point (reframe.focalX/Y keyframes on each picture clip, the renderer's crop-fit input; no subject tracking yet, so flagged for review); the export job renders one deliverable per variant from the same timeline.",
            params: { variants: variantParams, trackingConfidence: null },
            confidence: 0.65, needsReview: true,
          }
        : { id: "reframe", title: "Reframe variants", ops: [], deferredReason: working.length === 0 ? "No picture clips to reframe yet." : "Picture clips already carry reframe focal keyframes.", params: { variants: variantParams }, confidence: 0 });
    }

    // ---- Music score. ----
    if (wantMusic) steps.push(this.#musicStep(p, summary, newDurationMs));

    // ---- Loudness: honest deferred step (no gain op exists in the IR). ----
    if (wantLoudness) {
      const match = p.match(/-(\d{1,2}(?:\.\d+)?)\s*lufs/);
      const targetLufs = match ? -Number(match[1]) : has("podcast") ? this.#craft.podcastLufs : this.#opts.targetLufs;
      steps.push({
        id: "loudness", title: `Normalise loudness to ${targetLufs} LUFS`, ops: [],
        requires: ["audio-engine"],
        deferredReason: "The IR has no gain/normalise op; the render/export job applies loudness normalisation and QC verifies it against this target.",
        params: { targetLufs, truePeakCeilingDbtp: this.#craft.truePeakCeilingDbtp },
        confidence: 0.95,
      });
    }

    if (steps.length === 0) {
      steps.push({
        id: "no-match", title: "No builtin recipe matched", ops: [],
        confidence: 0,
        deferredReason: "The builtin brain handles: talking-head cleanup, captions, punch-in, grade/look, reframe variants (9:16, 1:1, 16:9), music score, loudness. For open-ended direction, use a coding tool over MCP or a local/API brain.",
      });
    }
    return steps;
  }

  #variants(p: string, has: (...w: string[]) => boolean): { label: string; width: number; height: number }[] {
    const all = [
      { label: "9:16", width: 1080, height: 1920 },
      { label: "1:1", width: 1080, height: 1080 },
      { label: "16:9", width: 1920, height: 1080 },
    ];
    if (has("variant", "deliverable", "all formats", "every format")) return all;
    const picked = all.filter((v) => p.includes(v.label));
    if (picked.length > 0) return picked;
    if (has("vertical", "shorts", "reel", "tiktok", "reframe")) return [all[0]];
    if (has("square")) return [all[1]];
    return [];
  }

  #cutIntervals(summary: ProjectSummary, videoTracks: SummaryTrack[], removeAllFiller = false): Interval[] {
    const { minSilenceMs, padMs, fillerWords } = this.#opts;
    const cuts: Interval[] = [];
    // Filler density: in long-form, keep ~1 filler per 45s — a speaker with
    // zero fillers sounds robotic. Shorts / explicit removal go near-zero.
    const preserve = this.#craft.preserveFillerDensity && !removeAllFiller && summary.durationMs >= 60_000;
    let fillersToKeep = preserve ? Math.ceil(summary.durationMs / 45_000) : 0;
    for (const track of videoTracks) {
      const clips = [...track.clips].sort((a, b) => a.startMs - b.startMs);
      clips.forEach((clip, i) => {
        if (i === 0 && clip.startMs >= 250) cuts.push({ start: 0, end: clip.startMs });
        const next = clips[i + 1];
        if (next) {
          const gapStart = clip.startMs + clip.durationMs;
          if (next.startMs - gapStart > minSilenceMs) cuts.push({ start: gapStart, end: next.startMs });
        }
        if (/^(silence|filler|um|uh|erm|pause)$/i.test(clip.label ?? "")) {
          cuts.push({ start: clip.startMs, end: clip.startMs + clip.durationMs });
          return;
        }
        const words = [...(clip.words ?? [])].sort((a, b) => a.startMs - b.startMs);
        words.forEach((word, wi) => {
          if (fillerWords.includes(word.text.toLowerCase().replace(/[^a-z]/g, ""))) {
            if (fillersToKeep > 0) { fillersToKeep -= 1; }
            else cuts.push({
              start: clip.startMs + Math.max(0, word.startMs - 40),
              end: clip.startMs + Math.min(clip.durationMs, word.endMs + 40),
            });
          }
          const nextWord = words[wi + 1];
          if (nextWord && nextWord.startMs - word.endMs > minSilenceMs) {
            cuts.push({
              start: clip.startMs + word.endMs + padMs,
              end: clip.startMs + nextWord.startMs - padMs,
            });
          }
        });
      });
    }
    return mergeIntervals(cuts).filter((c) => c.end - c.start >= 120);
  }

  /** Transform every track through the cuts: remove affected clips, move
   *  shifted-only clips (ascending, so nothing transiently overlaps), then
   *  add the surviving segments. applyOps validates after each op, so this
   *  ordering is what keeps the batch legal. */
  #applyCuts(
    summary: ProjectSummary, cuts: Interval[], freshId: (base: string) => string,
    opts: { skipCaptionTracks?: boolean } = {},
  ): { ops: Op[]; working: WorkingClip[] } {
    const removes: Op[] = [];
    const moves: { startMs: number; op: Op }[] = [];
    const adds: Op[] = [];
    const audioSegments: { trackId: string; clip: Clip }[] = [];
    const working: WorkingClip[] = [];

    for (const track of summary.tracks) {
      if (opts.skipCaptionTracks && track.kind === "caption") continue;
      for (const clip of track.clips) {
        const start = clip.startMs;
        const end = clip.startMs + clip.durationMs;
        const hit = cuts.some((c) => c.start < end && c.end > start);
        const shift = start - mapTime(start, cuts);
        if (!hit && shift === 0) {
          if (track.kind === "video") working.push({ trackId: track.id, clipId: clip.id, startMs: start, durationMs: clip.durationMs, hasScaleKf: (clip.keyframes ?? []).some((k) => k.property === "scale"), hasCaption: clip.captionText !== undefined, hasFocalKf: (clip.keyframes ?? []).some((k) => k.property.startsWith("reframe.focal")) });
          continue;
        }
        if (!hit) {
          moves.push({ startMs: start, op: { type: "timeline.moveClip", trackId: track.id, clipId: clip.id, startMs: start - shift } });
          if (track.kind === "video") working.push({ trackId: track.id, clipId: clip.id, startMs: start - shift, durationMs: clip.durationMs, hasScaleKf: (clip.keyframes ?? []).some((k) => k.property === "scale"), hasCaption: clip.captionText !== undefined, hasFocalKf: (clip.keyframes ?? []).some((k) => k.property.startsWith("reframe.focal")) });
          continue;
        }
        removes.push({ type: "timeline.removeClip", trackId: track.id, clipId: clip.id });
        // Surviving ranges of this clip after subtracting cuts.
        let ranges: Interval[] = [{ start, end }];
        for (const cut of cuts) {
          ranges = ranges.flatMap((r) => {
            if (cut.end <= r.start || cut.start >= r.end) return [r];
            const out: Interval[] = [];
            if (cut.start > r.start) out.push({ start: r.start, end: cut.start });
            if (cut.end < r.end) out.push({ start: cut.end, end: r.end });
            return out;
          });
        }
        ranges.filter((r) => r.end - r.start >= 40).forEach((range, segIndex) => {
          const offset = range.start - start;
          const durationMs = range.end - range.start;
          const segId = freshId(`${clip.id}_seg${segIndex + 1}`);
          const seg: Clip = {
            id: segId,
            assetId: clip.assetId,
            startMs: mapTime(range.start, cuts),
            durationMs,
            inMs: clip.inMs !== undefined || clip.assetId ? (clip.inMs ?? 0) + offset : undefined,
            label: clip.label,
            opacity: clip.opacity,
            gainDb: clip.gainDb,
            gradeId: clip.gradeId,
            keyframes: (clip.keyframes ?? [])
              .filter((k) => k.atMs >= offset && k.atMs <= offset + durationMs)
              .map((k) => ({ ...k, atMs: k.atMs - offset })),
          };
          if (clip.captionText !== undefined || clip.words) {
            const segWords = (clip.words ?? [])
              .filter((w) => w.startMs >= offset && w.endMs <= offset + durationMs)
              .map((w) => ({ text: w.text, startMs: w.startMs - offset, endMs: w.endMs - offset }));
            seg.caption = {
              text: segWords.length ? segWords.map((w) => w.text).join(" ") : clip.captionText ?? "",
              words: segWords.length ? segWords : undefined,
            };
            if (!seg.caption.text) delete seg.caption;
          }
          if (seg.keyframes && seg.keyframes.length === 0) delete seg.keyframes;
          adds.push({ type: "timeline.addClip", trackId: track.id, clip: seg });
          if (track.kind === "audio") audioSegments.push({ trackId: track.id, clip: seg });
          if (track.kind === "video") {
            working.push({ trackId: track.id, clipId: segId, startMs: seg.startMs, durationMs, hasScaleKf: (seg.keyframes ?? []).some((k) => k.property === "scale"), hasCaption: seg.caption !== undefined, hasFocalKf: (seg.keyframes ?? []).some((k) => k.property.startsWith("reframe.focal")) });
          }
        });
      }
    }
    moves.sort((a, b) => a.startMs - b.startMs);
    working.sort((a, b) => a.startMs - b.startMs);
    // J/L cuts as real audio timing: alternate shifting each joined audio
    // segment 240ms earlier (J: next sound leads the picture cut) or later
    // (L: previous sound trails over it). The renderer mixes audio clips
    // at their startMs, so the shift is audible; an inert marker keyframe
    // would not be. The final segment's tail is trimmed on an L shift so
    // the timeline does not grow past the picture.
    const byTrack = new Map<string, Clip[]>();
    for (const seg of audioSegments) {
      const list = byTrack.get(seg.trackId) ?? [];
      list.push(seg.clip);
      byTrack.set(seg.trackId, list);
    }
    for (const clips of byTrack.values()) {
      clips.sort((a, b) => a.startMs - b.startMs);
      clips.slice(1).forEach((clip, i) => {
        if (clip.durationMs <= 480) return;
        if (i % 2 === 0) {
          clip.startMs = Math.max(0, clip.startMs - 240); // J lead
        } else {
          clip.startMs += 240; // L trail
          if (clip === clips[clips.length - 1]) clip.durationMs -= 240;
        }
      });
    }
    return { ops: [...removes, ...moves.map((m) => m.op), ...adds], working };
  }

  #captionsStep(
    p: string, summary: ProjectSummary, cuts: Interval[], freshId: (b: string) => string,
    working: WorkingClip[] = [], timelineEndMs: number = summary.durationMs,
  ): PlanStep {
    const captionTrack = summary.tracks.find((t) => t.kind === "caption");
    const regenerate = /regenerate|redo|replace/.test(p);
    if (captionTrack && captionTrack.clips.length > 0 && !regenerate) {
      return {
        id: "captions", title: "Captions", ops: [],
        deferredReason: `${captionTrack.clips.length} caption clip(s) already exist; say "regenerate captions" to replace them.`,
        params: { existing: captionTrack.clips.length },
      };
    }
    // Collect words (absolute, mapped through cuts) from video clips.
    const words: { text: string; startMs: number; endMs: number }[] = [];
    const textClips: { text: string; startMs: number; durationMs: number }[] = [];
    for (const track of summary.tracks.filter((t) => t.kind === "video")) {
      for (const clip of track.clips) {
        if (clip.words?.length) {
          for (const w of clip.words) {
            const s = mapTime(clip.startMs + w.startMs, cuts);
            const e = mapTime(clip.startMs + w.endMs, cuts);
            if (e > s) words.push({ text: w.text, startMs: s, endMs: e });
          }
        } else if (clip.captionText) {
          textClips.push({ text: clip.captionText, startMs: mapTime(clip.startMs, cuts), durationMs: clip.durationMs });
        }
      }
    }
    if (words.length === 0 && textClips.length === 0) {
      return {
        id: "captions", title: "Generate captions", ops: [], requires: ["asr"],
        deferredReason: "No transcript/word timings in the project yet. Transcribe first (ASR), then captions can be generated on-device.",
        confidence: 0,
      };
    }
    const ops: Op[] = [];
    let trackId = captionTrack?.id;
    if (!trackId) {
      trackId = freshId("track_captions");
      ops.push({ type: "timeline.addTrack", track: { id: trackId, kind: "caption", name: "Captions", clips: [] } });
    } else if (regenerate) {
      for (const clip of captionTrack?.clips ?? []) ops.push({ type: "timeline.removeClip", trackId, clipId: clip.id });
    }
    // The caption track becomes the displayed captions; clear the same
    // transcript text off picture clips or the renderer (which collects
    // captions from video clips too) burns every cue in twice.
    for (const clip of working) {
      if (clip.hasCaption) ops.push({ type: "timeline.clearCaption", trackId: clip.trackId, clipId: clip.clipId });
    }
    const groups: { text: string; startMs: number; endMs: number; words: typeof words }[] = [];
    if (words.length > 0) {
      // Professional segmentation: phrase boundaries, CPS/duration budgets,
      // profile by aspect (vertical = social safe zone, else broadcast).
      const profile = summary.timeline.width < summary.timeline.height ? "social-vertical" as const : "broadcast" as const;
      for (const cue of segmentWordsIntoCues(words, { profile })) {
        groups.push({ text: cue.text, startMs: cue.startMs, endMs: cue.endMs, words: cue.words ?? [] });
      }
    } else {
      for (const tc of textClips) groups.push({ text: tc.text, startMs: tc.startMs, endMs: tc.startMs + tc.durationMs, words: [] });
    }
    groups.forEach((group, i) => {
      const nextStart = groups[i + 1]?.startMs;
      // Cue padding must not extend past the (post-cut) timeline end or
      // the caption track inflates the project duration.
      const endMs = Math.min(
        nextStart !== undefined ? Math.min(group.endMs, nextStart) : group.endMs,
        timelineEndMs,
      );
      let startMs = group.startMs;
      let durationMs = endMs - startMs;
      if (durationMs < 200) {
        // Under-duration final cue: pull the start back (not before the
        // previous cue) instead of pushing the end past the media.
        const floor = i > 0 ? groups[i - 1].endMs : 0;
        startMs = Math.max(floor, Math.min(startMs, endMs - 200));
        durationMs = Math.max(1, endMs - startMs);
      }
      ops.push({
        type: "timeline.addClip", trackId: trackId as string,
        clip: {
          id: freshId(`clip_caption_${i + 1}`),
          startMs, durationMs,
          caption: {
            text: group.text,
            words: group.words.length
              ? group.words.map((w) => ({ text: w.text, startMs: Math.max(0, w.startMs - startMs), endMs: Math.max(1, Math.min(w.endMs, startMs + durationMs) - startMs) }))
              : undefined,
          },
          keyframes: [{ atMs: 0, property: "captionY", value: 0.85 }],
        },
      });
    });
    return {
      id: "captions", title: `Generate ${groups.length} caption clip(s)`, ops,
      rationale: `Phrase-boundary segmentation (broadcast/social profile by aspect), >=0.83s cues at <=${this.#craft.captionTargetCps} CPS target, line-broken at clause boundaries, placed inside the safe area.`,
      params: { captionClips: groups.length, stylePack: "karaoke-captions", targetCps: this.#craft.captionTargetCps, maxCps: this.#craft.captionMaxCps },
      confidence: 0.9,
    };
  }

  #musicStep(p: string, summary: ProjectSummary, durationMs: number): PlanStep {
    const replace = /replace|new score|redo|regenerate/.test(p);
    if (summary.hasMusic && !replace) {
      return {
        id: "music", title: "Music score", ops: [],
        deferredReason: `Project already has music (${summary.music?.bpm}bpm); say "replace the music" to generate a new score.`,
      };
    }
    const genreName = p.includes("cinematic") ? "cinematic"
      : p.includes("ambient") ? "ambient"
      : /upbeat|pop|energetic/.test(p) ? "upbeat" : "lofi";
    const genre = GENRES[genreName];
    const beats = Math.max(16, Math.min(128, Math.ceil((durationMs / 1000) * (genre.bpm / 60) / 4) * 4));
    const bars = beats / 4;
    const padNotes: MusicIR["tracks"][number]["notes"] = [];
    const bassNotes: MusicIR["tracks"][number]["notes"] = [];
    for (let bar = 0; bar < bars; bar++) {
      const chord = genre.chords[bar % genre.chords.length];
      for (const pitch of chord) padNotes.push({ pitch, startBeat: bar * 4, durationBeats: 4, velocity: 64 });
      bassNotes.push({ pitch: chord[0] - 12, startBeat: bar * 4, durationBeats: 2, velocity: 80 });
      bassNotes.push({ pitch: chord[0] - 12, startBeat: bar * 4 + 2, durationBeats: 2, velocity: 72 });
    }
    const music: MusicIR = {
      bpm: genre.bpm, key: genre.key, timeSignature: [4, 4],
      tracks: [
        { id: "music_pad", name: `${genreName} chords`, kind: "midi", instrument: genre.instrument, gainDb: -12, notes: padNotes },
        { id: "music_bass", name: "Bass", kind: "midi", instrument: "bass", gainDb: -10, notes: bassNotes },
      ],
    };
    return {
      id: "music", title: `Generate ${genreName} score (${genre.bpm}bpm, ${genre.key})`,
      ops: [{ type: "music.set", music }],
      rationale: `${bars} bar(s) sized to the ${Math.round(durationMs / 1000)}s timeline; MIDI, so it stays editable and licence-clear.`,
      params: { genre: genreName, bpm: genre.bpm, key: genre.key, bars, duckDb: this.#craft.musicDuckDb },
      confidence: 0.6, needsReview: true,
    };
  }
}

export function builtinBrain(opts: BuiltinBrainOptions = {}): BuiltinBrain {
  return new BuiltinBrain(opts);
}
