import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAdjustments, applyPreset, batchApply, beforeAfterStats, blurImage,
  createImage, cropToAspect, decodeBmp, decodeImageFile, decodePpm, encodeBmp,
  encodeImageFile, encodePpm, flattenPhotoIR, getPreset, imageStats,
  listPresets, localImagePath, probeImageSize, processImageFile,
  resizeImage, resizeToFit, rotate90, sharpenImage, type RgbaImage,
} from "../src/index.ts";

/** Colourful gradient test image. */
function gradient(w = 64, h = 48): RgbaImage {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    img.data[i] = Math.round((x / w) * 255);
    img.data[i + 1] = Math.round((y / h) * 200);
    img.data[i + 2] = 160;
  }
  return img;
}

test("presets: 6+ available, each changes stats in the expected direction", () => {
  const img = gradient();
  const ids = listPresets().map((p) => p.id);
  for (const id of ["teal-orange", "mono", "film", "vivid", "portrait", "fade"]) assert.ok(ids.includes(id), id);
  const mono = imageStats(applyPreset(img, "mono"));
  assert.ok(mono.meanSaturation < 0.02, `mono saturation ${mono.meanSaturation}`);
  const vivid = beforeAfterStats(img, applyPreset(img, "vivid"));
  assert.ok(vivid.deltaSaturation > 0.03, `vivid delta ${vivid.deltaSaturation}`);
  const fade = beforeAfterStats(img, applyPreset(img, "fade"));
  assert.ok(fade.after.minLuminance > fade.before.minLuminance + 20, "fade lifts blacks");
  const teal = applyPreset(img, "teal-orange");
  assert.notDeepEqual([...teal.data.slice(0, 64)], [...img.data.slice(0, 64)]);
  // intensity 0 = identity, 0.5 = halfway
  assert.deepEqual([...applyPreset(img, "vivid", 0).data], [...img.data]);
  assert.throws(() => applyPreset(img, "nope"), /Unknown preset/);
});

test("adjustments: exposure, temperature, saturation, vignette, grain are deterministic", () => {
  const img = gradient();
  assert.ok(imageStats(applyAdjustments(img, { exposure: 1 })).meanLuminance > imageStats(img).meanLuminance + 30);
  assert.ok(imageStats(applyAdjustments(img, { exposure: -1 })).meanLuminance < imageStats(img).meanLuminance - 30);
  const warm = imageStats(applyAdjustments(img, { temperature: 0.8 }));
  assert.ok(warm.mean[0] > imageStats(img).mean[0] && warm.mean[2] < imageStats(img).mean[2]);
  assert.ok(imageStats(applyAdjustments(img, { saturation: -1 })).meanSaturation < 0.02);
  const vig = applyAdjustments(img, { vignette: 0.9 });
  const corner = vig.data[0], centre = vig.data[((24 * 64) + 32) * 4];
  assert.ok(corner < img.data[0] + 5 && centre > 100);
  const g1 = applyAdjustments(img, { grain: 0.5, grainSeed: 7 });
  const g2 = applyAdjustments(img, { grain: 0.5, grainSeed: 7 });
  assert.deepEqual(g1.data, g2.data);
  assert.notDeepEqual(g1.data, img.data);
});

test("sharpen increases local contrast, blur decreases it", () => {
  const img = createImage(16, 16, [100, 100, 100, 255]);
  for (let y = 0; y < 16; y++) for (let x = 8; x < 16; x++) img.data[(y * 16 + x) * 4] = 200;
  const edge = (im: RgbaImage) => Math.abs(im.data[(8 * 16 + 8) * 4] - im.data[(8 * 16 + 7) * 4]);
  assert.ok(edge(sharpenImage(img, 0.8)) > edge(img));
  assert.ok(edge(blurImage(img, 2)) < edge(img));
});

test("resize/crop/rotate dimensions and pixel sanity", () => {
  const img = gradient(64, 48);
  const small = resizeImage(img, 32, 24);
  assert.equal(small.width, 32); assert.equal(small.height, 24); assert.equal(small.data.length, 32 * 24 * 4);
  const big = resizeImage(img, 128, 96);
  assert.equal(big.data.length, 128 * 96 * 4);
  // bilinear keeps mean roughly stable
  assert.ok(Math.abs(imageStats(small).meanLuminance - imageStats(img).meanLuminance) < 6);
  const fit = resizeToFit(img, 20, 20);
  assert.equal(fit.width, 20); assert.equal(fit.height, 15);
  const square = cropToAspect(img, 1);
  assert.equal(square.width, square.height);
  const rot = rotate90(img);
  assert.equal(rot.width, 48); assert.equal(rot.height, 64);
});

