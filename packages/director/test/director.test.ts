import { test } from "node:test";
import assert from "node:assert/strict";
import { createProject, type Project } from "../../core-ir/src/index.ts";
import {
  BrainNotInvokedError, BuiltinBrain, Director, DirectorError,
  discoverBrains, firstInvocableBrain, runQc, summarizeProject,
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

test("builtin brain plans cleanup+captions+grade+reframe+music as real ops", async () => {
  const project = talkingHead();
  const untouched = structuredClone(project);
  const director = new Director();
  const plan = await director.plan(
    "Clean up this talking head, add captions, teal grade, 9:16 reframe variant, lofi music score, normalise loudness",
    project,
  );
  assert.equal(plan.status, "awaiting-approval", JSON.stringify(plan.validation.issues));
  assert.equal(plan.brain.kind, "builtin");
  const ids = plan.steps.map((s) => s.id);
  assert.deepEqual(ids, ["cleanup", "captions", "punch-in", "grade", "reframe", "music", "loudness"]);
  assert.ok(plan.diff && plan.diff.opsApplied > 10);
  assert.ok(plan.diff.durationDeltaMs < 0, "silence/filler cuts shorten the timeline");
  assert.equal(plan.diff.before.durationMs, 8000);
  const loudness = plan.steps.find((s) => s.id === "loudness");
  assert.equal(loudness?.params?.targetLufs, -14);
  assert.ok(loudness?.deferredReason);
  // Planning never mutates the input (full deep comparison).
  assert.deepEqual(project, untouched);
});

test("approve applies ops, QC passes, state machine locks afterwards", async () => {
  const project = talkingHead();
  const director = new Director();
  const plan = await director.plan("Clean up this talking head, add captions, warm grade, lofi music", project);
  assert.ok(plan.diff?.flaggedSteps.includes("grade"), "taste steps are diff-flagged");
  assert.throws(() => director.approve(plan, project), /flagged for review/);
  const { project: applied, qc } = director.approve(plan, project, { acknowledgeFlagged: true });
  assert.equal(plan.status, "applied");
  assert.ok(applied.opLog.length > 0);
  assert.ok(applied.opLog.every((r) => r.actor === "director:builtin-rules"));
  const captions = applied.timeline.tracks.find((t) => t.kind === "caption");
  assert.ok(captions && captions.clips.length >= 1); // phrase segmentation: one broadcast cue for one short sentence
  assert.ok(!captions.clips.some((c) => /\bum\b/.test(c.caption?.text ?? "")), "filler word cut from captions too");
  assert.ok(applied.colourGrades.some((g) => g.id === "grade_director_warm"));
  assert.equal(applied.music?.bpm, 82);
  assert.equal(qc.ok, true, JSON.stringify(qc.issues));
  assert.equal(qc.loudness.targetLufs, -14);
  assert.equal(qc.loudness.status, "unmeasured");
  assert.throws(() => director.approve(plan, applied), DirectorError);
  assert.throws(() => director.reject(plan), DirectorError);
});

test("reject leaves the project untouched and locks the plan", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("add captions", project);
  director.reject(plan);
  assert.equal(plan.status, "rejected");
  assert.throws(() => director.approve(plan, project), /invalid_state|awaiting-approval/);
});

test("subset approval applies only the chosen steps", async () => {
  const director = new Director();
  const project = talkingHead();
  const plan = await director.plan("vivid grade and upbeat music score", project);
  const { project: applied } = director.approve(plan, project, { stepIds: ["grade"], acknowledgeFlagged: true });
  assert.ok(applied.colourGrades.some((g) => g.id === "grade_director_vivid"));
  assert.equal(applied.music, undefined);
  const plan2 = await director.plan("vivid grade", project);
  assert.throws(() => director.approve(plan2, project, { stepIds: ["nope"] }), DirectorError);
});

test("invalid brain output is caught by dry-run validation, not applied", async () => {
  const badBrain = {
    name: "bad", kind: "api" as const,
    plan: () => [{
      id: "x", title: "Broken",
      ops: [{ type: "timeline.addClip" as const, trackId: "track_missing", clip: { id: "c1", startMs: 0, durationMs: 1000 } }],
    }],
  };
  const director = new Director({ brain: badBrain });
  const plan = await director.plan("anything", talkingHead());
  assert.equal(plan.status, "invalid");
  assert.equal(plan.diff, null);
  assert.equal(plan.validation.issues[0].stepId, "x");
  assert.throws(() => director.approve(plan, talkingHead()), DirectorError);
  director.reject(plan);
  assert.equal(plan.status, "rejected");
});

