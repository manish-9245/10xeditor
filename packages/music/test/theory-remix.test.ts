import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODE_INFO, SCALES, applyArrangement, arrangementForDuration, bpmCompatibility,
  buildArrangement, cadenceClosure, camelotCode, chopPoints, compatibleKeys,
  developMotif, energyAtBar, ffmpegStretchPlan, generateMotif, generateMusic,
  grooveFor, humaniseNotes, isInKey, jazzSwingPct, keyCompatibility, mashupScore,
  motifToNotes, parseKey, planRemix, progressionFor, semitoneShiftToKey,
  sidechainSettings, swingDelayMs, transitionCost, voiceLeadProgression,
} from "../src/index.ts";

test("modes: intervals, brightness order, parsing", () => {
  assert.deepEqual(SCALES.lydian, [0, 2, 4, 6, 7, 9, 11]);
  assert.deepEqual(SCALES.phrygian, [0, 1, 3, 5, 7, 8, 10]);
  assert.ok(MODE_INFO.lydian.brightness > MODE_INFO.major.brightness);
  assert.ok(MODE_INFO.phrygian.brightness < MODE_INFO.minor.brightness);
  assert.equal(parseKey("E phrygian").mode, "phrygian");
  assert.equal(parseKey("A harmonic-minor").tonic, 9);
  assert.equal(cadenceClosure(4, 0), 1);
  assert.ok(cadenceClosure(4, 5) < 0.5); // deceptive stays open
});

test("new genres generate in-key music with progressions", () => {
  for (const genre of ["hiphop", "trap", "jazz", "folk"] as const) {
    assert.ok(progressionFor(genre).degrees.length >= 2, genre);
    const m = generateMusic({ genre, seed: 4, bars: 4 });
    for (const t of m.tracks) {
      if (t.id === "drums") continue;
      for (const n of t.notes) assert.ok(isInKey(n.pitch, m.key!), `${genre} ${n.pitch} in ${m.key}`);
    }
  }
  const trap = generateMusic({ genre: "trap", seed: 1, bars: 2 });
  const snares = trap.tracks.find((t) => t.id === "drums")!.notes.filter((n) => n.pitch === 38);
  assert.deepEqual(snares.map((n) => n.startBeat), [2, 6]); // half-time beat 3
});

test("voice leading beats root-position jumps and avoids parallel perfects", () => {
  const key = parseKey("F major");
  const degrees = [0, 2, 1, 5, 0, 2, 1, 5];
  const led = voiceLeadProgression(key, degrees, { seventh: true, strictness: 0.9 });
  assert.equal(led.chords.length, 8);
  assert.equal(led.parallelPerfects, 0);
  for (const c of led.chords) for (const p of c.pitches) assert.ok(isInKey(p, key));
  // Common tones: at least some voices hold between adjacent chords.
  let holds = 0;
  for (let i = 1; i < led.chords.length; i++) {
    const prev = new Set(led.chords[i - 1].pitches);
    holds += led.chords[i].pitches.filter((p) => prev.has(p)).length;
  }
  assert.ok(holds >= 4, `common tones ${holds}`);
  const parallel = transitionCost([48, 55], [50, 57], 1);
  assert.equal(parallel.parallels, 1);
  const m = generateMusic({ genre: "lofi", seed: 2, bars: 8, voiceLeading: true });
  for (const n of m.tracks[0].notes) assert.ok(isInKey(n.pitch, m.key!));
});

test("motif development: transforms keep identity, cadence lands on tonic degree", () => {
  const motif = generateMotif({ genre: "pop", seed: 7, chordDegrees: [0, 4, 5, 3] });
  assert.ok(motif.length >= 4);
  const developed = developMotif(motif, 16, 7);
  assert.equal(developed.length, 8);
  assert.equal(developed[0].technique, "statement");
  assert.equal(developed[developed.length - 1].technique, "return-cadence");
  const last = developed[developed.length - 1].motif;
  assert.equal(last[last.length - 1].degree, 7); // tonic, octave up
  const notes = motifToNotes(parseKey("C major"), developed);
  assert.ok(notes.length > motif.length);
  for (const n of notes) assert.ok(isInKey(n.pitch, "C major"));
});

test("groove: swing maths, jazz tempo dependence, humanisation anchored + deterministic", () => {
  assert.ok(Math.abs(swingDelayMs(90, 62) - 40) < 0.1);
  assert.equal(swingDelayMs(120, 50), 0);
  assert.ok(jazzSwingPct(90) > jazzSwingPct(220));
  assert.ok(grooveFor("lofi").lanes.snare.offsetMs > 0); // laid-back snare
  assert.ok(grooveFor("house").lanes.kick.swingPct === 50); // kick square
  const notes = [
    { pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 0.9 },
    { pitch: 38, startBeat: 1, durationBeats: 0.25, velocity: 0.85 },
    { pitch: 42, startBeat: 0.25, durationBeats: 0.25, velocity: 0.5 },
  ];
  const a = humaniseNotes(notes, { bpm: 82, genre: "lofi", seed: 3 });
  const b = humaniseNotes(notes, { bpm: 82, genre: "lofi", seed: 3 });
  assert.deepEqual(a, b);
  assert.equal(a.find((n) => n.pitch === 36)!.startBeat, 0); // beat-1 kick anchored
  assert.ok(a.find((n) => n.pitch === 38)!.startBeat > 1); // snare laid back
  assert.ok(a.find((n) => n.pitch === 42)!.startBeat > 0.25); // swung off-16th hat
});

