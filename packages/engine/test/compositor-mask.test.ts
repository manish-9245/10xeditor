import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Asset, ColourIR, TimelineIR } from "../../core-ir/src/types.ts";
import {
  FFMPEG, analyzeKeySamples, blendNeutralColor, compositeBox, compositeFromClip,
  hasFfmpeg, keyFilterChain, keyQcWarnings, maskAlphaAt, maskFilterChain,
  maskQcWarnings, overlayLine, planTransition, renderTimeline,
  slideXExpression, wipeFilterChain, zoomFilterChain,
} from "../src/index.ts";

const ffmpegOk = await hasFfmpeg();
const W = 160, H = 90;

function ffmpeg(args: string[]): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(FFMPEG, args, { shell: false });
    const chunks: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { err += c; });
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolvePromise(Buffer.concat(chunks))
      : reject(new Error(`ffmpeg ${code}: ${err.slice(-400)}`)));
  });
}

async function makeClip(path: string, lavfi: string, seconds = 2): Promise<void> {
  const src = lavfi.includes(":s=") ? lavfi : `${lavfi}:s=${W}x${H}:r=10:d=${seconds}`;
  await ffmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", src,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", path]);
}

/** Average RGB of a 4x4 patch at (x,y) at time tSec. */
async function pixel(path: string, tSec: number, x: number, y: number): Promise<[number, number, number]> {
  const raw = await ffmpeg(["-v", "error", "-ss", String(tSec), "-i", path, "-frames:v", "1",
    "-vf", `crop=4:4:${x}:${y},scale=1:1`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  assert.equal(raw.length, 3, `pixel sample at ${tSec}s ${x},${y}`);
  return [raw[0], raw[1], raw[2]];
}
const near = (px: [number, number, number], rgb: [number, number, number], tol = 40) =>
  px.every((v, i) => Math.abs(v - rgb[i]) <= tol);

interface Fixture { dir: string; assets: Asset[] }
async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-comp-test-"));
  const defs: [string, string][] = [
    ["red", "color=c=red"], ["blue", "color=c=blue"], ["magenta", "color=c=magenta"],
    ["white", "color=c=white"], ["grey64", "color=c=0x404040"], ["grey128", "color=c=0x808080"],
    ["screen", "color=c=0x00ff00:s=160x90:r=10:d=2,drawbox=x=60:y=25:w=40:h=40:color=blue:t=fill"],
  ];
  const assets: Asset[] = [];
  for (const [id, lavfi] of defs) {
    const path = join(dir, `${id}.mp4`);
    await makeClip(path, lavfi);
    assets.push({ id, kind: "video", name: `${id}.mp4`, uri: path });
  }
  return { dir, assets };
}
const tl = (tracks: TimelineIR["tracks"]): TimelineIR => ({ fps: 10, width: W, height: H, tracks });
const clip = (id: string, assetId: string, startMs: number, durationMs: number, extra = {}) =>
  ({ id, assetId, startMs, durationMs, ...extra });

test("unit: composite spec from keyframes + override, PiP box, blend neutrals", () => {
  const spec = compositeFromClip({
    id: "c", startMs: 0, durationMs: 1000, opacity: 0.7,
    keyframes: [
      { atMs: 0, property: "composite.scale", value: 0.25 },
      { atMs: 0, property: "composite.blend", value: "Screen" },
      { atMs: 0, property: "transition.kind", value: "dissolve" },
      { atMs: 0, property: "transition.durationMs", value: 800 },
      { atMs: 0, property: "mask.kind", value: "ellipse" },
      { atMs: 0, property: "key.mode", value: "chroma" },
      { atMs: 0, property: "key.color", value: "#0f0" },
    ],
  });
  assert.equal(spec.transform.scale, 0.25);
  assert.equal(spec.blendMode, "screen");
  assert.deepEqual(spec.transition, { kind: "crossfade", durationMs: 800 });
  assert.equal(spec.mask?.kind, "ellipse");
  assert.equal(spec.key?.color, "0x00ff00");
  assert.equal(spec.opacity, 0.7);
  const overridden = compositeFromClip({ id: "c", startMs: 0, durationMs: 1 },
    { blendMode: "bogus", transform: { scale: 0.5 } });
  assert.equal(overridden.blendMode, "normal"); // unknown modes fall back safely
  assert.deepEqual(compositeBox({ scale: 0.25 }, W, H, 16 / 9),
    { x: W - 40 - 6, y: H - 22 - 6, width: 40, height: 22, fullFrame: false });
  assert.equal(compositeBox({}, W, H).fullFrame, true);
  assert.equal(blendNeutralColor("multiply"), "white");
  assert.equal(blendNeutralColor("screen"), "black");
  assert.equal(blendNeutralColor("overlay"), "0x808080");
});

test("unit: transition plans are centred, clamped, dip consumes no handles", () => {
  const fade = planTransition({ kind: "crossfade", durationMs: 1000 }, 1000, 1000, 1000);
  assert.deepEqual([fade.windowStartMs, fade.windowEndMs, fade.preRollMs, fade.extendMs, fade.fadeInMs],
    [500, 1500, 500, 500, 1000]);
  const dip = planTransition({ kind: "dip-to-black", durationMs: 1000 }, 1000, 1000, 1000);
  assert.deepEqual([dip.preRollMs, dip.extendMs, dip.fadeInMs, dip.fadeOutMs], [0, 0, 500, 500]);
  const clamped = planTransition({ kind: "wipe", durationMs: 5000 }, 300, 300, 2000);
  assert.ok(clamped.windowStartMs >= 0 && clamped.durationMs <= 600);
  const box = compositeBox({}, W, H);
  assert.match(overlayLine("a", "b", "o", { x: 4, y: 5 }, { startMs: 0, endMs: 1000 }),
    /overlay=x=4:y=5:enable='between\(t,0\.000,1\.000\)'/);
  assert.match(slideXExpression(box, W, fade), /clip\(\(t-0\.500\)\/1\.000\\,0\\,1\)|clip\(\(t-0\.500\)\/1\.000,0,1\)/);
  assert.match(wipeFilterChain(fade).join(","), /geq=.*lt\(X\\,W\*clip/);
  assert.match(zoomFilterChain(box, fade).join(","), /scale=w=.*eval=frame/);
});

test("unit: mask alpha math (rect/ellipse/polygon, feather, invert)", () => {
  const rect = { kind: "rect" as const, x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  assert.equal(maskAlphaAt(rect, 0.5, 0.5, W, H), 1);
  assert.equal(maskAlphaAt(rect, 0.05, 0.05, W, H), 0);
  assert.equal(maskAlphaAt({ ...rect, invert: true }, 0.05, 0.05, W, H), 1);
  const feathered = maskAlphaAt({ ...rect, featherPx: 20 }, 0.25, 0.5, W, H);
  assert.ok(feathered > 0.3 && feathered < 0.7, `edge feather ${feathered}`);
  const ellipse = { kind: "ellipse" as const, x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  assert.equal(maskAlphaAt(ellipse, 0.5, 0.5, W, H), 1);
  assert.equal(maskAlphaAt(ellipse, 0.27, 0.27, W, H), 0); // corner of bbox is outside ellipse
  const tri = { kind: "polygon" as const, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] };
  assert.equal(maskAlphaAt(tri, 0.1, 0.1, W, H), 1);
  assert.equal(maskAlphaAt(tri, 0.9, 0.9, W, H), 0);
  assert.match(maskFilterChain(tri, W, H).join(","), /geq=.*mod\(/);
  assert.ok(maskQcWarnings({ kind: "polygon", points: [{ x: 0, y: 0 }] }, W, H)
    .some((w) => w.code === "mask_polygon_points"));
});

test("unit: key filter chains + QC warnings + sample analysis", () => {
  assert.match(keyFilterChain({ mode: "chroma", color: "#00ff00", similarity: 0.1, blend: 0.05, spill: 0.6 }).join(","),
    /chromakey=color=0x00ff00:similarity=0\.1:blend=0\.05.*geq=/); // + despill
  assert.match(keyFilterChain({ mode: "color", spill: 0 }).join(","), /colorkey=/);
  assert.match(keyFilterChain({ mode: "luma", threshold: 0.1, tolerance: 0.2, softness: 0.05 }).join(","),
    /lumakey=threshold=0\.1:tolerance=0\.2:softness=0\.05/);
  const codes = (k: Parameters<typeof keyQcWarnings>[0]) => keyQcWarnings(k).map((w) => w.code);
  assert.ok(codes({ mode: "chroma", similarity: 0.01, blend: 0, spill: 0 }).includes("key_fringe"));
  assert.ok(codes({ mode: "chroma", similarity: 0.01, blend: 0, spill: 0 }).includes("key_spill"));
  assert.ok(codes({ mode: "chroma", similarity: 0.8, blend: 0.6 }).includes("key_erosion"));
  assert.equal(codes({ mode: "chroma", similarity: 0.12, blend: 0.05, spill: 0.6 }).length, 0);
  // 4 pixels: transparent, partial, opaque clean, opaque green-spilled.
  const rgba = new Uint8Array([0, 255, 0, 0, 0, 255, 0, 128, 200, 100, 100, 255, 50, 220, 50, 255]);
  const stats = analyzeKeySamples(rgba, { mode: "chroma" });
  assert.equal(stats.transparent, 0.25);
  assert.equal(stats.partial, 0.25);
  assert.ok(stats.spillScore > 0.12);
  assert.ok(stats.warnings.some((w) => w.code === "key_spill_pixels"));
});

test("integration: PiP overlay position/scale + layer opacity", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, assets } = await fixture();
  const out = join(dir, "pip.mp4");
  const result = await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("base", "red", 0, 1000)] },
      { id: "v2", kind: "video", name: "V2", clips: [clip("pip", "blue", 0, 1000, {
        keyframes: [
          { atMs: 0, property: "composite.scale", value: 0.25 },
          { atMs: 0, property: "composite.x", value: 0.05 },
          { atMs: 0, property: "composite.y", value: 0.05 },
        ],
      })] },
    ]),
    assets, outputPath: out, preset: "ultrafast", crf: 20,
  });
  assert.equal(result.compositedTracks, 2);
  assert.ok(near(await pixel(out, 0.5, 20, 12), [0, 0, 255]), "PiP pixel is blue");
  assert.ok(near(await pixel(out, 0.5, 140, 70), [255, 0, 0]), "outside PiP is red");

  const out2 = join(dir, "opacity.mp4");
  await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("base", "red", 0, 1000)] },
      { id: "v2", kind: "video", name: "V2", clips: [clip("top", "white", 0, 1000, { opacity: 0.5 })] },
    ]),
    assets, outputPath: out2, preset: "ultrafast", crf: 20,
  });
  const px = await pixel(out2, 0.5, 80, 45);
  assert.ok(near(px, [255, 128, 128], 30), `50% white over red -> ${px}`);
});

