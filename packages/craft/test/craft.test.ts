import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TASTE_PRESETS, RESTRAINT_BUDGETS, DEFAULT_PRESET, getPreset, getBudget,
  MURCH_WEIGHTS, scoreCut, validateCutPlan, planJlCuts, jlShare, JL_RANGES,
  silenceFloorMs, clampPauseMs, clampBreathGainDb, routeDecision,
  checkCaptions, checkColour, clampGradeRestraint, skinToneDeviation,
  checkPhoto, textureRetention, haloProxy, LUFS_TARGETS, checkLoudness,
  humaniseNotes, assessHumanisation, evaluateCraft, craftInputFromProject,
  evaluateProject,
} from "../src/index.ts";
import type { MidiNote, Project } from "../../core-ir/src/index.ts";

const goodCut = { emotion: 0.9, story: 0.8, rhythm: 0.7, eyeTrace: 0.8, plane: 0.7, space: 0.6 };

test("Natural is the default preset with research defaults", () => {
  assert.equal(DEFAULT_PRESET, "natural");
  const n = getPreset();
  assert.equal(n.name, "natural");
  assert.equal(n.silence.residualPauseFloorMs, 250);
  assert.equal(n.grade.lutIntensityDefault, 0.6);
  assert.equal(n.grade.saturationDelta, -0.05);
  assert.equal(n.music.duckDb, -9);
  assert.equal(n.music.lufsTargetSocial, -14);
  assert.equal(n.music.lufsTargetPodcast, -16);
  assert.equal(n.captions.style, "plain");
  assert.equal(n.captions.maxCps, 20);
  for (const name of ["natural", "punchy", "cinematic", "retention"] as const) {
    const p = TASTE_PRESETS[name];
    assert.ok(p.silence.residualPauseFloorMs > 0, `${name} pause floor never zero`);
    assert.ok(p.grade.lutIntensityDefault < p.grade.lutIntensityCap);
    assert.ok(p.zoom.punchInMinScale >= 1.1);
    assert.ok(p.music.humanisation.velocityContrast > 0);
  }
  assert.equal(TASTE_PRESETS.retention.silence.residualPauseFloorMs, 120);
  assert.equal(TASTE_PRESETS.retention.captions.style, "karaoke");
  assert.ok(TASTE_PRESETS.cinematic.minShotMs > TASTE_PRESETS.retention.minShotMs);
});

test("restraint budgets per format match research table", () => {
  assert.equal(getBudget("short-form").maxCutsPerMin, 30);
  assert.equal(getBudget("talking-head").maxCutsPerMin, 12);
  assert.equal(getBudget("podcast").maxCutsPerMin, 8);
  assert.equal(getBudget("podcast").silence.residualPauseFloorMs, 250);
  assert.equal(getBudget("short-form").silence.residualPauseFloorMs, 120);
  assert.equal(getBudget("talking-head").maxZoomPunchesPerMin, 4);
  assert.equal(getBudget("photo").maxCutsPerMin, null);
  assert.equal(getBudget("music").maxCutsPerMin, null);
  for (const b of Object.values(RESTRAINT_BUDGETS)) {
    assert.equal(b.silence.breathDeleteAllowed, false);
    assert.deepEqual(b.silence.breathAttenuationDb, { min: -10, max: -6 });
    assert.equal(b.caption.maxCps, 20);
    assert.equal(b.caption.charsPerLineVertical, 25);
    assert.equal(b.grade.skinDeviationHardDeg, 12);
    assert.equal(b.photo.textureRetentionHard, 0.6);
  }
});

