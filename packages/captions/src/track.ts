/**
 * Caption track builder: cues/words -> core-ir Track of caption clips.
 * Clip caption word times stay absolute timeline ms (the transcript clock),
 * matching CaptionWord as produced by whisper/interpolation.
 */
import type { CaptionWord, Clip, Op, Track } from "../../core-ir/src/index.ts";
import type { Cue } from "./cues.ts";
import { groupWordsIntoCues, wordsForCue, type GroupWordsOptions, type InterpolateOptions } from "./words.ts";

export interface CaptionTrackOptions extends InterpolateOptions {
  trackId?: string;
  name?: string;
  clipIdPrefix?: string;
  /** Recorded as clip label so the studio can re-apply the style. */
  presetId?: string;
}

function trackFromCues(cues: readonly Cue[], options: CaptionTrackOptions): Track {
  const prefix = options.clipIdPrefix ?? "cap";
  const clips: Clip[] = cues.map((cue, i) => ({
    id: `${prefix}_${i + 1}`,
    startMs: Math.round(cue.startMs),
    durationMs: Math.round(cue.endMs - cue.startMs),
    ...(options.presetId ? { label: `karaoke:${options.presetId}` } : {}),
    caption: { text: cue.text, words: wordsForCue(cue, options) },
  }));
  return {
    id: options.trackId ?? "track_captions",
    kind: "caption",
    name: options.name ?? "Captions",
    clips,
  };
}

export function captionTrackFromCues(cues: readonly Cue[], options: CaptionTrackOptions = {}): Track {
  return trackFromCues(cues, options);
}

export function captionTrackFromWords(
  words: readonly CaptionWord[],
  options: CaptionTrackOptions & GroupWordsOptions = {},
): Track {
  return trackFromCues(groupWordsIntoCues(words, options), options);
}

/** Discriminated builder: exactly one of {cues} or {words}. */
export function buildCaptionTrack(
  input: { cues: readonly Cue[] } | { words: readonly CaptionWord[] },
  options: CaptionTrackOptions & GroupWordsOptions = {},
): Track {
  return "cues" in input
    ? captionTrackFromCues(input.cues, options)
    : captionTrackFromWords(input.words, options);
}

/** Ops that add this track to a project (one timeline.addTrack op). */
export function captionTrackOps(track: Track): Op[] {
  return [{ type: "timeline.addTrack", track }];
}
