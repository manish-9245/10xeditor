/**
 * Eval fixtures: projects with seeded defects + a scorer asserting QC
 * catches them (and stays quiet on a clean project). This is the regression
 * net for QC quality — the launch gate in docs/roadmap.md.
 */
import { createProject, type Project } from "../../core-ir/src/index.ts";
import { runQc } from "./qc.ts";
import type { QcOptions } from "./types.ts";

export interface EvalFixture {
  name: string;
  project: Project;
  qc?: QcOptions;
  /** QC codes that must be present. Empty means: expect no errors. */
  expectCodes: string[];
}

export interface EvalResult {
  name: string;
  pass: boolean;
  expected: string[];
  found: string[];
  missed: string[];
  unexpectedErrors: string[];
}

export interface EvalReport {
  total: number;
  passed: number;
  /** 0..1 fraction of fixtures passing. */
  score: number;
  results: EvalResult[];
}

function base(name: string): Project {
  const project = createProject(name, { id: `proj_${name.replace(/[^a-z0-9]+/gi, "_")}`, now: "2026-01-01T00:00:00.000Z" });
  project.assets.push(
    { id: "asset_v", kind: "video", name: "take.mp4", uri: "file:///media/take.mp4", durationMs: 60_000, width: 1920, height: 1080 },
    { id: "asset_a", kind: "audio", name: "take.wav", uri: "file:///media/take.wav", durationMs: 60_000 },
  );
  project.timeline.tracks[0].clips.push({ id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 10_000, label: "take" });
  project.timeline.tracks[1].clips.push({ id: "clip_a1", assetId: "asset_a", startMs: 0, durationMs: 10_000, gainDb: -3 });
  project.timeline.tracks[2].clips.push({
    id: "clip_cap1", startMs: 0, durationMs: 2000,
    caption: { text: "Hello world", words: [{ text: "Hello", startMs: 0, endMs: 900 }, { text: "world", startMs: 900, endMs: 2000 }] },
    keyframes: [{ atMs: 0, property: "captionY", value: 0.85 }],
  });
  return project;
}

export function seededDefectFixtures(): EvalFixture[] {
  const fixtures: EvalFixture[] = [];

  fixtures.push({ name: "clean-project", project: base("clean"), qc: { measuredLufs: -14.2 }, expectCodes: [] });

  const unsafeCaption = base("unsafe-caption");
  unsafeCaption.timeline.tracks[2].clips[0].keyframes = [{ atMs: 0, property: "captionY", value: 0.98 }];
  unsafeCaption.timeline.tracks[2].clips[0].caption = {
    text: "This caption is far too long to read in the time it is shown on screen at all",
  };
  unsafeCaption.timeline.tracks[2].clips[0].durationMs = 900;
  fixtures.push({ name: "caption-outside-safe-area-and-too-fast", project: unsafeCaption, expectCodes: ["caption_safe_area", "caption_too_fast"] });

  const loud = base("loudness");
  fixtures.push({ name: "loudness-off-target", project: loud, qc: { targetLufs: -14, measuredLufs: -8 }, expectCodes: ["loudness_off_target"] });

  const black = base("black");
  black.timeline.tracks[0].clips[0].durationMs = 4000;
  black.timeline.tracks[0].clips.push({ id: "clip_v2", assetId: "asset_v", startMs: 6000, durationMs: 4000, opacity: 0 });
  fixtures.push({ name: "black-gap-and-black-clip", project: black, expectCodes: ["black_gap", "black_clip"] });

  const overlap = base("overlap");
  overlap.timeline.tracks[0].clips.push({ id: "clip_v2", assetId: "asset_v", startMs: 5000, durationMs: 6000 });
  overlap.timeline.tracks[1].clips.push({ id: "clip_a2", assetId: "asset_a", startMs: 9000, durationMs: 2000 });
  fixtures.push({ name: "overlapping-clips", project: overlap, expectCodes: ["clip_overlap"] });

  const missing = base("missing");
  missing.timeline.tracks[0].clips[0].assetId = "asset_gone";
  missing.timeline.tracks[0].clips[0].gradeId = "grade_gone";
  missing.assets.push({ id: "asset_remote", kind: "video", name: "remote.mp4", uri: "https://example.com/x.mp4" });
  fixtures.push({ name: "missing-asset-and-grade", project: missing, expectCodes: ["missing_asset", "missing_grade", "remote_asset", "dangling_ref"] });

  const beyond = base("beyond");
  beyond.timeline.tracks[0].clips[0].inMs = 55_000;
  beyond.timeline.tracks[0].clips[0].durationMs = 10_000;
  fixtures.push({ name: "clip-beyond-asset-end", project: beyond, expectCodes: ["clip_beyond_asset"] });

  const wordOutside = base("word-outside");
  wordOutside.timeline.tracks[2].clips[0].caption = {
    text: "Hello world", words: [{ text: "Hello", startMs: 0, endMs: 900 }, { text: "world", startMs: 900, endMs: 5000 }],
  };
  fixtures.push({ name: "caption-word-outside-clip", project: wordOutside, expectCodes: ["caption_word_outside_clip"] });

  const hardGates = base("hard-gates");
  hardGates.timeline.tracks[2].clips[0].durationMs = 500;
  fixtures.push({
    name: "craft-hard-gates", project: hardGates,
    qc: { measuredLufs: -14, measuredTruePeakDbtp: -0.2, measuredSkinHueDeviationDeg: 15, textureRetention: 0.5 },
    expectCodes: ["true_peak_over", "skin_hue_deviation", "texture_retention", "caption_cue_too_short", "caption_too_fast", "caption_word_outside_clip"],
  });

  const silent = base("silent");
  silent.timeline.tracks[1].clips = [];
  fixtures.push({ name: "no-audio", project: silent, expectCodes: ["no_audio"] });

  return fixtures;
}

export function runEval(fixtures: EvalFixture[] = seededDefectFixtures()): EvalReport {
  const results = fixtures.map((fixture) => {
    const report = runQc(fixture.project, fixture.qc);
    const found = [...new Set(report.issues.map((i) => i.code))];
    const missed = fixture.expectCodes.filter((code) => !found.includes(code));
    // Any error code the fixture did not declare is unexpected, on defect
    // fixtures too — otherwise extra defects pass unnoticed.
    const unexpectedErrors = [...new Set(
      report.issues
        .filter((i) => i.severity === "error" && !fixture.expectCodes.includes(i.code))
        .map((i) => i.code),
    )];
    return {
      name: fixture.name,
      pass: missed.length === 0 && unexpectedErrors.length === 0,
      expected: fixture.expectCodes,
      found,
      missed,
      unexpectedErrors,
    };
  });
  const passed = results.filter((r) => r.pass).length;
  // No fixtures evaluated is a misconfigured gate, never a perfect score.
  return { total: results.length, passed, score: results.length ? passed / results.length : 0, results };
}