test("PPM and BMP round-trip exactly (RGB)", () => {
  const img = gradient(17, 11); // odd width exercises BMP row padding
  for (const back of [decodePpm(encodePpm(img)), decodeBmp(encodeBmp(img))]) {
    assert.equal(back.width, 17); assert.equal(back.height, 11);
    for (let i = 0; i < img.data.length; i += 4) {
      assert.equal(back.data[i], img.data[i]);
      assert.equal(back.data[i + 1], img.data[i + 1]);
      assert.equal(back.data[i + 2], img.data[i + 2]);
    }
  }
  assert.throws(() => decodePpm(new Uint8Array([1, 2, 3])), /PPM/);
});

test("batch apply returns images + report", () => {
  const items = [gradient(32, 24), gradient(16, 16), createImage(8, 8, [200, 80, 40, 255])]
    .map((image, i) => ({ name: `img-${i}`, image }));
  const { results, report } = batchApply(items, "vivid");
  assert.equal(results.length, 3);
  assert.equal(report.count, 3); assert.equal(report.preset, "vivid");
  assert.ok(report.meanDeltaSaturation > 0);
  assert.equal(report.items[0].name, "img-0");
  assert.ok(results.every((r) => r.image.data.length === r.width * r.height * 4));
});

test("PhotoIR flatten applies adjustment layers in order, honours opacity/visibility", () => {
  const base = gradient(32, 24);
  const photo = {
    width: 32, height: 24,
    layers: [
      { id: "l1", name: "Exposure", kind: "adjustment" as const, visible: true, opacity: 1, adjustment: { exposure: 0.5 } },
      { id: "l2", name: "Grade", kind: "adjustment" as const, visible: true, opacity: 0.5, adjustment: { gradeId: "g1" } },
      { id: "l3", name: "Hidden", kind: "adjustment" as const, visible: false, opacity: 1, adjustment: { exposure: -2 } },
      { id: "l4", name: "Caption", kind: "text" as const, visible: true, opacity: 1, text: "hi" },
    ],
  };
  const { image, appliedLayers, skippedLayers } = flattenPhotoIR(photo, base, { grades: { g1: "teal-orange" } });
  assert.deepEqual(appliedLayers, ["l1", "l2"]);
  assert.deepEqual(skippedLayers.map((s) => s.id), ["l3", "l4"]);
  assert.ok(imageStats(image).meanLuminance > imageStats(base).meanLuminance);
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 &&
  spawnSync("ffprobe", ["-version"]).status === 0;
test("ffmpeg adapter: real file decode -> preset -> encode -> decode",
  { skip: hasFfmpeg ? false : "ffmpeg/ffprobe not available" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "10x-photo-"));
  const input = join(dir, "in.bmp"), output = join(dir, "out.png");
  writeFileSync(input, encodeBmp(gradient(40, 30)));
  const { width, height } = await processImageFile(input, output, "mono");
  assert.equal(width, 40); assert.equal(height, 30);
  assert.ok(existsSync(output));
  const back = await decodeImageFile(output);
  assert.equal(back.width, 40);
  assert.ok(imageStats(back).meanSaturation < 0.05, "mono output is desaturated");
  const jpg = join(dir, "out.jpg");
  await processImageFile(input, jpg, { exposure: 0.5 });
  assert.ok(existsSync(jpg));
});

test("flatten: image layers use source-over alpha compositing", () => {
  const base = createImage(1, 1, [0, 0, 255, 128]); // translucent blue
  const layer = createImage(1, 1, [255, 0, 0, 128]); // translucent red
  const photo = {
    width: 1, height: 1,
    layers: [{ id: "img", name: "Red", kind: "image" as const, visible: true, opacity: 1 }],
  };
  const { image } = flattenPhotoIR(photo, base, { resolveImage: () => layer });
  // sa=da=128/255: outAlpha = sa + da(1-sa) ~= 0.752 -> 192, not max=128.
  assert.equal(image.data[3], 192);
  // R = 255*sa/outAlpha ~= 170, B = 255*da(1-sa)/outAlpha ~= 85.
  assert.ok(Math.abs(image.data[0] - 170) <= 1, `R ${image.data[0]}`);
  assert.ok(Math.abs(image.data[2] - 85) <= 1, `B ${image.data[2]}`);
});

