import { test } from "node:test";
import assert from "node:assert/strict";
import { createProject, type Project } from "../../core-ir/src/index.ts";
import {
  BuiltinBrain, Director, DirectorError, firstInvocableBrain,
  resolveCraft, runEval, runQc, seededDefectFixtures, summarizeProject,
} from "../src/index.ts";

function talkingHead(): Project {
  const project = createProject("Talking head", { id: "proj_th", now: "2026-01-01T00:00:00.000Z" });
  project.assets.push(
    { id: "asset_v", kind: "video", name: "take.mp4", uri: "file:///take.mp4", durationMs: 30_000 },
    { id: "asset_a", kind: "audio", name: "take.wav", uri: "file:///take.wav", durationMs: 30_000 },
  );
  project.timeline.tracks[0].clips.push({
    id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 8000, label: "take",
    caption: {
      text: "Hello um world again friends this is the show",
      words: [
        { text: "Hello", startMs: 0, endMs: 500 },
        { text: "um", startMs: 600, endMs: 800 },
        { text: "world", startMs: 900, endMs: 1400 },
        { text: "again", startMs: 3000, endMs: 3500 },
        { text: "friends", startMs: 3600, endMs: 4200 },
        { text: "this", startMs: 4300, endMs: 4700 },
        { text: "is", startMs: 4800, endMs: 5100 },
        { text: "the", startMs: 5200, endMs: 5500 },
        { text: "show", startMs: 5600, endMs: 6200 },
      ],
    },
  });
  project.timeline.tracks[1].clips.push({ id: "clip_a1", assetId: "asset_a", startMs: 0, durationMs: 8000, gainDb: -3 });
  return project;
}

test("confidence outside 0..1 is invalid, not an approval bypass", async () => {
  const brain = {
    name: "overconfident", kind: "api" as const,
    plan: () => [{
      id: "x", title: "X", confidence: 2,
      ops: [{ type: "project.rename" as const, name: "Nope" }],
    }],
  };
  const plan = await new Director({ brain }).plan("go", talkingHead());
  assert.equal(plan.status, "invalid");
  assert.ok(plan.validation.issues.some((i) => i.code === "invalid_confidence" && i.severity === "error"));
  for (const confidence of [-0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const p = await new Director({
      brain: { ...brain, plan: () => [{ id: "x", title: "X", confidence, ops: [{ type: "project.rename" as const, name: "N" }] }] },
    }).plan("go", talkingHead());
    assert.equal(p.status, "invalid", `confidence ${confidence}`);
  }
});

test("resolveCraft: explicit undefined does not erase preset defaults", () => {
  const resolved = resolveCraft({ maxGradeSaturation: undefined, pauseFloorMs: undefined });
  assert.equal(resolved.maxGradeSaturation, 1.25);
  assert.equal(resolved.pauseFloorMs, 250);
  assert.equal(new Director({ craft: { maxGradeSaturation: undefined } }).craft.maxGradeSaturation, 1.25);
});

test("subset approval rejects steps depending on omitted steps", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("Clean up this talking head, punch in", project);
  assert.equal(plan.status, "awaiting-approval", JSON.stringify(plan.validation.issues));
  assert.throws(
    () => director.approve(plan, project, { stepIds: ["punch-in"], acknowledgeFlagged: true }),
    (e: unknown) => e instanceof DirectorError && e.code === "dependent_steps" && /cleanup/.test(e.message),
  );
  // The dependent subset together applies cleanly.
  const { project: applied } = director.approve(plan, project, {
    stepIds: ["cleanup", "punch-in"], acknowledgeFlagged: true,
  });
  assert.ok(applied.opLog.length > 0);
});

test("reframe emits renderer focal keyframes on picture clips", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("9:16 reframe variant", project);
  const reframe = plan.steps.find((s) => s.id === "reframe");
  assert.ok(reframe && reframe.ops.length >= 2);
  assert.ok(reframe.ops.every((o) => o.type === "timeline.addKeyframe"));
  const props = reframe.ops.map((o) => (o.type === "timeline.addKeyframe" ? o.keyframe.property : ""));
  assert.deepEqual(props.sort(), ["reframe.focalX", "reframe.focalY"]);
  const { project: applied } = director.approve(plan, project, { acknowledgeFlagged: true });
  const clip = applied.timeline.tracks[0].clips[0];
  assert.ok(clip.keyframes?.some((k) => k.property === "reframe.focalX" && k.value === 0.5));
  assert.ok(!applied.timeline.tracks.some((t) => t.kind === "effect"));
});

