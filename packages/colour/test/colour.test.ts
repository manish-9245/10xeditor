import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCubeToBuffer, applyCubeToPixel, applyGradeToBuffer, applyGradeToPixel,
  applyPipelineToPixel, buildCurveLut, createGradeNode, createOcioConfig,
  cubeFromGrade, evaluateCurve, ffmpegFilterForCube, ffmpegFilterForGrade,
  gradeToOcioTransforms, histogram, hslToRgb, identityCube, identityGrade,
  imageStats, isIdentityGrade, matchGrade, ocioConfigToYaml, parseCube,
  qualifierWeight, rgbToHsl, sampleCurveLut, scopeSum, serializeCube,
  statsAfterGrade, statsError, toColourIR, validateOcioConfig, vectorscope,
  waveform, type GradeNode, type Rgb,
} from "../src/index.ts";

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;
const rgbClose = (a: Rgb, b: Rgb, eps = 1e-6) => a.every((v, i) => close(v, b[i], eps));

test("identity grade is a no-op on pixels and buffers; alpha preserved", () => {
  const grade = createGradeNode(identityGrade());
  assert.ok(isIdentityGrade(grade));
  assert.ok(rgbClose(applyGradeToPixel([0.2, 0.5, 0.9], grade), [0.2, 0.5, 0.9]));
  const buffer = new Uint8ClampedArray([10, 128, 250, 77, 0, 0, 0, 255]);
  const out = applyGradeToBuffer(buffer, grade);
  assert.deepEqual([...out], [...buffer]);
  assert.notEqual(out, buffer); // copy by default
  assert.equal(applyGradeToBuffer(buffer, grade, { inPlace: true }), buffer);
});

test("CDL slope/offset/power/saturation math", () => {
  const grade = createGradeNode({
    id: "g", name: "G",
    cdl: { slope: [2, 1, 0.5], offset: [0, 0.1, 0], power: [1, 1, 2], saturation: 1 },
  });
  assert.ok(rgbClose(applyGradeToPixel([0.25, 0.4, 0.8], grade), [0.5, 0.5, 0.16]));
  const desat = createGradeNode({ id: "g", name: "G", cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 0 } });
  const grey = applyGradeToPixel([1, 0, 0], desat);
  assert.ok(close(grey[0], 0.2126) && close(grey[0], grey[1]) && close(grey[1], grey[2]));
});

test("wheels: lift shadows, gamma mids, gain highlights; temp/tint direction", () => {
  const lift = createGradeNode({ id: "g", name: "G", wheels: { lift: [0.1, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1] } });
  assert.ok(close(applyGradeToPixel([0, 0, 0], lift)[0], 0.1));
  assert.ok(close(applyGradeToPixel([1, 0, 0], lift)[0], 1)); // highlights untouched
  const gamma = createGradeNode({ id: "g", name: "G", wheels: { lift: [0, 0, 0], gamma: [2, 2, 2], gain: [1, 1, 1] } });
  assert.ok(close(applyGradeToPixel([0.25, 0.25, 0.25], gamma)[0], 0.5));
  const gain = createGradeNode({ id: "g", name: "G", wheels: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [0.5, 1, 1] } });
  assert.ok(close(applyGradeToPixel([0.8, 0, 0], gain)[0], 0.4));
  const warm = createGradeNode({ id: "g", name: "G", temperature: 50 });
  const [r, , b] = applyGradeToPixel([0.5, 0.5, 0.5], warm);
  assert.ok(r > 0.5 && b < 0.5);
  const magenta = createGradeNode({ id: "g", name: "G", tint: 50 });
  assert.ok(applyGradeToPixel([0.5, 0.5, 0.5], magenta)[1] < 0.5);
});

