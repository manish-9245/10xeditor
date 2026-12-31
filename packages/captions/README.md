# @10xeditor/captions

Captions for 10xeditor. Pure logic, zero dependencies, erasable TypeScript
(runs directly under Node type stripping). All times are milliseconds;
cue/word input times are absolute timeline ms; words stored on caption
clips are clip-relative.

## API

- **SRT / WebVTT** (`src/cues.ts`) — `parseSrt`, `serializeSrt`, `parseVtt`,
  `serializeVtt`, `parseCaptions` (sniffs), `serializeCaptions`,
  `formatTimestampMs`, `parseTimestampMs`, `normalizeCues`. Round-trip:
  `parse(serialize(parse(text)))` deep-equals `parse(text)`. VTT cue ids,
  settings and inline tags are preserved; NOTE/STYLE/REGION blocks skipped.
- **Word timing** (`src/words.ts`) — `interpolateWords(text, startMs, endMs)`
  (length + punctuation-pause weighted, contiguous, exact endpoints),
  `wordsForCue(s)`, `groupWordsIntoCues`, `stripCaptionTags`,
  `detectFillers(words)` (um/uh… at 0.95 confidence, like/basically… at
  0.55, phrases like "you know" at 0.8).
- **Karaoke presets** (`src/presets.ts`) — `KARAOKE_PRESETS` (bold-pop,
  karaoke-fill, minimal-subtitle, top-hook) as serialisable data: colours,
  font, anchor + position %, safe-area margins %, animation.
  `resolveKaraokeStyle(preset, w, h)` scales to pixels and clamps into the
  safe area; `karaokeStateAt(preset, words, atMs)` gives past/active/future
  state, progress, colour and pop scale per word.
- **Track builder** (`src/track.ts`) — `buildCaptionTrack({cues} | {words})`,
  `captionTrackFromCues/Words`, `captionTrackOps(track)` → core-ir
  `timeline.addTrack` op. Default track/clip ids are freshly allocated
  (safe to add to a project that already has `track_captions`); clip word
  times are clip-relative.
- **Cleanup** (`src/cleanup.ts`) — `detectSilences(peaks, …)` from a waveform
  peaks array (threshold, min duration, speech padding, edge handling),
  `detectWordGapSilences`, `mergeRanges`, `subtractRanges`,
  `rangesForWordIndices`, `cutByTranscript(words, deleteRanges, clip)`,
  `planTalkingHeadCleanup(words, clip, {peaks, …})` → ops + report.
- **whisper.cpp** (`src/whisper.ts`) — `createWhisperAdapter()` with
  `detect()` / `transcribe(audioPath)`. Finds `whisper-cli` on PATH
  (or `WHISPER_CLI`) and a ggml model (`WHISPER_MODEL` or common dirs),
  spawns with an argument array (no shell), parses `-ojf` JSON tokens into
  words (`parseWhisperJson`, `buildWhisperArgs` exported). Absence and a
  non-zero whisper exit are graceful:
  `{ available: false, reason, cues: [], words: [] }`. Only output
  read/parse failures reject. Spawn/fs are injectable for tests.

## Cut-by-transcript op mapping

core-ir has no split/ripple op yet, so a cut is approximated with existing
ops: the original clip is trimmed to the first kept segment
(`timeline.trimClip`), each later kept segment becomes a new clip
(`timeline.addClip`) with `inMs` into the same asset, placed contiguously
so the gap closes (ripple; `{ ripple: false }` leaves segments in place).
Deleting everything is `timeline.removeClip`. Ops apply cleanly in
sequence with no overlapping intermediate state. Other tracks are not
shifted — apply the same plan per track, or add a ripple op to core-ir.

Talking-head cleanup only auto-cuts fillers at/above `minFillerConfidence`
(default 0.8), so ambiguous words ("like") are reported in
`report.skippedFillers`, not removed, unless the caller lowers the bar.

## Tests

`node --test test/*.test.ts`
