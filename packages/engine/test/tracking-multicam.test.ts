import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyOps, createProject } from "../../core-ir/src/ops.ts";
import { FFMPEG, hasFfmpeg, probe } from "../src/ffmpeg.ts";
import {
  DetectorTracker, SeedTracker, interpolateSeeds,
  reframeFromTrack, resampleTrack, sampleAt, smoothSamples,
  type TrackSample,
} from "../src/tracking.ts";
import { saliencyBox, saliencyTracker } from "../src/tracking-saliency.ts";
import {
  buildCropdetectArgs, buildVidstabDetectArgs, buildVidstabTransformArgs,
  checkStabiliseSupport, detectCrop, parseCropdetect, parseStabiliseFilters,
  planStabilise, runStabilise, stabilise, supportFromFilters,
} from "../src/stabilise.ts";
import {
  crossCorrelateOffset, multicamToTimelineOps, pcmToEnvelope, planAutoCut,
  segmentsFromAngleEnergy, syncAngles,
  type MulticamProject, type SpeakerSegment,
} from "../src/multicam.ts";
import { extractEnvelope, syncAngleFiles } from "../src/multicam-decode.ts";

const ffmpegOk = await hasFfmpeg();

function lavfi(args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(FFMPEG, ["-y", "-v", "error", ...args], { shell: false });
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { err += c; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolvePromise() : reject(new Error(`ffmpeg lavfi ${code}: ${err}`)));
  });
}

/* ------------------------------ tracking ------------------------------ */

test("seed interpolation eases between keyframes and decays when held", async () => {
  const samples = interpolateSeeds([
    { atMs: 1000, point: { x: 0.2, y: 0.5 } },
    { atMs: 3000, point: { x: 0.8, y: 0.5 } },
  ], { durationMs: 11000, sampleEveryMs: 500 });
  const at = (ms: number) => samples.find((s) => s.atMs === ms)!;
  assert.equal(at(1000).source, "seed");
  assert.equal(at(2000).x, 0.5);
  assert.ok(at(1500).x < 0.35, "smoothstep: slow start, not linear 0.35");
  assert.equal(at(3000).x, 0.8);
  assert.ok(at(11000).confidence < at(3500).confidence, "held confidence decays");
  assert.equal(at(0).source, "held");

  const result = await new SeedTracker().track({ seeds: [{ atMs: 0, point: { x: 0.5, y: 0.5 } }], durationMs: 2000 });
  assert.ok(result.samples.length > 1);
  assert.equal(result.tracker, "seeds");
});

test("detector observations are gated by the seed trajectory", async () => {
  const tracker = new DetectorTracker({
    name: "fake-face",
    async detect() {
      return [
        { atMs: 0, box: { x: 0.3, y: 0.2, width: 0.2, height: 0.3 }, confidence: 0.95 },
        { atMs: 500, point: { x: 0.42, y: 0.36 }, confidence: 0.9 },
        { atMs: 1000, point: { x: 0.95, y: 0.05 }, confidence: 0.99 }, // poster on wall
        { atMs: 1500, point: { x: 0.44, y: 0.35 }, confidence: 0.05 }, // too weak
      ];
    },
  });
  const result = await tracker.track({
    seeds: [{ atMs: 0, point: { x: 0.4, y: 0.35 } }, { atMs: 2000, point: { x: 0.45, y: 0.35 } }],
    durationMs: 2000, sampleEveryMs: 500,
  });
  const at = (ms: number) => result.samples.find((s) => s.atMs === ms)!;
  assert.equal(at(0).source, "detected");
  assert.equal(at(500).source, "detected");
  assert.notEqual(at(1000).source, "detected", "out-of-gate observation rejected");
  assert.ok(at(1000).x < 0.6, "camera not dragged to the poster");
  assert.ok(result.warnings.some((w) => w.includes("rejected")));
  assert.ok(result.coverage > 0.5);
});

