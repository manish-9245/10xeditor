import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCaptionTrack, captionTrackOps, createWhisperAdapter, cutByTranscript,
  detectFillers, getKaraokePreset, normalizeCues, normalizeWord, parseVtt,
  parseWhisperJson, resolveKaraokeStyle, type Cue,
} from "../src/index.ts";
import { applyOps, createProject } from "../../core-ir/src/index.ts";

test("default caption track adds to a normal project; words are clip-relative", () => {
  const cues: Cue[] = [
    { startMs: 5000, endMs: 7000, text: "Hello world" },
    { startMs: 8000, endMs: 9000, text: "Again now" },
  ];
  const track = buildCaptionTrack({ cues });
  assert.notEqual(track.id, "track_captions");
  assert.deepEqual(track.clips[0].caption?.words?.map((w) => w.startMs), [0, track.clips[0].caption?.words?.[1].startMs]);
  assert.equal(track.clips[0].caption?.words?.[0].startMs, 0);
  assert.ok((track.clips[0].caption?.words?.at(-1)?.endMs ?? 0) <= 2000);
  const project = createProject("Demo");
  const { project: next } = applyOps(project, captionTrackOps(track), { actor: "test" });
  assert.ok(next.timeline.tracks.some((t) => t.id === track.id && t.clips.length === 2));
  // A second default build also applies (no id collisions anywhere).
  const track2 = buildCaptionTrack({ cues });
  const ids = new Set([...track.clips.map((c) => c.id), track.id]);
  assert.ok(!ids.has(track2.id));
  assert.ok(track2.clips.every((c) => !ids.has(c.id)));
  const { project: next2 } = applyOps(next, captionTrackOps(track2), { actor: "test" });
  assert.equal(next2.timeline.tracks.filter((t) => t.kind === "caption").length, 3);
});

test("cutByTranscript carries and rebases keyframes per kept segment", () => {
  const clip = {
    trackId: "track_v1", clipId: "clip_1", clipStartMs: 0, clipDurationMs: 10_000,
    assetId: "asset_a",
    keyframes: [
      { atMs: 0, property: "scale", value: 1 },
      { atMs: 1000, property: "scale", value: 1.2 },
      { atMs: 2500, property: "scale", value: 1.3 }, // inside the cut
      { atMs: 4000, property: "scale", value: 1.1 },
      { atMs: 9000, property: "opacity", value: 0.5 },
    ],
  };
  const plan = cutByTranscript([], [{ startMs: 2000, endMs: 3000 }], clip, { snapToWords: false });
  let project = createProject("Keyed");
  project = applyOps(project, [
    { type: "asset.add", asset: { id: "asset_a", kind: "video", name: "a.mp4", uri: "/a.mp4", durationMs: 10_000 } },
    {
      type: "timeline.addClip", trackId: "track_v1",
      clip: { id: "clip_1", assetId: "asset_a", startMs: 0, durationMs: 10_000, keyframes: clip.keyframes },
    },
    // A pre-existing clip with the old default segment id must not collide.
    { type: "timeline.addClip", trackId: "track_a1", clip: { id: "clip_1_part2", startMs: 0, durationMs: 1000 } },
  ]).project;
  const next = applyOps(project, plan.ops).project;
  const clips = next.timeline.tracks.find((t) => t.id === "track_v1")?.clips ?? [];
  assert.equal(clips.length, 2);
  assert.deepEqual(clips[0].keyframes?.map((k) => [k.atMs, k.value]), [[0, 1], [1000, 1.2]]);
  // Second segment starts at source 3000: 4000->1000, 9000->6000.
  assert.deepEqual(clips[1].keyframes?.map((k) => [k.atMs, k.value]), [[1000, 1.1], [6000, 0.5]]);
  assert.notEqual(clips[1].id, "clip_1_part2");
});

test("generated segment ids avoid existingIds and allocator duplicates throw", () => {
  const clip = { trackId: "track_v1", clipId: "clip_1", clipStartMs: 0, clipDurationMs: 10_000 };
  const plan = cutByTranscript([], [{ startMs: 2000, endMs: 3000 }], clip, {
    snapToWords: false, existingIds: ["clip_1_part2"],
  });
  const add = plan.ops.find((o) => o.type === "timeline.addClip");
  assert.ok(add?.type === "timeline.addClip" && add.clip.id !== "clip_1_part2");
  assert.throws(
    () => cutByTranscript([], [{ startMs: 2000, endMs: 3000 }], clip, {
      snapToWords: false, idAllocator: () => "clip_1",
    }),
    /duplicate id/,
  );
});

test("normalizeWord strips trailing hyphens; interrupted fillers detected", () => {
  assert.equal(normalizeWord("um-"), "um");
  assert.equal(normalizeWord("-uh--"), "uh");
  assert.equal(normalizeWord("uh-huh"), "uh-huh"); // internal hyphen kept
  const hits = detectFillers([
    { text: "um-", startMs: 0, endMs: 300 },
    { text: "hello", startMs: 400, endMs: 800 },
  ]);
  assert.deepEqual(hits.map((h) => h.kind), ["filler"]);
});

