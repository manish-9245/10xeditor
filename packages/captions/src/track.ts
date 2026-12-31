/**
 * Caption track builder: cues/words -> core-ir Track of caption clips.
 * Cue/word input times are absolute timeline ms; the words stored on each
 * clip are clip-relative (0-based), as core-ir consumers expect.
 * Default track/clip ids are freshly allocated, so the track can be added
 * to a normal project (whose default caption track is `track_captions`)
 * and repeated builds never collide. A caller-supplied `trackId` is used
 * verbatim (the caller owns its uniqueness); `clipIdPrefix` is a base that
 * still gets a unique suffix unless `exactIds` is set.
 */
import { newId, type CaptionWord, type Clip, type Op, type Track } from "../../core-ir/src/index.ts";
import type { Cue } from "./cues.ts";
import { groupWordsIntoCues, wordsForCue, type GroupWordsOptions, type InterpolateOptions } from "./words.ts";

export interface CaptionTrackOptions extends InterpolateOptions {
  trackId?: string;
  name?: string;
  clipIdPrefix?: string;
  /** Use trackId/clipIdPrefix verbatim (caller guarantees uniqueness). */
  exactIds?: boolean;
  /** Recorded as clip label so the studio can re-apply the style. */
  presetId?: string;
}

function trackFromCues(cues: readonly Cue[], options: CaptionTrackOptions): Track {
  const prefix = options.clipIdPrefix ?? "cap";
  const token = options.exactIds ? undefined : newId("x").slice(2);
  const clips: Clip[] = cues.map((cue, i) => {
    const startMs = Math.round(cue.startMs);
    const durationMs = Math.round(cue.endMs - cue.startMs);
    return {
      id: token ? `${prefix}_${token}_${i + 1}` : `${prefix}_${i + 1}`,
      startMs,
      durationMs,
      ...(options.presetId ? { label: `karaoke:${options.presetId}` } : {}),
      caption: {
        text: cue.text,
        // Clip-relative word times, clamped inside the clip.
        words: wordsForCue(cue, options).map((w) => ({
          text: w.text,
          startMs: Math.max(0, Math.min(durationMs, Math.round(w.startMs - cue.startMs))),
          endMs: Math.max(0, Math.min(durationMs, Math.round(w.endMs - cue.startMs))),
        })),
      },
    };
  });
  return {
    id: options.trackId ?? newId("track_captions"),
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