test("smoothing removes jitter, respects max pan, low confidence pulls less", () => {
  const jittery: TrackSample[] = Array.from({ length: 41 }, (_, i) => ({
    atMs: i * 100, x: 0.5 + (i % 2 ? 0.03 : -0.03), y: 0.5, confidence: 0.9, source: "detected",
  }));
  const smoothed = smoothSamples(jittery, { smoothingMs: 500 });
  const spread = Math.max(...smoothed.map((s) => s.x)) - Math.min(...smoothed.map((s) => s.x));
  assert.ok(spread < 0.02, `jitter spread ${spread} should collapse toward 0.5`);

  const jump: TrackSample[] = [
    { atMs: 0, x: 0.1, y: 0.5, confidence: 1, source: "detected" },
    { atMs: 100, x: 0.9, y: 0.5, confidence: 1, source: "detected" },
    { atMs: 200, x: 0.9, y: 0.5, confidence: 1, source: "detected" },
  ];
  const clamped = smoothSamples(jump, { smoothingMs: 20, maxPanPerSec: 0.5 });
  for (let i = 1; i < clamped.length; i++) {
    const step = Math.abs(clamped[i].x - clamped[i - 1].x);
    assert.ok(step <= 0.05 + 1e-9, `pan step ${step} exceeds 0.5/s at 100ms cadence`);
  }
});

test("reframe-from-track: deadzone holds still, then pans within speed cap", () => {
  const drift: TrackSample[] = Array.from({ length: 21 }, (_, i) => ({
    atMs: i * 250, x: 0.5 + Math.sin(i) * 0.02, y: 0.5, confidence: 0.9, source: "detected",
  }));
  const held = reframeFromTrack(drift, { deadzone: 0.06 });
  assert.ok(held.travel < 0.01, `small drift inside deadzone must not move camera (travel ${held.travel})`);

  const walk: TrackSample[] = Array.from({ length: 41 }, (_, i) => ({
    atMs: i * 250, x: 0.2 + i * 0.015, y: 0.5, confidence: 0.9, source: "detected",
  }));
  const pan = reframeFromTrack(walk, {
    deadzone: 0.05, maxPanPerSec: 0.1, trackId: "v1", clipId: "c1",
  });
  assert.ok(pan.focalPath[pan.focalPath.length - 1].x > 0.6, "camera follows the walk");
  for (let i = 1; i < pan.focalPath.length; i++) {
    const dt = (pan.focalPath[i].atMs - pan.focalPath[i - 1].atMs) / 1000;
    const speed = Math.abs(pan.focalPath[i].x - pan.focalPath[i - 1].x) / dt;
    assert.ok(speed <= 0.1 + 0.02, `pan speed ${speed}/s exceeds cap`);
  }
  assert.ok(pan.keyframes.length >= 4);
  assert.equal(pan.ops.length, pan.keyframes.length);
  assert.ok(pan.ops.every((op) => op.type === "timeline.addKeyframe"));
  assert.ok(pan.keyframes.every((k) => k.property.startsWith("reframe.focal")));
});

test("reframe holds when confidence is lost; resample/sampleAt interpolate", () => {
  const lost: TrackSample[] = Array.from({ length: 9 }, (_, i) => ({
    atMs: i * 500, x: 0.2 + i * 0.08, y: 0.5, confidence: 0.05, source: "detected",
  }));
  const r = reframeFromTrack(lost, {});
  assert.ok(r.travel < 0.01);
  assert.ok(r.warnings.length > 0);

  const two: TrackSample[] = [
    { atMs: 0, x: 0, y: 0, confidence: 1, source: "seed" },
    { atMs: 1000, x: 1, y: 0.5, confidence: 0.5, source: "seed" },
  ];
  assert.equal(sampleAt(two, 500).x, 0.5);
  assert.equal(resampleTrack(two, 250).length, 5);
});

test("saliencyBox finds the detailed blob, flat frame returns undefined", () => {
  const w = 64, h = 64;
  const flat = new Uint8Array(w * h).fill(128);
  assert.equal(saliencyBox(flat, w, h), undefined);
  const frame = new Uint8Array(w * h).fill(30);
  for (let y = 10; y < 30; y++) for (let x = 40; x < 56; x++) {
    frame[y * w + x] = (x + y) % 2 ? 255 : 0; // checkerboard "face" top-right
  }
  const blob = saliencyBox(frame, w, h)!;
  assert.ok(blob.box.x > 0.5, `blob should sit right, got x=${blob.box.x}`);
  assert.ok(blob.box.y < 0.5);
  assert.ok(blob.confidence <= 0.6, "saliency confidence is honestly capped");
});

