/**
 * The QC gate: evaluateCraft aggregates every craft check over a plain,
 * decoupled CraftInput (seeded-defect friendly — no media files needed),
 * plus an adapter from a core-ir Project. Research §9: hard violations
 * block export or require explicit override; warnings are diff badges.
 */
import {
  getBudget, getPreset, PRESET_DEFAULT_FORMAT,
  type FormatName, type Orientation, type PresetName, type Violation,
} from "./presets.ts";
import {
  silenceFloorMs, validateCutPlan, type PauseContext, type PlannedCut,
} from "./editing.ts";
import {
  checkCaptions, checkColour, checkLoudness, checkPhoto,
  type CaptionCue, type ColourQcInput, type LoudnessInput,
  type LoudnessPlatform, type PhotoQcInput,
} from "./qc-media.ts";
import { assessHumanisation } from "./music.ts";
import type { MidiNote, Project } from "../../core-ir/src/index.ts";

export interface CraftInput {
  durationMs?: number;
  orientation?: Orientation;
  /** Shot durations, or shots with starts. */
  shotDurationsMs?: number[];
  shots?: Array<{ startMs: number; durationMs: number }>;
  cuts?: PlannedCut[];
  cutCount?: number;
  zoomPunches?: number | Array<{ atMs?: number; scale: number }>;
  patternInterruptCount?: number;
  sfxCount?: number;
  pauses?: Array<{ durationMs: number; context?: PauseContext }>;
  residualPausesMs?: number[];
  breaths?: Array<{ gainDb?: number; deleted?: boolean }>;
  breathCount?: number;
  fillers?: { removed: number; kept: number };
  fillerRemovalRatio?: number;
  wordsPerMinute?: number;
  silenceRatio?: number;
  captions?: CaptionCue[];
  colour?: ColourQcInput;
  photo?: PhotoQcInput;
  music?: {
    notes?: MidiNote[]; bpm?: number;
    duckDb?: number; speechToMusicDb?: number;
  };
  loudness?: LoudnessInput;
  broll?: Array<{ durationMs: number; motivation: "illustrate" | "evidence" | "reaction" | "transition" | "cover" }>;
  beatCuts?: { onBeat: number; total: number };
  /** Share of dialogue cuts that are J/L, 0-1 (from planJlCuts/jlShare). */
  jlShare?: number;
  subjectOutOfFramePct?: number;
  captionCoverFacePct?: number;
  avSyncOffsetMs?: number;
  blackFramesAtJoins?: number;
}

export interface CraftMetrics {
  cutDensityPerMin: number | null;
  minShotMs: number | null;
  shotLengthCv: number | null;
  zoomPunchesPerMin: number | null;
  captionCpsMax: number | null;
  silenceFloorViolations: number;
  minResidualPauseMs: number | null;
  skinDeviationDeg: number | null;
  lutIntensity: number | null;
  textureRetention: number | null;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  musicTimingStdDevMs: number | null;
  musicVelocityStdDev: number | null;
}

export interface CraftReport {
  pass: boolean;
  preset: PresetName;
  format: FormatName;
  hardBlocks: Violation[];
  warnings: Violation[];
  violations: Violation[];
  metrics: CraftMetrics;
}

export interface EvaluateOptions {
  preset?: PresetName;
  format?: FormatName;
  platform?: LoudnessPlatform;
}

/** Paths of non-finite numbers in the input (probe failures). Subtrees
 *  checked by qc-media (captions/colour/photo/loudness) flag their own. */
function nonFinitePaths(value: unknown, path: string, out: string[]): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) out.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => nonFinitePaths(v, `${path}[${i}]`, out));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (path === "input" && ["captions", "colour", "photo", "loudness"].includes(k)) continue;
      nonFinitePaths(v, `${path}.${k}`, out);
    }
  }
}

