import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KARAOKE_PRESETS, buildCaptionTrack, buildWhisperArgs, captionTrackFromWords,
  captionTrackOps, createWhisperAdapter, cutByTranscript, detectFillers,
  detectSilences, detectWordGapSilences, formatTimestampMs, getKaraokePreset,
  groupWordsIntoCues, interpolateWords, karaokeStateAt, mergeRanges,
  parseCaptions, parseSrt, parseTimestampMs, parseVtt, parseWhisperJson,
  planTalkingHeadCleanup, rangesForWordIndices, resolveKaraokeStyle,
  serializeSrt, serializeVtt, subtractRanges, wordsForCues,
  type Cue,
} from "../src/index.ts";
import { applyOps, createProject } from "../../core-ir/src/index.ts";
import type { CaptionWord } from "../../core-ir/src/index.ts";

const SRT = `1
00:00:01,000 --> 00:00:03,500
Hello world,
this is 10xeditor.

2
00:01:02,250 --> 01:02:03,750
Second cue
`;

const VTT = `WEBVTT - demo

NOTE this is ignored
across lines

intro
00:01.000 --> 00:03.500 align:center line:90%
Hello <b>world</b>

00:04.000 --> 00:05.000
Second
`;

test("SRT parse + round-trip", () => {
  const cues = parseSrt(SRT);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { startMs: 1000, endMs: 3500, text: "Hello world,\nthis is 10xeditor." });
  assert.equal(cues[1].startMs, 62250);
  assert.equal(cues[1].endMs, 3723750);
  assert.deepEqual(parseSrt(serializeSrt(cues)), cues);
  assert.equal(serializeSrt(parseSrt(serializeSrt(cues))), serializeSrt(cues));
  // CRLF + BOM + missing indices tolerated
  assert.equal(parseSrt("\uFEFF" + SRT.replace(/\n/g, "\r\n")).length, 2);
  assert.equal(parseSrt("00:00:00,000 --> 00:00:01,000\nNo index\n")[0].text, "No index");
});

test("WebVTT parse + round-trip keeps id, settings, tags; skips NOTE", () => {
  const cues = parseVtt(VTT);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], {
    id: "intro", startMs: 1000, endMs: 3500,
    settings: "align:center line:90%", text: "Hello <b>world</b>",
  });
  assert.deepEqual(parseVtt(serializeVtt(cues)), cues);
  assert.equal(serializeVtt(parseVtt(serializeVtt(cues))), serializeVtt(cues));
  assert.throws(() => parseVtt("not vtt"), /WEBVTT/);
  assert.equal(parseCaptions(VTT).format, "vtt");
  assert.equal(parseCaptions(SRT).format, "srt");
});

test("timestamps format/parse", () => {
  assert.equal(formatTimestampMs(3723750, ","), "01:02:03,750");
  assert.equal(formatTimestampMs(0), "00:00:00.000");
  assert.equal(parseTimestampMs("01:02:03,750"), 3723750);
  assert.equal(parseTimestampMs("02:03.5"), 123500);
  assert.throws(() => parseTimestampMs("banana"), /invalid timestamp/);
  assert.throws(() => parseSrt("1\n00:00:02,000 --> 00:00:01,000\nBackwards\n"), /must be after/);
});

test("word interpolation is contiguous, exact at ends, length-weighted", () => {
  const words = interpolateWords("a extraordinarily longword", 1000, 3000);
  assert.equal(words.length, 3);
  assert.equal(words[0].startMs, 1000);
  assert.equal(words[2].endMs, 3000);
  assert.equal(words[0].endMs, words[1].startMs);
  assert.ok(words[1].endMs - words[1].startMs > words[0].endMs - words[0].startMs);
  assert.deepEqual(interpolateWords("<b>hi</b> there", 0, 100).map((w) => w.text), ["hi", "there"]);
  const equal = interpolateWords("one two three four", 0, 1000, { weighting: "equal" });
  assert.deepEqual(equal.map((w) => w.endMs - w.startMs), [250, 250, 250, 250]);
  assert.deepEqual(interpolateWords("   ", 0, 100), []);
  const fromCues = wordsForCues(parseVtt(VTT));
  assert.equal(fromCues[0].text, "Hello");
});

