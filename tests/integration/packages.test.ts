/**
 * Cross-package integration tests (part B): real media through real
 * pipelines — SRT -> caption track -> engine burn-in -> ffprobe/pixels,
 * grade -> baked .cube LUT -> rendered frame, photo batch presets,
 * seeded music generation -> synth WAV -> ducking analysis, lyric/caption
 * craft gates, pack install/list/apply, and provider routing degradation.
 *
 * Self-contained helpers (tests/integration/helpers.ts did not exist when
 * this file was written): temp dirs, lavfi media generation, frame-pixel
 * extraction. Everything is deterministic and local; no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  applyOps, createProject, validateProject,
  type Op, type Project,
} from "../../packages/core-ir/src/index.ts";
import {
  captionTrackFromCues, captionTrackOps, parseSrt, serializeSrt,
  validateCaptionCues,
} from "../../packages/captions/src/index.ts";
import {
  applyCubeToPixel, createGradeNode, cubeFromGrade, parseCube, serializeCube,
  toColourIR,
} from "../../packages/colour/src/index.ts";
import {
  batchApply, createImage, decodePpm, encodePpm, listPresets,
  type RgbaImage,
} from "../../packages/photo/src/index.ts";
import {
  applyDucking, audioDurationMs, decodeWav, encodeWav, generateLyrics,
  generateMusic, musicDurationMs, peakLevel, renderMusic, rmsLevel,
  validateLyrics, type AudioBuffer,
} from "../../packages/music/src/index.ts";
import {
  createPack, installPack, listInstalledPacks, validatePackPath,
} from "../../packages/packs/src/index.ts";
import {
  listProviders, routeCapability, type FetchFn,
} from "../../packages/providers/src/index.ts";
import { checkCaptions } from "../../packages/craft/src/index.ts";
import { Director } from "../../packages/director/src/index.ts";
import {
  collectCaptions, hasFfmpeg, probe, renderTimeline,
} from "../../packages/engine/src/index.ts";

const run = promisify(execFile);
const ffmpegOk = await hasFfmpeg();
const NOW = "2026-01-01T00:00:00.000Z";

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-it-packages-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

/** Generate a solid-colour clip (with a sine tone unless silent) via lavfi. */
async function solidClip(
  path: string,
  opts: { color?: string; seconds?: number; width?: number; height?: number; toneHz?: number } = {},
): Promise<string> {
  const { color = "0x204060", seconds = 2, width = 320, height = 180, toneHz } = opts;
  const args = [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${width}x${height}:r=15:d=${seconds}`,
  ];
  if (toneHz) {
    args.push("-f", "lavfi", "-i", `sine=frequency=${toneHz}:sample_rate=48000:d=${seconds}`,
      "-shortest", "-c:a", "aac");
  }
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", path);
  await run("ffmpeg", args);
  return path;
}

interface FrameStats {
  mean: [number, number, number];
  /** Near-white pixels in the bottom 30% (where burned captions sit). */
  brightBottom: number;
}

/** Extract one frame as raw RGB24 and summarise its pixels. */
async function frameStats(
  dir: string, file: string, atSec: number, width = 320, height = 180,
): Promise<FrameStats> {
  const raw = join(dir, `frame-${Math.random().toString(36).slice(2)}.raw`);
  await run("ffmpeg", [
    "-y", "-v", "error", "-ss", String(atSec), "-i", file,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", raw,
  ]);
  const bytes = await readFile(raw);
  assert.equal(bytes.length, width * height * 3, "raw frame size");
  const sums = [0, 0, 0];
  let brightBottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      sums[0] += bytes[i]; sums[1] += bytes[i + 1]; sums[2] += bytes[i + 2];
      if (y > height * 0.7 && bytes[i] > 200 && bytes[i + 1] > 200 && bytes[i + 2] > 200) {
        brightBottom++;
      }
    }
  }
  const n = width * height;
  return { mean: [sums[0] / n, sums[1] / n, sums[2] / n], brightBottom };
}

/** A project with one picture clip referencing `clipPath`. */
function projectWithClip(id: string, clipPath: string, durationMs: number): Project {
  const base = createProject(id, { id, width: 320, height: 180, fps: 15, now: NOW });
  return applyOps(base, [
    { type: "asset.add", asset: { id: "asset_src", kind: "video", name: "src.mp4", uri: clipPath, durationMs } },
    { type: "timeline.addClip", trackId: "track_v1", clip: { id: "clip_1", assetId: "asset_src", startMs: 0, durationMs } },
  ], { now: NOW }).project;
}

test("captions: SRT -> track -> ops -> engine burn-in -> probe + pixels", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await tempDir(t);
  const src = await solidClip(join(dir, "src.mp4"), { toneHz: 440 });

  const srt = [
    "1", "00:00:00,200 --> 00:00:01,800", "HELLO CAPTION WORLD", "",
    "2", "00:00:01,850 --> 00:00:02,000", "bye", "",
  ].join("\n");
  const cues = parseSrt(srt);
  assert.equal(cues.length, 2);
  assert.deepEqual(parseSrt(serializeSrt(cues)), cues, "SRT round-trips");

  const track = captionTrackFromCues(cues, {
    trackId: "track_cap_it", clipIdPrefix: "cap", exactIds: true,
  });
  assert.equal(track.kind, "caption");
  assert.equal(track.clips[0].caption?.text, "HELLO CAPTION WORLD");
  assert.ok((track.clips[0].caption?.words?.length ?? 0) >= 3, "word timings interpolated");
  for (const word of track.clips[0].caption?.words ?? []) {
    assert.ok(word.startMs >= 0 && word.endMs <= track.clips[0].durationMs,
      "clip-relative word times stay inside the clip");
  }

  const project = applyOps(projectWithClip("proj_cap", src, 2000),
    captionTrackOps(track), { now: NOW }).project;
  assert.deepEqual(validateProject(project).filter((i) => i.severity === "error"), []);
  assert.deepEqual(collectCaptions(project.timeline).map((c) => c.text),
    ["HELLO CAPTION WORLD", "bye"]);

  const burned = join(dir, "burned.mp4");
  const plain = join(dir, "plain.mp4");
  const result = await renderTimeline({
    timeline: project.timeline, assets: project.assets,
    outputPath: burned, preset: "ultrafast", crf: 23,
  });
  assert.equal(result.captions, 2);
  assert.equal(result.videoClips, 1);
  // Control render of the identical timeline with captions disabled.
  await renderTimeline({
    timeline: project.timeline, assets: project.assets,
    outputPath: plain, preset: "ultrafast", crf: 23, captions: "none",
  });

  const info = await probe(burned);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(info.width, 320);
  assert.equal(info.height, 180);
  assert.ok(Math.abs(info.durationMs - 2000) <= 150, `duration ${info.durationMs}ms`);

  // The caption is actually burned in: white text pixels appear in the
  // bottom safe area mid-cue, and are absent from the control render.
  const burnedFrame = await frameStats(dir, burned, 1.0);
  const plainFrame = await frameStats(dir, plain, 1.0);
  assert.equal(plainFrame.brightBottom, 0, "control frame has no caption pixels");
  assert.ok(burnedFrame.brightBottom > 100,
    `burned caption pixels in bottom band: ${burnedFrame.brightBottom}`);
});

test("colour: grade -> baked .cube LUT -> rendered solid clip shifts frame mean", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await tempDir(t);
  const src = await solidClip(join(dir, "grey.mp4"), { color: "0x808080", seconds: 1 });

  // Warm grade: red slope up, blue slope down, green untouched.
  const grade = createGradeNode({
    id: "grade_warm_it", name: "Warm IT",
    cdl: { slope: [1.25, 1.0, 0.6], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 },
  });
  const cubePath = join(dir, "warm.cube");
  await writeFile(cubePath, serializeCube(cubeFromGrade(grade, 17)), "utf8");

  // The baked file parses back and moves a mid-grey pixel as designed.
  const lut = parseCube(await readFile(cubePath, "utf8"));
  assert.equal(lut.size, 17);
  const [r, g, b] = applyCubeToPixel([0.5, 0.5, 0.5], lut);
  assert.ok(r > 0.58 && Math.abs(g - 0.5) < 0.02 && b < 0.36,
    `LUT pixel ${[r, g, b]} should be warm-shifted`);

  // The same grade as ColourIR also applies cleanly through core-ir ops.
  const project = applyOps(projectWithClip("proj_lut", src, 1000), [
    { type: "colour.upsertGrade", grade: toColourIR(grade) },
    { type: "colour.applyToClip", trackId: "track_v1", clipId: "clip_1", gradeId: grade.id },
  ], { now: NOW }).project;
  assert.deepEqual(validateProject(project).filter((i) => i.severity === "error"), []);

  const gradedOut = join(dir, "graded.mp4");
  const plainOut = join(dir, "plain.mp4");
  await renderTimeline({
    timeline: project.timeline, assets: project.assets, grades: project.colourGrades,
    outputPath: gradedOut, lutPath: cubePath, preset: "ultrafast", crf: 18,
  });
  await renderTimeline({
    timeline: project.timeline, assets: project.assets,
    outputPath: plainOut, preset: "ultrafast", crf: 18,
  });

  const graded = await frameStats(dir, gradedOut, 0.5);
  const plain = await frameStats(dir, plainOut, 0.5);
  assert.ok(Math.abs(plain.mean[0] - 128) <= 3, `plain grey ${plain.mean}`);
  assert.ok(graded.mean[0] > plain.mean[0] + 15,
    `red mean should rise: ${plain.mean[0]} -> ${graded.mean[0]}`);
  assert.ok(graded.mean[2] < plain.mean[2] - 25,
    `blue mean should fall: ${plain.mean[2]} -> ${graded.mean[2]}`);
  assert.ok(Math.abs(graded.mean[1] - plain.mean[1]) <= 6,
    `green mean should stay put: ${plain.mean[1]} -> ${graded.mean[1]}`);
});

test("photo: batch presets over generated RGBA/PPM differ and report honestly", async () => {
  // Deterministic gradient image (no fixture files).
  const make = (seed: number): RgbaImage => {
    const img = createImage(32, 24);
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 32; x++) {
        const i = (y * 32 + x) * 4;
        img.data[i] = (x * 8 + seed) % 256;
        img.data[i + 1] = (y * 10) % 256;
        img.data[i + 2] = 128;
        img.data[i + 3] = 255;
      }
    }
    return img;
  };
  const originals = [make(0), make(40)];
  // PPM round-trip is lossless for RGB (alpha resets to opaque).
  const viaPpm = originals.map((img) => decodePpm(encodePpm(img)));
  assert.deepEqual([...viaPpm[0].data], [...originals[0].data]);

  const items = viaPpm.map((image, i) => ({ name: `img-${i}.ppm`, image }));
  const presetIds = listPresets().map((p) => p.id);
  assert.ok(presetIds.includes("vivid") && presetIds.includes("mono"));

  const vivid = batchApply(items, "vivid");
  const mono = batchApply(items, "mono");
  for (const [batch, preset] of [[vivid, "vivid"], [mono, "mono"]] as const) {
    assert.equal(batch.report.count, 2);
    assert.equal(batch.report.preset, preset);
    assert.equal(batch.report.items.length, 2);
    assert.ok(Number.isFinite(batch.report.meanDeltaLuminance));
    assert.ok(Number.isFinite(batch.report.meanDeltaSaturation));
    for (const [i, result] of batch.results.entries()) {
      assert.equal(result.width, 32);
      assert.equal(result.height, 24);
      assert.equal(result.name, `img-${i}.ppm`);
      const changed = result.image.data.some((v, j) => v !== viaPpm[i].data[j]);
      assert.ok(changed, `${preset} output ${i} must differ from its input`);
      // Alpha channel is preserved by every preset.
      for (let j = 3; j < result.image.data.length; j += 4) {
        assert.equal(result.image.data[j], 255);
      }
    }
  }
  // Directional expectations: vivid saturates, mono desaturates to zero.
  assert.ok(vivid.report.meanDeltaSaturation > 0.05,
    `vivid saturation delta ${vivid.report.meanDeltaSaturation}`);
  assert.ok(mono.report.meanDeltaSaturation < -0.2,
    `mono saturation delta ${mono.report.meanDeltaSaturation}`);
  assert.ok(mono.results[0].after.meanSaturation < 0.01, "mono output is achromatic");
  // The two presets genuinely produce different images from the same input.
  assert.ok(vivid.results[0].image.data.some((v, j) => v !== mono.results[0].image.data[j]));
  // Inputs are not mutated by batch application.
  assert.deepEqual([...items[0].image.data], [...viaPpm[0].data]);
});

test("music: seeded generate -> synth WAV -> analyse -> duck under speech", async () => {
  const music = generateMusic({ genre: "lofi", seed: 42, bars: 2, bpm: 120 });
  // Seeded generation is deterministic; a different seed differs.
  assert.deepEqual(generateMusic({ genre: "lofi", seed: 42, bars: 2, bpm: 120 }), music);
  assert.notDeepEqual(generateMusic({ genre: "lofi", seed: 43, bars: 2, bpm: 120 }), music);
  assert.ok(music.tracks.length >= 3);
  assert.ok(music.tracks.every((track) => track.notes.length > 0));
  assert.ok(Math.abs(musicDurationMs(music) - 4000) < 50,
    `2 bars at 120bpm = 4s, got ${musicDurationMs(music)}ms`);

  const audio = renderMusic(music, { sampleRate: 22050, tailSec: 0.2 });
  const wav = encodeWav(audio);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  const decoded = decodeWav(wav);
  assert.equal(decoded.sampleRate, 22050);
  assert.equal(decoded.channels, 2);
  assert.ok(Math.abs(audioDurationMs(decoded) - audioDurationMs(audio)) < 1);
  assert.ok(audioDurationMs(decoded) > 4000 && audioDurationMs(decoded) < 4400);

  const rms = rmsLevel(decoded);
  const peak = peakLevel(decoded);
  assert.ok(rms > 0.03, `synth is audible (RMS ${rms})`);
  assert.ok(peak > 0.1 && peak <= 1.0, `peak ${peak} must not clip`);

  // Duck the music under a speech segment (500-2500ms) and compare RMS
  // inside the speech window, plus a mixed speech-tone render.
  const windowRms = (buf: AudioBuffer, fromMs: number, toMs: number): number => {
    const from = Math.floor((fromMs / 1000) * buf.sampleRate) * buf.channels;
    const to = Math.floor((toMs / 1000) * buf.sampleRate) * buf.channels;
    let sum = 0;
    for (let i = from; i < Math.min(to, buf.samples.length); i++) sum += buf.samples[i] ** 2;
    return Math.sqrt(sum / Math.max(1, Math.min(to, buf.samples.length) - from));
  };
  const ducked = applyDucking(decoded, [{ startMs: 500, endMs: 2500 }], { duckDb: -12 });
  const insideBefore = windowRms(decoded, 1000, 2000);
  const insideAfter = windowRms(ducked, 1000, 2000);
  assert.ok(insideAfter < insideBefore * 0.5,
    `ducked RMS in speech window ${insideAfter} vs ${insideBefore} (-12dB expected)`);
  const outsideBefore = windowRms(decoded, 3600, 4000);
  const outsideAfter = windowRms(ducked, 3600, 4000);
  assert.ok(outsideAfter > outsideBefore * 0.8,
    `music recovers after speech: ${outsideAfter} vs ${outsideBefore}`);

  // Mix a 440Hz speech tone over the speech window: the ducked mix must
  // be quieter than the unducked mix in that window.
  const mixWithTone = (musicBuf: AudioBuffer): AudioBuffer => {
    const samples = new Float32Array(musicBuf.samples);
    const from = Math.floor(0.5 * musicBuf.sampleRate);
    const to = Math.floor(2.5 * musicBuf.sampleRate);
    for (let f = from; f < to; f++) {
      const tone = 0.2 * Math.sin((2 * Math.PI * 440 * f) / musicBuf.sampleRate);
      for (let c = 0; c < musicBuf.channels; c++) samples[f * musicBuf.channels + c] += tone;
    }
    return { ...musicBuf, samples };
  };
  const loudMix = windowRms(mixWithTone(decoded), 1000, 2000);
  const duckedMix = windowRms(mixWithTone(ducked), 1000, 2000);
  assert.ok(duckedMix < loudMix * 0.85,
    `ducked mix RMS ${duckedMix} should sit under unducked ${loudMix}`);
});

test("craft gates: good lyric/caption fixtures pass, bad ones fail with codes", async () => {
  // Lyrics: generated draft honours the gates; hand-made bad fixture does not.
  const generated = generateLyrics({
    title: "Neon Rain", genre: "pop", seed: 7,
    images: ["your name still lit on my phone"],
  });
  const goodLyrics = validateLyrics(generated.sections, generated.title);
  assert.equal(goodLyrics.ok, true, JSON.stringify(goodLyrics.issues));
  assert.ok(goodLyrics.metrics.titleRepeatsInHook >= 2);
  assert.equal(goodLyrics.metrics.clicheCount, 0);

  const badLyrics = validateLyrics([
    { name: "verse", lines: ["walking down the empty street"], rhymeScheme: "A" },
    {
      name: "chorus",
      lines: ["my heart on fire tonight", "dancing in the rain with you"],
      rhymeScheme: "AA",
    },
  ], "Neon Rain");
  assert.equal(badLyrics.ok, false);
  const lyricCodes = badLyrics.issues.map((i) => i.code);
  assert.ok(lyricCodes.includes("title_not_in_hook"), lyricCodes.join(","));
  assert.ok(lyricCodes.includes("cliche_in_hook"), lyricCodes.join(","));

  // Captions: both the captions-package validator and the craft QC gate.
  const goodCues = [
    { text: "Hello world, welcome back", startMs: 0, endMs: 2000 },
    { text: "Today we grade this shot", startMs: 2200, endMs: 4200 },
  ];
  const goodCaptionCheck = validateCaptionCues(goodCues);
  assert.equal(goodCaptionCheck.ok, true, JSON.stringify(goodCaptionCheck.issues));
  assert.ok(goodCaptionCheck.maxCps <= 20);
  const goodCraft = checkCaptions(goodCues);
  assert.deepEqual(goodCraft.violations.filter((v) => v.severity === "hard"), []);

  const badCues = [
    { text: "x".repeat(80), startMs: 0, endMs: 500 },
    { text: "overlapping cue", startMs: 400, endMs: 900 },
  ];
  const badCaptionCheck = validateCaptionCues(badCues);
  assert.equal(badCaptionCheck.ok, false);
  const captionCodes = badCaptionCheck.issues.map((i) => i.code);
  for (const code of ["cue_too_short", "line_too_long", "cps_too_high", "cue_overlap"]) {
    assert.ok(captionCodes.includes(code), `expected ${code} in ${captionCodes.join(",")}`);
  }
  const badCraft = checkCaptions(badCues);
  const craftCodes = badCraft.violations
    .filter((v) => v.severity === "hard").map((v) => v.code);
  for (const code of ["caption.cps", "caption.too-short", "caption.chars-per-line", "caption.overlap"]) {
    assert.ok(craftCodes.includes(code), `expected ${code} in ${craftCodes.join(",")}`);
  }
  assert.ok(badCraft.metrics.maxCps > 100);
});

test("packs: scaffold from template + install examples -> validate -> list -> apply", async (t) => {
  const dir = await tempDir(t);
  const installDir = join(dir, "installed");

  // Scaffold a recipe pack from the shipped template.
  const scaffolded = await createPack(join(dir, "my-recipe"), {
    id: "my-recipe", kind: "recipe", name: "My Recipe",
  });
  assert.equal(scaffolded.pack.id, "my-recipe");
  assert.ok(scaffolded.files.length >= 3, "template files written");
  const validation = await validatePackPath(join(dir, "my-recipe"));
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));
  assert.equal(validation.pack?.kind, "recipe");

  // Install the scaffold plus two shipped examples into a temp install dir.
  const examples = new URL("../../packages/packs/examples/", import.meta.url).pathname;
  await installPack(join(dir, "my-recipe"), { installDir });
  const recipeInstall = await installPack(join(examples, "talking-head-cleanup.json"), { installDir });
  const gradeInstall = await installPack(join(examples, "teal-orange-grade.json"), { installDir });
  assert.equal(recipeInstall.pack.kind, "recipe");
  assert.equal(gradeInstall.pack.kind, "grade");

  const listed = await listInstalledPacks(installDir);
  assert.deepEqual(listed.errors, []);
  assert.deepEqual(
    listed.packs.map((p) => `${p.pack.kind}/${p.pack.id}`).sort(),
    ["grade/teal-orange-grade", "recipe/my-recipe", "recipe/talking-head-cleanup"],
  );

  // Apply the installed recipe to a talking-head project via the Director:
  // ops land in the op-log, QC passes, the timeline gets tighter.
  const base = createProject("Talking head", { id: "proj_pack", now: NOW });
  const words = [
    { text: "Hello", startMs: 0, endMs: 500 }, { text: "um", startMs: 600, endMs: 800 },
    { text: "world", startMs: 900, endMs: 1400 }, { text: "again", startMs: 3000, endMs: 3500 },
    { text: "friends", startMs: 3600, endMs: 4200 }, { text: "this", startMs: 4300, endMs: 4700 },
    { text: "is", startMs: 4800, endMs: 5100 }, { text: "the", startMs: 5200, endMs: 5500 },
    { text: "show", startMs: 5600, endMs: 6200 },
  ];
  const project = applyOps(base, [
    { type: "asset.add", asset: { id: "asset_v", kind: "video", name: "take.mp4", uri: "file:///take.mp4", durationMs: 30_000 } },
    {
      type: "timeline.addClip", trackId: "track_v1",
      clip: {
        id: "clip_v1", assetId: "asset_v", startMs: 0, durationMs: 8000,
        caption: { text: words.map((w) => w.text).join(" "), words },
      },
    },
  ], { now: NOW }).project;

  const recipePack = listed.packs.find((p) => p.pack.id === "talking-head-cleanup")?.pack;
  if (recipePack?.kind !== "recipe") assert.fail("recipe pack payload missing");
  const result = new Director().executeRecipe(recipePack, project, { approve: true });
  const statusById = new Map(result.steps.map((s) => [s.id, s.status]));
  assert.equal(statusById.get("transcribe"), "skipped", "word timings already present");
  assert.equal(statusById.get("cut-silence"), "planned");
  assert.equal(statusById.get("captions"), "planned");
  assert.ok(result.project, "approved recipe returns the applied project");
  assert.ok(result.project.opLog.length > project.opLog.length, "recipe ops were logged");
  assert.equal(result.qc?.ok, true, JSON.stringify(result.qc?.issues));
  const duration = Math.max(...result.project.timeline.tracks
    .flatMap((track) => track.clips.map((c) => c.startMs + c.durationMs)));
  assert.ok(duration < 8000, `cleanup tightened the timeline to ${duration}ms`);
  assert.deepEqual(
    validateProject(result.project).filter((i) => i.severity === "error"), []);

  // Apply the installed grade pack's payload as core-ir ops.
  const gradePack = listed.packs.find((p) => p.pack.id === "teal-orange-grade")?.pack;
  assert.equal(gradePack?.kind, "grade");
  if (gradePack?.kind !== "grade") assert.fail("grade pack payload missing");
  const gradeOps: Op[] = [
    { type: "colour.upsertGrade", grade: gradePack.payload.grade },
    {
      type: "colour.applyToClip", trackId: "track_v1",
      clipId: result.project.timeline.tracks[0].clips[0].id,
      gradeId: gradePack.payload.grade.id,
    },
  ];
  const graded = applyOps(result.project, gradeOps, { now: NOW }).project;
  assert.ok(graded.colourGrades.some((g) => g.id === gradePack.payload.grade.id));
  assert.deepEqual(validateProject(graded).filter((i) => i.severity === "error"), []);
});

test("providers: no providers is honest; local beats cloud; allowCloud=false filters", async () => {
  const downFetch: FetchFn = async () => { throw new Error("ECONNREFUSED"); };

  // Nothing installed, no keys, local servers down: every provider is
  // listed as unavailable with a setup hint, and routing returns empty
  // (honest degradation — never a fabricated provider).
  const none = await listProviders({ env: { PATH: "" }, fetchFn: downFetch, timeoutMs: 10 });
  assert.ok(none.length >= 10, "registry still lists every provider");
  assert.ok(none.every((p) => !p.available));
  assert.ok(none.every((p) => p.detail.length > 0), "each explains how to enable it");
  for (const capability of ["director", "vision", "asr", "tts", "music", "image"] as const) {
    assert.deepEqual(routeCapability(none, capability), [], `${capability} unrouted`);
    assert.deepEqual(routeCapability(none, capability, { allowCloud: false }), []);
  }

  // Fake local model server (Ollama-shaped) + a cloud API key present.
  const localFetch: FetchFn = async (url) => {
    if (url.startsWith("http://127.0.0.1:11434")) {
      return { ok: true, status: 200, json: async () => ({ models: [{ name: "llama3.1" }] }) };
    }
    throw new Error("ECONNREFUSED");
  };
  const secret = "sk-test-value-must-not-leak";
  const providers = await listProviders({
    env: { PATH: "", ANTHROPIC_API_KEY: secret },
    fetchFn: localFetch, timeoutMs: 50,
  });
  assert.ok(!JSON.stringify(providers).includes(secret), "key value never surfaces");

  const ranked = routeCapability(providers, "director");
  assert.ok(ranked.length >= 2, "local + cloud both routable");
  assert.equal(ranked[0].provider.id, "ollama", "privacy-first: local wins");
  assert.equal(ranked[0].provider.badges.privacy, "local");
  assert.ok(ranked[0].reasons.some((r) => r.includes("locally")));
  assert.ok(ranked.some((r) => r.provider.badges.privacy === "cloud"));

  const localOnly = routeCapability(providers, "director", { allowCloud: false });
  assert.ok(localOnly.length >= 1);
  assert.ok(localOnly.every((r) => r.provider.badges.privacy === "local"),
    "allowCloud=false hard-excludes cloud providers");
  // A capability only the cloud key offers degrades to empty, not cloud.
  assert.deepEqual(routeCapability(providers, "tts", { allowCloud: false }), []);
});