test("integration: transitions crossfade/dip/slide/wipe/zoom midpoints", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, assets } = await fixture();
  const render = async (kind: string) => {
    const out = join(dir, `tr-${kind}.mp4`);
    const result = await renderTimeline({
      timeline: tl([{ id: "v1", kind: "video", name: "V1", clips: [
        clip("a", "red", 0, 1000),
        clip("b", "blue", 1000, 1000, { keyframes: [
          { atMs: 0, property: "transition.kind", value: kind },
          { atMs: 0, property: "transition.durationMs", value: 1000 },
        ] }),
      ] }]),
      assets, outputPath: out, preset: "ultrafast", crf: 20,
    });
    assert.equal(result.transitions, 1, kind);
    assert.ok(Math.abs(result.durationMs - 2000) < 300, `${kind} duration ${result.durationMs}`);
    return out;
  };
  const fade = await render("crossfade");
  assert.ok(near(await pixel(fade, 0.2, 80, 45), [255, 0, 0]), "fade start red");
  const mid = await pixel(fade, 1.0, 80, 45);
  assert.ok(near(mid, [128, 0, 128], 45), `fade midpoint purple -> ${mid}`);
  assert.ok(near(await pixel(fade, 1.8, 80, 45), [0, 0, 255]), "fade end blue");

  const dip = await render("dip-to-black");
  const dipMid = await pixel(dip, 1.0, 80, 45);
  assert.ok(Math.max(...dipMid) < 60, `dip midpoint near black -> ${dipMid}`);
  assert.ok(near(await pixel(dip, 1.8, 80, 45), [0, 0, 255]), "dip end blue");

  const slide = await render("slide");
  assert.ok(near(await pixel(slide, 1.0, 140, 45), [0, 0, 255]), "slide: right covered at midpoint");
  assert.ok(near(await pixel(slide, 1.0, 20, 45), [255, 0, 0]), "slide: left still red at midpoint");

  const wipe = await render("wipe");
  assert.ok(near(await pixel(wipe, 1.0, 20, 45), [0, 0, 255]), "wipe: left revealed at midpoint");
  assert.ok(near(await pixel(wipe, 1.0, 140, 45), [255, 0, 0]), "wipe: right still red at midpoint");

  const zoom = await render("zoom");
  assert.ok(near(await pixel(zoom, 1.0, 80, 45), [0, 0, 255]), "zoom: centre blue at midpoint");
  assert.ok(near(await pixel(zoom, 1.0, 4, 4), [255, 0, 0]), "zoom: corner still red at midpoint");
  assert.ok(near(await pixel(zoom, 1.9, 4, 4), [0, 0, 255]), "zoom: full frame at end");
});