test("Murch weights sum to 1 and emotion dominates", () => {
  const sum = Object.values(MURCH_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(MURCH_WEIGHTS.emotion, 0.51);
  assert.equal(MURCH_WEIGHTS.story, 0.23);
  assert.equal(MURCH_WEIGHTS.rhythm, 0.10);
  assert.equal(MURCH_WEIGHTS.eyeTrace, 0.07);
  assert.equal(MURCH_WEIGHTS.plane, 0.05);
  assert.equal(MURCH_WEIGHTS.space, 0.04);
  // Perfect continuity, dead emotion must lose to emotional cut, broken space.
  const dead = scoreCut({ emotion: 0, story: 0.5, rhythm: 1, eyeTrace: 1, plane: 1, space: 1 });
  const alive = scoreCut({ emotion: 1, story: 0.8, rhythm: 0.5, eyeTrace: 0.5, plane: 0, space: 0 });
  assert.ok(alive.score > dead.score);
  assert.equal(dead.weakest, "emotion");
  assert.equal(scoreCut(goodCut).verdict, "strong");
  assert.throws(() => scoreCut({ ...goodCut, emotion: 2 }), RangeError);
});

test("cut plan validation flags below-threshold, mid-word, click joins", () => {
  const weak = { emotion: 0.2, story: 0.3, rhythm: 0.4, eyeTrace: 0.5, plane: 0.5, space: 0.5 };
  const v = validateCutPlan([
    { atMs: 1000, scores: goodCut },
    { atMs: 3000, scores: weak, midWord: true, audioCrossfadeMs: 0 },
  ]);
  assert.equal(v.pass, false);
  assert.equal(v.flagged.length, 1);
  assert.equal(v.flagged[0].index, 1);
  assert.ok(v.violations.some((x) => x.code === "cut.mid-word" && x.severity === "hard"));
  assert.ok(v.violations.some((x) => x.code === "cut.audio-click" && x.severity === "hard"));
  assert.equal(validateCutPlan([{ scores: goodCut }]).pass, true);
});

test("silence floors are never zero and context-aware; breaths attenuate, not delete", () => {
  assert.equal(silenceFloorMs("sentence", { format: "podcast" }), 250);
  assert.equal(silenceFloorMs("sentence", { format: "short-form" }), 120);
  assert.ok(silenceFloorMs("pre-punchline", { format: "short-form" }) >= 400);
  assert.ok(silenceFloorMs("emotional-beat") >= 600);
  assert.ok(silenceFloorMs("intra-sentence") > 0);
  assert.equal(clampPauseMs(0, "sentence", { format: "podcast" }), 250);
  assert.equal(clampPauseMs(900, "sentence", { format: "podcast" }), 900);
  assert.equal(clampBreathGainDb(-Infinity), -8);
  assert.equal(clampBreathGainDb(-30), -8);
  assert.equal(clampBreathGainDb(-12), -10);
  assert.equal(clampBreathGainDb(-8), -8);
});

test("J/L planner: offsets in range, share target met, same-speaker stays straight", () => {
  const segments = [
    { speakerId: "a", startMs: 0, endMs: 4000 },
    { speakerId: "b", startMs: 4000, endMs: 8000 },
    { speakerId: "a", startMs: 8000, endMs: 12000 },
    { speakerId: "b", startMs: 12000, endMs: 16000 },
    { speakerId: "a", startMs: 16000, endMs: 20000 },
  ];
  const plan = planJlCuts(segments);
  assert.equal(plan.length, 4);
  assert.ok(jlShare(plan) >= 0.4, `share ${jlShare(plan)}`);
  for (const s of plan) {
    if (s.type === "J") {
      assert.ok(-s.audioOffsetMs >= JL_RANGES.jLeadMs.min && -s.audioOffsetMs <= JL_RANGES.jLeadMs.max);
    }
    if (s.type === "L") {
      assert.ok(s.audioOffsetMs >= JL_RANGES.lTrailMs.min && s.audioOffsetMs <= JL_RANGES.lTrailMs.max);
    }
  }
  const jump = planJlCuts([
    { speakerId: "a", startMs: 0, endMs: 3000 },
    { speakerId: "a", startMs: 3000, endMs: 6000 },
  ]);
  assert.equal(jump[0].type, "straight");
  assert.equal(jump[0].audioOffsetMs, 0);
  const section = planJlCuts([
    { speakerId: "a", startMs: 0, endMs: 3000, kind: "dialogue" as const },
    { speakerId: "a", startMs: 3000, endMs: 6000, kind: "section" as const },
  ]);
  assert.equal(section[0].type, "J");
});

test("caption QC: 30 CPS, long lines, short cues, safe zone all hard-fail", () => {
  const fast = checkCaptions([{ text: "x".repeat(60), startMs: 0, endMs: 2000 }]);
  assert.ok(fast.violations.some((v) => v.code === "caption.cps" && v.severity === "hard"));
  assert.ok(Math.abs(fast.metrics.maxCps - 30) < 0.01);
  const ok = checkCaptions([{ text: "Hello there, welcome back.", startMs: 0, endMs: 2000, yPct: 85 }]);
  assert.equal(ok.violations.filter((v) => v.severity === "hard").length, 0);
  const vertical = checkCaptions(
    [{ text: "a".repeat(30), startMs: 0, endMs: 3000, yPct: 90, xPct: 92 }],
    { orientation: "vertical" });
  assert.ok(vertical.violations.some((v) => v.code === "caption.chars-per-line" && v.severity === "hard"));
  assert.ok(vertical.violations.some((v) => v.code === "caption.safe-zone" && v.severity === "hard"));
  assert.ok(vertical.violations.some((v) => v.code === "caption.safe-zone-rail" && v.severity === "hard"));
  const short = checkCaptions([{ text: "Hi", startMs: 0, endMs: 400 }]);
  assert.ok(short.violations.some((v) => v.code === "caption.too-short" && v.severity === "hard"));
  const manyLines = checkCaptions([{ text: "one\ntwo\nthree", startMs: 0, endMs: 3000 }]);
  assert.ok(manyLines.violations.some(
    (v) => v.code === "caption.lines" && v.severity === "hard"));
});

test("colour QC: skin off-line, 100% LUT + oversaturation hard-fail; clamp restrains", () => {
  const skinOk = skinToneDeviation([200, 150, 120]);
  assert.ok(skinOk.deviationDeg < 6, `deviation ${skinOk.deviationDeg}`);
  const green = skinToneDeviation([110, 170, 100]);
  assert.ok(green.deviationDeg > 12);
  assert.ok(skinToneDeviation({ hueDeg: 123, space: "vectorscope" }).deviationDeg < 0.01);
  const bad = checkColour({ skinSamples: [[110, 170, 100]], lutIntensity: 1, saturation: 1.45, saturatedPixelPct: 20 });
  assert.ok(bad.violations.some((v) => v.code === "colour.skin-off-line" && v.severity === "hard"));
  assert.ok(bad.violations.some((v) => v.code === "colour.lut-full-strength" && v.severity === "hard"));
  assert.ok(bad.violations.some((v) => v.code === "colour.oversaturated" && v.severity === "hard"));
  const good = checkColour({ skinSamples: [[200, 150, 120]], lutIntensity: 0.6, saturation: 0.95 });
  assert.equal(good.violations.length, 0);
  const clamped = clampGradeRestraint({ lutIntensity: 1, saturation: 1.4, contrast: 1.5 });
  assert.equal(clamped.grade.lutIntensity, 0.7);
  assert.equal(clamped.grade.saturation, 1.1);
  assert.equal(clamped.adjustments.length, 3);
});

test("photo QC: over-smoothed texture and halos fail, retained texture passes", () => {
  assert.ok(Math.abs(textureRetention(100, 40) - 0.4) < 1e-9);
  const plastic = checkPhoto({ before: 100, after: 35 });
  assert.ok(plastic.violations.some((v) => v.code === "photo.over-smoothed" && v.severity === "hard"));
  const kept = checkPhoto({ before: 100, after: 85, skinHueBeforeDeg: 24, skinHueAfterDeg: 27 });
  assert.equal(kept.violations.filter((v) => v.severity === "hard").length, 0);
  const strip = [0, 10, 0, 10, 0, 10, 0, 10];
  assert.ok(haloProxy(strip, strip.map((x) => x * 2)) > 0.3);
  const halo = checkPhoto({ before: 100, after: 110, haloProxy: 0.45 });
  assert.ok(halo.violations.some((v) => v.code === "photo.halo" && v.severity === "hard"));
  const shift = checkPhoto({ before: 100, after: 90, skinHueBeforeDeg: 24, skinHueAfterDeg: 40 });
  assert.ok(shift.violations.some((v) => v.code === "photo.skin-hue-shift" && v.severity === "hard"));
});

function robotDrums(): MidiNote[] {
  const notes: MidiNote[] = [];
  for (let bar = 0; bar < 2; bar++) {
    for (let step = 0; step < 16; step++) {
      const beat = bar * 4 + step / 4;
      if (step % 8 === 0 || step === 10) notes.push({ pitch: 36, startBeat: beat, durationBeats: 0.25, velocity: 100 });
      if (step === 4 || step === 12) notes.push({ pitch: 38, startBeat: beat, durationBeats: 0.25, velocity: 100 });
      if (step === 14) notes.push({ pitch: 38, startBeat: beat, durationBeats: 0.25, velocity: 100 }); // ghost slot
      notes.push({ pitch: 42, startBeat: beat, durationBeats: 0.25, velocity: 100 });
    }
  }
  return notes;
}

test("humanisation is systematic: anchored kick, laid-back snare, swing, contrast, seeded", () => {
  const robot = robotDrums();
  assert.equal(assessHumanisation(robot, 120).quantised, true);
  const { notes, report } = humaniseNotes(robot, { bpm: 120, seed: 42 });
  assert.equal(assessHumanisation(notes, 120).quantised, false);
  assert.ok(report.velocityStdDev > 5, `vel sd ${report.velocityStdDev}`);
  assert.ok(report.timingStdDevMs > 2, `timing sd ${report.timingStdDevMs}`);
  notes.forEach((n, i) => {
    const off = report.offsetsMs[i];
    if (report.roles[i] === "kick") assert.ok(off >= 0 && off <= 4, `kick offset ${off}`);
    if (report.roles[i] === "snare") assert.ok(off >= 4 && off <= 12, `snare offset ${off}`);
    assert.ok(Math.abs(off) <= 30);
    assert.ok((n.velocity ?? 0) >= 1 && (n.velocity ?? 0) <= 127);
  });
  // Ghost snare (16th slot) much quieter than backbeat; input untouched.
  const snares = notes.filter((_, i) => report.roles[i] === "snare");
  const vels = snares.map((n) => n.velocity ?? 0);
  assert.ok(Math.max(...vels) - Math.min(...vels) > 30);
  assert.ok(robot.every((n) => n.velocity === 100));
  assert.deepEqual(robot, robotDrums()); // timing AND velocity untouched
  // Seeded determinism.
  const again = humaniseNotes(robot, { bpm: 120, seed: 42 });
  assert.deepEqual(again.report.offsetsMs, report.offsetsMs);
  const other = humaniseNotes(robot, { bpm: 120, seed: 7 });
  assert.notDeepEqual(other.report.offsetsMs, report.offsetsMs);
});

test("humanisation: chord strum spreads low to high, melody anticipates pickups", () => {
  const chord: MidiNote[] = [60, 64, 67, 72].map((pitch) => (
    { pitch, startBeat: 0, durationBeats: 2, velocity: 90 }));
  const { report } = humaniseNotes(chord, { bpm: 120, seed: 3 });
  assert.ok(report.offsetsMs[3] > report.offsetsMs[0] + 8, JSON.stringify(report.offsetsMs));
  assert.ok(report.offsetsMs[3] <= 28);
  const melody: MidiNote[] = [
    { pitch: 72, startBeat: 0, durationBeats: 1, velocity: 90 },
    { pitch: 74, startBeat: 3.5, durationBeats: 0.5, velocity: 90 }, // pickup
  ];
  const m = humaniseNotes(melody, { bpm: 120, seed: 3, role: "melody" });
  assert.ok(m.report.offsetsMs[1] < 0, `pickup offset ${m.report.offsetsMs[1]}`);
});

test("loudness: -8 LUFS and hot true peak hard-block; targets table correct", () => {
  assert.equal(LUFS_TARGETS.social.integratedLufs, -14);
  assert.equal(LUFS_TARGETS["apple-music"].integratedLufs, -16);
  assert.equal(LUFS_TARGETS["ebu-r128"].integratedLufs, -23);
  assert.equal(LUFS_TARGETS["atsc-a85"].truePeakMaxDbtp, -2);
  const loud = checkLoudness({ integratedLufs: -8, truePeakDbtp: -0.2, platform: "social" });
  assert.ok(loud.violations.some((v) => v.code === "loudness.off-target" && v.severity === "hard"));
  assert.ok(loud.violations.some((v) => v.code === "loudness.true-peak" && v.severity === "hard"));
  assert.equal(checkLoudness({ integratedLufs: -14.2, truePeakDbtp: -1.2 }).violations.length, 0);
  assert.equal(checkLoudness({ integratedLufs: -16, truePeakDbtp: -1, platform: "podcast" }).violations.length, 0);
});

test("confidence routing follows research §8 matrix", () => {
  assert.equal(routeDecision(0.95, "low"), "auto");
  assert.equal(routeDecision(0.7, "low"), "diff-approve");
  assert.equal(routeDecision(0.5, "low"), "ask");
  assert.equal(routeDecision(0.2, "low"), "block");
  assert.equal(routeDecision(0.99, "critical"), "diff-approve"); // meaning-changing never auto
  assert.equal(routeDecision(0.85, "critical"), "ask");
  assert.equal(routeDecision(0.5, "critical"), "block");
  assert.equal(routeDecision(0.92, "high"), "diff-approve");
  assert.equal(routeDecision(0.92, 0.1), "auto");
  assert.throws(() => routeDecision(1.5, "low"), RangeError);
});

test("QC gate: every seeded defect fails, clean edit passes", () => {
  const clean = evaluateCraft({
    durationMs: 120000, shotDurationsMs: [8000, 5000, 12000, 6000, 9000, 4000, 11000, 7000, 10000, 6000, 9000, 8000, 7000, 9000, 9000],
    pauses: [{ durationMs: 300 }, { durationMs: 450, context: "pre-punchline" }],
    captions: [{ text: "Hello there, welcome back.", startMs: 0, endMs: 2000, yPct: 85 }],
    colour: { skinSamples: [[200, 150, 120]], lutIntensity: 0.6, saturation: 0.95 },
    loudness: { integratedLufs: -14, truePeakDbtp: -1.2 },
    wordsPerMinute: 185, jlShare: 0.5,
  }, { preset: "natural", format: "talking-head" });
  assert.equal(clean.pass, true, JSON.stringify(clean.violations, null, 2));
  assert.ok(clean.metrics.cutDensityPerMin !== null && clean.metrics.captionCpsMax !== null);

  const defects: Array<[string, Parameters<typeof evaluateCraft>[0], Parameters<typeof evaluateCraft>[1]]> = [
    ["zero-silence", { durationMs: 60000, pauses: [{ durationMs: 0 }, { durationMs: 0 }] }, { format: "podcast" }],
    ["30cps captions", { durationMs: 60000, captions: [{ text: "x".repeat(60), startMs: 0, endMs: 2000 }] }, { format: "talking-head" }],
    ["100% LUT + oversat", { colour: { lutIntensity: 1, saturation: 1.45 } }, { format: "talking-head" }],
    ["skin off-line", { colour: { skinSamples: [[110, 170, 100]] } }, { format: "talking-head" }],
    ["over-smoothed photo", { photo: { before: 100, after: 30 } }, { format: "photo" }],
    ["robot drums", { music: { notes: robotDrums(), bpm: 120 } }, { format: "music" }],
    ["-8 LUFS", { loudness: { integratedLufs: -8, truePeakDbtp: -1 } }, { format: "music" }],
    ["mid-word cut", { durationMs: 60000, cuts: [{ atMs: 1000, scores: goodCut, midWord: true }] }, { format: "talking-head" }],
    ["over-cutting", { durationMs: 60000, cutCount: 40 }, { format: "podcast" }],
  ];
  for (const [name, input, opts] of defects) {
    const r = evaluateCraft(input, opts);
    assert.equal(r.pass, false, `${name} must fail QC`);
    assert.ok(r.hardBlocks.length >= 1, `${name} needs a hard block`);
  }
  // Humanised drums pass the music gate.
  const human = humaniseNotes(robotDrums(), { bpm: 120, seed: 42 });
  const musicOk = evaluateCraft(
    { music: { notes: human.notes, bpm: 120 }, loudness: { integratedLufs: -14, truePeakDbtp: -1.2 } },
    { format: "music" });
  assert.equal(musicOk.pass, true, JSON.stringify(musicOk.violations));
  assert.ok((musicOk.metrics.musicVelocityStdDev ?? 0) > 5);
  // Zero-silence metrics are reported.
  const zero = evaluateCraft({ pauses: [{ durationMs: 0 }] }, { format: "podcast" });
  assert.equal(zero.metrics.silenceFloorViolations, 1);
  assert.equal(zero.metrics.minResidualPauseMs, 0);
});

test("QC gate warnings: uniform rhythm, filler annihilation, shallow duck, wpm", () => {
  const r = evaluateCraft({
    durationMs: 180000,
    shotDurationsMs: Array.from({ length: 20 }, () => 9000),
    fillers: { removed: 20, kept: 0 },
    breathCount: 0, wordsPerMinute: 240,
    music: { duckDb: -3, speechToMusicDb: 6 },
    zoomPunches: [{ scale: 1.05 }, { scale: 1.5 }],
  }, { format: "talking-head" });
  const codes = r.warnings.map((v) => v.code);
  for (const code of ["edit.uniform-rhythm", "edit.filler-density", "edit.no-breaths",
    "edit.speech-rate", "music.duck-too-shallow", "music.speech-buried",
    "edit.framing-delta", "edit.zoom-too-strong"]) {
    assert.ok(codes.includes(code), `missing warning ${code}: ${codes.join(",")}`);
  }
});

test("Project adapter extracts shots, captions, grade and notes", () => {
  const project: Project = {
    id: "p1", name: "Demo", version: 1, createdAt: "", updatedAt: "",
    assets: [], opLog: [],
    timeline: { fps: 30, width: 1080, height: 1920, tracks: [
      { id: "v", kind: "video", name: "V", clips: [
        { id: "c1", startMs: 0, durationMs: 5000, gradeId: "g1" },
        { id: "c2", startMs: 5000, durationMs: 7000 },
      ] },
      { id: "cap", kind: "caption", name: "C", clips: [
        { id: "k1", startMs: 0, durationMs: 1000, caption: { text: "x".repeat(40) } },
      ] },
    ] },
    colourGrades: [{ id: "g1", name: "Look", cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.4 }, lut: { name: "teal", intensity: 1 } }],
    music: { bpm: 120, tracks: [{ id: "m", name: "Drums", kind: "midi", notes: robotDrums() }] },
  };
  const input = craftInputFromProject(project);
  assert.equal(input.orientation, "vertical");
  assert.equal(input.shots?.length, 2);
  assert.equal(input.captions?.length, 1);
  assert.equal(input.colour?.lutIntensity, 1);
  const report = evaluateProject(project, { format: "short-form" });
  assert.equal(report.pass, false); // 40 CPS caption + full LUT + oversat
  assert.ok(report.hardBlocks.some((v) => v.code === "caption.cps"));
  assert.ok(report.hardBlocks.some((v) => v.code === "colour.lut-full-strength"));
  assert.ok(report.hardBlocks.some(
    (v) => v.code === "colour.oversaturated" && v.severity === "hard"),
    "cdl.saturation extraction must surface oversaturation");
});