test("groupWordsIntoCues splits on count, gap and sentence end", () => {
  const words: CaptionWord[] = [
    { text: "One", startMs: 0, endMs: 300 }, { text: "two.", startMs: 300, endMs: 600 },
    { text: "Three", startMs: 600, endMs: 900 }, { text: "four", startMs: 3000, endMs: 3300 },
  ];
  const cues = groupWordsIntoCues(words);
  assert.deepEqual(cues.map((c) => c.text), ["One two.", "Three", "four"]);
  assert.equal(cues[0].words?.length, 2);
});

test("karaoke presets are data; resolve scales + clamps to safe area", () => {
  assert.ok(KARAOKE_PRESETS.length >= 3);
  for (const p of KARAOKE_PRESETS) {
    assert.ok(p.textColor && p.highlightColor && p.safeArea.bottom >= 0);
    assert.equal(JSON.parse(JSON.stringify(p)).id, p.id);
  }
  const preset = getKaraokePreset("bold-pop");
  const hd = resolveKaraokeStyle(preset, 1920, 1080);
  assert.equal(hd.fontSizePx, preset.fontSizePx);
  assert.equal(hd.xPx, 960);
  const vertical = resolveKaraokeStyle(preset, 1080, 1920);
  assert.ok(vertical.fontSizePx > hd.fontSizePx);
  assert.ok(vertical.yPx <= 1920 * (1 - preset.safeArea.bottom / 100));
  assert.throws(() => getKaraokePreset("nope"), /unknown karaoke preset/);
});

test("karaokeStateAt marks past/active/future with progress + colour", () => {
  const words = interpolateWords("one two three", 0, 3000, { weighting: "equal" });
  const state = karaokeStateAt(getKaraokePreset("bold-pop"), words, 1500);
  assert.equal(state.activeIndex, 1);
  assert.deepEqual(state.words.map((w) => w.state), ["past", "active", "future"]);
  assert.equal(state.words[1].progress, 0.5);
  assert.equal(state.words[1].color, getKaraokePreset("bold-pop").highlightColor);
  assert.ok(state.words[1].scale > 1);
});

test("caption track builder produces a core-ir caption track + ops", () => {
  const cues: Cue[] = [{ startMs: 0, endMs: 2000, text: "Hello world" }];
  const track = buildCaptionTrack({ cues }, { presetId: "bold-pop" });
  assert.equal(track.kind, "caption");
  assert.equal(track.clips[0].caption?.text, "Hello world");
  assert.equal(track.clips[0].caption?.words?.length, 2);
  assert.equal(track.clips[0].label, "karaoke:bold-pop");
  const fromWords = captionTrackFromWords(wordsForCues(cues), { maxWordsPerCue: 1 });
  assert.equal(fromWords.clips.length, 2);
  // Ops actually apply to a real project (drop the default caption track id clash)
  const project = createProject("Demo");
  const custom = buildCaptionTrack({ cues }, { trackId: "track_subs" });
  const { project: next } = applyOps(project, captionTrackOps(custom), { actor: "test" });
  assert.ok(next.timeline.tracks.some((t) => t.id === "track_subs" && t.clips.length === 1));
});

test("silence detection from peaks with threshold/min/padding", () => {
  // 10ms per peak: 0.5s loud, 1s silent, 0.5s loud, 0.2s silent (too short)
  const peaks = [
    ...Array(50).fill(0.8), ...Array(100).fill(0.001),
    ...Array(50).fill(0.8), ...Array(20).fill(0),
  ];
  const silences = detectSilences(peaks, { peakIntervalMs: 10, minSilenceMs: 500 });
  assert.equal(silences.length, 1);
  assert.deepEqual([silences[0].startMs, silences[0].endMs], [500, 1500]);
  const padded = detectSilences(peaks, { peakIntervalMs: 10, minSilenceMs: 500, paddingMs: 100 });
  assert.deepEqual([padded[0].startMs, padded[0].endMs], [600, 1400]);
  const edges = detectSilences([0, 0, 0, ...Array(10).fill(1)], { peakIntervalMs: 100, minSilenceMs: 200, paddingMs: 50 });
  assert.deepEqual([edges[0].startMs, edges[0].endMs], [0, 250]);
  assert.equal(detectSilences(peaks, { peakIntervalMs: 10, includeEdges: false }).length, 1);
  const gaps = detectWordGapSilences([
    { text: "a", startMs: 0, endMs: 500 }, { text: "b", startMs: 2000, endMs: 2500 },
  ], { minSilenceMs: 700, paddingMs: 100 });
  assert.deepEqual(gaps.map((g) => [g.startMs, g.endMs]), [[600, 1900]]);
});