test("integration: chroma key composite + shape masks (ellipse, polygon)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, assets } = await fixture();
  const keyOut = join(dir, "key.mp4");
  const keyResult = await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("bg", "magenta", 0, 1000)] },
      { id: "v2", kind: "video", name: "V2", clips: [clip("fg", "screen", 0, 1000)] },
    ]),
    assets, outputPath: keyOut, preset: "ultrafast", crf: 20,
    composite: { fg: { key: { mode: "chroma", color: "#00ff00", similarity: 0.1, blend: 0.05, spill: 0.6 } } },
  });
  assert.equal(keyResult.keys, 1);
  assert.ok(near(await pixel(keyOut, 0.5, 10, 10), [255, 0, 255]), "keyed screen shows magenta bg");
  assert.ok(near(await pixel(keyOut, 0.5, 80, 45), [0, 0, 255]), "subject box stays blue");

  const maskOut = join(dir, "mask.mp4");
  const maskResult = await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("bg", "red", 0, 2000)] },
      { id: "v2", kind: "video", name: "V2", clips: [
        clip("ell", "blue", 0, 1000), clip("poly", "blue", 1000, 1000),
      ] },
    ]),
    assets, outputPath: maskOut, preset: "ultrafast", crf: 20,
    composite: {
      ell: { mask: { kind: "ellipse", x: 0.25, y: 0.25, w: 0.5, h: 0.5, featherPx: 4 } },
      poly: { mask: { kind: "polygon", points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] } },
    },
  });
  assert.equal(maskResult.masks, 2);
  assert.ok(near(await pixel(maskOut, 0.5, 80, 45), [0, 0, 255]), "ellipse centre blue");
  assert.ok(near(await pixel(maskOut, 0.5, 6, 6), [255, 0, 0]), "outside ellipse red");
  assert.ok(near(await pixel(maskOut, 1.5, 10, 10), [0, 0, 255]), "inside triangle blue");
  assert.ok(near(await pixel(maskOut, 1.5, 140, 70), [255, 0, 0]), "outside triangle red");
});