test("captions: unsorted valid cues pass; invalid duration reports infinite CPS", () => {
  const unsorted = checkCaptions([
    { text: "second cue here", startMs: 3000, endMs: 5000 },
    { text: "first cue here", startMs: 0, endMs: 2000 },
  ]);
  assert.ok(!unsorted.violations.some((v) => v.code === "caption.overlap"),
    JSON.stringify(unsorted.violations));
  const overlapping = checkCaptions([
    { text: "later but overlaps", startMs: 1500, endMs: 3500 },
    { text: "first cue here", startMs: 0, endMs: 2000 },
  ]);
  const overlap = overlapping.violations.find((v) => v.code === "caption.overlap");
  assert.equal(overlap?.index, 0); // sorted index of the earlier cue
  const invalid = checkCaptions([{ text: "no duration", startMs: 1000, endMs: 1000 }]);
  assert.ok(invalid.violations.some((v) => v.code === "caption.cps" && v.severity === "hard"));
  assert.equal(invalid.metrics.maxCps, Infinity);
  assert.equal(invalid.metrics.meanCps, Infinity);
});

test("non-finite probe values hard-fail every QC gate", () => {
  const cases: Array<[string, ReturnType<typeof evaluateCraft>]> = [
    ["subject", evaluateCraft({ subjectOutOfFramePct: NaN })],
    ["loudness", evaluateCraft({ loudness: { integratedLufs: NaN, truePeakDbtp: -1 } })],
    ["colour", evaluateCraft({ colour: { saturation: NaN, lutIntensity: Infinity } })],
    ["photo", evaluateCraft({ photo: { before: 100, after: NaN } }, { format: "photo" })],
    ["caption timing", evaluateCraft({ captions: [{ text: "hi", startMs: NaN, endMs: 2000 }] })],
    ["pause", evaluateCraft({ pauses: [{ durationMs: NaN }] })],
    ["jlShare", evaluateCraft({ jlShare: NaN })],
  ];
  for (const [name, r] of cases) {
    assert.equal(r.pass, false, `${name} NaN must not pass`);
    assert.ok(r.hardBlocks.some((v) => v.code === "qc.invalid-measurement"),
      `${name}: ${JSON.stringify(r.violations)}`);
  }
  assert.ok(checkLoudness({ integratedLufs: NaN, truePeakDbtp: NaN })
    .violations.some((v) => v.severity === "hard"));
  assert.ok(checkColour({ skinSamples: [{ hueDeg: NaN }] })
    .violations.some((v) => v.code === "qc.invalid-measurement" && v.severity === "hard"));
});