/* ----------------------------- stabilise ------------------------------ */

test("filter probe parsing + graceful plans for every support level", () => {
  const filters = parseStabiliseFilters([
    "Filters:",
    " T. cropdetect        V->V       Auto-detect crop size.",
    " .. vidstabdetect     V->V       Extract relative transformations",
    " .. vidstabtransform  V->V       Transform the frames",
    " .. deshake           V->V       Stabilize shaky video.",
    "garbage line",
  ].join("\n"));
  assert.ok(filters.has("vidstabdetect") && filters.has("cropdetect"));

  const full = planStabilise("in.mp4", "out.mp4", supportFromFilters(filters));
  assert.equal(full.method, "vidstab");
  assert.equal(full.steps.length, 2);
  assert.ok(full.steps[0].args.join(" ").includes("vidstabdetect=result="));
  assert.ok(full.steps[1].args.join(" ").includes("vidstabtransform=input="));
  assert.ok(full.cropdetectArgs);

  const noVidstab = supportFromFilters(new Set(["deshake", "cropdetect"]));
  const fallback = planStabilise("in.mp4", "out.mp4", noVidstab);
  assert.equal(fallback.method, "deshake");
  assert.ok(fallback.warnings[0].includes("weaker"));

  const none = planStabilise("in.mp4", "out.mp4",
    supportFromFilters(new Set(["cropdetect"])), { requireVidstab: true });
  assert.equal(none.available, false);
  assert.ok(none.reason?.includes("vidstab"));
  assert.ok(none.cropdetectArgs, "cropdetect advice still offered");
});

test("argv builders clamp options and escape filter paths", () => {
  const detect = buildVidstabDetectArgs("in.mp4", "/tmp/a:b.trf", { shakiness: 99, accuracy: 0 });
  assert.ok(detect.join(" ").includes("shakiness=10"));
  assert.ok(detect.join(" ").includes("accuracy=1"));
  assert.ok(detect.join(" ").includes("a\\:b.trf"), "colon escaped for filtergraph");
  const transform = buildVidstabTransformArgs("in.mp4", "out.mp4", "x.trf", { smoothing: -5, zoom: 500 });
  assert.ok(transform.join(" ").includes("smoothing=0"));
  assert.ok(transform.join(" ").includes("zoom=50"));
  assert.ok(transform.join(" ").includes("vidstabtransform=input=x.trf:smoothing=0"),
    "vidstab options colon-joined in one filter");
  assert.ok(buildCropdetectArgs("in.mp4").join(" ").includes("cropdetect=limit=24:round=16"));
});

test("parseCropdetect takes the modal crop, not an outlier frame", () => {
  const log = [
    "[Parsed_cropdetect] crop=1920:800:0:140",
    "[Parsed_cropdetect] crop=1920:800:0:140",
    "[Parsed_cropdetect] crop=640:360:10:10",
    "[Parsed_cropdetect] crop=1920:800:0:140",
  ].join("\n");
  const crop = parseCropdetect(log)!;
  assert.deepEqual([crop.width, crop.height, crop.x, crop.y], [1920, 800, 0, 140]);
  assert.equal(crop.samples, 4);
  assert.equal(crop.agreement, 0.75);
  assert.equal(parseCropdetect("no crops here"), undefined);
});

test("runStabilise skips gracefully when unavailable; probe never throws", async () => {
  const plan = planStabilise("in.mp4", "out.mp4",
    { ffmpeg: false, vidstabDetect: false, vidstabTransform: false, deshake: false, cropdetect: false, reason: "ffmpeg not found" });
  const result = await runStabilise(plan);
  assert.deepEqual([result.ok, result.skipped], [false, true]);
  assert.equal(result.reason, "ffmpeg not found");

  const missing = await checkStabiliseSupport({ runner: async () => { throw new Error("spawn ENOENT"); } });
  assert.equal(missing.ffmpeg, false);
  assert.ok(missing.reason);
});

/* ------------------------------ multicam ------------------------------ */

function seededEnvelope(length: number, seedStart = 42): number[] {
  let seed = seedStart;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  return Array.from({ length }, () => rnd() * rnd());
}