test("integration: blend mode (screen) + adjustment-layer grade track", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const { dir, assets } = await fixture();
  const blendOut = join(dir, "blend.mp4");
  await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("base", "grey64", 0, 2000)] },
      { id: "v2", kind: "video", name: "V2", clips: [clip("top", "grey128", 1000, 1000)] },
    ]),
    assets, outputPath: blendOut, preset: "ultrafast", crf: 20,
    composite: { top: { blendMode: "screen" } },
  });
  assert.ok(near(await pixel(blendOut, 0.5, 80, 45), [64, 64, 64], 25), "before blend clip: base grey");
  const screened = await pixel(blendOut, 1.5, 80, 45);
  assert.ok(near(screened, [160, 160, 160], 30), `screen(64,128)=160 -> ${screened}`);

  const grades: ColourIR[] = [{
    id: "mono", name: "Mono",
    cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 0 },
  }];
  const adjOut = join(dir, "adjustment.mp4");
  const adjResult = await renderTimeline({
    timeline: tl([
      { id: "v1", kind: "video", name: "V1", clips: [clip("base", "red", 0, 2000)] },
      { id: "fx", kind: "effect", name: "Adjustment", clips: [
        { id: "adj", startMs: 1000, durationMs: 1000, gradeId: "mono" },
      ] },
    ]),
    assets, grades, outputPath: adjOut, preset: "ultrafast", crf: 20,
  });
  assert.equal(adjResult.adjustmentLayers, 1);
  assert.ok(near(await pixel(adjOut, 0.5, 80, 45), [255, 0, 0]), "before adjustment: red");
  const mono = await pixel(adjOut, 1.5, 80, 45);
  assert.ok(Math.abs(mono[0] - mono[1]) < 25 && Math.abs(mono[1] - mono[2]) < 25 && mono[0] > 40,
    `adjustment desaturates to grey -> ${mono}`);
});
