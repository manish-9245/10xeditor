/**
 * Silence detection, cut-by-transcript and the talking-head cleanup plan.
 *
 * How a cut is expressed with existing core-ir ops (there is no split or
 * ripple op yet): the original clip is trimmed to the first kept segment
 * (timeline.trimClip), and each later kept segment becomes a new clip
 * (timeline.addClip) with inMs pointing into the same source asset, placed
 * contiguously after the previous segment when rippling (the default) so
 * the gap closes. If nothing is kept, the clip is removed. Ops are ordered
 * so each applies cleanly in sequence (trim first frees the space the adds
 * occupy; no intermediate state overlaps). Other tracks are NOT shifted —
 * apply the same plan per track, or add a ripple op to core-ir later.
 * All ranges/words are timeline ms, the same clock as the clip's startMs.
 */
import { newId, type CaptionWord, type Keyframe, type Op } from "../../core-ir/src/index.ts";
import { detectFillers, type DetectFillersOptions, type FillerHit } from "./words.ts";

export interface TimeRange { startMs: number; endMs: number }

export function mergeRanges(ranges: readonly TimeRange[], mergeGapMs = 0): TimeRange[] {
  const sorted = ranges
    .filter((r) => r.endMs > r.startMs)
    .map((r) => ({ startMs: r.startMs, endMs: r.endMs }))
    .sort((a, b) => a.startMs - b.startMs);
  const out: TimeRange[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.startMs <= last.endMs + mergeGapMs) last.endMs = Math.max(last.endMs, range.endMs);
    else out.push({ ...range });
  }
  return out;
}

/** Parts of [startMs,endMs] not covered by ranges. */
export function subtractRanges(startMs: number, endMs: number, ranges: readonly TimeRange[]): TimeRange[] {
  const keep: TimeRange[] = [];
  let cursor = startMs;
  for (const range of mergeRanges(ranges)) {
    const s = Math.max(range.startMs, startMs);
    const e = Math.min(range.endMs, endMs);
    if (e <= startMs || s >= endMs) continue;
    if (s > cursor) keep.push({ startMs: cursor, endMs: s });
    cursor = Math.max(cursor, e);
  }
  if (cursor < endMs) keep.push({ startMs: cursor, endMs });
  return keep;
}

/* ---------------- silence detection ---------------- */

export interface SilenceRange extends TimeRange { durationMs: number; peak: number }

export interface DetectSilencesOptions {
  /** Milliseconds each peak sample covers. Or give peaksPerSecond. */
  peakIntervalMs?: number;
  peaksPerSecond?: number;
  /** Amplitude 0..1 at/below which a peak counts as silence. Default 0.02. */
  threshold?: number;
  minSilenceMs?: number;
  /** Keep this much silence next to speech (shrinks each range). */
  paddingMs?: number;
  /** Merge silences separated by a blip shorter than this. */
  mergeGapMs?: number;
  includeEdges?: boolean;
}

/**
 * Find silent spans in a waveform peaks array (peak amplitude per bucket,
 * 0..1, sign ignored). Ranges are shrunk by paddingMs on speech sides so
 * cuts do not clip word onsets; edge silences keep no outer padding.
 */
