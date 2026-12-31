import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAdjustments, applyPreset, batchApply, beforeAfterStats, blurImage,
  createImage, cropToAspect, decodeBmp, decodeImageFile, decodePpm, encodeBmp,
  encodePpm, flattenPhotoIR, imageStats, listPresets, processImageFile,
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

test("ffmpeg adapter: real file decode -> preset -> encode -> decode", async () => {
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
