import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { titlesToAss, titleDrawtextFilters } from "../../captions/src/titles.ts";
import {
  EFFECTS, effectChainFilters, effectParamProperty, effectsGraphFragment,
  getEffect, parseEffectParamProperty, resolvedEffectParams,
  validateEffectInstance,
} from "../src/effects.ts";
import { clipFxGraphFragment, clipHasFx } from "../src/fx.ts";
import { FFMPEG, hasFfmpeg, probe } from "../src/ffmpeg.ts";
import {
  applyEasing, keyframeExpression, keyframeValueAt, moveKeyframe,
  normalizeKeyframes, opacityKeyframeFilters, removeKeyframe,
  sampleKeyframes, scalePositionKeyframeFilter, upsertKeyframe,
  type NumericKeyframe,
} from "../src/keyframes.ts";
import {
  atempoChain, outputDurationMs, outputToSourceMs, planSpeedSegments,
  sourceToOutputMs, speedAt, speedGraphFragment, validateSpeedRamp,
  type SpeedRamp,
} from "../src/speed.ts";

const ffmpegOk = await hasFfmpeg();
const ctx = { width: 640, height: 360 };

/* ------------------------------------------------------------- effects */

test("registry covers the v1 pack with validated params", () => {
  assert.deepEqual(EFFECTS.map((e) => e.id), [
    "blur", "sharpen", "vignette", "grain", "glow", "chromatic-aberration",
    "old-film", "fisheye", "pixelate", "hue-shift",
  ]);
  for (const def of EFFECTS) {
    assert.deepEqual(validateEffectInstance({ effectId: def.id }), [], def.id);
    const resolved = resolvedEffectParams({ effectId: def.id });
    for (const p of def.params) assert.equal(resolved[p.key], p.defaultValue);
  }
  assert.throws(() => getEffect("nope"), /unknown effect/);
  assert.ok(validateEffectInstance({ effectId: "blur", params: { sigma: 999 } })
    .some((i) => i.includes("outside")));
  assert.ok(validateEffectInstance({ effectId: "blur", params: { bogus: 1 } })
    .some((i) => i.includes("unknown param")));
  assert.ok(validateEffectInstance({ effectId: "pixelate", params: { block: 2.5 } })
    .some((i) => i.includes("integer")));
  assert.ok(validateEffectInstance({ effectId: "blur", startMs: 500, endMs: 100 })
    .some((i) => i.includes("endMs")));
});

