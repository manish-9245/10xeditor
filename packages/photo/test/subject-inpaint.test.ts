import { test } from "node:test";
import assert from "node:assert/strict";
import { createImage, type RgbaImage } from "../src/image.ts";
import {
  brushMask, combineMasks, cutout, dilateMask, erodeMask, featherMask,
  floodSelect, invertMask, maskBounds, maskCoverage, overlayMask,
  rectMask, refineMask, replaceBackground, selectBackground, selectSubject,
} from "../src/subject.ts";
import { healSpot, removeObject, removeRect } from "../src/inpaint.ts";

const px = (img: RgbaImage, x: number, y: number) => {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
};

/** Centred red disc (r=22) on a blue-grey gradient. */
function discScene(w = 120, h = 90): RgbaImage {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    img.data[i] = 40 + x * 0.4; img.data[i + 1] = 70 + y * 0.5; img.data[i + 2] = 150;
    if (Math.hypot(x - w / 2, y - h / 2) < 22) {
      img.data[i] = 220; img.data[i + 1] = 60; img.data[i + 2] = 50;
    }
  }
  return img;
}

test("selectSubject finds the centred subject, not the background", () => {
  const img = discScene();
  const result = selectSubject(img);
  const trueCoverage = (Math.PI * 22 * 22) / (120 * 90);
  assert.ok(Math.abs(result.coverage - trueCoverage) < 0.035,
    `coverage ${result.coverage.toFixed(3)} vs true ${trueCoverage.toFixed(3)}`);
  assert.ok(result.mask.data[45 * 120 + 60] > 0.95, "centre selected");
  assert.ok(result.mask.data[2 * 120 + 2] < 0.05, "corner not selected");
  assert.ok(result.confidence > 0.5, `confidence ${result.confidence.toFixed(2)}`);
  assert.ok(result.bounds && Math.abs(result.bounds.x - 38) <= 3 && Math.abs(result.bounds.width - 44) <= 4,
    `bounds ${JSON.stringify(result.bounds)}`);
  // Deterministic: same input, same mask.
  assert.deepEqual(selectSubject(img).mask.data, result.mask.data);

  const background = selectBackground(img);
  assert.ok(background.mask.data[2 * 120 + 2] > 0.95);
  assert.ok(background.mask.data[45 * 120 + 60] < 0.05);
  assert.ok(Math.abs(background.coverage - (1 - result.coverage)) < 0.02);
});

test("selectSubject with seed point picks an off-centre subject", () => {
  const img = createImage(120, 90, [200, 200, 205, 255]);
  for (let y = 0; y < 90; y++) for (let x = 0; x < 120; x++) {
    if (Math.hypot(x - 28, y - 30) < 14) {
      const i = (y * 120 + x) * 4;
      img.data[i] = 30; img.data[i + 1] = 160; img.data[i + 2] = 60;
    }
  }
  const result = selectSubject(img, { seedPoint: { x: 28, y: 30 } });
  assert.ok(result.mask.data[30 * 120 + 28] > 0.9, "seeded subject selected");
  assert.ok(result.mask.data[80 * 120 + 110] < 0.1, "far background excluded");
  assert.ok(result.coverage > 0.03 && result.coverage < 0.12, `coverage ${result.coverage}`);
});

test("floodSelect grows through similar colour and stops at edges", () => {
  const img = createImage(60, 40, [40, 90, 160, 255]);
  for (let y = 10; y < 30; y++) for (let x = 20; x < 40; x++) {
    const i = (y * 60 + x) * 4;
    img.data[i] = 230; img.data[i + 1] = 200; img.data[i + 2] = 40;
  }
  const wand = floodSelect(img, { x: 30, y: 20 }, { tolerance: 40 });
  assert.ok(Math.abs(maskCoverage(wand) - (20 * 20) / (60 * 40)) < 0.01);
  assert.equal(wand.data[5 * 60 + 5], 0);
  const global = floodSelect(img, { x: 5, y: 5 }, { tolerance: 10, contiguous: false });
  assert.ok(maskCoverage(global) > 0.8, "global select grabs all matching background");
});

