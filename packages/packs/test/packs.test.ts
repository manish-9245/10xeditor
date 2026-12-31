import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinPacks, loadPacksFromDir, parsePack, validatePack, PackError } from "../src/index.ts";

test("builtin example packs all load and validate", async () => {
  const { packs, errors } = await builtinPacks();
  assert.deepEqual(errors, []);
  assert.deepEqual(
    packs.map((p) => p.id).sort(),
    ["karaoke-captions", "lofi-score", "talking-head-cleanup", "teal-orange-grade"],
  );
  assert.deepEqual(
    [...new Set(packs.map((p) => p.kind))].sort(),
    ["caption-style", "genre", "grade", "recipe"],
  );
});

test("grade pack payload is a valid ColourIR", async () => {
  const { packs } = await builtinPacks();
  const grade = packs.find((p) => p.kind === "grade");
  assert.ok(grade && grade.kind === "grade");
  assert.equal(grade.payload.grade.cdl.saturation, 1.18);
});

test("invalid manifests report every issue with paths", () => {
  const issues = validatePack({
    id: "Not Kebab!", name: "", version: "v1", kind: "genre",
    description: "x", tags: "nope",
    payload: { bpm: { min: 200, max: 90, default: 82 }, mood: [], instruments: ["x"], chordProgression: ["C"] },
  });
  const paths = issues.map((i) => i.path);
  assert.ok(paths.includes("pack.id"));
  assert.ok(paths.includes("pack.version"));
  assert.ok(paths.includes("pack.tags"));
  assert.ok(paths.includes("pack.payload.bpm"));
  assert.ok(paths.includes("pack.payload.mood"));
  assert.throws(() => parsePack({ kind: "mystery" }), PackError);
});

test("loader reports bad files without losing good packs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tenx-packs-"));
  await writeFile(join(dir, "good.json"), JSON.stringify({
    id: "good-pack", name: "Good", version: "0.1.0", kind: "genre",
    description: "ok", tags: [],
    payload: { bpm: { min: 60, max: 120, default: 90 }, mood: ["calm"], instruments: ["piano"], chordProgression: ["Cmaj7"] },
  }));
  await writeFile(join(dir, "broken.json"), "{ not json");
  await writeFile(join(dir, "invalid.json"), JSON.stringify({ id: "x" }));
  const { packs, errors } = await loadPacksFromDir(dir);
  assert.equal(packs.length, 1);
  assert.equal(errors.length, 2);
  assert.deepEqual(errors.map((e) => e.file).sort(), ["broken.json", "invalid.json"]);
});

test("optional manifest fields are type-checked when present", () => {
  const base = {
    id: "x-pack", name: "X", version: "1.0.0", description: "x", tags: [],
  };
  const paths = (manifest: unknown) => validatePack(manifest).map((i) => i.path);
  assert.ok(paths({ ...base, kind: "genre", author: 42, license: {},
    payload: { bpm: { min: 60, max: 120, default: 90 }, key: 7, mood: ["calm"],
      instruments: ["piano"], chordProgression: ["Cmaj7"] } })
    .includes("pack.author"));
  const genrePaths = paths({ ...base, kind: "genre", author: 42, license: {},
    payload: { bpm: { min: 60, max: 120, default: 90 }, key: 7, mood: ["calm"],
      instruments: ["piano"], chordProgression: ["Cmaj7"] } });
  for (const path of ["pack.license", "pack.payload.key"]) assert.ok(genrePaths.includes(path), path);
  const captionPaths = paths({ ...base, kind: "caption-style",
    payload: { fontFamily: "Inter", fontSizePx: 40, color: "#ffffff", highlightColor: "#ffd60a",
      backgroundColor: "black", position: "bottom", maxWordsPerLine: 4, animation: "pop",
      uppercase: "yes" } });
  assert.ok(captionPaths.includes("pack.payload.backgroundColor"));
  assert.ok(captionPaths.includes("pack.payload.uppercase"));
  const recipePaths = paths({ ...base, kind: "recipe",
    payload: { steps: [{ id: "s", title: "S", action: "asr.transcribe", params: [1, 2] }] } });
  assert.ok(recipePaths.includes("pack.payload.steps[0].params"));
});

test("grade pack validator checks the full ColourIR shape", () => {
  const gradePack = (grade: unknown) => ({
    id: "g-pack", name: "G", version: "1.0.0", kind: "grade",
    description: "x", tags: [], payload: { grade },
  });
  const validCdl = { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 };
  const paths = (grade: unknown) => validatePack(gradePack(grade)).map((i) => i.path);
  assert.deepEqual(paths({ id: "g", name: "G", cdl: validCdl }), []);
  assert.ok(paths({ id: 123, name: "G", cdl: validCdl }).includes("pack.payload.grade.id"));
  assert.ok(paths({ id: "g", name: 42, cdl: validCdl }).includes("pack.payload.grade.name"));
  assert.ok(paths({ id: "g", name: "G", cdl: validCdl, lut: { intensity: 0.5 } })
    .includes("pack.payload.grade.lut.name"));
  assert.ok(paths({ id: "g", name: "G", cdl: validCdl, lut: { name: 9, intensity: 0.5 } })
    .includes("pack.payload.grade.lut.name"));
  assert.ok(paths({ id: "g", name: "G", cdl: validCdl, lut: "teal.cube" })
    .includes("pack.payload.grade.lut"));
  assert.ok(paths({ id: "g", name: "G", cdl: validCdl, wheels: 5 })
    .includes("pack.payload.grade.wheels"));
  assert.ok(paths({ id: "g", name: "G", cdl: validCdl, temperature: "warm" })
    .includes("pack.payload.grade.temperature"));
});

test("talking-head example filler step removes every advertised word", async () => {
  const { packs } = await builtinPacks();
  const recipe = packs.find((p) => p.id === "talking-head-cleanup");
  assert.ok(recipe && recipe.kind === "recipe");
  const filler = recipe.payload.steps.find((s) => s.action === "timeline.removeFillerWords")!;
  assert.deepEqual(filler.params?.words, ["um", "uh", "like"]);
});
