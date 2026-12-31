import { test } from "node:test";
import assert from "node:assert/strict";
import {
  arrangementForDuration, bpmCompatibility, buildArrangement, changeTempo,
  chopPoints, chordPitches, diatonicChord, developMotif, energyAtBar,
  ffmpegStretchPlan, generateMotif, generateMusic, isInKey, motifToNotes,
  parseCamelot, parseKey, planRemix, scaleDegreePitch, sidechainSettings,
  transposeMusic,
} from "../src/index.ts";

// Every case here previously hung (infinite loop), produced NaN/Infinity
// output, or crashed with an opaque TypeError. They must fail fast.
test("chopPoints validates bpm/bars/division instead of hanging", () => {
  assert.throws(() => chopPoints(120, Number.POSITIVE_INFINITY), /bars/);
  assert.throws(() => chopPoints(0, 8), /bpm/);
  assert.throws(() => chopPoints(Number.NaN, 8), /bpm/);
  assert.throws(() => chopPoints(120, -1), /bars/);
  assert.throws(() => chopPoints(120, 8, "eighth" as never), /division/);
  assert.throws(() => chopPoints(120, 100_000, "sixteenth"), /200000/);
  assert.equal(chopPoints(120, 1, "sixteenth").length, 16);
  assert.throws(() => planRemix({ bpm: 0, key: "A minor" }), /bpm/);
  assert.throws(() => planRemix({ bpm: 120, key: "A minor", sourceBars: Number.NaN }), /sourceBars/);
});

test("harmonic helpers validate bpm/semitones (atempo chain cannot hang)", () => {
  assert.throws(() => bpmCompatibility(0, 120), /sourceBpm/);
  assert.throws(() => bpmCompatibility(120, Number.POSITIVE_INFINITY), /targetBpm/);
  assert.throws(() => ffmpegStretchPlan({ fromBpm: 0, toBpm: 120 }), /fromBpm/);
  assert.throws(() => ffmpegStretchPlan({ fromBpm: 120, toBpm: 0 }), /toBpm/);
  assert.throws(() => ffmpegStretchPlan({ semitones: Number.NaN }), /semitones/);
  assert.throws(() => ffmpegStretchPlan({ semitones: 100 }), /semitones/);
  assert.throws(() => sidechainSettings(0, "pump"), /bpm/);
  assert.throws(() => parseCamelot(8 as never), /Camelot/);
  assert.ok(ffmpegStretchPlan({ fromBpm: 60, toBpm: 180 }).filter.includes("atempo="));
});

test("melody helpers validate motif inputs", () => {
  assert.throws(() => generateMotif({ chordDegrees: [] }), /chordDegrees/);
  assert.throws(() => generateMotif({ chordDegrees: [0, Number.NaN] }), /chordDegrees/);
  assert.throws(() => generateMotif({ chordDegrees: [0], density: Number.NaN }), /density/);
  const motif = generateMotif({ chordDegrees: [0, 4, 5, 3], seed: 3 });
  assert.throws(() => developMotif(motif, Number.POSITIVE_INFINITY), /bars/);
  assert.throws(() => developMotif(motif, -2), /bars/);
  assert.ok(developMotif(motif, 16, 3).length > 0);
  // Out-of-range tonic used to loop forever searching for the pitch class.
  const badKey = { ...parseKey("C major"), tonic: 99 };
  assert.throws(() => motifToNotes(badKey, [{ motif, bar: 0 }]), /tonic/);
});

test("arrangement helpers validate form/bars/duration", () => {
  assert.throws(() => buildArrangement("bogus" as never), /form/);
  assert.throws(() => buildArrangement("toString" as never), /form/);
  assert.throws(() => buildArrangement("pop", Number.POSITIVE_INFINITY), /targetBars/);
  assert.throws(() => buildArrangement("pop", Number.NaN), /targetBars/);
  assert.throws(() => arrangementForDuration("pop", 60_000, 0), /bpm/);
  assert.throws(() => arrangementForDuration("pop", Number.POSITIVE_INFINITY, 120), /durationMs/);
  assert.throws(() => energyAtBar([], 0), /sections/);
  assert.ok(buildArrangement("pop", 32).length > 0);
});

test("pentatonic key spellings parse and generate in-key", () => {
  assert.equal(parseKey("A minor pentatonic").mode, "minor-pentatonic");
  assert.equal(parseKey("C pentatonic").mode, "major-pentatonic");
  assert.equal(parseKey("C major pentatonic").mode, "major-pentatonic");
  assert.equal(parseKey("A harmonic minor").mode, "harmonic-minor");
  assert.equal(parseKey("C major-pentatonic").mode, "major-pentatonic");
  for (const key of ["C major-pentatonic", "A minor pentatonic"]) {
    const music = generateMusic({ genre: "pop", key, seed: 4, bars: 4 });
    for (const track of music.tracks) {
      if (track.id === "drums") continue;
      for (const note of track.notes) {
        assert.ok(isInKey(note.pitch, key), `${key} pitch ${note.pitch} out of key`);
      }
    }
  }
});

test("theory/generate/remix numeric guards", () => {
  const key = parseKey("C major");
  assert.throws(() => chordPitches(key, diatonicChord(key, 0), Number.NaN), /centre/);
  assert.throws(() => scaleDegreePitch(60, 1.5, "major"), /degree/);
  assert.throws(() => scaleDegreePitch(60, 0, "toString" as never), /mode/);
  assert.throws(() => generateMusic({ genre: "bogus" as never }), /genre/);
  assert.throws(() => generateMusic({ bars: 100_000 }), /bars/);
  assert.throws(() => generateMusic({ bpm: Number.POSITIVE_INFINITY }), /bpm/);
  const music = generateMusic({ genre: "lofi", seed: 1, bars: 2 });
  assert.throws(() => transposeMusic(music, Number.NaN), /semitones/);
  assert.throws(() => changeTempo(music, Number.POSITIVE_INFINITY), /bpm/);
  assert.throws(() => changeTempo(music, 0, { factor: true }), /bpm/);
});
