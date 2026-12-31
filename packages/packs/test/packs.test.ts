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