test("cinematic preset pacing caps apply over the montage budget", () => {
  // 20 cuts/min, 1 s shots, 3 zooms/min: fine for montage, violates Cinematic.
  const r = evaluateCraft({
    durationMs: 60000, cutCount: 20,
    shotDurationsMs: [1000, 3000, 1000, 4000, 1000, 5000],
    zoomPunches: 3,
  }, { preset: "cinematic" });
  const codes = r.violations.map((v) => v.code);
  assert.ok(codes.includes("edit.cut-density"), codes.join(","));
  assert.ok(codes.includes("edit.shot-too-short"), codes.join(","));
  assert.ok(codes.includes("edit.zoom-punches"), codes.join(","));
  assert.equal(r.violations.find((v) => v.code === "edit.cut-density")?.limit, 10);
  assert.equal(r.violations.find((v) => v.code === "edit.shot-too-short")?.limit, 2500);
  assert.equal(r.violations.find((v) => v.code === "edit.zoom-punches")?.limit, 1);
});

test("J/L: correct room side, short-room fallback, L cuts occur, share denominator", () => {
  // 100 ms previous picture cannot host a J lead.
  const shortPrev = planJlCuts([
    { speakerId: "a", startMs: 0, endMs: 100 },
    { speakerId: "b", startMs: 100, endMs: 5100 },
  ]);
  assert.equal(shortPrev[0].type, "straight");
  assert.equal(shortPrev[0].audioOffsetMs, 0);
  // Alternating speakers produce both J and L.
  const plan = planJlCuts([0, 1, 2, 3, 4, 5].map((i) => ({
    speakerId: i % 2 ? "b" : "a", startMs: i * 4000, endMs: (i + 1) * 4000,
  })));
  assert.ok(plan.some((s) => s.type === "J"), JSON.stringify(plan));
  assert.ok(plan.some((s) => s.type === "L"), JSON.stringify(plan));
  for (const s of plan) {
    if (s.type === "J") assert.ok(-s.audioOffsetMs >= 300 && -s.audioOffsetMs <= 1000);
    if (s.type === "L") assert.ok(s.audioOffsetMs >= 300 && s.audioOffsetMs <= 900);
  }
  // Mandatory same-speaker straights do not dilute the share.
  const mostlySame = planJlCuts([
    { speakerId: "a", startMs: 0, endMs: 4000 },
    { speakerId: "a", startMs: 4000, endMs: 8000 },
    { speakerId: "a", startMs: 8000, endMs: 12000 },
    { speakerId: "b", startMs: 12000, endMs: 16000 },
  ]);
  assert.equal(jlShare(mostlySame), 1);
});

