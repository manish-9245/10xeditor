import { test } from "node:test";
import assert from "node:assert/strict";
import { createProject, type Project } from "../../core-ir/src/index.ts";
import { BuiltinBrain, Director, resolveCraft, runQc, summarizeProject, TASTE_PRESETS } from "../src/index.ts";

function projectWithWords(durationMs: number, words: { text: string; startMs: number; endMs: number }[]): Project {
  const project = createProject("Craft", { id: "proj_craft", now: "2026-01-01T00:00:00.000Z" });
  project.assets.push({ id: "asset_v", kind: "video", name: "take.mp4", uri: "file:///take.mp4", durationMs: durationMs + 10_000 });
  project.timeline.tracks[0].clips.push({
    id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs,
    caption: { text: words.map((w) => w.text).join(" "), words },
  });
  project.timeline.tracks[1].clips.push({ id: "clip_a1", startMs: 0, durationMs, gainDb: -3 });
  return project;
}

test("taste presets: Natural is the default, Retention is opt-in", () => {
  assert.equal(resolveCraft().preset, "natural");
  assert.equal(resolveCraft().pauseFloorMs, 250);
  assert.equal(resolveCraft({ preset: "retention" }).pauseFloorMs, 120);
  assert.equal(resolveCraft({ preset: "podcast" }).podcastLufs, -16);
  assert.equal(TASTE_PRESETS.natural.captionMaxCps, 20);
  assert.equal(new Director().craft.preset, "natural");
  assert.equal(new Director({ craft: { preset: "retention" } }).craft.maxCutsPerMinute, 30);
});

test("cleanup keeps a human breath: pause floor by preset", async () => {
  const words = [
    { text: "Hello", startMs: 0, endMs: 500 },
    { text: "world", startMs: 3000, endMs: 3500 },
  ];
  const natural = await new Director().plan("clean up the talking head", projectWithWords(6000, words));
  assert.equal(natural.steps[0].params?.pauseFloorMs, 250);
  // Actual cut boundaries: 500..3000 gap, 125ms pad each side (250 floor).
  assert.deepEqual(natural.steps[0].params?.cuts, [{ start: 625, end: 2875 }]);
  const videoSegs = natural.steps[0].ops
    .filter((o) => o.type === "timeline.addClip" && o.trackId === "track_v1")
    .map((o) => (o.type === "timeline.addClip" ? [o.clip.startMs, o.clip.durationMs] : []));
  assert.deepEqual(videoSegs, [[0, 625], [625, 3125]]);
  const retention = await new Director({ craft: { preset: "retention" } })
    .plan("clean up the talking head", projectWithWords(6000, words));
  assert.equal(retention.steps[0].params?.pauseFloorMs, 120);
  assert.deepEqual(retention.steps[0].params?.cuts, [{ start: 560, end: 2940 }]);
});

test("restraint budget drops excess cuts and flags the step", async () => {
  const words = Array.from({ length: 30 }, (_, i) => ({
    text: `word${i}`, startMs: i * 2000, endMs: i * 2000 + 500,
  }));
  const plan = await new Director().plan("clean up the talking head", projectWithWords(60_000, words));
  const cleanup = plan.steps.find((s) => s.id === "cleanup");
  const restraint = cleanup?.params?.restraint as { droppedCuts: number };
  assert.ok(restraint.droppedCuts > 0, "over-budget cuts are dropped, not silently kept");
  assert.equal(cleanup?.needsReview, true);
  assert.ok(plan.diff?.flaggedSteps.includes("cleanup"));
  assert.ok(plan.validation.issues.some((i) => i.code === "low_confidence"));
});

test("filler density preserved in long-form, removed on explicit ask", () => {
  const words = Array.from({ length: 90 }, (_, i) => ({
    text: i === 10 || i === 50 ? "um" : `word${i}`,
    startMs: i * 1000, endMs: i * 1000 + 800,
  }));
  const brain = new BuiltinBrain();
  const summary = summarizeProject(projectWithWords(90_000, words));
  const gentle = brain.plan("clean up the talking head", summary);
  assert.ok(gentle[0].deferredReason, "isolated fillers kept: nothing to cut");
  const explicit = brain.plan("clean up the talking head, remove filler words", summary);
  assert.ok(explicit[0].ops.length > 0, "explicit filler removal cuts");
});

test("grade defaults to Natural with skin-protection caps", () => {
  const brain = new BuiltinBrain();
  const summary = summarizeProject(projectWithWords(6000, [{ text: "hi", startMs: 0, endMs: 500 }]));
  const natural = brain.plan("add a grade", summary).find((s) => s.id === "grade");
  const naturalGrade = natural?.ops.find((o) => o.type === "colour.upsertGrade");
  assert.ok(naturalGrade?.type === "colour.upsertGrade");
  assert.equal(naturalGrade.grade.cdl.saturation, 0.95);
  assert.equal(natural?.needsReview, true);
  const vivid = brain.plan("vivid grade", summary).find((s) => s.id === "grade");
  const vividGrade = vivid?.ops.find((o) => o.type === "colour.upsertGrade");
  assert.ok(vividGrade?.type === "colour.upsertGrade");
  assert.ok(vividGrade.grade.cdl.saturation <= 1.25);
});

test("QC hard gates: true peak, skin hue, texture, cue duration, CPS", () => {
  const project = projectWithWords(10_000, [{ text: "hi", startMs: 0, endMs: 500 }]);
  project.timeline.tracks[2].clips.push({
    id: "cap1", startMs: 0, durationMs: 500, caption: { text: "Too short cue here" },
  });
  const report = runQc(project, {
    measuredLufs: -14, measuredTruePeakDbtp: -0.2,
    measuredSkinHueDeviationDeg: 15, textureRetention: 0.5,
  });
  const codes = report.issues.filter((i) => i.severity === "error").map((i) => i.code);
  for (const code of ["true_peak_over", "skin_hue_deviation", "texture_retention", "caption_cue_too_short", "caption_too_fast"]) {
    assert.ok(codes.includes(code), `expected hard gate ${code}, got ${codes}`);
  }
  assert.equal(report.ok, false);
  assert.equal(report.loudness.truePeakCeilingDbtp, -1);
  assert.ok(report.metrics.cutDensityPerMinute >= 0);
  assert.ok(report.metrics.captionMaxCharsPerSec > 20);
});

test("QC metrics: cut density, zoom jump, uniform shot lengths", () => {
  const project = projectWithWords(60_000, [{ text: "hi", startMs: 0, endMs: 500 }]);
  project.timeline.tracks[0].clips = Array.from({ length: 20 }, (_, i) => ({
    id: `clip_${i}`, assetId: "asset_v", startMs: i * 3000, durationMs: 3000,
    keyframes: i === 0
      ? [{ atMs: 0, property: "scale", value: 1 }, { atMs: 100, property: "scale", value: 1.4 }]
      : undefined,
  }));
  const report = runQc(project, { measuredLufs: -14 });
  assert.ok(report.metrics.cutDensityPerMinute > 12);
  assert.ok(report.issues.some((i) => i.code === "cut_density_over_budget"));
  assert.ok(report.issues.some((i) => i.code === "zoom_jump"));
  assert.ok(report.issues.some((i) => i.code === "uniform_shot_lengths"));
  assert.equal(report.metrics.maxZoomJump, 0.4);
});
