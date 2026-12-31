import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyOps, createProject, timelineDurationMs, undoLast, validateProject,
  OpError, type Op, type Project,
} from "../src/index.ts";

function seeded(): Project {
  const base = createProject("Launch cut", { id: "proj_test", now: "2026-01-01T00:00:00.000Z" });
  const ops: Op[] = [
    { type: "asset.add", asset: { id: "asset_a", kind: "video", name: "a-roll.mp4", uri: "/media/a-roll.mp4", durationMs: 20000 } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_1", assetId: "asset_a", startMs: 0, durationMs: 8000, label: "Intro" } },
    { type: "timeline.addClip", trackId: "track_captions", clip: { id: "cap_1", startMs: 0, durationMs: 2000, caption: { text: "Hello world", words: [{ text: "Hello", startMs: 0, endMs: 900 }, { text: "world", startMs: 900, endMs: 2000 }] } } },
  ];
  return applyOps(base, ops, { actor: "test" }).project;
}

test("createProject has sane defaults and validates", () => {
  const p = createProject("Demo");
  assert.equal(p.timeline.fps, 30);
  assert.equal(p.timeline.tracks.length, 3);
  assert.deepEqual(validateProject(p), []);
});

test("applyOps applies, logs with inverse, and summarises the diff", () => {
  const p = seeded();
  assert.equal(p.opLog.length, 3);
  assert.equal(p.opLog[0].seq, 1);
  assert.equal(p.opLog[0].actor, "test");
  assert.ok(p.opLog.every((r) => r.inverse.length > 0 && r.summary.length > 0));
  assert.equal(timelineDurationMs(p), 8000);

  const { project, diff } = applyOps(p, [
    { type: "colour.upsertGrade", grade: { id: "grade_teal", name: "Teal", cdl: { slope: [0.9, 1.05, 1.1], offset: [0, 0.01, 0.02], power: [1, 1, 1], saturation: 1.15 } } },
    { type: "colour.applyToClip", trackId: "track_v1", clipId: "clip_1", gradeId: "grade_teal" },
    { type: "timeline.addKeyframe", trackId: "track_v1", clipId: "clip_1", keyframe: { atMs: 0, property: "opacity", value: 0, easing: "ease-out" } },
  ], { actor: "claude-code" });
  assert.equal(diff.opsApplied, 3);
  assert.equal(diff.summaries.length, 3);
  assert.ok(diff.affectedIds.includes("clip_1"));
  assert.equal(project.timeline.tracks[0].clips[0].gradeId, "grade_teal");
  assert.equal(project.opLog.length, 6);
  // input untouched
  assert.equal(p.colourGrades.length, 0);
});

test("applyOps is atomic: a bad op leaves the original unchanged", () => {
  const p = seeded();
  const before = JSON.stringify(p);
  assert.throws(
    () => applyOps(p, [
      { type: "project.rename", name: "Should not stick" },
      { type: "timeline.addClip", trackId: "track_missing", clip: { id: "clip_x", startMs: 0, durationMs: 1000 } },
    ]),
    (e: unknown) => e instanceof OpError && e.code === "track_not_found" && e.opIndex === 1,
  );
  assert.equal(JSON.stringify(p), before);
});

test("validation rejects overlaps, dangling refs and bad MIDI", () => {
  const p = seeded();
  assert.throws(
    () => applyOps(p, [{ type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_2", startMs: 4000, durationMs: 4000 } }]),
    /overlaps/,
  );
  assert.throws(
    () => applyOps(p, [{ type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_3", assetId: "nope", startMs: 9000, durationMs: 1000 } }]),
    /unknown asset/,
  );
  const withMusic = applyOps(p, [
    { type: "music.set", music: { bpm: 82, key: "F major", tracks: [{ id: "mt_keys", name: "Keys", kind: "midi", instrument: "rhodes", notes: [] }] } },
  ]).project;
  assert.throws(
    () => applyOps(withMusic, [{ type: "music.addNote", trackId: "mt_keys", note: { pitch: 200, startBeat: 0, durationBeats: 1 } }]),
    /pitch/,
  );
  const noted = applyOps(withMusic, [
    { type: "music.addNote", trackId: "mt_keys", note: { pitch: 65, startBeat: 0, durationBeats: 2, velocity: 80 } },
    { type: "music.setTempo", bpm: 90 },
  ]).project;
  assert.equal(noted.music?.bpm, 90);
  assert.equal(noted.music?.tracks[0].notes.length, 1);
});

test("undoLast walks the log backwards exactly", () => {
  let p = seeded();
  p = applyOps(p, [
    { type: "timeline.moveClip", trackId: "track_v1", clipId: "clip_1", startMs: 2000 },
    { type: "timeline.trimClip", trackId: "track_v1", clipId: "clip_1", durationMs: 5000 },
    { type: "project.rename", name: "Renamed" },
  ]).project;
  assert.equal(p.name, "Renamed");

  p = undoLast(p).project;
  assert.equal(p.name, "Launch cut");
  p = undoLast(p).project;
  assert.equal(p.timeline.tracks[0].clips[0].durationMs, 8000);
  p = undoLast(p).project;
  assert.equal(p.timeline.tracks[0].clips[0].startMs, 0);
  assert.equal(p.opLog.length, 3);

  const empty = createProject("Empty");
  assert.throws(() => undoLast(empty), (e: unknown) => e instanceof OpError && e.code === "nothing_to_undo");
});

test("photo layers and caption edits round-trip through undo", () => {
  let p = seeded();
  p = applyOps(p, [
    { type: "photo.set", photo: { width: 4000, height: 3000, layers: [{ id: "layer_bg", name: "Background", kind: "image", visible: true, opacity: 1 }] } },
    { type: "photo.addLayer", layer: { id: "layer_adj", name: "Exposure", kind: "adjustment", visible: true, opacity: 0.8, adjustment: { exposure: 0.4 } } },
    { type: "photo.updateLayer", layerId: "layer_adj", patch: { opacity: 0.5 } },
    { type: "timeline.setCaption", trackId: "track_captions", clipId: "cap_1", text: "Hello brave world" },
  ]).project;
  assert.equal(p.photo?.layers[1].opacity, 0.5);
  assert.equal(p.timeline.tracks[2].clips[0].caption?.text, "Hello brave world");
  p = undoLast(p).project;
  assert.equal(p.timeline.tracks[2].clips[0].caption?.text, "Hello world");
  p = undoLast(p).project;
  assert.equal(p.photo?.layers[1].opacity, 0.8);
});

test("malformed ops from JSON are rejected with clear errors", () => {
  const p = seeded();
  assert.throws(() => applyOps(p, [{ type: "timeline.explode" } as unknown as Op]), /unknown op type/);
  assert.throws(
    () => applyOps(p, [{ type: "timeline.moveClip", trackId: "track_v1" } as unknown as Op]),
    /clipId/,
  );
});
