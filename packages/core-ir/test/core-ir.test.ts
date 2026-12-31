import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyOps, createProject, timelineDurationMs, undoLast, validateProject,
  OpError, type Op, type Project,
} from "../src/index.ts";

/** Project state excluding the op-log/clock, for exact undo comparisons. */
function stateOf(p: Project): unknown {
  const { opLog: _opLog, updatedAt: _updatedAt, ...rest } = p;
  return rest;
}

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
  // The inverses must actually restore the pre-batch state, not just exist.
  let undone = project;
  for (let i = 0; i < 3; i++) undone = undoLast(undone).project;
  assert.deepEqual(stateOf(undone), stateOf(p));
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
  p = undoLast(p).project;
  assert.deepEqual(p.photo?.layers.map((l) => l.id), ["layer_bg"], "adjustment layer removed");
  p = undoLast(p).project;
  assert.equal(p.photo, undefined, "photo cleared");
  assert.deepEqual(stateOf(p), stateOf(seeded()));
});

test("malformed ops from JSON are rejected with clear errors", () => {
  const p = seeded();
  assert.throws(() => applyOps(p, [{ type: "timeline.explode" } as unknown as Op]), /unknown op type/);
  assert.throws(
    () => applyOps(p, [{ type: "timeline.moveClip", trackId: "track_v1" } as unknown as Op]),
    /clipId/,
  );
});

test("createProject rejects invalid dimensions/fps instead of persisting them", () => {
  for (const opts of [{ width: 0 }, { width: -1920 }, { height: Number.NaN }, { fps: 0 }, { fps: 241 }, { fps: -30 }]) {
    assert.throws(
      () => createProject("Bad", opts),
      (e: unknown) => e instanceof OpError && e.code === "invalid_project",
      JSON.stringify(opts),
    );
  }
  assert.deepEqual(validateProject(createProject("Edge", { width: 1, height: 1, fps: 240 })), []);
  assert.deepEqual(validateProject(createProject("Edge", { fps: 1 })), []);
});

test("validateProject reports malformed collections instead of treating them as empty", () => {
  const base = seeded();
  const cases: Array<[string, (p: any) => void, RegExp]> = [
    ["missing assets", (p) => { delete p.assets; }, /assets/],
    ["assets not array", (p) => { p.assets = {}; }, /assets/],
    ["missing colourGrades", (p) => { delete p.colourGrades; }, /colourGrades/],
    ["null grade", (p) => { p.colourGrades = [null]; }, /colourGrades\[0\]/],
    ["missing tracks", (p) => { delete p.timeline.tracks; }, /timeline\.tracks/],
    ["clips not array", (p) => { p.timeline.tracks[0].clips = "x"; }, /clips/],
    ["null clip", (p) => { p.timeline.tracks[0].clips = [null]; }, /clips\[0\]/],
    ["missing opLog", (p) => { delete p.opLog; }, /opLog/],
    ["opLog not array", (p) => { p.opLog = {}; }, /opLog/],
    ["malformed op record", (p) => { p.opLog = [{ seq: 1 }]; }, /opLog\[0\]/],
    ["photo layers missing", (p) => { p.photo = { width: 10, height: 10 }; }, /photo\.layers/],
    ["music tracks missing", (p) => { p.music = { bpm: 90 }; }, /music\.tracks/],
    ["notes missing", (p) => { p.music = { bpm: 90, tracks: [{ id: "t", name: "T", kind: "midi" }] }; }, /notes/],
    ["null note", (p) => { p.music = { bpm: 90, tracks: [{ id: "t", name: "T", kind: "midi", notes: [null] }] }; }, /notes\[0\]/],
  ];
  for (const [label, mutate, pathRe] of cases) {
    const p = structuredClone(base) as any;
    mutate(p);
    const issues = validateProject(p); // must not throw
    assert.ok(issues.some((i) => i.severity === "error" && pathRe.test(i.path)), `${label}: ${JSON.stringify(issues)}`);
  }
});

test("validateProject validates keyframe value and easing", () => {
  const p = seeded() as any;
  p.timeline.tracks[0].clips[0].keyframes = [
    { atMs: 0, property: "opacity" },
    { atMs: 1, property: "opacity", value: { nested: true } },
    { atMs: 2, property: "opacity", value: 1, easing: "bounce" },
    { atMs: 3, property: "opacity", value: "1", easing: "hold" },
  ];
  const issues = validateProject(p);
  assert.ok(issues.some((i) => i.path.endsWith("keyframes[0].value")));
  assert.ok(issues.some((i) => i.path.endsWith("keyframes[1].value")));
  assert.ok(issues.some((i) => i.path.endsWith("keyframes[2].easing")));
  assert.ok(!issues.some((i) => i.path.includes("keyframes[3]")));
});