test("builtin brain is honest when it cannot act", () => {
  const brain = new BuiltinBrain();
  const bare = createProject("Bare", { id: "proj_bare" });
  const summary = summarizeProject(bare);
  const captions = brain.plan("add captions", summary);
  assert.equal(captions[0].ops.length, 0);
  assert.deepEqual(captions[0].requires, ["asr"]);
  const cleanup = brain.plan("clean up the talking head", summary);
  assert.ok(cleanup.some((s) => s.id === "cleanup" && s.deferredReason));
  const noMatch = brain.plan("make it pop somehow", summary);
  assert.equal(noMatch[0].id, "no-match");
  assert.ok(noMatch[0].deferredReason?.includes("coding tool"));
});

test("recipe execution: talking-head-cleanup pack shape", () => {
  const director = new Director();
  const project = talkingHead();
  const result = director.executeRecipe({
    id: "talking-head-cleanup",
    payload: {
      steps: [
        { id: "transcribe", title: "Transcribe", action: "asr.transcribe", params: { wordTimings: true } },
        { id: "cut-silence", title: "Remove silences", action: "timeline.removeSilence", params: { minSilenceMs: 400, padMs: 80 } },
        { id: "cut-filler", title: "Remove filler", action: "timeline.removeFillerWords", params: { words: ["um", "uh"] } },
        { id: "punch-in", title: "Punch in", action: "timeline.punchIn", params: { scale: 1.15 } },
        { id: "captions", title: "Captions", action: "captions.generate", params: { stylePack: "karaoke-captions" } },
        { id: "loudness", title: "Loudness", action: "audio.normalizeLoudness", params: { targetLufs: -14 } },
        { id: "mystery", title: "Mystery", action: "timeline.teleport" },
      ],
    },
  }, project, { approve: true });
  const byId = new Map(result.steps.map((s) => [s.id, s.status]));
  assert.equal(byId.get("transcribe"), "skipped");
  assert.equal(byId.get("cut-silence"), "planned");
  assert.equal(byId.get("cut-filler"), "planned");
  assert.equal(byId.get("captions"), "planned");
  assert.equal(byId.get("loudness"), "deferred");
  assert.equal(byId.get("mystery"), "unknown-action");
  assert.ok(result.project);
  assert.ok(result.qc?.ok, JSON.stringify(result.qc?.issues));
  const duration = Math.max(...result.project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.startMs + c.durationMs)));
  assert.ok(duration < 8000);
});

test("provider brains are detected, not invoked", async () => {
  const { brains } = await discoverBrains({
    listProvidersFn: async () => [
      {
        id: "claude-code", name: "Claude Code", kind: "coding-tool" as const,
        capabilities: ["director" as const], available: true, detail: "Found at /usr/bin/claude",
        badges: { privacy: "cloud" as const, cost: "subscription" as const, latency: "medium" as const },
      },
      {
        id: "anthropic", name: "Anthropic API", kind: "api-key" as const,
        capabilities: ["director" as const], available: true, detail: "Key present",
        badges: { privacy: "cloud" as const, cost: "metered" as const, latency: "medium" as const },
      },
      {
        id: "elevenlabs", name: "ElevenLabs API", kind: "api-key" as const,
        capabilities: ["tts" as const], available: true, detail: "Key present",
        badges: { privacy: "cloud" as const, cost: "metered" as const, latency: "medium" as const },
      },
    ],
  });
  assert.equal(brains[0].kind, "builtin");
  assert.equal(brains.length, 3, "non-director providers are filtered out");
  assert.equal(firstInvocableBrain(brains).kind, "builtin");
  const coding = brains[1];
  assert.equal(coding.kind, "coding-tool");
  assert.equal(coding.status?.invoked, false);
  assert.throws(
    () => coding.plan("hi", summarizeProject(talkingHead())),
    (e: unknown) => e instanceof BrainNotInvokedError && e.code === "brain_not_invoked",
  );
  const api = brains[2];
  assert.equal(api.kind, "api");
  assert.equal(api.status?.invoked, false);
  assert.throws(
    () => api.plan("hi", summarizeProject(talkingHead())),
    (e: unknown) => e instanceof BrainNotInvokedError && e.code === "brain_not_invoked",
  );
});

test("QC loudness target field: pass / fail / unmeasured", () => {
  const project = talkingHead();
  // -14.5 passes the default -14 target but fails a caller-supplied -16,
  // proving the supplied target (not the default) is what QC uses.
  assert.equal(runQc(project, { measuredLufs: -14.5 }).loudness.status, "pass");
  const fail = runQc(project, { targetLufs: -16, measuredLufs: -14.5 });
  assert.equal(fail.loudness.status, "fail");
  assert.ok(fail.issues.some((i) => i.code === "loudness_off_target" && i.severity === "error"));
  assert.equal(runQc(project).loudness.status, "unmeasured");
});