test("mask constructors and refine: rect/brush/erode/dilate/feather/combine", () => {
  const rect = rectMask(40, 30, { x: 10, y: 5, width: 10, height: 10 });
  assert.equal(maskCoverage(rect), 100 / 1200);
  assert.deepEqual(maskBounds(rect), { x: 10, y: 5, width: 10, height: 10 });
  assert.ok(maskCoverage(erodeMask(rect, 2)) < maskCoverage(rect));
  assert.ok(maskCoverage(dilateMask(rect, 2)) > maskCoverage(rect));
  assert.equal(erodeMask(rect, 4).data[10 * 40 + 15], 1, "centre survives erosion");
  assert.equal(erodeMask(rect, 5).data[10 * 40 + 15], 0, "10px rect erodes away at r=5");

  const feathered = featherMask(rect, 3);
  const edge = feathered.data[10 * 40 + 10];
  assert.ok(edge > 0.1 && edge < 0.9, `feathered edge is soft: ${edge.toFixed(2)}`);
  assert.ok(feathered.data[10 * 40 + 15] > 0.75, "interior stays near-solid (2 feather passes)");

  const brush = brushMask(60, 40, [{ points: [{ x: 5, y: 20 }, { x: 55, y: 20 }], radius: 4 }]);
  assert.ok(brush.data[20 * 60 + 30] > 0.9, "stroke midpoint painted (interpolated)");
  assert.equal(brush.data[2 * 60 + 30], 0);
  const erased = brushMask(60, 40, [
    { points: [{ x: 5, y: 20 }, { x: 55, y: 20 }], radius: 6 },
    { points: [{ x: 30, y: 20 }], radius: 5, value: 0 },
  ]);
  assert.ok(erased.data[20 * 60 + 30] < 0.2, "erase stroke removes paint");

  const union = combineMasks(rect, invertMask(rect), "union");
  assert.equal(maskCoverage(union), 1);
  assert.equal(maskCoverage(combineMasks(rect, invertMask(rect), "intersect")), 0);
  const refined = refineMask(rect, { dilate: 1, feather: 1, blackPoint: 0.1, whitePoint: 0.9 });
  assert.ok(maskCoverage(refined) > maskCoverage(rect));
  assert.throws(() => combineMasks(rect, rectMask(10, 10, { x: 0, y: 0, width: 1, height: 1 }), "union"),
    /size mismatch/);
});

test("replaceBackground: colour, gradient, blur, image, transparent cutout", () => {
  const img = discScene();
  const { mask } = selectSubject(img);

  const green = replaceBackground(img, mask, { kind: "colour", color: [0, 200, 0] });
  assert.deepEqual(px(green, 2, 2).slice(0, 3), [0, 200, 0], "background replaced");
  assert.deepEqual(px(green, 60, 45).slice(0, 3), [220, 60, 50], "subject untouched");

  const gradient = replaceBackground(img, mask,
    { kind: "gradient", from: [0, 0, 0], to: [255, 255, 255], angleDeg: 90 });
  assert.ok(px(gradient, 2, 2)[0] < 40 && px(gradient, 2, 87)[0] > 215, "vertical gradient");

  const blurred = replaceBackground(img, mask, { kind: "blur", radius: 6, brightness: 0.7 });
  assert.deepEqual(px(blurred, 60, 45).slice(0, 3), [220, 60, 50], "subject sharp over blurred bg");
  assert.notDeepEqual(px(blurred, 2, 2).slice(0, 3), px(img, 2, 2).slice(0, 3), "bg darkened/blurred");

  const backdrop = createImage(30, 30, [10, 20, 240, 255]);
  const composited = replaceBackground(img, mask, { kind: "image", image: backdrop, fit: "cover" });
  assert.deepEqual(px(composited, 2, 2).slice(0, 3), [10, 20, 240]);

  const cut = cutout(img, mask);
  assert.equal(px(cut, 60, 45)[3], 255);
  assert.equal(px(cut, 2, 2)[3], 0);
  const transparent = replaceBackground(img, mask, { kind: "transparent" });
  assert.equal(px(transparent, 2, 2)[3], 0);

  const overlay = overlayMask(img, mask, { color: [212, 255, 58], opacity: 1 });
  assert.deepEqual(px(overlay, 60, 45).slice(0, 3), [212, 255, 58]);
});