test("undoing a duplicate keyframe/note removes the inserted one, not the original", () => {
  let p = applyOps(seeded(), [
    { type: "timeline.addKeyframe", trackId: "track_v1", clipId: "clip_1", keyframe: { atMs: 100, property: "opacity", value: 0.2 } },
    { type: "music.set", music: { bpm: 90, tracks: [{ id: "mt", name: "Keys", kind: "midi", notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 40 }] }] } },
  ]).project;
  p = applyOps(p, [
    { type: "timeline.addKeyframe", trackId: "track_v1", clipId: "clip_1", keyframe: { atMs: 100, property: "opacity", value: 0.9 } },
    { type: "music.addNote", trackId: "mt", note: { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 120 } },
  ]).project;
  assert.deepEqual(p.timeline.tracks[0].clips[0].keyframes?.map((k) => k.value), [0.2, 0.9]);
  assert.deepEqual(p.music?.tracks[0].notes.map((n) => n.velocity), [40, 120]);
  p = undoLast(p).project; // note
  assert.deepEqual(p.music?.tracks[0].notes.map((n) => n.velocity), [40]);
  p = undoLast(p).project; // keyframe
  assert.deepEqual(p.timeline.tracks[0].clips[0].keyframes?.map((k) => k.value), [0.2]);
});

test("first caption edit undoes to no caption; clearCaption round-trips", () => {
  let p = applyOps(seeded(), [
    { type: "timeline.addClip", trackId: "track_captions", clip: { id: "cap_2", startMs: 2000, durationMs: 1000 } },
    { type: "timeline.setCaption", trackId: "track_captions", clipId: "cap_2", text: "First words" },
  ]).project;
  p = undoLast(p).project; // previously recorded an empty caption and failed validation
  assert.equal(p.timeline.tracks[2].clips.find((c) => c.id === "cap_2")?.caption, undefined);

  p = applyOps(p, [{ type: "timeline.clearCaption", trackId: "track_captions", clipId: "cap_1" }]).project;
  assert.equal(p.timeline.tracks[2].clips[0].caption, undefined);
  p = undoLast(p).project;
  assert.equal(p.timeline.tracks[2].clips[0].caption?.text, "Hello world");
  assert.equal(p.timeline.tracks[2].clips[0].caption?.words?.length, 2);
});

test("trim undo preserves inMs absence exactly", () => {
  const before = seeded();
  assert.ok(!("inMs" in before.timeline.tracks[0].clips[0]));
  let p = applyOps(before, [
    { type: "timeline.trimClip", trackId: "track_v1", clipId: "clip_1", inMs: 500, durationMs: 4000 },
  ]).project;
  assert.equal(p.timeline.tracks[0].clips[0].inMs, 500);
  p = undoLast(p).project;
  assert.ok(!("inMs" in p.timeline.tracks[0].clips[0]), "undo must not invent inMs: 0");
  assert.deepEqual(stateOf(p), stateOf(before));
  // Explicit null clears; undo restores the previous value.
  p = applyOps(before, [{ type: "timeline.trimClip", trackId: "track_v1", clipId: "clip_1", inMs: 250 }]).project;
  p = applyOps(p, [{ type: "timeline.trimClip", trackId: "track_v1", clipId: "clip_1", inMs: null }]).project;
  assert.ok(!("inMs" in p.timeline.tracks[0].clips[0]));
  p = undoLast(p).project;
  assert.equal(p.timeline.tracks[0].clips[0].inMs, 250);
});

test("photo layer id is immutable and optional-field patches undo exactly", () => {
  const withPhoto = applyOps(seeded(), [
    { type: "photo.set", photo: { width: 100, height: 100, layers: [{ id: "l1", name: "BG", kind: "image", visible: true, opacity: 1 }] } },
  ]).project;
  assert.throws(
    () => applyOps(withPhoto, [{ type: "photo.updateLayer", layerId: "l1", patch: { id: "l2" } }]),
    (e: unknown) => e instanceof OpError && /immutable/.test(e.message),
  );
  let p = applyOps(withPhoto, [
    { type: "photo.updateLayer", layerId: "l1", patch: { blendMode: "screen" } },
  ]).project;
  assert.equal(p.photo?.layers[0].blendMode, "screen");
  p = undoLast(p).project;
  assert.ok(p.photo && !("blendMode" in p.photo.layers[0]));
  assert.deepEqual(stateOf(p), stateOf(withPhoto));
});

test("moveClip rejects locked source and destination tracks", () => {
  const p = applyOps(seeded(), [
    { type: "timeline.addTrack", track: { id: "track_locked", kind: "video", name: "Locked", locked: true, clips: [] } },
  ]).project;
  const before = JSON.stringify(p);
  assert.throws(
    () => applyOps(p, [{ type: "timeline.moveClip", trackId: "track_v1", clipId: "clip_1", startMs: 0, toTrackId: "track_locked" }]),
    (e: unknown) => e instanceof OpError && e.code === "track_locked",
  );
  assert.equal(JSON.stringify(p), before);
  const lockedSource = structuredClone(p);
  lockedSource.timeline.tracks[0].locked = true;
  assert.throws(
    () => applyOps(lockedSource, [{ type: "timeline.moveClip", trackId: "track_v1", clipId: "clip_1", startMs: 1000 }]),
    (e: unknown) => e instanceof OpError && e.code === "track_locked",
  );
});