test("effect builders emit expected ffmpeg filters", () => {
  assert.deepEqual(effectChainFilters({ effectId: "blur", params: { sigma: 12 } }, ctx),
    ["gblur=sigma=12"]);
  assert.match(effectChainFilters({ effectId: "sharpen" }, ctx)[0], /^unsharp=lx=5:ly=5:la=1/);
  assert.match(effectChainFilters({ effectId: "vignette" }, ctx)[0], /^vignette=angle=0\.55/);
  assert.match(effectChainFilters({ effectId: "grain" }, ctx)[0], /^noise=alls=18:allf=t\+u/);
  assert.match(effectChainFilters({ effectId: "chromatic-aberration" }, ctx)[0],
    /^rgbashift=rh=6:bh=-6/);
  const oldFilm = effectChainFilters({ effectId: "old-film" }, ctx);
  assert.equal(oldFilm.length, 4);
  assert.match(oldFilm[0], /^colorchannelmixer=rr=/);
  assert.match(oldFilm[1], /eq=brightness='0\.05\*sin/);
  assert.match(effectChainFilters({ effectId: "fisheye" }, ctx)[0], /^lenscorrection=cx=0\.5:cy=0\.5:k1=-0\.45/);
  assert.deepEqual(effectChainFilters({ effectId: "pixelate", params: { block: 24 } }, ctx),
    ["pixelize=w=24:h=24"]);
  assert.deepEqual(effectChainFilters({ effectId: "hue-shift", params: { degrees: 90 } }, ctx),
    ["hue=h=90:s=1"]);
  assert.throws(() => effectChainFilters({ effectId: "glow" }, ctx), /needs effectsGraphFragment/);
});

test("effect enable windows and keyframed params become expressions", () => {
  const [windowed] = effectChainFilters(
    { effectId: "blur", startMs: 500, endMs: 1500 }, ctx);
  assert.match(windowed, /:enable='between\(t,0\.500,1\.500\)'$/);
  const keyframes: NumericKeyframe[] = [
    { atMs: 0, property: "effect.blur.sigma", value: 0, easing: "linear" },
    { atMs: 1000, property: "effect.blur.sigma", value: 20 },
  ];
  const [animated] = effectChainFilters({ effectId: "blur" }, ctx, keyframes);
  assert.match(animated, /^gblur=sigma='if\(lt\(t\\,1\)/);
  assert.equal(effectParamProperty("blur", "sigma"), "effect.blur.sigma");
  assert.equal(parseEffectParamProperty("effect.blur.sigma")?.def.max, 100);
  assert.equal(parseEffectParamProperty("effect.blur.nope"), undefined);
  assert.equal(parseEffectParamProperty("opacity"), undefined);
});

test("effects graph fragment: glow split/blend, order, passthrough", () => {
  const frag = effectsGraphFragment(
    [{ effectId: "glow" }, { effectId: "vignette" }, { effectId: "blur", enabled: false }],
    { inLabel: "v0", outLabel: "vout", labelPrefix: "fx_", ...ctx },
  );
  assert.equal(frag.outLabel, "vout");
  assert.match(frag.graph[0], /^\[v0\]split\[fx_0base\]\[fx_0blur\]$/);
  assert.match(frag.graph[2], /blend=all_mode=screen:all_opacity=0\.55\[fx_0\]$/);
  assert.match(frag.graph[3], /^\[fx_0\]vignette=.*\[vout\]$/);
  const empty = effectsGraphFragment([], { inLabel: "v0", outLabel: "vout", labelPrefix: "fx_", ...ctx });
  assert.deepEqual(empty.graph, ["[v0]null[vout]"]);
});

/* ------------------------------------------------------------ keyframes */

test("easing + interpolation: linear, hold, ease curves, ends held", () => {
  assert.equal(applyEasing("linear", 0.5), 0.5);
  assert.equal(applyEasing("hold", 0.9), 0);
  assert.ok(applyEasing("ease-out", 0.5) > 0.5);
  assert.ok(applyEasing("ease-in", 0.5) < 0.5);
  assert.equal(applyEasing("ease-in-out", 0.5), 0.5);

  const kfs: NumericKeyframe[] = [
    { atMs: 1000, property: "opacity", value: 1 },
    { atMs: 0, property: "opacity", value: 0, easing: "linear" },
    { atMs: 0, property: "opacity", value: 0.2 }, // last wins at t=0
    { atMs: 500, property: "scale", value: 2 },
  ];
  assert.deepEqual(normalizeKeyframes(kfs, "opacity").map((k) => k.value), [0.2, 1]);
  assert.equal(keyframeValueAt(kfs, "opacity", 0, 9), 0.2);
  assert.ok(Math.abs(keyframeValueAt(kfs, "opacity", 500, 9) - 0.6) < 1e-9);
  assert.equal(keyframeValueAt(kfs, "opacity", 5000, 9), 1);
  assert.equal(keyframeValueAt(kfs, "rotation", 0, 9), 9);
  const hold: NumericKeyframe[] = [
    { atMs: 0, property: "opacity", value: 0.3, easing: "hold" },
    { atMs: 1000, property: "opacity", value: 1 },
  ];
  assert.equal(keyframeValueAt(hold, "opacity", 999, 0), 0.3);
  assert.equal(sampleKeyframes(kfs, "opacity", 1000, 0, 3).length, 3);
});

test("keyframe edit ops: upsert, remove, move with clamping", () => {
  let kfs: NumericKeyframe[] = [{ atMs: 0, property: "opacity", value: 0 }];
  kfs = upsertKeyframe(kfs, { atMs: 1000, property: "opacity", value: 1 });
  kfs = upsertKeyframe(kfs, { atMs: 1000, property: "opacity", value: 0.8 });
  assert.deepEqual(kfs.map((k) => k.value), [0, 0.8]);
  kfs = moveKeyframe(kfs, "opacity", 1000, { atMs: 99999, value: 5 },
    { durationMs: 2000, min: 0, max: 1 });
  assert.deepEqual(kfs[1], { atMs: 2000, property: "opacity", value: 1 });
  assert.equal(removeKeyframe(kfs, "opacity", 0).length, 1);
  assert.throws(() => moveKeyframe(kfs, "opacity", 123, { atMs: 0, value: 0 }), /no opacity keyframe/);
});

test("keyframe ffmpeg expression matches JS interpolation shape", () => {
  assert.equal(keyframeExpression([], "opacity", 0.75), "0.75");
  const expr = keyframeExpression([
    { atMs: 500, property: "opacity", value: 0, easing: "ease-out" },
    { atMs: 1500, property: "opacity", value: 1 },
  ], "opacity", 1);
  assert.match(expr, /^if\(lt\(t\\,0\.5\)\\,0\\,if\(lt\(t\\,1\.5\)\\,0\+\(1\)\*\(1-pow\(1-\(\(t-0\.5\)\/1\)\\,3\)\)\\,1\)\)$/);
  const hold = keyframeExpression([
    { atMs: 0, property: "scale", value: 1, easing: "hold" },
    { atMs: 1000, property: "scale", value: 2 },
  ], "scale", 1);
  assert.equal(hold, "if(lt(t\\,1)\\,1\\,2)");
  assert.deepEqual(opacityKeyframeFilters([], 1), []);
  assert.match(opacityKeyframeFilters([], 0.5)[0], /eq=brightness='-\(1-\(0\.5\)\)':eval=frame/);
  assert.deepEqual(scalePositionKeyframeFilter([], 640, 360), []);
  const scale = scalePositionKeyframeFilter(
    [{ atMs: 0, property: "scale", value: 1 }, { atMs: 1000, property: "scale", value: 2 }],
    640, 360);
  assert.match(scale[0], /scale=w='trunc\(640\*max\(1\\,/);
  assert.match(scale[1], /^crop=640:360:x='/);
});

/* ---------------------------------------------------------------- speed */

test("speed curve maths: analytic duration, inverse mapping, freeze", () => {
  const ramp: SpeedRamp = { points: [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 2 }] };
  // integral dt/(1+t/1000) over 0..1000 = 1000*ln2
  assert.ok(Math.abs(outputDurationMs(ramp, 1000) - 1000 * Math.LN2) < 0.01);
  assert.equal(speedAt(ramp, 500), 1.5);
  assert.ok(Math.abs(outputToSourceMs(ramp, 1000, sourceToOutputMs(ramp, 1000, 700)) - 700) < 1);
  const constant: SpeedRamp = { points: [{ atMs: 0, speed: 2 }] };
  assert.equal(outputDurationMs(constant, 2000), 1000);
  const frozen: SpeedRamp = {
    points: [{ atMs: 0, speed: 1 }], freezes: [{ atMs: 500, durationMs: 800 }],
  };
  assert.equal(outputDurationMs(frozen, 2000), 2800);
  assert.equal(sourceToOutputMs(frozen, 2000, 500), 500);
  assert.equal(sourceToOutputMs(frozen, 2000, 501), 1301);
  const hold: SpeedRamp = {
    points: [{ atMs: 0, speed: 0.5, easing: "hold" }, { atMs: 1000, speed: 2 }],
  };
  assert.equal(outputDurationMs(hold, 2000), 2000 + 500);
  assert.ok(validateSpeedRamp({ points: [{ atMs: 0, speed: 0 }] }).length > 0);
  assert.ok(validateSpeedRamp({ points: [] }).length > 0);
});

test("speed segments preserve exact output duration within budget", () => {
  const ramp: SpeedRamp = {
    points: [{ atMs: 0, speed: 0.5 }, { atMs: 1500, speed: 3 }, { atMs: 3000, speed: 1 }],
    freezes: [{ atMs: 1500, durationMs: 400 }],
  };
  const segments = planSpeedSegments(ramp, 3000, 12);
  assert.ok(segments.length <= 13, `segments=${segments.length}`);
  const total = segments.reduce((s, x) => s + x.outputDurationMs, 0);
  assert.ok(Math.abs(total - outputDurationMs(ramp, 3000)) < 0.01);
  assert.equal(segments.filter((s) => s.kind === "freeze").length, 1);
  for (const s of segments.filter((x) => x.kind === "play")) {
    assert.ok(Math.abs((s.sourceEndMs - s.sourceStartMs) / s.speed - s.outputDurationMs) < 0.01);
  }
});

test("atempo chain stages stay within 0.5..2 and multiply to factor", () => {
  for (const speed of [0.1, 0.5, 1, 1.7, 4, 12]) {
    const stages = atempoChain(speed).map((s) => Number(s.split("=")[1]));
    assert.ok(stages.every((s) => s >= 0.5 && s <= 2), `${speed}: ${stages}`);
    assert.ok(Math.abs(stages.reduce((a, b) => a * b, 1) - speed) < 0.001);
  }
});

test("speed graph fragment: setpts/atempo/concat, freeze, reverse, identity", () => {
  const frag = speedGraphFragment(
    { points: [{ atMs: 0, speed: 2 }], freezes: [{ atMs: 1000, durationMs: 500 }] },
    { videoIn: "v0", audioIn: "a0", labelPrefix: "sp_", sourceDurationMs: 2000, fps: 30 },
  );
  assert.equal(frag.outputDurationMs, 1500);
  assert.match(frag.graph.join(";"), /setpts=\(PTS-STARTPTS\)\/2\.000000/);
  assert.match(frag.graph.join(";"), /tpad=stop_mode=clone/);
  assert.match(frag.graph.join(";"), /atempo=2\.000000/);
  assert.match(frag.graph.join(";"), /volume=0,apad/);
  assert.match(frag.graph[frag.graph.length - 1], /concat=n=3:v=0:a=1\[sp_aout\]$/);

  const reversed = speedGraphFragment(
    { points: [{ atMs: 0, speed: 1 }], reverse: true },
    { videoIn: "v0", audioIn: "a0", labelPrefix: "sp_", sourceDurationMs: 1000 },
  );
  assert.match(reversed.graph.join(";"), /\[v0\]reverse/);
  assert.match(reversed.graph.join(";"), /areverse/);

  const identity = speedGraphFragment(
    { points: [{ atMs: 0, speed: 1 }] },
    { videoIn: "v0", audioIn: "a0", labelPrefix: "sp_", sourceDurationMs: 1000 },
  );
  assert.deepEqual(identity.graph, ["[v0]null[sp_vout]", "[a0]anull[sp_aout]"]);
});

/* ----------------------------------------------------------- integration */

test("clipFx hook composes speed+effects+keyframes, passthrough when empty", () => {
  const frag = clipFxGraphFragment({
    videoIn: "v0", audioIn: "a0", labelPrefix: "fx0_",
    width: 640, height: 360, fps: 30, sourceDurationMs: 2000,
    speedRamp: { points: [{ atMs: 0, speed: 2 }] },
    effects: [{ effectId: "vignette" }],
    keyframes: [{ atMs: 0, property: "opacity", value: 0 }, { atMs: 500, property: "opacity", value: 1 }],
  });
  assert.equal(frag.outputDurationMs, 1000);
  assert.equal(frag.videoOut, "fx0_opacity");
  assert.equal(frag.audioOut, "fx0_sp_aout");
  assert.ok(frag.graph.some((g) => g.includes("vignette")));
  const empty = clipFxGraphFragment({
    videoIn: "v0", labelPrefix: "fx0_", width: 640, height: 360, sourceDurationMs: 1000,
  });
  assert.deepEqual(empty.graph, ["[v0]null[fx0_vout]"]);
  assert.equal(clipHasFx({}), false);
  assert.equal(clipHasFx({ effects: [{ effectId: "blur" }] }), true);
});

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(FFMPEG, ["-y", "-v", "error", ...args], { shell: false });
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { err += c; });
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolvePromise() : reject(new Error(`ffmpeg ${code}: ${err.slice(-2000)}`)));
  });
}

