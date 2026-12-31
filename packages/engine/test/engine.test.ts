import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Asset, ColourIR, TimelineIR } from "../../core-ir/src/types.ts";
import {
  CentreTracker, FFMPEG, JobManager, SaliencyTracker, applyVariantToTimeline,
  captionSafeAreaCheck, captionsToAss, collectCaptions, createPeakAggregator,
  cropOffsetPx, cropRectForAspect, dimensionsForAspect, fitFilter,
  focalExpression, hasFfmpeg, localPath, loudnessIssues, makeProxy,
  opacityBrightness, parseBlackdetect, parseLoudnorm, parseSilencedetect,
  peaksFromPcm, planVariants, probe, renderTimeline, run, runQc,
  saliencyCentroid, thumbnail, waveformPeaks,
} from "../src/index.ts";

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

async function makeClip(path: string, color: string, freq: number, seconds = 1.5): Promise<void> {
  await lavfi([
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=15:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:d=${seconds}`,
    "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path,
  ]);
}

interface Fixture { dir: string; timeline: TimelineIR; assets: Asset[]; grades: ColourIR[]; clipA: string }

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-engine-test-"));
  const clipA = join(dir, "a.mp4");
  const clipB = join(dir, "b.mp4");
  const music = join(dir, "music.wav");
  await makeClip(clipA, "red", 440);
  await makeClip(clipB, "blue", 660);
  await lavfi(["-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:d=2", "-c:a", "pcm_s16le", music]);
  const assets: Asset[] = [
    { id: "asset_a", kind: "video", name: "a.mp4", uri: clipA },
    { id: "asset_b", kind: "video", name: "b.mp4", uri: clipB },
    { id: "asset_music", kind: "audio", name: "music.wav", uri: music },
  ];
  const grades: ColourIR[] = [{
    id: "grade_warm", name: "Warm",
    cdl: { slope: [1.1, 1.0, 0.9], offset: [0.02, 0, -0.02], power: [1, 1, 1], saturation: 1.2 },
    wheels: { lift: [0.02, 0, -0.02], gamma: [1, 1, 1], gain: [1.05, 1, 0.95] },
  }];
  const timeline: TimelineIR = {
    fps: 15, width: 320, height: 180,
    tracks: [
      { id: "v1", kind: "video", name: "V1", clips: [
        { id: "c1", assetId: "asset_a", startMs: 0, durationMs: 1000, inMs: 200, gradeId: "grade_warm" },
        { id: "c2", assetId: "asset_b", startMs: 1000, durationMs: 1000, inMs: 0 },
      ] },
      { id: "a1", kind: "audio", name: "Music", clips: [
        { id: "m1", assetId: "asset_music", startMs: 0, durationMs: 2000, gainDb: -12 },
      ] },
      { id: "cap", kind: "caption", name: "Captions", clips: [
        { id: "cap1", startMs: 0, durationMs: 1000, caption: { text: "Hello from clip one" } },
        { id: "cap2", startMs: 1000, durationMs: 1000, caption: { text: "And clip two" } },
      ] },
    ],
  };
  return { dir, timeline, assets, grades, clipA };
}

test("path validation rejects remote URLs and NUL", () => {
  assert.throws(() => localPath("https://example.com/x.mp4"), /non-local/);
  assert.throws(() => localPath("a\0b"), /NUL/);
  assert.equal(localPath("file:///tmp/x.mp4"), "/tmp/x.mp4");
});

test("pure helpers: peaks, parsers, ass, crop, dimensions, safe-area", () => {
  const pcm = Buffer.alloc(8);
  pcm.writeInt16LE(16384, 0); pcm.writeInt16LE(-32768, 4);
  assert.deepEqual(peaksFromPcm(pcm, 2), [0.5, 1]);
  assert.equal(parseLoudnorm('x {"input_i":"-16.5","input_tp":"-2.0","input_lra":"4","input_thresh":"-26"} y').integratedLufs, -16.5);
  assert.deepEqual(parseBlackdetect("black_start:1.5 black_end:3 black_duration:1.5"),
    [{ startMs: 1500, endMs: 3000, durationMs: 1500 }]);
  assert.deepEqual(parseSilencedetect("silence_start: 0.5\nsilence_end: 2 | silence_duration: 1.5"),
    [{ startMs: 500, endMs: 2000, durationMs: 1500 }]);
  assert.match(captionsToAss([{ text: "Hi", startMs: 0, endMs: 1000 }], 320, 180), /Dialogue: 0,0:00:00\.00,0:00:01\.00,Default,Hi/);
  assert.deepEqual(dimensionsForAspect({ fps: 30, width: 1920, height: 1080, tracks: [] }, "9:16"), { width: 1080, height: 1920 });
  const crop = cropRectForAspect(1920, 1080, "9:16", { x: 0, y: 0.5 });
  assert.equal(crop.x, 0);
  assert.equal(crop.height, 1080);
  const issues = captionSafeAreaCheck(
    [{ text: "x".repeat(200), startMs: 0, endMs: 1000 }, { text: "ok", startMs: 500, endMs: 2000 }],
    320, 180);
  assert.ok(issues.some((i) => i.code === "caption_safe_area"));
  assert.ok(issues.some((i) => i.code === "caption_overlap"));
  assert.equal(captionSafeAreaCheck([{ text: "short", startMs: 0, endMs: 2000 }], 1920, 1080).length, 0);
});

test("saliency centroid finds the detailed half; centre tracker is centred", async () => {
  const w = 16, h = 16;
  const frame = new Uint8Array(w * h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 12; x < w; x++) frame[y * w + x] = (x + y) % 2 ? 255 : 0;
  const c = saliencyCentroid(frame, w, h);
  assert.ok(c.x > 0.6, `expected right-biased centroid, got ${c.x}`);
  assert.deepEqual(await new CentreTracker().track(), [{ atMs: 0, x: 0.5, y: 0.5, confidence: 0.5 }]);
});

test("probe + proxy + thumbnail + waveform on generated media", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, clipA } = await fixture();
  const info = await probe(clipA);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(info.width, 320);
  assert.ok(Math.abs(info.durationMs - 1500) < 250, `duration ${info.durationMs}`);
  const proxy = await makeProxy(clipA, join(dir, "proxy.mp4"), { height: 90 });
  assert.equal(proxy.probe.height, 90);
  const thumb = await thumbnail(clipA, join(dir, "thumb.jpg"), { atMs: 500, width: 160 });
  assert.ok((await stat(thumb.path)).size > 0);
  const wave = await waveformPeaks(clipA, { buckets: 50 });
  assert.equal(wave.peaks.length, 50);
  assert.ok(Math.max(...wave.peaks) > 0.1);
});

test("render 2-clip timeline with caption, grade, music ducking to MP4", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades } = await fixture();
  const out = join(dir, "render.mp4");
  const progress: number[] = [];
  const result = await renderTimeline(
    { timeline, assets, grades, outputPath: out, preset: "ultrafast", crf: 28, ducking: { enabled: true } },
    { onProgress: (p) => progress.push(p) });
  assert.equal(result.videoClips, 2);
  assert.equal(result.captions, 2);
  assert.ok((await stat(out)).size > 1000);
  const info = await probe(out);
  assert.equal(info.width, 320);
  assert.equal(info.height, 180);
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs(info.durationMs - 2000) < 350, `duration ${info.durationMs}`);
  assert.equal(progress[progress.length - 1], 100);
});

test("aspect variant render (9:16 crop) + variant ops", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades } = await fixture();
  const plans = planVariants(timeline, ["9:16", "1:1", "16:9", "4:5"]);
  assert.equal(plans.length, 4);
  assert.ok(plans[0].ops.length >= 8);
  assert.ok(plans[0].ops.every((op) => op.type === "timeline.addKeyframe"));
  const out = join(dir, "vertical.mp4");
  const result = await renderTimeline(
    { timeline, assets, grades, outputPath: out, aspect: "9:16", preset: "ultrafast", crf: 28 });
  const info = await probe(out);
  assert.equal(info.width, result.width);
  assert.equal(info.height, result.height);
  assert.ok(info.height !== undefined && info.width !== undefined && info.height > info.width,
    `expected portrait, got ${info.width}x${info.height}`);
});

test("QC on rendered file: loudness, black, silence, caption checks", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades } = await fixture();
  const out = join(dir, "qc.mp4");
  await renderTimeline({ timeline, assets, grades, outputPath: out, preset: "ultrafast", crf: 28 });
  const qc = await runQc(out, { timeline });
  assert.equal(qc.hasVideo, true);
  assert.equal(qc.hasAudio, true);
  assert.ok(qc.loudness.integratedLufs !== undefined, "loudnorm integrated loudness parsed");
  assert.ok(Array.isArray(qc.blackSegments) && Array.isArray(qc.silenceSegments));
  assert.equal(typeof qc.pass, "boolean");
});

test("saliency tracker returns points for generated media", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { clipA } = await fixture();
  const points = await new SaliencyTracker().track(clipA, { sampleEveryMs: 500 });
  assert.ok(points.length >= 2);
  assert.ok(points.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1));
});

test("job manager: cancel, resume, persistence, interrupted reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-jobs-test-"));
  const jobs = new JobManager(dir);
  let attempts = 0;
  jobs.register("flaky", async (_spec, ctx) => {
    attempts++;
    if (attempts === 1) {
      await new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "cancelled" })));
      });
    }
    ctx.onProgress(100);
    return { attempts };
  });
  const started = await jobs.start({ kind: "flaky", payload: { n: 1 } });
  // Let it enter running, then cancel.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(jobs.get(started.id)?.status, "running");
  await jobs.cancel(started.id);
  const cancelled = await jobs.waitFor(started.id, 5000);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.attempts, 1);
  // Persisted state on disk matches.
  const onDisk = JSON.parse(await readFile(join(dir, `${started.id}.json`), "utf8")) as { status: string };
  assert.equal(onDisk.status, "cancelled");
  // Resume re-runs and succeeds on attempt 2.
  await jobs.resume(started.id);
  const done = await jobs.waitFor(started.id, 5000);
  assert.equal(done.status, "done");
  assert.equal(done.attempts, 2);
  assert.deepEqual(done.result, { attempts: 2 });
  await assert.rejects(() => jobs.resume(started.id), /only failed\/cancelled\/interrupted/);

  // A job left "running" on disk (daemon died) reloads as interrupted.
  await writeFile(join(dir, "job_deadbeef.json"), JSON.stringify({
    id: "job_deadbeef", kind: "flaky", status: "running", progress: 40, attempts: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    spec: { kind: "flaky" },
  }), "utf8");
  const reloaded = new JobManager(dir);
  reloaded.register("flaky", async () => ({ ok: true }));
  const loaded = await reloaded.load();
  assert.equal(loaded.find((j) => j.id === "job_deadbeef")?.status, "interrupted");
  await reloaded.resume("job_deadbeef");
  assert.equal((await reloaded.waitFor("job_deadbeef", 5000)).status, "done");
});

test("render job through JobManager", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades } = await fixture();
  const jobs = new JobManager(join(dir, "jobs"));
  const out = join(dir, "job-render.mp4");
  const job = await jobs.start({
    kind: "render",
    render: { timeline, assets, grades, outputPath: out, preset: "ultrafast", crf: 28 },
  });
  const done = await jobs.waitFor(job.id, 60_000);
  assert.equal(done.status, "done", done.error?.message);
  assert.equal(done.progress, 100);
  assert.ok((await stat(out)).size > 1000);
});

test("run(): throwing onStdoutLine rejects instead of crashing the host", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  await assert.rejects(
    () => run(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1",
      "-progress", "pipe:1", "-f", "null", "-"],
      { onStdoutLine: () => { throw new Error("progress boom"); } }),
    /progress boom/);
});

test("peak aggregator streams in chunks, matching peaksFromPcm", () => {
  const pcm = Buffer.alloc(2000);
  for (let i = 0; i < 1000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 30000), i * 2);
  const agg = createPeakAggregator(1000, 20);
  agg.push(pcm.subarray(0, 333)); // odd split: carry byte handled
  agg.push(pcm.subarray(333, 1001));
  agg.push(pcm.subarray(1001));
  assert.deepEqual(agg.peaks(), peaksFromPcm(pcm, 20));
});

test("jobs: load() is idempotent live; NaN concurrency and bad results are safe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-jobs-cubic-"));
  const jobs = new JobManager(dir, { maxConcurrent: Number.NaN });
  let release: (() => void) | undefined;
  const waitRelease = async () => {
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(release, "slow executor never started");
    const fn = release; release = undefined; fn();
  };
  jobs.register("slow", async () => {
    await new Promise<void>((r) => { release = r; });
    return { ok: true };
  });
  jobs.register("bad-result", async () => ({ fn: () => 1 }));
  const started = await jobs.start({ kind: "slow" });
  for (let i = 0; i < 200 && jobs.get(started.id)?.status !== "running"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(jobs.get(started.id)?.status, "running");
  // Polling load() must not interrupt the live job or orphan its controller.
  const polled = await jobs.load();
  assert.equal(polled.find((j) => j.id === started.id)?.status, "running");
  await waitRelease();
  assert.equal((await jobs.waitFor(started.id, 5000)).status, "done");
  assert.equal(jobs.get(started.id)?.status, "done"); // not stale after load
  // Non-cloneable executor result -> normal failed job, queue keeps pumping.
  const bad = await jobs.start({ kind: "bad-result" });
  const badDone = await jobs.waitFor(bad.id, 5000);
  assert.equal(badDone.status, "failed");
  assert.equal(badDone.error?.code, "invalid_job_result");
  const after = await jobs.start({ kind: "slow" });
  await waitRelease();
  assert.equal((await jobs.waitFor(after.id, 5000)).status, "done");
});

test("loudness gate: missing measurement errors; sample peak is not dBTP", () => {
  const missing = loudnessIssues({ peakDb: -0.5 }, { hasAudio: true });
  assert.ok(missing.some((i) => i.code === "loudness_unmeasured" && i.severity === "error"));
  assert.ok(missing.some((i) => i.code === "sample_peak_hot"));
  assert.ok(!missing.some((i) => i.code === "true_peak_hot"));
  const hot = loudnessIssues({ integratedLufs: -14, truePeakDbtp: -0.2, peakDb: -3 }, { hasAudio: true });
  assert.ok(hot.some((i) => i.code === "true_peak_hot"));
  assert.equal(loudnessIssues({}, { hasAudio: false }).length, 0);
});

test("focal crop centres the subject; animated focal interpolates", () => {
  // 1920-wide frame, 608-wide crop: focal 0.25 -> subject at 480, window 176..784.
  assert.equal(cropOffsetPx(1920, 608, 0.25), 176);
  assert.equal(cropOffsetPx(1920, 608, 0), 0);
  assert.equal(cropOffsetPx(1920, 608, 1), 1920 - 608);
  assert.equal(cropOffsetPx(1920, 608, 0.5), (1920 - 608) / 2);
  const filter = fitFilter(608, 1080, "crop", { x: "0.2500", y: "0.5000" }, "black");
  assert.match(filter, /in_w\*\(0\.2500\)-304/);
  const expr = focalExpression([
    { atMs: 0, value: 0.2, hold: false }, { atMs: 1000, value: 0.8, hold: false },
  ]);
  assert.match(expr, /if\(lt\(t\\,1\.000\)/);
  assert.match(expr, /0\.2000\+\(0\.6000\)\*\(t-0\.000\)\/1\.000/);
  assert.equal(opacityBrightness(0), -1);
  assert.equal(opacityBrightness(1), 0);
});

test("collectCaptions ignores non-picture video tracks", () => {
  const timeline: TimelineIR = { fps: 30, width: 320, height: 180, tracks: [
    { id: "v1", kind: "video", name: "V1", clips: [
      { id: "c1", startMs: 0, durationMs: 1000, caption: { text: "kept" } }] },
    { id: "v2", kind: "video", name: "V2", clips: [
      { id: "c2", startMs: 0, durationMs: 1000, caption: { text: "dropped" } }] },
    { id: "cap", kind: "caption", name: "C", clips: [
      { id: "k1", startMs: 1000, durationMs: 1000, caption: { text: "caption track" } }] },
  ] };
  assert.deepEqual(collectCaptions(timeline).map((c) => c.text), ["kept", "caption track"]);
});

test("render guards: overwrite input, overlaps, probe failure; webm/mkv codecs", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades, clipA } = await fixture();
  await assert.rejects(
    () => renderTimeline({ timeline, assets, grades, outputPath: clipA, preset: "ultrafast" }),
    /output_overwrites_input|resolves to input/);
  const overlapping: TimelineIR = structuredClone(timeline);
  overlapping.tracks[0].clips[1].startMs = 500;
  await assert.rejects(
    () => renderTimeline({ timeline: overlapping, assets, grades, outputPath: join(dir, "o.mp4") }),
    /overlap/);
  const corrupt = join(dir, "corrupt.mp4");
  await writeFile(corrupt, "not media at all");
  const corruptTimeline: TimelineIR = { fps: 15, width: 320, height: 180, tracks: [
    { id: "v1", kind: "video", name: "V1", clips: [
      { id: "c1", assetId: "bad", startMs: 0, durationMs: 1000 }] }] };
  await assert.rejects(
    () => renderTimeline({ timeline: corruptTimeline,
      assets: [{ id: "bad", kind: "video", name: "corrupt.mp4", uri: corrupt }],
      outputPath: join(dir, "bad-out.mp4") }),
    /ffmpeg|probe|exited/);
  for (const ext of ["mkv", "webm"] as const) {
    const out = join(dir, `render.${ext}`);
    const result = await renderTimeline(
      { timeline, assets, grades, outputPath: out, preset: "ultrafast", crf: 30 });
    assert.ok((await stat(out)).size > 1000, ext);
    assert.equal(result.width, 320);
    const info = await probe(out);
    assert.equal(info.hasVideo, true, ext);
    assert.equal(info.hasAudio, true, ext);
  }
});

test("variant ops applied to timeline render portrait with per-clip focals", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades } = await fixture();
  const plans = planVariants(timeline, ["9:16"], {
    trackPoints: [
      { atMs: 500, x: 0.2, y: 0.5, confidence: 1 },
      { atMs: 1500, x: 0.8, y: 0.5, confidence: 1 },
    ],
  });
  const applied = applyVariantToTimeline(timeline, plans[0]);
  const clips = applied.tracks[0].clips;
  const focalX = clips.map((c) => c.keyframes?.find((k) => k.property === "reframe.focalX")?.value);
  assert.deepEqual(focalX, [0.2, 0.8]); // per-clip, not first clip's for all
  assert.equal(timeline.tracks[0].clips[0].keyframes, undefined); // input untouched
  // No aspect/focal in the request: aspect keyframes + frame size drive it.
  const out = join(dir, "variant-applied.mp4");
  const result = await renderTimeline(
    { timeline: applied, assets, grades, outputPath: out, preset: "ultrafast", crf: 28 });
  assert.ok(result.height > result.width, `${result.width}x${result.height}`);
  const info = await probe(out);
  assert.equal(info.width, result.width);
  assert.equal(info.height, result.height);
});

test("caption tail extends render duration; saliency pre-aborted spawns nothing", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, timeline, assets, grades, clipA } = await fixture();
  const withTail: TimelineIR = structuredClone(timeline);
  withTail.tracks[2].clips.push(
    { id: "cap3", startMs: 2000, durationMs: 1500, caption: { text: "tail caption" } });
  const out = join(dir, "tail.mp4");
  await renderTimeline({ timeline: withTail, assets, grades, outputPath: out, preset: "ultrafast", crf: 28 });
  const info = await probe(out);
  assert.ok(info.durationMs > 3000, `duration ${info.durationMs} should cover caption tail`);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => new SaliencyTracker().track(clipA, { signal: controller.signal }), /cancelled/);
  await assert.rejects(
    () => waveformPeaks(clipA, { signal: controller.signal }), /cancelled/);
});

test("proxy/thumbnail refuse symlink-aliased output (overwrite-input guard)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, clipA } = await fixture();
  const linkOut = join(dir, "alias.mp4");
  await symlink(clipA, linkOut);
  await assert.rejects(() => makeProxy(clipA, linkOut), /output_overwrites_input|cancelled/);
  await assert.rejects(() => thumbnail(clipA, linkOut), /output_overwrites_input/);
  // Source untouched.
  const info = await probe(clipA);
  assert.ok(info.durationMs > 0);
});