test("cross-correlation recovers exact offsets in both directions", () => {
  const a = seededEnvelope(2000);
  const advanced = crossCorrelateOffset(
    { samples: a, hopMs: 10 }, { samples: a.slice(37), hopMs: 10 });
  assert.equal(advanced.offsetMs, 370);
  assert.ok(advanced.score > 0.99 && advanced.reliable);

  const delayed = crossCorrelateOffset(
    { samples: a, hopMs: 10 }, { samples: [...Array(25).fill(0), ...a], hopMs: 10 });
  assert.equal(delayed.offsetMs, -250);
  assert.ok(delayed.score > 0.99);

  const unrelated = crossCorrelateOffset(
    { samples: a, hopMs: 10 }, { samples: seededEnvelope(2000, 7), hopMs: 10 });
  assert.ok(unrelated.score < 0.3, `unrelated audio must not sync confidently (${unrelated.score})`);
  assert.equal(unrelated.reliable, false);
});

test("pcmToEnvelope + syncAngles set offsets relative to reference", () => {
  const pcm = new Float32Array(8000);
  pcm.fill(0.5, 4000, 4800);
  const env = pcmToEnvelope(pcm, 8000, 10);
  assert.equal(env.samples.length, 100);
  assert.ok(env.samples[55] > 0.4 && env.samples[10] === 0);

  const base = seededEnvelope(3000);
  const project: MulticamProject = {
    referenceAngleId: "wide",
    angles: [
      { id: "wide", label: "Wide", kind: "wide", syncOffsetMs: 0 },
      { id: "cam1", label: "Maya", kind: "speaker", speakerId: "maya", syncOffsetMs: 0 },
      { id: "cam2", label: "Arjun", kind: "speaker", speakerId: "arjun", syncOffsetMs: 999 },
    ],
  };
  const { project: synced, warnings } = syncAngles(project, {
    wide: { samples: base, hopMs: 10 },
    cam1: { samples: base.slice(120), hopMs: 10 },
  });
  assert.equal(synced.angles[1].syncOffsetMs, 1200);
  assert.ok((synced.angles[1].syncScore ?? 0) > 0.99);
  assert.equal(synced.angles[2].syncOffsetMs, 999, "missing envelope leaves offset untouched");
  assert.ok(warnings.some((w) => w.includes("Arjun")));
});

test("segmentsFromAngleEnergy: dominant mic wins, bleed does not", () => {
  const hopMs = 100;
  const maya = new Array(100).fill(0.005);
  const arjun = new Array(100).fill(0.005);
  for (let i = 0; i < 40; i++) { maya[i] = 0.4; arjun[i] = 0.1; } // bleed
  for (let i = 50; i < 90; i++) { arjun[i] = 0.35; maya[i] = 0.08; }
  const segments = segmentsFromAngleEnergy([
    { angleId: "cam1", speakerId: "maya", envelope: { samples: maya, hopMs } },
    { angleId: "cam2", speakerId: "arjun", envelope: { samples: arjun, hopMs } },
  ]);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].speakerId, "maya");
  assert.ok(Math.abs(segments[0].endMs - 4000) <= 100);
  assert.equal(segments[1].speakerId, "arjun");
  assert.ok(Math.abs(segments[1].startMs - 5000) <= 100);
});

const PODCAST: MulticamProject = {
  referenceAngleId: "wide", durationMs: 60_000,
  angles: [
    { id: "wide", label: "Wide", kind: "wide", assetId: "a_wide", syncOffsetMs: 0 },
    { id: "cam-maya", label: "Maya", kind: "speaker", speakerId: "maya", assetId: "a_maya", syncOffsetMs: 1200 },
    { id: "cam-arjun", label: "Arjun", kind: "speaker", speakerId: "arjun", assetId: "a_arjun", syncOffsetMs: -400 },
  ],
};