export function detectSilences(
  peaks: ArrayLike<number>, options: DetectSilencesOptions = {},
): SilenceRange[] {
  const interval = options.peakIntervalMs ?? (options.peaksPerSecond ? 1000 / options.peaksPerSecond : 10);
  if (!(interval > 0)) throw new RangeError("peakIntervalMs/peaksPerSecond must be positive");
  const threshold = options.threshold ?? 0.02;
  const minSilence = options.minSilenceMs ?? 500;
  const padding = options.paddingMs ?? 0;
  const raw: SilenceRange[] = [];
  let runStart = -1;
  let runPeak = 0;
  const flush = (endIndex: number) => {
    if (runStart < 0) return;
    raw.push({
      startMs: runStart * interval, endMs: endIndex * interval,
      durationMs: (endIndex - runStart) * interval, peak: runPeak,
    });
    runStart = -1; runPeak = 0;
  };
  for (let i = 0; i < peaks.length; i++) {
    const amp = Math.abs(peaks[i] ?? 0);
    if (amp <= threshold) {
      if (runStart < 0) runStart = i;
      runPeak = Math.max(runPeak, amp);
    } else flush(i);
  }
  flush(peaks.length);
  const totalMs = peaks.length * interval;
  const merged = mergeRanges(raw, options.mergeGapMs ?? 0).map((r) => ({
    ...r, durationMs: r.endMs - r.startMs,
    peak: Math.max(0, ...raw.filter((s) => s.startMs < r.endMs && s.endMs > r.startMs).map((s) => s.peak)),
  }));
  return merged
    .filter((r) => r.durationMs >= minSilence)
    .filter((r) => options.includeEdges !== false || (r.startMs > 0 && r.endMs < totalMs))
    .map((r) => {
      const startMs = r.startMs + (r.startMs > 0 ? padding : 0);
      const endMs = r.endMs - (r.endMs < totalMs ? padding : 0);
      return { startMs, endMs, durationMs: endMs - startMs, peak: r.peak };
    })
    .filter((r) => r.durationMs > 0);
}

/** Silence inferred from gaps between transcript words. */
export function detectWordGapSilences(
  words: readonly CaptionWord[], options: { minSilenceMs?: number; paddingMs?: number } = {},
): SilenceRange[] {
  const min = options.minSilenceMs ?? 700;
  const padding = options.paddingMs ?? 0;
  const sorted = [...words].sort((a, b) => a.startMs - b.startMs);
  const out: SilenceRange[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const gapStart = sorted[i - 1].endMs;
    const gapEnd = sorted[i].startMs;
    if (gapEnd - gapStart >= min) {
      const startMs = gapStart + padding;
      const endMs = gapEnd - padding;
      if (endMs > startMs) out.push({ startMs, endMs, durationMs: endMs - startMs, peak: 0 });
    }
  }
  return out;
}

/* ---------------- cut by transcript ---------------- */

export interface ClipContext {
  trackId: string;
  clipId: string;
  clipStartMs: number;
  clipDurationMs: number;
  /** Source offset of the clip's first frame. Default 0. */
  inMs?: number;
  assetId?: string;
  label?: string;
  gradeId?: string | null;
  gainDb?: number;
  opacity?: number;
  /** Clip-relative keyframes on the original clip. When supplied they are
   *  carried through the cut: each kept segment gets the keyframes that
   *  fall inside it, rebased to segment-relative time. */
  keyframes?: Keyframe[];
}

export interface KeepSegment {
  sourceStartMs: number;
  sourceEndMs: number;
  timelineStartMs: number;
  durationMs: number;
  inMs: number;
}

export interface CutPlan {
  ops: Op[];
  keepSegments: KeepSegment[];
  deleteRanges: TimeRange[];
  deletedWords: CaptionWord[];
  removedMs: number;
  keptMs: number;
}

export function rangesForWordIndices(words: readonly CaptionWord[], indices: readonly number[]): TimeRange[] {
  return mergeRanges(indices.map((i) => {
    const word = words[i];
    if (!word) throw new RangeError(`word index ${i} out of range`);
    return { startMs: word.startMs, endMs: word.endMs };
  }));
}

export interface CutOptions {
  /** Close gaps (default true); false leaves kept segments in place. */
  ripple?: boolean;
  /** Expand delete ranges to cover any word they touch. Default true. */
  snapToWords?: boolean;
  /** Base for generated segment ids; a unique suffix is always added so
   *  ids cannot collide with existing project clips. */
  newClipIdPrefix?: string;
  /** Ids already used in the project; generated ids avoid these too. */
  existingIds?: Iterable<string>;
  /** Custom id allocator (must return project-unique ids). */
  idAllocator?: (base: string) => string;
}