test("curves: endpoints, monotonicity, LUT agreement, channel curves", () => {
  const sCurve = [{ x: 0, y: 0 }, { x: 0.25, y: 0.15 }, { x: 0.75, y: 0.85 }, { x: 1, y: 1 }];
  assert.equal(evaluateCurve(sCurve, 0), 0);
  assert.equal(evaluateCurve(sCurve, 1), 1);
  assert.ok(close(evaluateCurve(sCurve, 0.5), 0.5, 1e-9));
  let prev = -1;
  for (let i = 0; i <= 100; i++) {
    const y = evaluateCurve(sCurve, i / 100);
    assert.ok(y >= prev - 1e-9 && y >= 0 && y <= 1);
    prev = y;
  }
  const lut = buildCurveLut(sCurve, 256);
  assert.equal(lut.length, 256);
  assert.ok(close(sampleCurveLut(lut, 0.5), evaluateCurve(sCurve, 0.5), 0.01));
  assert.ok(close(sampleCurveLut(lut, 0.25), 0.15, 0.01));
  const graded = createGradeNode({ id: "g", name: "G", curves: { red: [{ x: 0, y: 0.2 }, { x: 1, y: 1 }] } });
  assert.ok(close(applyGradeToPixel([0, 0.5, 0.5], graded)[0], 0.2));
});

test("HSL round-trip + qualifier mask (incl. hue wrap) + adjustment", () => {
  for (const rgb of [[1, 0, 0], [0.2, 0.6, 0.9], [0.5, 0.5, 0.5]] as Rgb[]) {
    const { h, s, l } = rgbToHsl(rgb);
    assert.ok(rgbClose(hslToRgb(h, s, l), rgb, 1e-9));
  }
  const reds = { hue: [350, 20] as [number, number], saturation: [0.3, 1] as [number, number], lightness: [0.1, 0.9] as [number, number], adjustment: { saturationScale: 0 } };
  assert.ok(qualifierWeight([1, 0, 0], reds) > 0.9);
  assert.ok(qualifierWeight([0, 0, 1], reds) < 0.1);
  assert.ok(qualifierWeight([0.5, 0.5, 0.5], reds) < 0.1); // unsaturated
  const grade = createGradeNode({ id: "g", name: "G", hslQualifiers: [reds] });
  const out = applyGradeToPixel([1, 0, 0], grade);
  assert.ok(close(out[0], out[1], 0.05) && close(out[1], out[2], 0.05)); // desaturated
  assert.ok(rgbClose(applyGradeToPixel([0, 0, 1], grade), [0, 0, 1], 0.05)); // untouched
});

test("pipeline applies nodes in order; toColourIR strips node fields", () => {
  const double = createGradeNode({ id: "a", name: "A", cdl: { slope: [2, 2, 2], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 } });
  const half = createGradeNode({ id: "b", name: "B", cdl: { slope: [0.5, 0.5, 0.5], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 } });
  assert.ok(rgbClose(applyPipelineToPixel([0.3, 0.3, 0.3], { id: "p", name: "P", nodes: [double, half] }), [0.3, 0.3, 0.3]));
  const node = createGradeNode({ id: "g", name: "G", exposure: 1, curves: { master: [{ x: 0, y: 0 }, { x: 1, y: 1 }] } });
  const ir = toColourIR(node);
  assert.ok(!("exposure" in ir) && !("curves" in ir) && ir.id === "g");
});