test("auto-cut: speaker switches, backchannel ignored, min shot + delay honoured", () => {
  const segments: SpeakerSegment[] = [
    { speakerId: "maya", startMs: 0, endMs: 15_000 },
    { speakerId: "arjun", startMs: 15_000, endMs: 15_600 }, // backchannel
    { speakerId: "maya", startMs: 15_600, endMs: 30_000 },
    { speakerId: "arjun", startMs: 30_000, endMs: 60_000 },
  ];
  const plan = planAutoCut(PODCAST, segments, { reactionAfterMs: 0 });
  const angles = plan.shots.map((s) => s.angleId);
  assert.deepEqual(angles, ["wide", "cam-maya", "cam-arjun"]);
  assert.equal(plan.shots[0].endMs, 2500, "opening wide earns its min shot");
  const arjunCut = plan.shots[2].startMs;
  assert.ok(arjunCut >= 30_000 && arjunCut <= 31_000, `switch delay, cut at ${arjunCut}`);
  for (const shot of plan.shots) assert.ok(shot.endMs - shot.startMs >= 2500);
  assert.ok(plan.cutsPerMin <= 8);
});

test("auto-cut: overlap goes wide, long monologue gets a reaction, budget caps cuts", () => {
  const overlap = planAutoCut(PODCAST, [
    { speakerId: "maya", startMs: 0, endMs: 20_000 },
    { speakerId: "arjun", startMs: 10_000, endMs: 20_000 },
    { speakerId: "maya", startMs: 20_000, endMs: 60_000 },
  ], { reactionAfterMs: 0 });
  assert.ok(overlap.shots.some((s) => s.reason === "overlap" && s.angleId === "wide"));

  const monologue = planAutoCut(PODCAST, [
    { speakerId: "maya", startMs: 0, endMs: 60_000 },
  ]);
  const reaction = monologue.shots.find((s) => s.reason === "reaction");
  assert.ok(reaction, "60s monologue earns a listener reaction");
  assert.equal(reaction!.angleId, "cam-arjun");
  assert.ok(reaction!.endMs - reaction!.startMs >= 2000);

  // Rapid-fire alternating speakers: restraint budget must hold.
  const rapid: SpeakerSegment[] = Array.from({ length: 30 }, (_, i) => ({
    speakerId: i % 2 ? "arjun" : "maya",
    startMs: i * 2000, endMs: (i + 1) * 2000,
  }));
  const capped = planAutoCut(PODCAST, rapid, { reactionAfterMs: 0 });
  assert.ok(capped.cuts <= 8, `cuts ${capped.cuts} exceed 8/min budget over 60s`);
  for (const shot of capped.shots.slice(0, -1)) {
    assert.ok(shot.endMs - shot.startMs >= 2500, "min shot respected under pressure");
  }
});

test("multicam export ops apply cleanly through core-ir with sync inMs", () => {
  const plan = planAutoCut(PODCAST, [
    { speakerId: "maya", startMs: 0, endMs: 30_000 },
    { speakerId: "arjun", startMs: 30_000, endMs: 60_000 },
  ], { reactionAfterMs: 0 });
  const { ops, warnings } = multicamToTimelineOps(PODCAST, plan.shots, { audioTrackId: "track_audio" });
  assert.equal(warnings.length, 0);
  const mayaClip = ops.find((op) => op.type === "timeline.addClip" && op.clip.assetId === "a_maya");
  assert.ok(mayaClip && mayaClip.type === "timeline.addClip");
  if (mayaClip.type === "timeline.addClip") {
    assert.equal(mayaClip.clip.inMs, mayaClip.clip.startMs - 1200, "inMs accounts for +1200 sync offset");
  }
  const project = createProject("podcast");
  const withAssets = applyOps(project, PODCAST.angles.map((a) => ({
    type: "asset.add" as const,
    asset: { id: a.assetId!, kind: "video" as const, name: a.label, uri: `/tmp/${a.id}.mp4` },
  })), { actor: "test" }).project;
  const applied = applyOps(withAssets, ops, { actor: "test" });
  const track = applied.project.timeline.tracks.find((t) => t.id === "track_multicam")!;
  assert.equal(track.clips.length, plan.shots.length);
  assert.equal(track.clips[0].startMs, 0);
});

/* ---------------------------- integration ----------------------------- */