export function cutByTranscript(
  words: readonly CaptionWord[],
  deleteRanges: readonly TimeRange[],
  clip: ClipContext,
  options: CutOptions = {},
): CutPlan {
  const clipEnd = clip.clipStartMs + clip.clipDurationMs;
  let ranges = mergeRanges(deleteRanges);
  if (options.snapToWords !== false && words.length) {
    const touched = words.filter((w) => ranges.some((r) => w.startMs < r.endMs && w.endMs > r.startMs));
    ranges = mergeRanges([...ranges, ...touched.map((w) => ({ startMs: w.startMs, endMs: w.endMs }))]);
  }
  const clipped = ranges
    .map((r) => ({ startMs: Math.max(r.startMs, clip.clipStartMs), endMs: Math.min(r.endMs, clipEnd) }))
    .filter((r) => r.endMs > r.startMs);
  const deletedWords = words.filter((w) => clipped.some((r) => w.startMs < r.endMs && w.endMs > r.startMs));
  const keep = subtractRanges(clip.clipStartMs, clipEnd, clipped);
  const ripple = options.ripple !== false;
  const baseIn = clip.inMs ?? 0;
  let cursor = clip.clipStartMs;
  const keepSegments: KeepSegment[] = keep.map((seg) => {
    const timelineStartMs = ripple ? cursor : seg.startMs;
    cursor = timelineStartMs + (seg.endMs - seg.startMs);
    return {
      sourceStartMs: seg.startMs, sourceEndMs: seg.endMs, timelineStartMs,
      durationMs: seg.endMs - seg.startMs,
      inMs: baseIn + (seg.startMs - clip.clipStartMs),
    };
  });
  const usedIds = new Set<string>([clip.clipId, ...(options.existingIds ?? [])]);
  const allocId = (base: string): string => {
    let id = options.idAllocator ? options.idAllocator(base) : newId(base);
    while (usedIds.has(id)) {
      if (options.idAllocator) throw new Error(`idAllocator returned duplicate id "${id}"`);
      id = newId(base);
    }
    usedIds.add(id);
    return id;
  };
  const segmentKeyframes = (seg: KeepSegment): Keyframe[] | undefined => {
    if (!clip.keyframes?.length) return undefined;
    const offset = seg.sourceStartMs - clip.clipStartMs;
    const kfs = clip.keyframes
      .filter((k) => k.atMs >= offset && k.atMs <= offset + seg.durationMs)
      .map((k) => ({ ...k, atMs: k.atMs - offset }));
    return kfs.length ? kfs : undefined;
  };
  const segmentClip = (seg: KeepSegment, id: string) => ({
    id,
    ...(clip.assetId ? { assetId: clip.assetId } : {}),
    startMs: seg.timelineStartMs, durationMs: seg.durationMs, inMs: seg.inMs,
    ...(clip.label ? { label: clip.label } : {}),
    ...(clip.gradeId !== undefined ? { gradeId: clip.gradeId } : {}),
    ...(clip.gainDb !== undefined ? { gainDb: clip.gainDb } : {}),
    ...(clip.opacity !== undefined ? { opacity: clip.opacity } : {}),
    ...(segmentKeyframes(seg) ? { keyframes: segmentKeyframes(seg) } : {}),
  });
  const ops: Op[] = [];
  if (keepSegments.length === 0) {
    ops.push({ type: "timeline.removeClip", trackId: clip.trackId, clipId: clip.clipId });
  } else if (clip.keyframes?.length) {
    // A trim cannot rebase/drop the original clip's keyframes, so keyed
    // clips are rebuilt segment by segment (first segment reuses the
    // original id after removal) with transformed keyframes.
    ops.push({ type: "timeline.removeClip", trackId: clip.trackId, clipId: clip.clipId });
    keepSegments.forEach((seg, i) => {
      const id = i === 0 ? clip.clipId : allocId(`${options.newClipIdPrefix ?? clip.clipId}_part${i + 1}`);
      ops.push({ type: "timeline.addClip", trackId: clip.trackId, clip: segmentClip(seg, id) });
    });
  } else {
    const first = keepSegments[0];
    ops.push({
      type: "timeline.trimClip", trackId: clip.trackId, clipId: clip.clipId,
      startMs: first.timelineStartMs, durationMs: first.durationMs, inMs: first.inMs,
    });
    keepSegments.slice(1).forEach((seg, i) => {
      ops.push({
        type: "timeline.addClip", trackId: clip.trackId,
        clip: segmentClip(seg, allocId(`${options.newClipIdPrefix ?? clip.clipId}_part${i + 2}`)),
      });
    });
  }
  const keptMs = keepSegments.reduce((n, s) => n + s.durationMs, 0);
  return { ops, keepSegments, deleteRanges: clipped, deletedWords, removedMs: clip.clipDurationMs - keptMs, keptMs };
}