export function evaluateCraft(input: CraftInput, opts: EvaluateOptions = {}): CraftReport {
  const presetName = opts.preset ?? "natural";
  const format = opts.format ?? PRESET_DEFAULT_FORMAT[presetName];
  const preset = getPreset(presetName);
  const budget = getBudget(format);
  const violations: Violation[] = [];
  // A failed measurement (NaN/Infinity) must fail the gate: comparisons
  // with NaN are all false, so thresholds alone would pass it.
  const invalidPaths: string[] = [];
  nonFinitePaths(input, "input", invalidPaths);
  for (const path of invalidPaths) {
    violations.push({
      code: "qc.invalid-measurement", severity: "hard",
      message: `Measurement ${path} is not finite; a failed probe must not pass QC — re-measure before export.`,
    });
  }
  const minutes = input.durationMs && Number.isFinite(input.durationMs)
    ? input.durationMs / 60000 : null;
  // Pacing restraint is the STRICTER of format budget and taste preset:
  // choosing Cinematic must not silently drop its caps to the montage
  // budget (30 cuts/min, 600 ms shots, 4 zooms/min).
  const stricterMax = (budgetValue: number | null, presetValue: number) =>
    budgetValue === null ? presetValue : Math.min(budgetValue, presetValue);
  const maxCutsPerMin = stricterMax(budget.maxCutsPerMin, preset.cutDensityPerMin.max);
  const minShotFloorMs = Math.max(budget.minShotMs ?? 0, preset.minShotMs);
  const maxZoomPerMin = stricterMax(budget.maxZoomPunchesPerMin, preset.zoom.maxPunchesPerMin);
  const shotCvFloor = Math.max(budget.shotLengthCvMin, preset.shotLengthCvMin);
  const jlShareFloor = Math.max(budget.jlCutShareMin, preset.jlCutShareTarget);
  const patternIntervalFloorMs = Math.max(
    budget.patternInterruptMinIntervalMs ?? 0, preset.patternInterruptMinIntervalMs);
  const sfxCapPerMin = stricterMax(budget.sfxPerMinMax, preset.sfxPerMinMax);
  const metrics: CraftMetrics = {
    cutDensityPerMin: null, minShotMs: null, shotLengthCv: null,
    zoomPunchesPerMin: null, captionCpsMax: null, silenceFloorViolations: 0,
    minResidualPauseMs: null, skinDeviationDeg: null, lutIntensity: null,
    textureRetention: null, integratedLufs: null, truePeakDbtp: null,
    musicTimingStdDevMs: null, musicVelocityStdDev: null,
  };

  /* ---- pacing: cut density, shot length, rhythm variance (§§1.1, 9) ---- */
  const shotDurations = input.shotDurationsMs
    ?? input.shots?.map((s) => s.durationMs);
  const cutCount = input.cutCount ?? input.cuts?.length
    ?? (shotDurations ? Math.max(0, shotDurations.length - 1) : undefined);
  if (cutCount !== undefined && minutes) {
    metrics.cutDensityPerMin = cutCount / minutes;
    const maxCuts = maxCutsPerMin;
    if (metrics.cutDensityPerMin > maxCuts) violations.push({
      code: "edit.cut-density", severity: metrics.cutDensityPerMin > maxCuts * 1.5 ? "hard" : "warn",
      message: `${metrics.cutDensityPerMin.toFixed(1)} cuts/min over the ${presetName}/${format} cap of ${maxCuts}; the most powerful decision is often refusing to cut.`,
      value: metrics.cutDensityPerMin, limit: maxCuts });
  }
  if (shotDurations?.length) {
    metrics.minShotMs = Math.min(...shotDurations);
    const mean = shotDurations.reduce((a, b) => a + b, 0) / shotDurations.length;
    const sd = Math.sqrt(shotDurations.reduce((a, d) => a + (d - mean) ** 2, 0) / shotDurations.length);
    metrics.shotLengthCv = mean > 0 ? sd / mean : 0;
    if (metrics.minShotMs < minShotFloorMs) violations.push({
      code: "edit.shot-too-short", severity: metrics.minShotMs < minShotFloorMs / 2 ? "hard" : "warn",
      message: `Shortest shot ${metrics.minShotMs} ms under the ${presetName}/${format} floor of ${minShotFloorMs} ms.`,
      value: metrics.minShotMs, limit: minShotFloorMs });
    if (shotDurations.length >= 5 && metrics.shotLengthCv < shotCvFloor) violations.push({
      code: "edit.uniform-rhythm", severity: "warn",
      message: `Shot-length CV ${metrics.shotLengthCv.toFixed(2)} under ${shotCvFloor}; uniform lengths read as slideshow/AI. Vary by section.`,
      value: metrics.shotLengthCv, limit: shotCvFloor });
    let run = 1;
    for (let i = 1; i < shotDurations.length; i++) {
      run = Math.abs(shotDurations[i] - shotDurations[i - 1]) <= shotDurations[i - 1] * 0.1 ? run + 1 : 1;
      if (run >= 5) {
        violations.push({ code: "edit.uniform-run", severity: "warn", index: i,
          message: `Run of ${run} shots within ±10% of the same length; break the pattern.`, value: run, limit: 5 });
        break;
      }
    }
  }
  // Skip cut-plan scoring when it contains non-finite scores (already a
  // hard invalid-measurement above; scoreCut would throw instead).
  if (input.cuts?.length && !invalidPaths.some((path) => path.startsWith("input.cuts"))) {
    violations.push(...validateCutPlan(input.cuts).violations);
  }
  if (input.jlShare !== undefined && Number.isFinite(input.jlShare) && jlShareFloor > 0
      && input.jlShare < jlShareFloor) violations.push({
    code: "edit.straight-cut-only", severity: "warn",
    message: `Only ${(input.jlShare * 100).toFixed(0)}% J/L cuts (target ≥${jlShareFloor * 100}%); straight-cut-only timelines sound mechanical.`,
    value: input.jlShare, limit: jlShareFloor });
  if (input.beatCuts && input.beatCuts.total > 0) {
    const share = input.beatCuts.onBeat / input.beatCuts.total;
    if (share > budget.beatCutShareMax) violations.push({
      code: "edit.every-beat", severity: "warn",
      message: `${(share * 100).toFixed(0)}% of cuts exactly on beat (max ${budget.beatCutShareMax * 100}%); cut on phrase changes, offset some 2-6 frames early.`,
      value: share, limit: budget.beatCutShareMax });
  }

  /* ---- zoom / pattern interrupts / SFX restraint (§§1.7, 1.9, 9) ---- */
  const punchCount = typeof input.zoomPunches === "number"
    ? input.zoomPunches : input.zoomPunches?.length;
  if (punchCount !== undefined && minutes) {
    metrics.zoomPunchesPerMin = punchCount / minutes;
    if (metrics.zoomPunchesPerMin > maxZoomPerMin) violations.push({
      code: "edit.zoom-punches", severity: "warn",
      message: `${metrics.zoomPunchesPerMin.toFixed(1)} zoom punches/min over the ${presetName}/${format} cap of ${maxZoomPerMin}; same zoom on every cut emphasises nothing.`,
      value: metrics.zoomPunchesPerMin, limit: maxZoomPerMin });
  }
  if (Array.isArray(input.zoomPunches)) {
    input.zoomPunches.forEach((p, index) => {
      if (p.scale > 1 && p.scale < preset.zoom.punchInMinScale) violations.push({
        code: "edit.framing-delta", severity: "warn", index, atMs: p.atMs,
        message: `Punch-in ×${p.scale.toFixed(2)} is <10% from the wide; reads as a dropped frame. Use 110-120% or stay wide.`,
        value: p.scale, limit: preset.zoom.punchInMinScale });
      if (p.scale > preset.zoom.maxScale) violations.push({
        code: "edit.zoom-too-strong", severity: "warn", index, atMs: p.atMs,
        message: `Zoom ×${p.scale.toFixed(2)} over the ${presetName} ceiling ×${preset.zoom.maxScale}; reserve 130%+ for the key line.`,
        value: p.scale, limit: preset.zoom.maxScale });
    });
  }
  if (input.patternInterruptCount !== undefined && input.durationMs
      && Number.isFinite(input.durationMs) && input.patternInterruptCount > 0) {
    const interval = input.durationMs / input.patternInterruptCount;
    if (interval < patternIntervalFloorMs) violations.push({
      code: "edit.pattern-interrupts", severity: "warn",
      message: `Pattern interrupt every ${(interval / 1000).toFixed(1)} s (budget ≥${patternIntervalFloorMs / 1000} s for ${presetName}/${format}); overuse destroys trust.`,
      value: interval, limit: patternIntervalFloorMs });
  }
  if (input.sfxCount !== undefined && minutes
      && input.sfxCount / minutes > sfxCapPerMin) violations.push({
    code: "edit.sfx-density", severity: "warn",
    message: `${(input.sfxCount / minutes).toFixed(1)} SFX/min over the ${presetName}/${format} cap of ${sfxCapPerMin} (whooshes ≤2/min).`,
    value: input.sfxCount / minutes, limit: sfxCapPerMin });

  /* ---- silence, breaths, fillers, speech rate (§§1.6, 1.7) ---- */
  const pauses = input.pauses
    ?? input.residualPausesMs?.map((durationMs) => ({ durationMs, context: undefined }));
  if (pauses?.length) {
    metrics.minResidualPauseMs = Math.min(...pauses.map((p) => p.durationMs));
    pauses.forEach((pause, index) => {
      const floor = silenceFloorMs(pause.context ?? "sentence", { format });
      if (pause.durationMs < floor) {
        metrics.silenceFloorViolations++;
        violations.push({
          code: "edit.silence-annihilated",
          severity: pause.durationMs < floor / 2 ? "hard" : "warn", index,
          message: pause.durationMs === 0
            ? `Pause ${index} cut to zero; leave a few tenths, never zero (floor ${floor} ms for ${pause.context ?? "sentence"}).`
            : `Pause ${index} is ${pause.durationMs} ms, under the ${floor} ms residual floor (${pause.context ?? "sentence"}).`,
          value: pause.durationMs, limit: floor });
      }
    });
  }
  if (input.breaths?.length) {
    const deleted = input.breaths.filter((b) => b.deleted).length;
    if (deleted > 0) violations.push({
      code: "edit.breaths-deleted", severity: deleted === input.breaths.length ? "hard" : "warn",
      message: `${deleted}/${input.breaths.length} breaths deleted; attenuate loud breaths -6..-10 dB instead — no breaths = robotic, anxious speaker.`,
      value: deleted, limit: 0 });
    input.breaths.forEach((b, index) => {
      if (b.gainDb !== undefined && b.gainDb < budget.silence.breathAttenuationDb.min) violations.push({
        code: "edit.breath-over-attenuated", severity: "warn", index,
        message: `Breath ${index} attenuated ${b.gainDb} dB (window ${budget.silence.breathAttenuationDb.min}..${budget.silence.breathAttenuationDb.max} dB).`,
        value: b.gainDb, limit: budget.silence.breathAttenuationDb.min });
    });
  } else if (input.breathCount === 0 && (format === "talking-head" || format === "podcast")) {
    violations.push({ code: "edit.no-breaths", severity: "warn",
      message: "Zero breaths in a speech edit; suspiciously clean — breaths are human.", value: 0, limit: 1 });
  }
  const fillerRatio = input.fillerRemovalRatio
    ?? (input.fillers && input.fillers.removed + input.fillers.kept > 0
      ? input.fillers.removed / (input.fillers.removed + input.fillers.kept) : undefined);
  if (fillerRatio !== undefined && fillerRatio > budget.filler.maxRemovalRatio) violations.push({
    code: "edit.filler-density", severity: "warn",
    message: `${(fillerRatio * 100).toFixed(0)}% of fillers removed (cap ${budget.filler.maxRemovalRatio * 100}% for ${format}); isolated "um" is human, clusters go.`,
    value: fillerRatio, limit: budget.filler.maxRemovalRatio });
  if (input.fillers && input.fillers.kept === 0 && input.fillers.removed > 0
      && budget.filler.keepPer45s > 0
      && (input.durationMs ?? 0) >= 90000) violations.push({
    code: "edit.filler-zero", severity: "warn",
    message: "Zero fillers kept in long-form speech; suspiciously clean.", value: 0, limit: 1 });
  if (input.wordsPerMinute !== undefined && budget.wpmRange
      && (input.wordsPerMinute > budget.wpmRange.max || input.wordsPerMinute < budget.wpmRange.min)) {
    violations.push({ code: "edit.speech-rate", severity: "warn",
      message: `${input.wordsPerMinute} wpm outside the ${budget.wpmRange.min}-${budget.wpmRange.max} band for ${format} (${input.wordsPerMinute > budget.wpmRange.max ? "rushed/anxious" : "dragging, dead air"}).`,
      value: input.wordsPerMinute,
      limit: input.wordsPerMinute > budget.wpmRange.max ? budget.wpmRange.max : budget.wpmRange.min });
  }
  if (input.silenceRatio !== undefined && budget.silence.silenceRatioRange
      && (input.silenceRatio < budget.silence.silenceRatioRange.min
        || input.silenceRatio > budget.silence.silenceRatioRange.max)) violations.push({
    code: "edit.silence-ratio", severity: "warn",
    message: `Silence ratio ${(input.silenceRatio * 100).toFixed(1)}% outside ${budget.silence.silenceRatioRange.min * 100}-${budget.silence.silenceRatioRange.max * 100}% for ${format}.`,
    value: input.silenceRatio, limit: budget.silence.silenceRatioRange.min });

  /* ---- B-roll motivation (§1.8) ---- */
  if (input.broll?.length) {
    const coverShare = input.broll.filter((b) => b.motivation === "cover").length / input.broll.length;
    if (coverShare > budget.brollCoverShareMax) violations.push({
      code: "edit.broll-cover", severity: "warn",
      message: `${(coverShare * 100).toFixed(0)}% of B-roll only hides jump cuts (max ${budget.brollCoverShareMax * 100}%); B-roll must illustrate, prove, or carry emotion.`,
      value: coverShare, limit: budget.brollCoverShareMax });
    input.broll.forEach((b, index) => {
      if (b.durationMs < budget.brollMinMs) violations.push({
        code: "edit.broll-too-short", severity: "warn", index,
        message: `B-roll ${index} held ${b.durationMs} ms (min ${budget.brollMinMs} ms to read).`,
        value: b.durationMs, limit: budget.brollMinMs });
    });
  }

  /* ---- captions / colour / photo / loudness / music ---- */
  if (input.captions?.length) {
    const r = checkCaptions(input.captions, { format, preset: presetName, orientation: input.orientation });
    violations.push(...r.violations);
    metrics.captionCpsMax = r.metrics.maxCps;
  }
  if (input.colour) {
    const r = checkColour(input.colour, { format, preset: presetName });
    violations.push(...r.violations);
    metrics.skinDeviationDeg = r.metrics.skinDeviationDeg;
    metrics.lutIntensity = r.metrics.lutIntensity;
  }
  if (input.photo) {
    const r = checkPhoto(input.photo, { format, preset: presetName });
    violations.push(...r.violations);
    metrics.textureRetention = r.metrics.textureRetention;
    if (r.metrics.skinDeviationDeg !== null) {
      metrics.skinDeviationDeg = Math.max(
        metrics.skinDeviationDeg ?? 0, r.metrics.skinDeviationDeg);
    }
  }
  if (input.loudness) {
    const r = checkLoudness({ ...input.loudness, platform: input.loudness.platform ?? opts.platform });
    violations.push(...r.violations);
    metrics.integratedLufs = r.metrics.integratedLufs;
    metrics.truePeakDbtp = r.metrics.truePeakDbtp;
  }
  if (input.music?.notes?.length
      && !invalidPaths.some((path) => path.startsWith("input.music"))) {
    const r = assessHumanisation(input.music.notes, input.music.bpm ?? 120);
    metrics.musicTimingStdDevMs = r.timingStdDevMs;
    metrics.musicVelocityStdDev = r.velocityStdDev;
    // Robot drums are a warning in a video edit, a hard block for music.
    violations.push(...r.violations.map((v) => format === "music" && r.quantised
      ? { ...v, severity: "hard" as const } : v));
  }
  if (input.music?.duckDb !== undefined && input.music.duckDb > -6) violations.push({
    code: "music.duck-too-shallow", severity: "warn",
    message: `Music ducked only ${input.music.duckDb} dB under speech (use -6..-12, default -9, slow attack/release so it breathes, not pumps).`,
    value: input.music.duckDb, limit: -6 });
  if (input.music?.speechToMusicDb !== undefined && input.music.speechToMusicDb < 12) violations.push({
    code: "music.speech-buried", severity: "warn",
    message: `Speech-to-music ratio ${input.music.speechToMusicDb} dB in the voice band (min 12 dB); intelligibility first.`,
    value: input.music.speechToMusicDb, limit: 12 });

  /* ---- hard technical gates (§9) ---- */
  if (input.subjectOutOfFramePct !== undefined && input.subjectOutOfFramePct > 5) violations.push({
    code: "edit.subject-out-of-frame", severity: "hard",
    message: `Subject out of frame ${input.subjectOutOfFramePct}% of reframed duration (max 5%).`,
    value: input.subjectOutOfFramePct, limit: 5 });
  if (input.captionCoverFacePct !== undefined && input.captionCoverFacePct > 10) violations.push({
    code: "caption.covers-face", severity: "hard",
    message: `Captions cover the face ${input.captionCoverFacePct}% of cue duration (max 10%); move the cue, don't cover mouths.`,
    value: input.captionCoverFacePct, limit: 10 });
  if (input.avSyncOffsetMs !== undefined && Math.abs(input.avSyncOffsetMs) > 40) violations.push({
    code: "edit.av-sync", severity: "hard",
    message: `A/V sync offset ${input.avSyncOffsetMs} ms (max ±40 ms); lip-sync drift is an instant tell.`,
    value: input.avSyncOffsetMs, limit: 40 });
  if (input.blackFramesAtJoins !== undefined && input.blackFramesAtJoins > 3) violations.push({
    code: "edit.black-frames", severity: "hard",
    message: `${input.blackFramesAtJoins} black frames at joins (max 3).`,
    value: input.blackFramesAtJoins, limit: 3 });

  const hardBlocks = violations.filter((v) => v.severity === "hard");
  return {
    pass: hardBlocks.length === 0, preset: presetName, format,
    hardBlocks, warnings: violations.filter((v) => v.severity === "warn"),
    violations, metrics,
  };
}