test("integration: title ASS + effect stack + speed ramp render", { skip: !ffmpegOk }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-fx-"));
  const assPath = join(dir, "titles.ass");
  await writeFile(assPath, titlesToAss([
    { id: "lt", templateId: "lower-third", text: "Manish Kumar", subtext: "Filmmaker", startMs: 100, durationMs: 1200 },
    { id: "bt", templateId: "big-title", text: "Speed Ramp", startMs: 0, durationMs: 900, animation: { in: "typewriter", out: "fade" } },
  ], 320, 180), "utf8");
  // 2s source at constant 2x with a 300ms freeze at 1s -> 1300ms out.
  const fx = clipFxGraphFragment({
    videoIn: "vsrc", audioIn: "asrc", labelPrefix: "fx0_",
    width: 320, height: 180, fps: 15, sourceDurationMs: 2000,
    speedRamp: { points: [{ atMs: 0, speed: 2 }], freezes: [{ atMs: 1000, durationMs: 300 }] },
    effects: [
      { effectId: "glow", params: { sigma: 10, opacity: 0.4 } },
      { effectId: "grain", params: { strength: 12 } },
      { effectId: "vignette" },
      { effectId: "chromatic-aberration", params: { redX: 3, blueX: -3 } },
      { effectId: "hue-shift", params: { degrees: 30 } },
    ],
    keyframes: [
      { atMs: 0, property: "opacity", value: 0, easing: "ease-out" },
      { atMs: 400, property: "opacity", value: 1 },
      { atMs: 0, property: "effect.hue-shift.degrees", value: 0 },
      { atMs: 1300, property: "effect.hue-shift.degrees", value: 90 },
    ],
  });
  assert.equal(fx.outputDurationMs, 1300);
  const graph = [
    "[0:v]trim=start=0:end=2,setpts=PTS-STARTPTS,format=yuv420p[vsrc]",
    "[1:a]atrim=start=0:end=2,asetpts=PTS-STARTPTS[asrc]",
    ...fx.graph,
    `[${fx.videoOut}]subtitles=filename='${assPath}'[vtitle]`,
  ].join(";");
  const out = join(dir, "out.mp4");
  await runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=15:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=2",
    "-filter_complex", graph,
    "-map", "[vtitle]", "-map", `[${fx.audioOut}]`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", out,
  ]);
  const info = await probe(out);
  assert.ok(Math.abs(info.durationMs - 1300) < 250, `duration ${info.durationMs}ms`);
  assert.equal(info.width, 320);
  assert.ok((await stat(out)).size > 5000);
});