test("malformed nested op payloads are OpErrors, never TypeErrors or stored IR", () => {
  const p = seeded();
  const before = JSON.stringify(p);
  const badOps: unknown[] = [
    { type: "photo.set", photo: { width: 10, height: 10, layers: "x" } },
    { type: "photo.set", photo: { width: 10, height: 10, layers: [null] } },
    { type: "music.set", music: { bpm: 90, tracks: [null] } },
    { type: "music.set", music: { bpm: 90, tracks: [{ id: "t", name: "T", kind: "midi", notes: "x" }] } },
    { type: "timeline.addTrack", track: { id: "t", kind: "video", name: "T", clips: "x" } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "c", startMs: 9000, durationMs: 10, caption: { text: "x", words: [null] } } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "c", startMs: "0", durationMs: 10 } },
    { type: "colour.upsertGrade", grade: null },
    { type: "colour.upsertGrade", grade: { id: "g", name: "G", cdl: { slope: "x", offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 } } },
    { type: "timeline.addKeyframe", trackId: "track_v1", clipId: "clip_1", keyframe: { atMs: 0, property: "opacity", value: {} } },
    { type: "timeline.addKeyframe", trackId: "track_v1", clipId: "clip_1", keyframe: { atMs: 0, property: "opacity", value: 1, easing: "bounce" } },
    { type: "music.addNote", trackId: "mt", note: { pitch: "60", startBeat: 0, durationBeats: 1 } },
    { type: "asset.add", asset: { id: "a2" } },
    { type: "timeline.setCaption", trackId: "track_captions", clipId: "cap_1", text: "x", words: [{ text: "x" }] },
    { type: "timeline.moveClip", trackId: "track_v1", clipId: "clip_1", startMs: 0, toTrackId: 42 },
    null,
    "timeline.rename",
  ];
  for (const op of badOps) {
    assert.throws(
      () => applyOps(p, [op as Op]),
      (e: unknown) => e instanceof OpError && e.code === "invalid_op",
      JSON.stringify(op),
    );
  }
  assert.equal(JSON.stringify(p), before);
});

test("every op batch round-trips through undo to the exact prior state", () => {
  const rich = applyOps(seeded(), [
    { type: "asset.add", asset: { id: "asset_b", kind: "audio", name: "b.wav", uri: "/media/b.wav" } },
    { type: "colour.upsertGrade", grade: { id: "g1", name: "G1", cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 } } },
    { type: "colour.upsertGrade", grade: { id: "g2", name: "G2", cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 } } },
    { type: "photo.set", photo: { width: 10, height: 10, layers: [
      { id: "l1", name: "One", kind: "image", visible: true, opacity: 1 },
      { id: "l2", name: "Two", kind: "adjustment", visible: true, opacity: 0.5 },
      { id: "l3", name: "Three", kind: "text", visible: true, opacity: 1 },
    ] } },
    { type: "music.set", music: { bpm: 90, tracks: [
      { id: "m1", name: "One", kind: "midi", notes: [] },
      { id: "m2", name: "Two", kind: "midi", notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] },
      { id: "m3", name: "Three", kind: "midi", notes: [] },
    ] } },
  ]).project;
  const batches: Op[][] = [
    [{ type: "project.rename", name: "New name" }],
    [{ type: "asset.remove", assetId: "asset_b" }],
    [{ type: "timeline.removeTrack", trackId: "track_a1" }],
    [{ type: "timeline.addTrack", track: { id: "track_x", kind: "effect", name: "FX", clips: [] } }],
    [{ type: "timeline.removeClip", trackId: "track_v1", clipId: "clip_1" }],
    [{ type: "timeline.moveClip", trackId: "track_v1", clipId: "clip_1", startMs: 1000, toTrackId: "track_a1" }],
    [{ type: "colour.removeGrade", gradeId: "g1" }],
    [{ type: "colour.applyToClip", trackId: "track_v1", clipId: "clip_1", gradeId: "g2" }],
    [{ type: "photo.removeLayer", layerId: "l2" }],
    [{ type: "photo.clear" }],
    [{ type: "music.removeTrack", trackId: "m2" }],
    [{ type: "music.removeNote", trackId: "m2", index: 0 }],
    [{ type: "music.setTempo", bpm: 120 }],
    [{ type: "music.clear" }],
  ];
  for (const batch of batches) {
    let p = applyOps(rich, batch).project;
    for (let i = 0; i < batch.length; i++) p = undoLast(p).project;
    assert.deepEqual(stateOf(p), stateOf(rich), batch[0].type);
  }
});