test(".cube round-trip, identity apply, trilinear midpoint, domain, errors", () => {
  const identity = identityCube(4, "Test LUT");
  const parsed = parseCube(serializeCube(identity));
  assert.equal(parsed.size, 4);
  assert.equal(parsed.title, "Test LUT");
  assert.equal(parsed.data.length, identity.data.length);
  for (let i = 0; i < parsed.data.length; i++) assert.ok(close(parsed.data[i], identity.data[i], 1e-6));
  assert.equal(serializeCube(parseCube(serializeCube(identity))), serializeCube(identity));
  assert.ok(rgbClose(applyCubeToPixel([0.3, 0.6, 0.9], identity), [0.3, 0.6, 0.9], 1e-6));
  assert.ok(rgbClose(applyCubeToPixel([0.3, 0.6, 0.9], identity, 0), [0.3, 0.6, 0.9]));
  // Swap R/B LUT at size 2: midpoint must interpolate, not snap.
  const swap = identityCube(2);
  for (let i = 0; i < swap.data.length; i += 3) {
    const r = swap.data[i];
    swap.data[i] = swap.data[i + 2];
    swap.data[i + 2] = r;
  }
  assert.ok(rgbClose(applyCubeToPixel([1, 0.5, 0], swap), [0, 0.5, 1], 1e-6));
  assert.ok(rgbClose(applyCubeToPixel([0.5, 0.5, 0.5], swap), [0.5, 0.5, 0.5], 1e-6));
  // Non-uniform (identity) lattice: with DOMAIN_MAX 2, input 1 is the
  // lattice midpoint; ignoring the domain would return [1,1,1] instead.
  const lattice: string[] = [];
  for (const b of [0, 1]) for (const g of [0, 1]) for (const r of [0, 1]) lattice.push(`${r} ${g} ${b}`);
  const domained = parseCube("LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2\n" + lattice.join("\n"));
  assert.deepEqual(domained.domainMax, [2, 2, 2]);
  assert.ok(rgbClose(applyCubeToPixel([1, 1, 1], domained), [0.5, 0.5, 0.5], 1e-6));
  assert.ok(rgbClose(applyCubeToPixel([2, 0, 1], domained), [1, 0, 0.5], 1e-6));
  assert.throws(() => parseCube("LUT_1D_SIZE 4\n0 0 0"), /1D/);
  assert.throws(() => parseCube("LUT_3D_SIZE 2\n0 0 0"), /expected 8/);
  const buffer = new Uint8ClampedArray([255, 0, 0, 200]);
  assert.deepEqual([...applyCubeToBuffer(buffer, swap)], [0, 0, 255, 200]);
});

test("cubeFromGrade bakes a grade; applying the cube approximates the grade", () => {
  const grade: GradeNode = createGradeNode({
    id: "g", name: "Warm", temperature: 30,
    cdl: { slope: [1.1, 1, 0.9], offset: [0.02, 0, 0], power: [1, 1, 1], saturation: 1.2 },
  });
  const cube = cubeFromGrade(grade, 17);
  for (const pixel of [[0.2, 0.4, 0.6], [0.8, 0.3, 0.1]] as Rgb[]) {
    assert.ok(rgbClose(applyCubeToPixel(pixel, cube), applyGradeToPixel(pixel, grade), 0.02));
  }
});

test("imageStats + grade match reduces stat error to ~zero", () => {
  // Deterministic pseudo-random-ish pixels in a safe mid range (no clamping).
  const source: Rgb[] = [];
  const reference: Rgb[] = [];
  for (let i = 0; i < 500; i++) {
    const a = ((i * 37) % 100) / 100;
    const b = ((i * 53) % 100) / 100;
    const c = ((i * 71) % 100) / 100;
    source.push([0.3 + a * 0.3, 0.35 + b * 0.25, 0.4 + c * 0.2]);
    reference.push([0.2 + a * 0.55, 0.25 + b * 0.5, 0.15 + c * 0.6]);
  }
  const srcStats = imageStats(source);
  const refStats = imageStats(reference);
  assert.equal(srcStats.count, 500);
  const before = statsError(srcStats, refStats);
  const grade = matchGrade(source, reference, { name: "Match ref" });
  const after = statsError(statsAfterGrade(source, createGradeNode(grade)), refStats);
  assert.ok(before > 0.05, `before=${before}`);
  assert.ok(after < before * 0.05, `after=${after} before=${before}`);
  // Stats objects accepted too; half strength lands between.
  const half = matchGrade(srcStats, refStats, { strength: 0.5 });
  const halfError = statsError(statsAfterGrade(source, createGradeNode(half)), refStats);
  assert.ok(halfError < before && halfError > after);
  // Flat source does not explode.
  const flat = matchGrade([[0.5, 0.5, 0.5]], reference);
  assert.ok(flat.cdl.slope.every((v) => v >= 0.25 && v <= 4));
  const fromBuffer = imageStats(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]));
  assert.ok(close(fromBuffer.mean[0], 0.5));
});