/* ------------------------- core-ir Project adapter ------------------------- */

/**
 * Best-effort CraftInput from a core-ir Project: shots from the first
 * video track, captions from caption tracks, LUT/saturation from grades,
 * notes from music. Analysis-only fields (skin samples, pauses, LUFS)
 * are left for the caller/Director to enrich from probes.
 */
export function craftInputFromProject(project: Project): CraftInput {
  const videoTrack = project.timeline.tracks.find(
    (t) => t.kind === "video" && !t.muted && t.clips.length > 0)
    ?? project.timeline.tracks.find((t) => t.kind === "video");
  const shots = [...(videoTrack?.clips ?? [])]
    .sort((a, b) => a.startMs - b.startMs)
    .map((c) => ({ startMs: c.startMs, durationMs: c.durationMs }));
  const captions: CaptionCue[] = project.timeline.tracks
    .filter((t) => t.kind === "caption")
    .flatMap((t) => t.clips)
    .filter((c) => c.caption?.text)
    .map((c) => ({ text: c.caption!.text, startMs: c.startMs, endMs: c.startMs + c.durationMs }));
  const durationMs = Math.max(0,
    ...project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.startMs + c.durationMs)));
  // Only grades referenced by rendered (picture-track) clips count: an
  // unused 100% LUT definition must not hard-block an ungraded project.
  const renderedGradeIds = new Set(
    (videoTrack?.clips ?? []).map((c) => c.gradeId).filter(Boolean));
  const renderedGrades = project.colourGrades.filter((g) => renderedGradeIds.has(g.id));
  const lutIntensity = Math.max(0, ...renderedGrades.map((g) => g.lut?.intensity ?? 0));
  const saturation = Math.max(0, ...renderedGrades.map((g) => g.cdl.saturation));
  const zoomPunches = (videoTrack?.clips ?? []).flatMap((c) =>
    (c.keyframes ?? [])
      .filter((k) => /scale|zoom/i.test(k.property) && typeof k.value === "number" && k.value > 1)
      .map((k) => ({ atMs: c.startMs + k.atMs, scale: k.value as number })));
  const notes = project.music?.tracks.flatMap((t) => t.notes) ?? [];
  return {
    durationMs: durationMs || undefined,
    orientation: project.timeline.height > project.timeline.width ? "vertical" : "landscape",
    shots: shots.length ? shots : undefined,
    captions: captions.length ? captions : undefined,
    colour: renderedGrades.length
      ? { lutIntensity: lutIntensity || undefined, saturation: saturation || undefined }
      : undefined,
    zoomPunches: zoomPunches.length ? zoomPunches : undefined,
    music: notes.length ? { notes, bpm: project.music?.bpm } : undefined,
  };
}

export function evaluateProject(project: Project, opts: EvaluateOptions = {}): CraftReport {
  return evaluateCraft(craftInputFromProject(project), opts);
}