test("regenerating captions after cleanup does not double-remove caption clips", async () => {
  const project = talkingHead();
  project.timeline.tracks[2].clips.push({
    id: "clip_old_cap", startMs: 0, durationMs: 8000,
    caption: { text: "old captions" },
  });
  const director = new Director();
  const plan = await director.plan("Clean up this talking head, regenerate captions", project);
  assert.equal(plan.status, "awaiting-approval", JSON.stringify(plan.validation.issues));
  const { project: applied } = director.approve(plan, project, { acknowledgeFlagged: true });
  const captions = applied.timeline.tracks.find((t) => t.kind === "caption");
  assert.ok(captions && captions.clips.length >= 1);
  assert.ok(!captions.clips.some((c) => c.id === "clip_old_cap"));
});

test("cleanup+captions does not duplicate captions on picture clips", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("Clean up this talking head, add captions", project);
  const { project: applied } = director.approve(plan, project, { acknowledgeFlagged: true });
  const videoCaptions = applied.timeline.tracks
    .filter((t) => t.kind === "video")
    .flatMap((t) => t.clips.filter((c) => c.caption?.text));
  assert.deepEqual(videoCaptions, []);
  assert.ok(applied.timeline.tracks.find((t) => t.kind === "caption")?.clips.length);
});

test("J/L cuts shift audio segment timing instead of inert markers", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("Clean up this talking head", project);
  const cleanup = plan.steps.find((s) => s.id === "cleanup");
  assert.ok(cleanup);
  assert.ok(!cleanup.ops.some(
    (o) => o.type === "timeline.addKeyframe" && o.keyframe.property === "jlCutMs",
  ));
  const { project: applied } = director.approve(plan, project, { acknowledgeFlagged: true });
  const video = applied.timeline.tracks[0].clips.map((c) => c.startMs).sort((a, b) => a - b);
  const audio = applied.timeline.tracks[1].clips.map((c) => c.startMs).sort((a, b) => a - b);
  assert.equal(audio.length, video.length);
  // At least one joined audio segment leads/trails its picture segment.
  assert.ok(audio.some((start, i) => i > 0 && start !== video[i]),
    `audio ${audio} vs video ${video}`);
});

test("QC hard gates include displayed captions on video clips", () => {
  const project = talkingHead();
  project.timeline.tracks[0].clips[0].durationMs = 500;
  project.timeline.tracks[0].clips[0].caption = {
    text: "This video caption is far too long to read in half a second flat",
  };
  const report = runQc(project, { measuredLufs: -14 });
  const codes = report.issues.filter((i) => i.severity === "error").map((i) => i.code);
  assert.ok(codes.includes("caption_too_fast"), codes.join(","));
  assert.ok(codes.includes("caption_cue_too_short"), codes.join(","));
});

test("QC: MIDI music is not renderable audio; embedded audio is explicit", async () => {
  const director = new Director();
  const project = talkingHead();
  project.timeline.tracks[1].clips = [];
  const plan = await director.plan("lofi music score", project);
  const { project: applied } = director.approve(plan, project, { acknowledgeFlagged: true });
  assert.ok(applied.music);
  const report = runQc(applied, { measuredLufs: -14 });
  assert.ok(report.issues.some((i) => i.code === "no_audio"));
  assert.equal(report.loudness.status, "no-audio");
  const embedded = runQc(applied, { measuredLufs: -14, hasEmbeddedAudio: true });
  assert.ok(!embedded.issues.some((i) => i.code === "no_audio"));
  assert.equal(embedded.loudness.status, "pass");
});