test("filler detection: singles, ambiguous, phrases, no double-count", () => {
  const words: CaptionWord[] = ["Um,", "so", "you", "know", "this", "like", "works", "uh"].map(
    (text, i) => ({ text, startMs: i * 400, endMs: i * 400 + 300 }),
  );
  const hits = detectFillers(words);
  assert.deepEqual(hits.map((h) => [h.text, h.kind]), [
    ["Um,", "filler"], ["so", "ambiguous"], ["you know", "phrase"],
    ["like", "ambiguous"], ["uh", "filler"],
  ]);
  assert.ok(hits[0].confidence > hits[1].confidence);
  assert.equal(detectFillers(words, { includeAmbiguous: false }).length, 3);
});

test("range helpers", () => {
  assert.deepEqual(mergeRanges([{ startMs: 10, endMs: 20 }, { startMs: 15, endMs: 30 }, { startMs: 50, endMs: 40 }]),
    [{ startMs: 10, endMs: 30 }]);
  assert.deepEqual(subtractRanges(0, 100, [{ startMs: 20, endMs: 40 }]),
    [{ startMs: 0, endMs: 20 }, { startMs: 40, endMs: 100 }]);
});

const CLIP = { trackId: "track_v1", clipId: "clip_1", clipStartMs: 0, clipDurationMs: 10000, assetId: "asset_a" };