test("scopes: histogram/waveform/vectorscope sums and placement", () => {
  // 4x2: red, green, blue, white / black, grey, red, grey
  const pixels: Rgb[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1], [0, 0, 0], [0.5, 0.5, 0.5], [1, 0, 0], [0.5, 0.5, 0.5]];
  const buffer = new Uint8ClampedArray(pixels.flatMap(([r, g, b]) => [r * 255, g * 255, b * 255, 255]));
  const hist = histogram(buffer);
  assert.equal(hist.pixelCount, 8);
  for (const channel of [hist.r, hist.g, hist.b, hist.luma]) assert.equal(scopeSum(channel), 8);
  assert.equal(hist.r[255], 3); // red x2 + white
  assert.equal(hist.r[0], 3); // green, blue, black
  const wave = waveform(buffer, 4, 2);
  for (const channel of [wave.r, wave.g, wave.b, wave.luma]) assert.equal(scopeSum(channel), 8);
  // Column 0 holds red (r=255) and black (r=0).
  assert.equal(wave.r[0 * wave.bins + 255], 1);
  assert.equal(wave.r[0 * wave.bins + 0], 1);
  assert.throws(() => waveform(buffer, 3, 3), /expected/);
  const vec = vectorscope(buffer, { size: 64 });
  assert.equal(scopeSum(vec.counts), 8);
  // Neutrals (white, black, grey x2) cluster at the centre.
  const centre = vec.counts[32 * 64 + 32] + vec.counts[31 * 64 + 32] + vec.counts[32 * 64 + 31] + vec.counts[31 * 64 + 31];
  assert.ok(centre >= 4, `centre=${centre}`);
  // Pure red sits in the +Cr half (upper rows).
  let upper = 0;
  for (let row = 0; row < 16; row++) for (let col = 0; col < 64; col++) upper += vec.counts[row * 64 + col];
  assert.ok(upper >= 2);
});

test("OCIO config is serialisable, validates, renders YAML; grade transforms", () => {
  const grade = createGradeNode({
    id: "g", name: "Look", exposure: 0.5,
    cdl: { slope: [1.1, 1, 0.9], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.1 },
    lut: { name: "look.cube", intensity: 0.8 },
  });
  const config = createOcioConfig({ grade });
  assert.deepEqual(validateOcioConfig(config), []);
  assert.deepEqual(JSON.parse(JSON.stringify(config)), config);
  assert.equal(config.looks[0].name, "Look");
  assert.deepEqual(gradeToOcioTransforms(grade).map((t) => t.type),
    ["ExposureContrastTransform", "CDLTransform", "FileTransform"]);
  const yaml = ocioConfigToYaml(config);
  assert.match(yaml, /ocio_profile_version: 2/);
  assert.match(yaml, /scene_linear: "ACEScg"/);
  const broken = createOcioConfig();
  broken.roles.scene_linear = "Nope";
  assert.ok(validateOcioConfig(broken).some((i) => i.includes("Nope")));
});

test("ffmpeg filter builder: identity, wheels, CDL curves, lut3d, approximations", () => {
  assert.equal(ffmpegFilterForGrade(createGradeNode(identityGrade())).filter, "null");
  const grade = createGradeNode({
    id: "g", name: "G", temperature: 40, contrast: 0.2,
    wheels: { lift: [0.02, 0, -0.02], gamma: [1, 1, 1], gain: [1.1, 1, 0.9] },
    cdl: { slope: [1.2, 1, 0.8], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1.3 },
    hslQualifiers: [{ hue: [0, 30], saturation: [0, 1], lightness: [0, 1], adjustment: { saturationScale: 0.5 } }],
  });
  const { filter, approximations } = ffmpegFilterForGrade(grade);
  assert.match(filter, /colorchannelmixer=rr=/);
  assert.match(filter, /colorbalance=rs=0\.02/);
  assert.match(filter, /eq=contrast=1\.2:saturation=1\.3/);
  assert.match(filter, /curves=r='0\/0 .*1\/1':g='/);
  assert.ok(approximations.some((a) => a.includes("HSL qualifiers")));
  assert.ok(approximations.some((a) => a.includes("colorbalance")));
  const withLut = ffmpegFilterForGrade(grade, { lutPath: "/tmp/my look:1.cube" });
  assert.match(withLut.filter, /lut3d=file='\/tmp\/my look\\:1\.cube':interp=trilinear/);
  assert.ok(!withLut.filter.includes("curves="));
  assert.equal(ffmpegFilterForCube("a.cube"), "lut3d=file='a.cube':interp=trilinear");
});