test("firstInvocableBrain: custom brain without status is invocable", () => {
  const custom = { name: "custom", kind: "local" as const, plan: () => [] };
  assert.equal(firstInvocableBrain([custom]), custom);
  const detected = {
    name: "detected", kind: "api" as const,
    status: { available: true, invoked: false, detail: "not wired" },
    plan: () => [],
  };
  assert.equal(firstInvocableBrain([detected, custom]), custom);
});

test("runEval: empty set scores 0; unlisted error codes fail fixtures", () => {
  assert.deepEqual(runEval([]), { total: 0, passed: 0, score: 0, results: [] });
  const [clean] = seededDefectFixtures();
  const mislabelled = { ...clean, name: "mislabelled", expectCodes: ["no_such_code"] };
  const report = runEval([mislabelled]);
  assert.equal(report.results[0].pass, false);
  const hard = seededDefectFixtures().find((f) => f.name === "craft-hard-gates");
  assert.ok(hard?.expectCodes.includes("caption_too_fast"));
  assert.ok(hard?.expectCodes.includes("caption_word_outside_clip"));
});

test("empty step without deferredReason is an error", async () => {
  const brain = {
    name: "empty", kind: "api" as const,
    plan: () => [{ id: "x", title: "Nothing", ops: [] }],
  };
  const plan = await new Director({ brain }).plan("go", talkingHead());
  assert.equal(plan.status, "invalid");
  assert.ok(plan.validation.issues.some((i) => i.code === "empty_step" && i.severity === "error"));
});

test("approve rejects a plan made against a since-changed project", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("vivid grade", project);
  const changed = structuredClone(project);
  changed.name = "Edited meanwhile";
  assert.throws(
    () => director.approve(plan, changed, { acknowledgeFlagged: true }),
    (e: unknown) => e instanceof DirectorError && e.code === "stale_plan",
  );
  // Unchanged project still approves.
  director.approve(plan, project, { acknowledgeFlagged: true });
});

test("QC caption line gate uses actual wrapped lines, not total chars", () => {
  const project = talkingHead();
  // Under 2x42 chars total, but the first authored line alone is 50 chars.
  project.timeline.tracks[2].clips.push({
    id: "cap_long_line", startMs: 0, durationMs: 6000,
    caption: { text: `${"x".repeat(50)}\nshort` },
  });
  const report = runQc(project, { measuredLufs: -14 });
  assert.ok(report.issues.some((i) => i.code === "caption_line_too_long" && i.severity === "error"));
  // Explicit short lines within the gate pass the line check.
  const ok = talkingHead();
  ok.timeline.tracks[2].clips.push({
    id: "cap_ok", startMs: 0, durationMs: 6000,
    caption: { text: "short line one\nshort line two" },
  });
  assert.ok(!runQc(ok, { measuredLufs: -14 }).issues.some((i) => i.code === "caption_line_too_long"));
});

test("QC skips muted tracks and picture-checks only the picture track", () => {
  const project = talkingHead();
  // Secondary video track with a huge gap + black clip: not rendered.
  project.timeline.tracks.push({
    id: "track_v2", kind: "video", name: "V2",
    clips: [
      { id: "v2a", assetId: "asset_v", startMs: 0, durationMs: 1000, opacity: 0 },
      { id: "v2b", assetId: "asset_v", startMs: 9000, durationMs: 1000 },
    ],
  });
  // Muted audio track with a hot gain clip: not rendered either.
  project.timeline.tracks.push({
    id: "track_a_muted", kind: "audio", name: "Muted", muted: true,
    clips: [{ id: "am1", assetId: "asset_a", startMs: 0, durationMs: 20_000, gainDb: 20 }],
  });
  const report = runQc(project, { measuredLufs: -14 });
  assert.ok(!report.issues.some((i) => i.code === "black_gap"), JSON.stringify(report.issues));
  assert.ok(!report.issues.some((i) => i.code === "black_clip"));
  assert.ok(!report.issues.some((i) => i.code === "gain_hot"));
  assert.equal(report.stats.videoClips, 1);
  assert.equal(report.stats.audioClips, 1);
  assert.equal(report.stats.durationMs, 8000);
});

