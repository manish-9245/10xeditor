import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCubeToPixel, applyGradeToBuffer, applyGradeToPixel, compileCurve,
  createGradeNode, createOcioConfig, evaluateCompiledCurve, evaluateCurve,
  ffmpegFilterForCube, histogram, identityCube, identityGrade,
  ocioConfigToYaml, parseCube, serializeCube, vectorscope, waveform,
  type Rgb,
} from "../src/index.ts";

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;
const rgbClose = (a: Rgb, b: Rgb, eps = 1e-6) => a.every((v, i) => close(v, b[i], eps));

function identityLatticeText(extra: string): string {
  const lines: string[] = [];
  for (const b of [0, 1]) for (const g of [0, 1]) for (const r of [0, 1]) lines.push(`${r} ${g} ${b}`);
  return `LUT_3D_SIZE 2\n${extra}\n${lines.join("\n")}`;
}

test("parseCube honours LUT_3D_INPUT_RANGE; DOMAIN_* takes precedence", () => {
  const ranged = parseCube(identityLatticeText("LUT_3D_INPUT_RANGE 0 2"));
  assert.deepEqual(ranged.domainMin, [0, 0, 0]);
  assert.deepEqual(ranged.domainMax, [2, 2, 2]);
  assert.ok(rgbClose(applyCubeToPixel([1, 1, 1], ranged), [0.5, 0.5, 0.5], 1e-6));
  const shifted = parseCube(identityLatticeText("LUT_3D_INPUT_RANGE -1 1"));
  assert.ok(rgbClose(applyCubeToPixel([0, 0, 0], shifted), [0.5, 0.5, 0.5], 1e-6));
  // Explicit domain wins regardless of order.
  const explicitAfter = parseCube(identityLatticeText("LUT_3D_INPUT_RANGE 0 2\nDOMAIN_MAX 4 4 4"));
  assert.deepEqual(explicitAfter.domainMax, [4, 4, 4]);
  const explicitBefore = parseCube(identityLatticeText("DOMAIN_MAX 4 4 4\nLUT_3D_INPUT_RANGE 0 2"));
  assert.deepEqual(explicitBefore.domainMax, [4, 4, 4]);
  assert.throws(() => parseCube(identityLatticeText("LUT_3D_INPUT_RANGE 2 2")), /INPUT_RANGE/);
});

test("waveform/vectorscope handle large frames without spread limits", () => {
  const width = 1920;
  const height = 4;
  const buffer = new Uint8ClampedArray(width * height * 4).fill(128);
  const wave = waveform(buffer, width, height);
  assert.equal(wave.max, height);
  const vec = vectorscope(buffer, { size: 512 });
  assert.equal(vec.max, width * height);
});

test("scope argument validation: integer bins/size/dimensions", () => {
  const buffer = new Uint8ClampedArray(4 * 4).fill(255);
  assert.throws(() => histogram(buffer, { bins: Number.NaN }), RangeError);
  assert.throws(() => histogram(buffer, { bins: 2.5 }), RangeError);
  assert.throws(() => waveform(buffer, 2, 2, { bins: 0 }), RangeError);
  assert.throws(() => waveform(buffer, 2, 2, { bins: 1.5 }), RangeError);
  assert.throws(() => waveform(buffer, 2.5, 2), RangeError);
  assert.throws(() => waveform(buffer, 2, Number.NaN), RangeError);
  assert.throws(() => vectorscope(buffer, { size: Number.NaN }), RangeError);
  assert.throws(() => vectorscope(buffer, { size: 64.5 }), RangeError);
});

test("ocioConfigToYaml serialises look transforms as real fields", () => {
  const grade = createGradeNode({
    id: "g", name: "Look", exposure: 0.5,
    cdl: { slope: [1.1, 1, 0.9], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.1 },
    lut: { name: "look.cube", intensity: 0.8 },
  });
  const yaml = ocioConfigToYaml(createOcioConfig({ grade }));
  assert.match(yaml, /transform: !<GroupTransform>/);
  assert.match(yaml, /- !<ExposureContrastTransform>/);
  assert.match(yaml, /exposure: 0\.5/);
  assert.match(yaml, /- !<CDLTransform>/);
  assert.match(yaml, /slope: \[1\.1, 1, 0\.9\]/);
  assert.match(yaml, /saturation: 1\.1/);
  assert.match(yaml, /- !<FileTransform>/);
  assert.match(yaml, /src: "look\.cube"/);
  assert.ok(!yaml.includes("# transform:"), "transforms must not be comments");
});