test("validation: threshold, crossfade upper bound, route impact, bpm, beat-0 clamp", () => {
  assert.throws(() => validateCutPlan([{ scores: goodCut }], NaN), RangeError);
  assert.throws(() => validateCutPlan([{ scores: goodCut }], 2), RangeError);
  const longFade = validateCutPlan([{ scores: goodCut, audioCrossfadeMs: 100 }]);
  assert.ok(longFade.violations.some((v) => v.code === "cut.audio-crossfade-too-long"));
  assert.throws(() => routeDecision(1, -1), RangeError);
  assert.throws(() => routeDecision(1, NaN), RangeError);
  assert.throws(() => routeDecision(1, 1.5), RangeError);
  assert.throws(() => humaniseNotes(robotDrums(), { bpm: 0 }), RangeError);
  assert.throws(() => humaniseNotes(robotDrums(), { bpm: NaN }), RangeError);
  assert.throws(() => assessHumanisation(robotDrums(), -120), RangeError);
  // A hat at beat 0 with negative variation must not go before the start.
  for (let seed = 1; seed <= 20; seed++) {
    const { notes, report } = humaniseNotes(
      [{ pitch: 42, startBeat: 0, durationBeats: 0.25, velocity: 100 }],
      { bpm: 120, seed });
    assert.ok(notes[0].startBeat >= 0, `seed ${seed}: ${notes[0].startBeat}`);
    assert.ok(Math.abs(report.offsetsMs[0] - notes[0].startBeat * 500) < 1e-6);
  }
});