test("arrangement: sections, energy curve, duration fit, layer filtering", () => {
  const club = buildArrangement("club");
  assert.equal(club[0].name, "dj-intro");
  assert.ok(club.every((s) => s.bars % 2 === 0));
  const drop = club.find((s) => s.name === "drop")!;
  assert.ok(energyAtBar(club, drop.startBar) > energyAtBar(club, 0));
  const fitted = arrangementForDuration("pop", 60000, 112);
  assert.equal(fitted.sections.reduce((s, x) => s + x.bars, 0), fitted.bars);
  const music = generateMusic({ genre: "house", seed: 1, bars: 32 });
  const arranged = applyArrangement(music, buildArrangement("club", 32));
  const introBass = arranged.tracks.find((t) => t.id === "bass")!.notes.filter((n) => n.startBeat < 16);
  assert.equal(introBass.length, 0); // DJ intro is drums only
  const withArr = generateMusic({ genre: "pop", seed: 1, bars: 16, arrangement: true, groove: true });
  assert.ok(withArr.tracks.every((t) => t.notes.length > 0));
});

test("camelot + harmonic mixing", () => {
  assert.equal(camelotCode("C major").code, "8B");
  assert.equal(camelotCode("A minor").code, "8A");
  assert.equal(camelotCode("F major").code, "7B");
  assert.equal(camelotCode("G minor").code, "6A");
  assert.equal(keyCompatibility("A minor", "A minor").score, 100);
  assert.equal(keyCompatibility("A minor", "C major").score, 95);
  assert.equal(keyCompatibility("A minor", "E minor").score, 90);
  assert.ok(keyCompatibility("A minor", "F# major").score < 60);
  assert.ok(compatibleKeys("A minor").some((k) => k.key === "C major"));
  assert.equal(semitoneShiftToKey("A minor", "B minor"), 2);
  assert.equal(semitoneShiftToKey("B minor", "A minor"), -2);
});

test("bpm compatibility, mashup score, stretch plans, sidechain", () => {
  assert.equal(bpmCompatibility(124, 128).verdict, "comfortable");
  assert.equal(bpmCompatibility(70, 140).verdict, "half-double");
  assert.ok(Math.abs(bpmCompatibility(120, 127.14).semitonesIfVarispeed - 1) < 0.05);
  const good = mashupScore({ key: "A minor", bpm: 124 }, { key: "C major", bpm: 126 });
  const bad = mashupScore({ key: "A minor", bpm: 90 }, { key: "F# major", bpm: 140 });
  assert.ok(good.score > bad.score);
  assert.ok(ffmpegStretchPlan({ fromBpm: 124, toBpm: 128 }).filter.startsWith("atempo="));
  assert.ok(ffmpegStretchPlan({ fromBpm: 60, toBpm: 180 }).filter.includes("atempo=2.0,atempo="));
  assert.ok(ffmpegStretchPlan({ semitones: 2, rubberband: true }).filter.includes("rubberband=pitch="));
  assert.ok(sidechainSettings(128, "pump").releaseMs > sidechainSettings(128, "transparent").releaseMs);
});

test("remix plan: structure, chops, warnings", () => {
  const plan = planRemix({ bpm: 124, key: "A minor", sourceBars: 8, targetBpm: 128, targetKey: "C major" });
  assert.equal(plan.camelot, "8A");
  assert.ok(plan.totalBars >= 64);
  assert.ok(plan.durationSec > 120);
  assert.equal(plan.chopPoints.length, 32);
  assert.ok(plan.chopPoints.every((c) => c.fadeMs >= 2 && c.fadeMs <= 5));
  assert.ok(plan.warnings.some((w) => /rights/i.test(w)));
  assert.equal(chopPoints(120, 1, "sixteenth").length, 16);
});

test("arrangement: short targets are honoured (sections collapse, bars field is truthful)", () => {
  const sum = (s: { bars: number }[]) => s.reduce((a, x) => a + x.bars, 0);
  assert.equal(sum(buildArrangement("pop", 4)), 4);
  assert.equal(sum(buildArrangement("pop", 20)), 20);
  assert.equal(sum(buildArrangement("pop", 12)), 12);
  const fitted = arrangementForDuration("pop", 8000, 120);
  assert.equal(fitted.bars, sum(fitted.sections));
  assert.equal(fitted.bars, 4);
  assert.throws(() => buildArrangement("pop", 0), /targetBars/);
  assert.throws(() => buildArrangement("pop", Number.POSITIVE_INFINITY), /targetBars/);
  assert.throws(() => arrangementForDuration("pop", 8000, 0), /bpm/);
});

test("validation guards: stretch/chop/motif reject non-finite inputs instead of hanging", () => {
  assert.throws(() => ffmpegStretchPlan({ fromBpm: 0, toBpm: 120 }), /fromBpm/);
  assert.throws(() => ffmpegStretchPlan({ fromBpm: 120, toBpm: Number.POSITIVE_INFINITY }), /toBpm/);
  assert.throws(() => chopPoints(0, 2), /bpm/);
  assert.throws(() => chopPoints(120, Number.POSITIVE_INFINITY), /bars/);
  assert.throws(() => generateMotif({ chordDegrees: [] }), /chordDegrees/);
  assert.throws(() => generateMotif({ chordDegrees: [Number.NaN] }), /chordDegrees/);
});