test("serializeCube strips title control characters; identityCube validates size", () => {
  const lut = identityCube(2, 'Bad\nTITLE "injected"\r\nLUT_3D_SIZE 99');
  const text = serializeCube(lut);
  assert.equal(text.split("\n").filter((l) => l.startsWith("TITLE")).length, 1);
  assert.equal(parseCube(text).size, 2);
  for (const size of [0, 1, 2.5, 257, Number.NaN]) {
    assert.throws(() => identityCube(size), RangeError, `size ${size}`);
  }
});

test("applyGradeToBuffer requires channels for ambiguous buffers", () => {
  const grade = createGradeNode(identityGrade());
  const ambiguous = new Uint8ClampedArray(12).fill(90); // 4 RGB px or 3 RGBA px
  assert.throws(() => applyGradeToBuffer(ambiguous, grade), /channels: 3 or 4/);
  assert.deepEqual([...applyGradeToBuffer(ambiguous, grade, { channels: 3 })], [...ambiguous]);
  assert.deepEqual([...applyGradeToBuffer(ambiguous, grade, { channels: 4 })], [...ambiguous]);
  // Unambiguous lengths still infer: 6 = RGB only, 8 = RGBA only.
  assert.equal(applyGradeToBuffer(new Uint8ClampedArray(6).fill(7), grade).length, 6);
  assert.equal(applyGradeToBuffer(new Uint8ClampedArray(8).fill(7), grade).length, 8);
});

test("curves compile once and buffer application matches per-pixel", () => {
  const points = [{ x: 0, y: 0 }, { x: 0.3, y: 0.5 }, { x: 0.7, y: 0.6 }, { x: 1, y: 1 }];
  const compiled = compileCurve(points);
  for (const x of [0, 0.15, 0.3, 0.5, 0.85, 1]) {
    assert.ok(close(evaluateCompiledCurve(compiled, x), evaluateCurve(points, x), 1e-12));
  }
  const grade = createGradeNode({
    id: "g", name: "G",
    curves: { master: points, red: [{ x: 0, y: 0.1 }, { x: 1, y: 0.9 }] },
  });
  const buffer = new Uint8ClampedArray([10, 128, 250, 255, 200, 30, 60, 255]);
  const out = applyGradeToBuffer(buffer, grade);
  for (let i = 0; i < buffer.length; i += 4) {
    const expected = applyGradeToPixel(
      [buffer[i] / 255, buffer[i + 1] / 255, buffer[i + 2] / 255], grade,
    );
    for (let c = 0; c < 3; c++) {
      assert.equal(out[i + c], Math.round(expected[c] * 255));
    }
    assert.equal(out[i + 3], buffer[i + 3]);
  }
});

test("ffmpeg LUT path escapes filtergraph metacharacters", () => {
  assert.equal(
    ffmpegFilterForCube("/tmp/a,b;c[d].cube"),
    "lut3d=file='/tmp/a\\,b\\;c\\[d\\].cube':interp=trilinear",
  );
});

import { gradeFromReference } from "../src/index.ts";

test("reference-grade LUT bake includes qualifier/vibrance/temperature", () => {
  // Strongly warm, saturated reference so temperature + vibrance +
  // skin-protect all engage.
  const warm = new Uint8ClampedArray(64 * 64 * 3);
  const neutral = new Uint8ClampedArray(64 * 64 * 3);
  for (let i = 0; i < 64 * 64; i++) {
    warm.set([235, 140, 60], i * 3);
    neutral.set([128, 128, 128], i * 3);
  }
  const result = gradeFromReference(warm, neutral, { channels: 3 });
  assert.ok(result.cubeText);
  assert.ok((result.node.temperature ?? 0) !== 0);
  assert.ok(result.node.hslQualifiers?.length);
  const lut = parseCube(result.cubeText);
  // The baked LUT must agree with the full-node preview (trilinear
  // interpolation error only), including the skin swatch the qualifier
  // protects. Baking the bare matched CDL failed this by a wide margin.
  for (const { before, after } of result.preview) {
    const viaLut = applyCubeToPixel(before, lut);
    assert.ok(rgbClose(viaLut, after, 0.02),
      `LUT ${viaLut} vs preview ${after} for ${before}`);
  }
  // Grade carries temperature; node-only adjustments are in the LUT.
  assert.equal(result.grade.temperature, result.node.temperature);
  const noLut = gradeFromReference(warm, neutral, { channels: 3, bakeLut: false });
  assert.equal(noLut.cubeText, undefined);
  assert.ok(noLut.warnings.some((w) => /LUT baking is off/.test(w)));
});
