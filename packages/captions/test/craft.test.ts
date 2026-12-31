import { test } from "node:test";
import assert from "node:assert/strict";
import {
  breakCaptionLines, captionCps, editedCaptionText, formatSoundCue,
  formatSpeakerCue, generateHookCaptions, getCaptionProfile,
  segmentWordsIntoCues, validateCaptionCues,
} from "../src/index.ts";
import type { CaptionWord } from "../../core-ir/src/index.ts";

test("line breaker breaks at phrase boundaries, never after articles", () => {
  const broken = breakCaptionLines("the quick brown fox jumps over the lazy dog near the river bank");
  assert.ok(broken.lines.length <= 2);
  for (const line of broken.lines) assert.ok(line.length <= 42, line);
  assert.ok(!/\b(the|a|an|of|to)$/i.test(broken.lines[0]), broken.lines.join(" / "));
  const clause = breakCaptionLines("when the rain finally stopped, we walked home through the empty city streets");
  assert.ok(clause.lines[0].endsWith("stopped,") || clause.lines.join(" ").includes("stopped,"), clause.lines.join(" / "));
});

test("line breaker respects vertical profile and pyramid shape", () => {
  const broken = breakCaptionLines("a longer caption line for vertical video", { profile: "social-vertical" });
  assert.ok(broken.lines.every((l) => l.length <= 25), broken.lines.join(" / "));
  assert.equal(getCaptionProfile("broadcast").maxCharsPerLine, 42);
  assert.equal(getCaptionProfile("social-vertical").anchorY, 0.6);
});

test("CPS and validation enforce broadcast budgets", () => {
  assert.ok(Math.abs(captionCps("1234567890", 1000) - 10) < 0.01);
  const bad = validateCaptionCues([
    { startMs: 0, endMs: 500, text: "this caption is far too fast to read comfortably at all" },
    { startMs: 400, endMs: 9000, text: "overlap and too long" },
  ]);
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((i) => i.code === "cps_too_high"));
  assert.ok(bad.issues.some((i) => i.code === "cue_overlap"));
  const good = validateCaptionCues([{ startMs: 0, endMs: 2500, text: "A calm, readable caption." }]);
  assert.equal(good.ok, true);
});

test("speaker/sound cue formatting follows Netflix style", () => {
  assert.equal(formatSpeakerCue("Maya", "I told you."), "[Maya] I told you.");
  assert.equal(formatSoundCue("[Door Slams]"), "[door slams]");
});

test("edited captions drop fillers/repeats; verbatim preserves", () => {
  assert.equal(editedCaptionText("um the the plan is, uh, ready"), "The plan is, ready");
  assert.equal(editedCaptionText("um the plan", { verbatim: true }), "um the plan");
});

test("segmentation honours sentence ends, CPS floor and shot changes", () => {
  const words: CaptionWord[] = [
    { text: "Welcome", startMs: 0, endMs: 300 }, { text: "back.", startMs: 300, endMs: 600 },
    { text: "Today", startMs: 700, endMs: 1000 }, { text: "we", startMs: 1000, endMs: 1150 },
    { text: "grade", startMs: 1150, endMs: 1500 }, { text: "skin", startMs: 1500, endMs: 1800 },
    { text: "tones.", startMs: 1800, endMs: 2200 },
  ];
  const cues = segmentWordsIntoCues(words, { profile: "broadcast" });
  assert.ok(cues[0].text.startsWith("Welcome back."), cues[0].text);
  assert.ok(cues[0].endMs - cues[0].startMs >= 833);
  assert.ok(cues.every((c) => captionCps(c.text, c.endMs - c.startMs) <= 20.5));
  const shot = segmentWordsIntoCues(words, { shotChangesMs: [650] });
  assert.ok(shot.length >= 2);
});

test("hook captions score specificity and penalise clickbait", () => {
  const hooks = generateHookCaptions({
    transcript: "I graded 300 clips in one night. You won't believe this shocking trick!!! The skin tones stayed perfect.",
    topic: "colour grading",
  });
  assert.ok(hooks.length >= 2);
  assert.ok(hooks[0].score >= hooks[hooks.length - 1].score);
  const clickbait = hooks.find((h) => /shocking/i.test(h.text));
  if (clickbait) assert.ok(clickbait.warnings.some((w) => /clickbait/.test(w)));
  assert.ok(hooks.some((h) => /\d/.test(h.text)));
});

test("segmentWordsIntoCues never overlaps the next cue (min-duration floor yields to the gap cap)", () => {
  const words = [
    { text: "Hello", startMs: 0, endMs: 100 },
    { text: "world", startMs: 150, endMs: 250 },
    { text: "again", startMs: 300, endMs: 400 },
  ];
  const cues = segmentWordsIntoCues(words, { profile: "broadcast", shotChangesMs: [150, 300] });
  assert.ok(cues.length >= 2, `expected a split, got ${cues.length}`);
  for (let i = 0; i + 1 < cues.length; i++) {
    assert.ok(cues[i].endMs <= cues[i + 1].startMs,
      `cue ${i} ends ${cues[i].endMs} after next starts ${cues[i + 1].startMs}`);
  }
});