/* ---------------- talking-head cleanup ---------------- */

export interface TalkingHeadOptions extends CutOptions {
  peaks?: ArrayLike<number>;
  silence?: DetectSilencesOptions;
  fillers?: DetectFillersOptions;
  removeSilences?: boolean;
  removeFillers?: boolean;
  /** Only auto-remove fillers at/above this confidence. Default 0.8, so
   *  ambiguous words like "like" (0.55) are reported, not cut, unless lowered. */
  minFillerConfidence?: number;
}

export interface TalkingHeadPlan extends CutPlan {
  report: {
    originalDurationMs: number;
    removedMs: number;
    keptMs: number;
    percentRemoved: number;
    silenceCount: number;
    fillerCount: number;
    silences: SilenceRange[];
    fillers: FillerHit[];
    /** Fillers found but below the confidence bar (not cut). */
    skippedFillers: FillerHit[];
    deletedWordCount: number;
    segmentCount: number;
  };
}

/**
 * Plan (not apply) a talking-head cleanup: long silences + filler words
 * become delete ranges, then cutByTranscript turns them into ops.
 * Silences come from peaks when supplied, else from word gaps.
 */
export function planTalkingHeadCleanup(
  words: readonly CaptionWord[], clip: ClipContext, options: TalkingHeadOptions = {},
): TalkingHeadPlan {
  const silenceOpts: DetectSilencesOptions = {
    minSilenceMs: 700, paddingMs: 80, ...options.silence,
  };
  const silences = options.removeSilences === false ? []
    : options.peaks ? detectSilences(options.peaks, silenceOpts)
    : detectWordGapSilences(words, { minSilenceMs: silenceOpts.minSilenceMs, paddingMs: silenceOpts.paddingMs });
  const allFillers = options.removeFillers === false ? [] : detectFillers(words, options.fillers);
  const bar = options.minFillerConfidence ?? 0.8;
  const fillers = allFillers.filter((f) => f.confidence >= bar);
  const skippedFillers = allFillers.filter((f) => f.confidence < bar);
  const deleteRanges = mergeRanges([
    ...silences.map((s) => ({ startMs: s.startMs, endMs: s.endMs })),
    ...fillers.map((f) => ({ startMs: f.startMs, endMs: f.endMs })),
  ]);
  const cut = cutByTranscript(words, deleteRanges, clip, options);
  return {
    ...cut,
    report: {
      originalDurationMs: clip.clipDurationMs,
      removedMs: cut.removedMs,
      keptMs: cut.keptMs,
      percentRemoved: clip.clipDurationMs ? Math.round((cut.removedMs / clip.clipDurationMs) * 1000) / 10 : 0,
      silenceCount: silences.length,
      fillerCount: fillers.length,
      silences, fillers, skippedFillers,
      deletedWordCount: cut.deletedWords.length,
      segmentCount: cut.keepSegments.length,
    },
  };
}