test("resolveKaraokeStyle: finite dimensions, letterSpacingEm carried", () => {
  const preset = { ...getKaraokePreset("bold-pop"), letterSpacingEm: 0.05 };
  assert.equal(resolveKaraokeStyle(preset, 1920, 1080).letterSpacingEm, 0.05);
  for (const [w, h] of [[Infinity, 1080], [1920, Infinity], [NaN, 1080], [0, 1080]]) {
    assert.throws(() => resolveKaraokeStyle(preset, w, h), RangeError);
  }
});

test("whisper: one untimed token falls back to interpolation for the segment", () => {
  const parsed = parseWhisperJson({
    transcription: [{
      offsets: { from: 0, to: 2000 }, text: "Hello brave world",
      tokens: [
        { text: " Hello", offsets: { from: 0, to: 600 } },
        { text: " brave" }, // no timing: must not be silently dropped
        { text: " world", offsets: { from: 1400, to: 2000 } },
      ],
    }],
  });
  assert.deepEqual(parsed.words.map((w) => w.text), ["Hello", "brave", "world"]);
  assert.equal(parsed.words[0].startMs, 0);
  assert.equal(parsed.words.at(-1)?.endMs, 2000);
});

test("whisper: non-zero exit is unavailable, not a throw", async () => {
  const adapter = createWhisperAdapter({
    binaryPath: "/opt/whisper-cli", modelPath: "/models/ggml-base.en.bin",
    existsFn: async () => true,
    spawnFn: async () => ({ code: 1, stdout: "", stderr: "model load failed" }),
  });
  const result = await adapter.transcribe("/tmp/a.wav");
  assert.equal(result.available, false);
  if (!result.available) assert.match(result.reason, /exited 1: model load failed/);
});

test("whisper: Windows executable suffixes are probed", async () => {
  const probed: string[] = [];
  const adapter = createWhisperAdapter({
    platform: "win32",
    searchDirs: ["/bin"],
    modelPath: "/models/ggml-base.en.bin",
    env: {},
    existsFn: async (path) => {
      probed.push(path);
      return path.endsWith("whisper-cli.exe") || path.endsWith(".bin");
    },
  });
  const detected = await adapter.detect();
  assert.equal(detected.available, true);
  assert.ok(detected.binaryPath?.endsWith("whisper-cli.exe"));
  assert.ok(probed.some((p) => p.endsWith("whisper-cli.exe")));
});

test("normalizeCues stable-sorts equal start times", () => {
  const cues: Cue[] = [
    { startMs: 1000, endMs: 3000, text: "long first" },
    { startMs: 1000, endMs: 2000, text: "short second" },
    { startMs: 0, endMs: 500, text: "earliest" },
  ];
  assert.deepEqual(normalizeCues(cues).map((c) => c.text),
    ["earliest", "long first", "short second"]);
});

test("parseVtt accepts header metadata lines", () => {
  const cues = parseVtt(
    "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\nKind: captions\nLanguage: en\n\n"
    + "00:01.000 --> 00:02.000\nHello\n",
  );
  assert.deepEqual(cues.map((c) => c.text), ["Hello"]);
  // A cue glued to the header is still malformed.
  assert.throws(
    () => parseVtt("WEBVTT\n00:01.000 --> 00:02.000\nHello\n"),
    /blank line after WEBVTT header/,
  );
});

import { segmentWordsIntoCues, validateCaptionCues } from "../src/index.ts";

test("segmentWordsIntoCues never emits overlapping cues", () => {
  // Overlapping ASR timings: the first sentence's last word runs well
  // past the next sentence's first word.
  const words = [
    { text: "Hello", startMs: 0, endMs: 400 },
    { text: "world.", startMs: 400, endMs: 3000 },
    { text: "Next", startMs: 1000, endMs: 1400 },
    { text: "sentence", startMs: 1400, endMs: 2000 },
    { text: "here.", startMs: 2000, endMs: 2400 },
  ];
  const cues = segmentWordsIntoCues(words, { profile: "broadcast" });
  assert.ok(cues.length >= 2);
  for (let i = 0; i + 1 < cues.length; i++) {
    assert.ok(cues[i].endMs <= cues[i + 1].startMs,
      `cue ${i} ends ${cues[i].endMs} after cue ${i + 1} starts ${cues[i + 1].startMs}`);
    assert.ok(cues[i].endMs > cues[i].startMs);
  }
  const report = validateCaptionCues(cues, { profile: "broadcast" });
  assert.ok(!report.issues.some((issue) => issue.code === "cue_overlap"),
    JSON.stringify(report.issues));
});

test("segmentWordsIntoCues: same-start groups merge; bad timings dropped", () => {
  const cues = segmentWordsIntoCues([
    { text: "Wait.", startMs: 500, endMs: 900 },
    { text: "Go", startMs: 500, endMs: 800 },
    { text: "now.", startMs: 800, endMs: 1200 },
    { text: "bad", startMs: Number.NaN, endMs: 10 },
    { text: "", startMs: 2000, endMs: 2100 },
  ]);
  for (let i = 0; i + 1 < cues.length; i++) {
    assert.ok(cues[i].endMs <= cues[i + 1].startMs);
  }
  assert.ok(cues.every((c) => c.endMs > c.startMs));
  assert.ok(!cues.some((c) => c.text.includes("bad")));
});