test("removeObject diffusion reconstructs a smooth gradient exactly-ish", () => {
  const img = createImage(80, 60);
  for (let y = 0; y < 60; y++) for (let x = 0; x < 80; x++) {
    const i = (y * 80 + x) * 4;
    img.data[i] = x * 3; img.data[i + 1] = y * 4; img.data[i + 2] = 100;
    if (x >= 30 && x < 50 && y >= 20 && y < 40) {
      img.data[i] = 255; img.data[i + 1] = 255; img.data[i + 2] = 255;
    }
  }
  const result = removeRect(img, { x: 30, y: 20, width: 20, height: 20 });
  assert.equal(result.methodUsed, "diffusion", result.note);
  assert.ok(result.filledPixels >= 400);
  const centre = px(result.image, 40, 30);
  assert.ok(Math.abs(centre[0] - 120) <= 3, `R ${centre[0]} vs gradient 120`);
  assert.ok(Math.abs(centre[1] - 120) <= 3, `G ${centre[1]} vs gradient 120`);
  assert.equal(centre[2], 100);
  assert.deepEqual(px(result.image, 5, 5), px(img, 5, 5), "outside mask untouched");
  // Original not mutated.
  assert.deepEqual(px(img, 40, 30).slice(0, 3), [255, 255, 255]);
});

test("removeObject patch reconstructs repeating texture; auto picks patch", () => {
  const img = createImage(96, 96);
  for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
    const i = (y * 96 + x) * 4;
    const v = ((x >> 3) + (y >> 3)) % 2 ? 230 : 30;
    img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v;
    if (x >= 40 && x < 56 && y >= 40 && y < 56) {
      img.data[i] = 255; img.data[i + 1] = 0; img.data[i + 2] = 0;
    }
  }
  const result = removeRect(img, { x: 40, y: 40, width: 16, height: 16 });
  assert.equal(result.methodUsed, "patch", result.note);
  let error = 0, n = 0;
  for (let y = 40; y < 56; y++) for (let x = 40; x < 56; x++) {
    const expected = ((x >> 3) + (y >> 3)) % 2 ? 230 : 30;
    error += Math.abs(result.image.data[(y * 96 + x) * 4] - expected);
    n++;
  }
  assert.ok(error / n < 25, `checker reconstruction mean error ${(error / n).toFixed(1)}`);
  // No red object colour remains inside the removed rect.
  for (let y = 40; y < 56; y++) for (let x = 40; x < 56; x++) {
    const p = px(result.image, x, y);
    assert.ok(!(p[0] > 200 && p[1] < 80), `object remnant at ${x},${y}`);
  }
});

test("healSpot, brush-mask removal, empty/full mask handling", () => {
  const img = createImage(64, 64, [180, 150, 130, 255]);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    if (Math.hypot(x - 32, y - 32) < 5) {
      const i = (y * 64 + x) * 4;
      img.data[i] = 60; img.data[i + 1] = 30; img.data[i + 2] = 30;
    }
  }
  const healed = healSpot(img, { x: 32, y: 32, radius: 6 });
  const centre = px(healed.image, 32, 32);
  assert.ok(Math.abs(centre[0] - 180) < 12, `healed to skin tone ${centre}`);

  const brush = brushMask(64, 64, [{ points: [{ x: 32, y: 32 }], radius: 7 }]);
  const removed = removeObject(img, brush, { method: "diffusion" });
  assert.ok(Math.abs(px(removed.image, 32, 32)[0] - 180) < 12);

  const empty = removeObject(img, rectMask(64, 64, { x: 0, y: 0, width: 0, height: 0 }));
  assert.equal(empty.filledPixels, 0);
  assert.deepEqual([...empty.image.data], [...img.data]);
  assert.throws(
    () => removeObject(img, rectMask(64, 64, { x: 0, y: 0, width: 64, height: 64 })),
    /covers the whole image/,
  );
});