test("integration: drawtext titles + remaining effects render", { skip: !ffmpegOk }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-fx2-"));
  const drawtext = titleDrawtextFilters([
    { id: "q", templateId: "quote", text: "It's 100%: [real],; yes \\o/", subtext: "Ada", startMs: 0, durationMs: 1000 },
  ], { width: 320, height: 180 });
  const fx = clipFxGraphFragment({
    videoIn: "vsrc", labelPrefix: "fx0_", width: 320, height: 180, fps: 15,
    sourceDurationMs: 1000,
    effects: [
      { effectId: "blur", params: { sigma: 3 } },
      { effectId: "sharpen" },
      { effectId: "old-film" },
      { effectId: "fisheye" },
      { effectId: "pixelate", params: { block: 8 } },
    ],
    keyframes: [
      { atMs: 0, property: "scale", value: 1 },
      { atMs: 1000, property: "scale", value: 1.5 },
    ],
  });
  const out = join(dir, "out.mp4");
  await runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=15:d=1",
    "-filter_complex",
    `[0:v]format=yuv420p[vsrc];${fx.graph.join(";")};[${fx.videoOut}]${drawtext.join(",")}[vout]`,
    "-map", "[vout]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", out,
  ]);
  const info = await probe(out);
  assert.ok(Math.abs(info.durationMs - 1000) < 250, `duration ${info.durationMs}ms`);
  assert.ok((await stat(out)).size > 3000);
});

test("integration: reverse + ramp graph renders", { skip: !ffmpegOk }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "10xeditor-fx3-"));
  const frag = speedGraphFragment(
    { points: [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 2 }], reverse: true },
    { videoIn: "vsrc", audioIn: "asrc", labelPrefix: "sp_", sourceDurationMs: 1000, fps: 15 },
  );
  const out = join(dir, "out.mp4");
  await runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=15:d=1",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:d=1",
    "-filter_complex",
    `[0:v]format=yuv420p[vsrc];[1:a]anull[asrc];${frag.graph.join(";")}`,
    "-map", `[${frag.videoOut}]`, "-map", `[${frag.audioOut}]`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", out,
  ]);
  const info = await probe(out);
  assert.ok(Math.abs(info.durationMs - frag.outputDurationMs) < 250,
    `duration ${info.durationMs} vs planned ${frag.outputDurationMs}`);
});