test("integration: stabilise a shaky clip + cropdetect letterbox", { skip: !ffmpegOk }, async (t) => {
  const support = await checkStabiliseSupport({ refresh: true });
  if (!support.vidstabDetect) { t.skip(`vidstab unavailable: ${support.reason}`); return; }
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-stabilise-"));
  const shaky = join(dir, "shaky.mp4");
  const out = join(dir, "stable.mp4");
  // Crop window wandering sinusoidally = synthetic camera shake.
  await lavfi([
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:d=2",
    "-vf", "crop=560:315:x='40+18*sin(2*PI*t*2.3)':y='22+10*cos(2*PI*t*3.1)',scale=560:316",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", shaky,
  ]);
  const result = await stabilise(shaky, out, { smoothing: 15 });
  assert.equal(result.ok, true);
  assert.equal(result.method, "vidstab");
  assert.ok((await stat(out)).size > 0);
  const info = await probe(out);
  assert.ok(info.hasVideo && info.durationMs > 1500);

  const boxed = join(dir, "boxed.mp4");
  await lavfi([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=15:d=1",
    "-vf", "pad=320:240:0:30:black",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", boxed,
  ]);
  const crop = await detectCrop(boxed);
  assert.ok(crop, "cropdetect should find the letterbox");
  assert.equal(crop!.width, 320);
  assert.ok(crop!.height <= 192 && crop!.y >= 16, `crop ${JSON.stringify(crop)}`);
});

test("integration: saliency tracker follows a moving box", { skip: !ffmpegOk }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-track-"));
  const clip = join(dir, "move.mp4");
  await lavfi([
    "-f", "lavfi", "-i", "color=c=black:s=320x180:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=white:s=50x50:r=15:d=3",
    "-filter_complex", "[0][1]overlay=x='10+90*t':y=60,format=yuv420p",
    "-c:v", "libx264", clip,
  ]);
  const result = await saliencyTracker({ gate: 0.6 }).track({
    path: clip,
    seeds: [{ atMs: 0, point: { x: 0.15, y: 0.47 } }, { atMs: 3000, point: { x: 0.85, y: 0.47 } }],
    durationMs: 3000, sampleEveryMs: 500,
  });
  const detected = result.samples.filter((s) => s.source === "detected");
  assert.ok(detected.length >= 3, `expected detections, got ${JSON.stringify(result.samples)}`);
  assert.ok(detected[detected.length - 1].x > detected[0].x + 0.25, "track moves right with the box");
});

test("integration: sync two wav files offset by 700ms", { skip: !ffmpegOk }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-sync-"));
  // Deterministic burst pattern (speech-like rhythm) as 16-bit PCM wav.
  const sampleRate = 8000, seconds = 6;
  const pattern = seededEnvelope(600, 99); // per-10ms amplitude
  const makeWav = (offsetMs: number) => {
    const n = sampleRate * seconds;
    const data = Buffer.alloc(44 + n * 2);
    data.write("RIFF", 0); data.writeUInt32LE(36 + n * 2, 4); data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(sampleRate, 24); data.writeUInt32LE(sampleRate * 2, 28);
    data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
    data.write("data", 36); data.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) {
      const tMs = i / sampleRate * 1000 + offsetMs;
      const amp = pattern[Math.floor(tMs / 10)] ?? 0;
      const v = Math.round(Math.sin(i * 0.9) * amp * 20000);
      data.writeInt16LE(v, 44 + i * 2);
    }
    return data;
  };
  const refPath = join(dir, "ref.wav");
  const camPath = join(dir, "cam.wav");
  await writeFile(refPath, makeWav(0));
  await writeFile(camPath, makeWav(700)); // cam local 0 = master 700ms
  const env = await extractEnvelope(refPath);
  assert.ok(env.samples.length > 500);
  const { project, results } = await syncAngleFiles({
    referenceAngleId: "wide",
    angles: [
      { id: "wide", label: "Wide", kind: "wide", syncOffsetMs: 0 },
      { id: "cam", label: "Cam", kind: "speaker", speakerId: "maya", syncOffsetMs: 0 },
    ],
  }, { wide: refPath, cam: camPath });
  assert.equal(results.length, 1);
  assert.ok(Math.abs(project.angles[1].syncOffsetMs - 700) <= 30,
    `offset ${project.angles[1].syncOffsetMs} should be ~700`);
  assert.ok(results[0].reliable);
});