test("budgets are per-format clones and frozen policy", () => {
  const a = getBudget("talking-head");
  const b = getBudget("podcast");
  assert.notEqual(a.caption, b.caption);
  assert.notEqual(a.caption.safeZoneYPct, b.caption.safeZoneYPct);
  assert.notEqual(a.photo, b.photo);
  assert.ok(Object.isFrozen(a.caption));
  assert.ok(Object.isFrozen(getPreset("cinematic").zoom));
  assert.throws(() => { (a.caption as { maxCps: number }).maxCps = 99; }, TypeError);
  assert.equal(getBudget("podcast").caption.maxCps, 20);
});

test("adapter ignores unused grades; filler-zero needs removed fillers; photo skin metric", () => {
  const project: Project = {
    id: "p2", name: "Unused grade", version: 1, createdAt: "", updatedAt: "",
    assets: [], opLog: [],
    timeline: { fps: 30, width: 1920, height: 1080, tracks: [
      { id: "v", kind: "video", name: "V", clips: [
        { id: "c1", startMs: 0, durationMs: 5000 }] },
    ] },
    colourGrades: [{ id: "g-unused", name: "Unused",
      cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.4 },
      lut: { name: "teal", intensity: 1 } }],
  };
  assert.equal(craftInputFromProject(project).colour, undefined);
  assert.equal(evaluateProject(project).pass, true);
  const noFillers = evaluateCraft(
    { durationMs: 180000, fillers: { removed: 0, kept: 0 } }, { format: "talking-head" });
  assert.ok(!noFillers.violations.some((v) => v.code === "edit.filler-zero"));
  const photo = evaluateCraft(
    { photo: { before: 100, after: 95, skinSamples: [[110, 170, 100]] } },
    { format: "photo" });
  assert.ok(photo.metrics.skinDeviationDeg !== null && photo.metrics.skinDeviationDeg > 12,
    `skinDeviationDeg ${photo.metrics.skinDeviationDeg}`);
  assert.ok(checkPhoto({ before: 100, after: 95, skinSamples: [[110, 170, 100]] })
    .metrics.skinDeviationDeg !== null);
});