test("caption padding does not extend the final cue past the timeline", () => {
  const project = createProject("Short", { id: "proj_short" });
  project.assets.push({ id: "asset_v", kind: "video", name: "t.mp4", uri: "file:///t.mp4", durationMs: 10_000 });
  project.timeline.tracks[0].clips.push({
    id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 2000,
    caption: {
      text: "hello world again",
      words: [
        { text: "hello", startMs: 1200, endMs: 1500 },
        { text: "world", startMs: 1600, endMs: 1850 },
        { text: "again", startMs: 1900, endMs: 2000 },
      ],
    },
  });
  const steps = new BuiltinBrain().plan("add captions", summarizeProject(project));
  const captions = steps.find((s) => s.id === "captions");
  assert.ok(captions);
  for (const op of captions.ops) {
    if (op.type === "timeline.addClip" && op.trackId === "track_captions") {
      assert.ok(op.clip.startMs + op.clip.durationMs <= 2000,
        `cue ends ${op.clip.startMs + op.clip.durationMs} > 2000`);
      assert.ok(op.clip.durationMs >= 200);
    }
  }
});

test("adjacent clip gaps respect configured minSilenceMs", () => {
  const project = createProject("Gaps", { id: "proj_gaps" });
  project.assets.push({ id: "asset_v", kind: "video", name: "t.mp4", uri: "file:///t.mp4", durationMs: 30_000 });
  project.timeline.tracks[0].clips.push(
    { id: "c1", assetId: "asset_v", startMs: 0, durationMs: 2000 },
    { id: "c2", assetId: "asset_v", startMs: 2601, durationMs: 2000 },
  );
  const summary = summarizeProject(project);
  const strict = new BuiltinBrain({ minSilenceMs: 1000 }).plan("clean up the talking head", summary);
  assert.ok(strict[0].deferredReason, "601ms gap is below a 1000ms threshold: nothing to cut");
  const loose = new BuiltinBrain({ minSilenceMs: 400 }).plan("clean up the talking head", summary);
  assert.ok(loose[0].ops.length > 0, "601ms gap exceeds a 400ms threshold: cut");
});

test("loudness target parses decimals", () => {
  const steps = new BuiltinBrain().plan("normalise to -14.5 LUFS", summarizeProject(talkingHead()));
  const loudness = steps.find((s) => s.id === "loudness");
  assert.equal(loudness?.params?.targetLufs, -14.5);
});

test("restraint budget has no floor of eight cuts", async () => {
  const project = createProject("Dense", { id: "proj_dense" });
  project.assets.push({ id: "asset_v", kind: "video", name: "t.mp4", uri: "file:///t.mp4", durationMs: 60_000 });
  const words = Array.from({ length: 10 }, (_, i) => ({
    text: `word${i}`, startMs: i * 1000, endMs: i * 1000 + 300,
  }));
  project.timeline.tracks[0].clips.push({
    id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 10_000,
    caption: { text: words.map((w) => w.text).join(" "), words },
  });
  // 1 cut/min over a 10s timeline budgets a single cut, not eight.
  const director = new Director({ craft: { maxCutsPerMinute: 1 } });
  const plan = await director.plan("clean up the talking head", project);
  const cleanup = plan.steps.find((s) => s.id === "cleanup");
  const restraint = cleanup?.params?.restraint as { budget: number; droppedCuts: number };
  assert.equal(restraint.budget, 1);
  assert.ok(restraint.droppedCuts > 0);
});

test("runQc reports malformed projects instead of crashing", () => {
  for (const bad of [
    null, undefined, 42, {},
    { assets: "nope", colourGrades: [], timeline: { tracks: [] } },
    { assets: [], colourGrades: null, timeline: { tracks: [] } },
    { assets: [], colourGrades: [], timeline: null },
    { assets: [], colourGrades: [], timeline: { tracks: "nope" } },
  ]) {
    const report = runQc(bad as unknown as Project);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((i) => i.code === "invalid_project"));
  }
  // Malformed entries inside otherwise-shaped collections do not crash.
  const project = talkingHead();
  (project.timeline.tracks as unknown[]).push(null, { id: "x", kind: "video", clips: "nope" });
  (project.assets as unknown[]).push(null);
  (project.colourGrades as unknown[]).push(null);
  assert.doesNotThrow(() => runQc(project));
});