test("cutByTranscript ripples via trim+add ops that apply cleanly", () => {
  const words: CaptionWord[] = [
    { text: "keep", startMs: 0, endMs: 2000 },
    { text: "um", startMs: 2000, endMs: 3000 },
    { text: "this", startMs: 3000, endMs: 10000 },
  ];
  const plan = cutByTranscript(words, rangesForWordIndices(words, [1]), CLIP);
  assert.equal(plan.removedMs, 1000);
  assert.equal(plan.deletedWords[0].text, "um");
  assert.deepEqual(plan.keepSegments.map((s) => [s.timelineStartMs, s.durationMs, s.inMs]),
    [[0, 2000, 0], [2000, 7000, 3000]]);
  assert.deepEqual(plan.ops.map((o) => o.type), ["timeline.trimClip", "timeline.addClip"]);
  // Apply to a real project: no overlap, total duration shrinks by the cut.
  let project = createProject("Cut");
  project = applyOps(project, [
    { type: "asset.add", asset: { id: "asset_a", kind: "video", name: "a.mp4", uri: "/a.mp4", durationMs: 10000 } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_1", assetId: "asset_a", startMs: 0, durationMs: 10000 } },
  ]).project;
  const next = applyOps(project, plan.ops).project;
  const clips = next.timeline.tracks.find((t) => t.id === "track_v1")!.clips;
  assert.deepEqual(clips.map((c) => [c.startMs, c.durationMs, c.inMs ?? 0]), [[0, 2000, 0], [2000, 7000, 3000]]);
});

test("cutByTranscript edge cases: delete all, delete nothing, no ripple, snap", () => {
  const words: CaptionWord[] = [{ text: "hi", startMs: 0, endMs: 1000 }];
  assert.deepEqual(cutByTranscript(words, [{ startMs: 0, endMs: 10000 }], CLIP).ops,
    [{ type: "timeline.removeClip", trackId: "track_v1", clipId: "clip_1" }]);
  const noop = cutByTranscript(words, [], CLIP);
  assert.equal(noop.removedMs, 0);
  assert.equal(noop.ops.length, 1);
  const noRipple = cutByTranscript(words, [{ startMs: 2000, endMs: 4000 }], CLIP, { ripple: false });
  assert.deepEqual(noRipple.keepSegments.map((s) => s.timelineStartMs), [0, 4000]);
  // A range touching half a word expands to the whole word.
  const snapped = cutByTranscript(words, [{ startMs: 500, endMs: 600 }], CLIP);
  assert.deepEqual(snapped.deleteRanges, [{ startMs: 0, endMs: 1000 }]);
});

test("talking-head cleanup plan: silences + fillers, report, skipped ambiguous", () => {
  const words: CaptionWord[] = [
    { text: "Hello", startMs: 0, endMs: 500 },
    { text: "um", startMs: 500, endMs: 800 },
    { text: "world", startMs: 800, endMs: 1300 },
    { text: "like", startMs: 1300, endMs: 1600 },
    { text: "again", startMs: 4000, endMs: 4500 },
  ];
  const plan = planTalkingHeadCleanup(words, { ...CLIP, clipDurationMs: 5000 });
  assert.equal(plan.report.fillerCount, 1); // um
  assert.equal(plan.report.skippedFillers.length, 1); // like, below confidence bar
  assert.equal(plan.report.silenceCount, 1); // 1600..4000 word gap, padded
  assert.ok(plan.report.removedMs > 2000);
  assert.equal(plan.report.keptMs + plan.report.removedMs, 5000);
  assert.ok(plan.ops.length >= 2);
  const aggressive = planTalkingHeadCleanup(words, { ...CLIP, clipDurationMs: 5000 }, { minFillerConfidence: 0.5 });
  assert.equal(aggressive.report.fillerCount, 2);
  assert.ok(aggressive.report.removedMs > plan.report.removedMs);
});

test("whisper adapter: graceful absence, no throw", async () => {
  const adapter = createWhisperAdapter({ env: { PATH: "/nonexistent" }, existsFn: async () => false });
  const detected = await adapter.detect();
  assert.equal(detected.available, false);
  assert.match(detected.reason!, /whisper/);
  const result = await adapter.transcribe("/tmp/audio.wav");
  assert.deepEqual(result, { available: false, reason: detected.reason, text: "", cues: [], words: [] });
});

test("whisper adapter: injected binary/model/spawn transcribes + parses tokens", async () => {
  const calls: { cmd: string; args: string[] }[] = [];
  const json = JSON.stringify({
    result: { language: "en" },
    transcription: [{
      offsets: { from: 0, to: 2000 }, text: " Hello world",
      tokens: [
        { text: "[_BEG_]", offsets: { from: 0, to: 0 } },
        { text: " Hello", offsets: { from: 0, to: 900 } },
        { text: " wor", offsets: { from: 900, to: 1500 } },
        { text: "ld", offsets: { from: 1500, to: 2000 } },
      ],
    }],
  });
  const adapter = createWhisperAdapter({
    binaryPath: "/opt/whisper-cli", modelPath: "/models/ggml-base.en.bin",
    existsFn: async () => true,
    spawnFn: async (cmd, args) => { calls.push({ cmd, args }); return { code: 0, stdout: "", stderr: "" }; },
    readOutputFn: async () => json,
  });
  assert.deepEqual(await adapter.detect(), {
    available: true, binaryPath: "/opt/whisper-cli", modelPath: "/models/ggml-base.en.bin",
  });
  const result = await adapter.transcribe("/tmp/a b.wav", { language: "en" });
  assert.equal(result.available, true);
  if (result.available) {
    assert.equal(result.text, "Hello world");
    assert.deepEqual(result.words.map((w) => [w.text, w.startMs, w.endMs]),
      [["Hello", 0, 900], ["world", 900, 2000]]);
    assert.equal(result.language, "en");
  }
  // Argument array, never a shell string: the spaced path is one argument.
  assert.equal(calls[0].cmd, "/opt/whisper-cli");
  assert.ok(calls[0].args.includes("/tmp/a b.wav"));
  assert.ok(calls[0].args.includes("-ojf"));
  assert.deepEqual(buildWhisperArgs("m.bin", "a.wav", "out").slice(0, 4), ["-m", "m.bin", "-f", "a.wav"]);
  // Segments without tokens fall back to interpolation.
  const parsed = parseWhisperJson({ transcription: [{ offsets: { from: 0, to: 1000 }, text: "hi there" }] });
  assert.equal(parsed.words.length, 2);
});