test("codec: PPM CRLF header, P3 raster comments, truncated rasters", () => {
  const crlf = new Uint8Array([
    ...new TextEncoder().encode("P6\r\n2 1\r\n255\r\n"),
    255, 0, 0, 0, 255, 0,
  ]);
  const img = decodePpm(crlf);
  assert.deepEqual([...img.data], [255, 0, 0, 255, 0, 255, 0, 255]);

  const p3 = new TextEncoder().encode("P3\n2 1\n255\n255 0 0 # red pixel\n0 255 0\n");
  assert.deepEqual([...decodePpm(p3).data], [255, 0, 0, 255, 0, 255, 0, 255]);

  assert.throws(
    () => decodePpm(new Uint8Array([...new TextEncoder().encode("P6\n2 1\n255\n"), 1, 2, 3])),
    /Truncated PPM raster/);
  assert.throws(
    () => decodePpm(new TextEncoder().encode("P3\n2 1\n255\n255 0 0\n")),
    /Truncated PPM raster/);
});

test("codec: 32-bit BMP BI_RGB alpha is opaque; BI_BITFIELDS masks applied", () => {
  const bmp32 = (compression: number, masks: number[], pixel: number[]) => {
    const dataOff = compression === 3 ? 66 : 54;
    const out = new Uint8Array(dataOff + 4);
    const v = new DataView(out.buffer);
    out[0] = 0x42; out[1] = 0x4d;
    v.setUint32(2, out.length, true); v.setUint32(10, dataOff, true);
    v.setUint32(14, 40, true); v.setInt32(18, 1, true); v.setInt32(22, 1, true);
    v.setUint16(26, 1, true); v.setUint16(28, 32, true);
    v.setUint32(30, compression, true);
    masks.forEach((m, i) => v.setUint32(54 + i * 4, m, true));
    out.set(pixel, dataOff);
    return out;
  };
  // BI_RGB: bytes B,G,R,reserved(0) -> opaque, not transparent black alpha.
  assert.deepEqual([...decodeBmp(bmp32(0, [], [30, 20, 10, 0])).data], [10, 20, 30, 255]);
  // BI_BITFIELDS with RGBA byte order masks: R in low byte, A in high byte.
  const masked = decodeBmp(bmp32(3, [0x000000ff, 0x0000ff00, 0x00ff0000], [10, 20, 30, 0]));
  assert.deepEqual([...masked.data], [10, 20, 30, 255]);
  // Unsupported compression is refused, not misdecoded.
  assert.throws(() => decodeBmp(bmp32(1, [], [0, 0, 0, 0])), /Unsupported BMP compression/);
});

test("ffmpeg paths: non-local schemes refused, encode validates image first", async () => {
  assert.throws(() => localImagePath("https://example.com/x.png"), /non-local/);
  assert.throws(() => localImagePath("pipe:0"), /non-local/);
  assert.ok(localImagePath("relative/x.png").endsWith(join("relative", "x.png")));
  await assert.rejects(probeImageSize("https://example.com/x.png"), /non-local/);
  await assert.rejects(decodeImageFile("http://example.com/x.png"), /non-local/);
  const bad = { width: 4, height: 4, data: new Uint8ClampedArray(3) };
  await assert.rejects(encodeImageFile(bad, "out.png"), /Invalid RGBA image/);
  await assert.rejects(encodeImageFile(createImage(2, 2), "https://example.com/out.png"), /non-local/);
});

test("presets/batch/transform validation edges", () => {
  assert.throws(() => getPreset("toString"), /Unknown preset/);
  assert.throws(() => applyPreset(createImage(2, 2), "constructor"), /Unknown preset/);
  assert.throws(() => batchApply([], "nope"), /Unknown preset/);
  assert.deepEqual(batchApply([], "vivid").report.count, 0);
  const img = gradient(101, 100);
  const fit = resizeToFit(img, 50, 50);
  assert.ok(fit.width <= 50 && fit.height <= 50, `${fit.width}x${fit.height}`);
  for (const aspect of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => cropToAspect(img, aspect), /aspect/);
  }
});
