import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyseMetre, checkProsody, clicheHits, countSyllables, countSyllablesInWord,
  findRhymes, generateHooks, generateLyrics, internalRhymes, rhymeScheme,
  rhymeScore, stressPattern, syllablesPerBar,
} from "../src/index.ts";

test("syllable counting handles silent e, exceptions and Hinglish", () => {
  assert.equal(countSyllablesInWord("love"), 1);
  assert.equal(countSyllablesInWord("table"), 2);
  assert.equal(countSyllablesInWord("every"), 2);
  assert.equal(countSyllablesInWord("mohabbat"), 3);
  assert.equal(countSyllables("hold the light"), 3);
  assert.ok(stressPattern("the light").join("") === "01");
});

test("rhyme scoring: perfect, slant, identical-weak, internal rhyme", () => {
  assert.ok(rhymeScore("light", "night") >= 0.9);
  assert.ok(rhymeScore("day", "way") >= 0.9);
  assert.ok(rhymeScore("love", "love") < 0.5);
  assert.ok(findRhymes("rain").some((r) => r.word === "again" || r.word === "train"));
  assert.ok(internalRhymes("the light of the night").length >= 1);
  assert.equal(rhymeScheme(["into the light", "through the day", "back to the night", "find a way"]), "ABAB");
});

test("metre analysis flags inconsistent line lengths", () => {
  const even = analyseMetre(["hold the light tonight", "keep the fire bright"]);
  assert.ok(even.consistency > 0.7);
  const uneven = analyseMetre(["go", "we were running through the city in the pouring rain tonight"]);
  assert.ok(uneven.issues.length >= 1);
  assert.ok(syllablesPerBar(["hold the light tonight"], 1) >= 4);
});

test("prosody checker rewards stress-on-beat, penalises overload and cliché", () => {
  const notes = [0, 1, 2, 3].map((beat) => ({ pitch: 64 + beat, startBeat: beat, durationBeats: 1 }));
  const good = checkProsody("hold the light now", notes, { bpm: 100 });
  const overloaded = checkProsody("we were running through the city in the rain", notes, { bpm: 140 });
  assert.ok(good.score > overloaded.score, `${good.score} vs ${overloaded.score}`);
  assert.ok(overloaded.issues.some((i) => i.code === "too_many_syllables"));
  const cliche = checkProsody("my heart on fire", notes);
  assert.ok(cliche.issues.some((i) => i.code === "cliche"));
  assert.ok(clicheHits("dancing in the rain").length === 1);
});

test("lyric generation: hook repeats, images used, deterministic, genre structures", () => {
  const a = generateLyrics({
    title: "City Lights", genre: "pop", seed: 7,
    images: ["your name still lit on my phone", "two cups cooling by the sink"],
  });
  const b = generateLyrics({
    title: "City Lights", genre: "pop", seed: 7,
    images: ["your name still lit on my phone", "two cups cooling by the sink"],
  });
  assert.deepEqual(a, b);
  const chorus = a.sections.find((s) => s.name === "chorus")!;
  assert.equal(chorus.lines[0], "City Lights");
  assert.ok(a.sections.some((s) => s.lines.some((l) => l.includes("two cups"))));
  const hinglish = generateLyrics({ title: "Baarish", genre: "hinglish", seed: 2 });
  assert.ok(hinglish.sections.some((s) => s.name === "hook"));
  assert.ok(hinglish.warnings.length >= 1); // no creator images
});

test("hook generation scores short open-vowel hooks higher", () => {
  const hooks = generateHooks("Stay");
  assert.ok(hooks[0].score >= hooks[hooks.length - 1].score);
  assert.ok(hooks.every((h) => h.text.toLowerCase().includes("stay")));
});

test("whole-song validation enforces title-in-hook and cliché rules", async () => {
  const { validateLyrics } = await import("../src/index.ts");
  const good = generateLyrics({ title: "City Lights", genre: "pop", seed: 3, images: ["two cups cooling by the sink"] });
  const report = validateLyrics(good.sections, good.title);
  assert.ok(report.metrics.titleRepeatsInHook >= 2, JSON.stringify(report));
  const bad = validateLyrics(
    [{ name: "chorus", lines: ["my heart on fire", "dancing in the rain"], rhymeScheme: "AB" }],
    "City Lights",
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((i) => i.code === "title_not_in_hook"));
  assert.ok(bad.issues.some((i) => i.code === "cliche_in_hook"));
});
