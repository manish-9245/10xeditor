import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyDucking, audioDurationMs, changeTempo, chordPitches, computeDuckingEnvelope,
  decodeWav, diatonicChord, duckingGainAt, encodeWav, exportMidi, generateMusic,
  importMidi, isInKey, parseKey,
  musicDurationMs, peakLevel, progressionFor, reharmonise, renderMusic,
  renderStems, renderToWav, rmsLevel, scoreToVideo, transposeMusic,
} from "../src/index.ts";

test("generation is deterministic per seed and differs across seeds", () => {
  const a = generateMusic({ genre: "lofi", seed: "vlog-1", bars: 8 });
  const b = generateMusic({ genre: "lofi", seed: "vlog-1", bars: 8 });
  const c = generateMusic({ genre: "lofi", seed: "vlog-2", bars: 8 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.tracks.find((t) => t.id === "melody")!.notes, c.tracks.find((t) => t.id === "melody")!.notes);
  assert.deepEqual(a.tracks.map((t) => t.id), ["chords", "melody", "bass", "drums"]);
  assert.equal(a.bpm, 82); assert.equal(a.key, "F major");
});

test("all pitched notes are in key, for every genre", () => {
  for (const genre of ["lofi", "pop", "cinematic", "house"] as const) {
    const m = generateMusic({ genre, seed: 42, bars: 8 });
    for (const track of m.tracks) {
      if (track.id === "drums") continue;
      for (const n of track.notes) assert.ok(isInKey(n.pitch, m.key!), `${genre} ${track.id} pitch ${n.pitch} not in ${m.key}`);
    }
    assert.ok(m.tracks.every((t) => t.notes.length > 0), genre);
  }
});

test("progressions exist per genre/mood", () => {
  assert.equal(progressionFor("pop", "happy").name, "four-chord");
  assert.equal(progressionFor("cinematic", "epic").degrees.length, 4);
  assert.ok(progressionFor("house", "dark"));
  assert.ok(progressionFor("lofi")); // default
});

test("score-to-video fits whole bars to duration and snaps hits to cuts", () => {
  const r = scoreToVideo({ durationMs: 30000, cutsMs: [0, 7500, 15000, 22100], genre: "lofi", seed: 3 });
  assert.ok(Math.abs(r.durationMs - 30000) < 60, `duration ${r.durationMs}`);
  assert.ok(r.bpm >= 70 && r.bpm <= 92, `bpm ${r.bpm}`);
  assert.equal(r.bars % 2, 0);
  assert.equal(r.hitPoints.length, 4);
  for (const h of r.hitPoints) assert.ok(Math.abs(h.offsetMs) <= 30000 / r.bars / 4, JSON.stringify(h));
  assert.ok(r.music.tracks.some((t) => t.id === "hits" && t.notes.length >= 12));
  assert.ok(Math.abs(musicDurationMs(r.music) - 30000) < 1500);
});

test("synth renders non-silent WAV with correct header and duration", () => {
  const m = generateMusic({ genre: "lofi", seed: 5, bars: 2 }); // 8 beats @82bpm = 5.85s
  const wav = renderToWav(m, { sampleRate: 22050, tailSec: 0.5 });
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), "WAVE");
  const audio = decodeWav(wav);
  assert.equal(audio.sampleRate, 22050); assert.equal(audio.channels, 2);
  assert.ok(Math.abs(audioDurationMs(audio) - (8 * 60000 / 82 + 500)) < 60, `${audioDurationMs(audio)}`);
  assert.ok(peakLevel(audio) > 0.3 && peakLevel(audio) <= 0.93, `peak ${peakLevel(audio)}`);
  assert.ok(rmsLevel(audio) > 0.03, `rms ${rmsLevel(audio)}`);
  // WAV round-trip preserves samples closely
  const again = decodeWav(encodeWav(audio));
  assert.ok(Math.abs(again.samples[1000] - audio.samples[1000]) < 0.001);
});

test("render is deterministic and stems are per-track, same length", () => {
  const m = generateMusic({ genre: "house", seed: 9, bars: 2 });
  const a = renderMusic(m, { sampleRate: 11025, tailSec: 0.2 });
  const b = renderMusic(m, { sampleRate: 11025, tailSec: 0.2 });
  assert.deepEqual(a.samples, b.samples);
  const stems = renderStems(m, { sampleRate: 11025, tailSec: 0.2 });
  assert.equal(stems.length, m.tracks.length);
  for (const s of stems) {
    assert.equal(s.audio.samples.length, a.samples.length);
    assert.equal(String.fromCharCode(...s.wav.subarray(0, 4)), "RIFF");
    assert.ok(peakLevel(s.audio) > 0.05, s.trackId);
  }
});

test("MIDI export parses back with tempo, tracks and notes", () => {
  const m = generateMusic({ genre: "pop", seed: 11, bars: 4 });
  const bytes = exportMidi(m);
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), "MThd");
  assert.equal((bytes[8] << 8) | bytes[9], 1); // format 1
  const back = importMidi(bytes);
  assert.ok(Math.abs(back.bpm - m.bpm) < 0.1, `${back.bpm} vs ${m.bpm}`);
  assert.equal(back.tracks.length, m.tracks.length);
  const total = (x: typeof m) => x.tracks.reduce((s, t) => s + t.notes.length, 0);
  assert.equal(total(back), total(m));
  // Every track: pitch, timing, duration and velocity survive within MIDI
  // quantization (480 ppq ticks; velocity as integer 0-127).
  for (const orig of m.tracks) {
    const roundTripped = back.tracks.find((t) => t.id === orig.id)!;
    assert.ok(roundTripped, orig.id);
    assert.equal(roundTripped.notes.length, orig.notes.length, orig.id);
    const byStart = (a: typeof orig.notes[number], b: typeof orig.notes[number]) =>
      a.startBeat - b.startBeat || a.pitch - b.pitch;
    const a = [...orig.notes].sort(byStart), b = [...roundTripped.notes].sort(byStart);
    a.forEach((note, i) => {
      assert.equal(b[i].pitch, note.pitch, `${orig.id} pitch ${i}`);
      assert.ok(Math.abs(b[i].startBeat - note.startBeat) <= 1 / 480 + 1e-9,
        `${orig.id} start ${i}: ${b[i].startBeat} vs ${note.startBeat}`);
      assert.ok(Math.abs(b[i].durationBeats - note.durationBeats) <= 2 / 480 + 1e-9,
        `${orig.id} duration ${i}: ${b[i].durationBeats} vs ${note.durationBeats}`);
      const expectedVel = note.velocity === undefined ? Math.round(0.8 * 127)
        : note.velocity > 1 ? note.velocity : Math.round(note.velocity * 127);
      assert.ok(Math.abs((b[i].velocity ?? 0) - expectedVel) <= 1,
        `${orig.id} velocity ${i}: ${b[i].velocity} vs ${expectedVel}`);
    });
  }
  assert.ok(back.tracks.find((t) => t.id === "drums")!.instrument === "drums");
});

test("ducking envelope dips under speech and recovers; apply lowers level", () => {
  const env = computeDuckingEnvelope(4000, [{ startMs: 1000, endMs: 2000 }], { duckDb: -12 });
  assert.ok(duckingGainAt(env, 200) > 0.95);
  assert.ok(duckingGainAt(env, 1500) < 0.3, `${duckingGainAt(env, 1500)}`);
  assert.ok(duckingGainAt(env, 3900) > 0.9);
  const audio = { sampleRate: 1000, channels: 1, samples: new Float32Array(4000).fill(0.8) };
  const ducked = applyDucking(audio, [{ startMs: 1000, endMs: 2000 }]);
  assert.ok(ducked.samples[1500] < 0.25);
  assert.ok(ducked.samples[200] > 0.7);
  assert.ok(Math.abs(audio.samples[1500] - 0.8) < 1e-6); // input untouched
});

test("remix: transpose keeps drums, tempo scales duration, reharmonise changes chords in key", () => {
  const m = generateMusic({ genre: "lofi", seed: 2, bars: 4 });
  const up = transposeMusic(m, 2);
  assert.equal(up.key, "G major");
  assert.deepEqual(up.tracks.find((t) => t.id === "drums")!.notes, m.tracks.find((t) => t.id === "drums")!.notes);
  assert.equal(up.tracks[0].notes[0].pitch, m.tracks[0].notes[0].pitch + 2);
  const fast = changeTempo(m, 1.5, { factor: true });
  assert.ok(Math.abs(musicDurationMs(fast) - musicDurationMs(m) / 1.5) < 1);
  const reh = reharmonise(m, { genre: "pop", mood: "sad" });
  assert.notDeepEqual(reh.tracks[0].notes.map((n) => n.pitch), m.tracks[0].notes.map((n) => n.pitch));
  assert.equal(reh.tracks[0].notes.length, m.tracks[0].notes.length);
  for (const n of reh.tracks[0].notes) assert.ok(isInKey(n.pitch, reh.key!));
});

test("velocity: MIDI 0-127 and legacy fractions render with dynamics intact", () => {
  const score = (velocity: number) => ({
    bpm: 120, key: "C major", timeSignature: [4, 4] as [number, number],
    tracks: [
      { id: "melody", name: "Melody", kind: "midi" as const, instrument: "piano",
        notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity }] },
      { id: "drums", name: "Drums", kind: "midi" as const, instrument: "drums",
        notes: [{ pitch: 36, startBeat: 0, durationBeats: 0.25, velocity }] },
    ],
  });
  const opts = { sampleRate: 8000, tailSec: 0.1, normalize: false, reverb: 0, delay: 0 };
  const quiet = peakLevel(renderMusic(score(32), opts));
  const loud = peakLevel(renderMusic(score(127), opts));
  const fraction = peakLevel(renderMusic(score(1), opts));
  assert.ok(quiet > 0 && quiet < loud * 0.6, `quiet ${quiet} loud ${loud}`);
  assert.ok(Math.abs(fraction - loud) < 0.05, `fraction ${fraction} vs MIDI127 ${loud}`);
  // Export does not re-scale MIDI velocities past 127.
  const back = importMidi(exportMidi(score(64)));
  assert.equal(back.tracks[0].notes[0].velocity, 64);
});

test("stems share one master gain and keep mix balance", () => {
  const m = {
    bpm: 120, key: "C major", timeSignature: [4, 4] as [number, number],
    tracks: [
      { id: "loud", name: "Loud", kind: "midi" as const, instrument: "piano", gainDb: 0,
        notes: [{ pitch: 60, startBeat: 0, durationBeats: 2, velocity: 127 }] },
      { id: "quiet", name: "Quiet", kind: "midi" as const, instrument: "piano", gainDb: -24,
        notes: [{ pitch: 64, startBeat: 0, durationBeats: 2, velocity: 127 }] },
    ],
  };
  const stems = renderStems(m, { sampleRate: 8000, tailSec: 0.1, reverb: 0, delay: 0 });
  const [loud, quiet] = stems.map((s) => rmsLevel(s.audio));
  assert.ok(quiet < loud * 0.25, `quiet stem rms ${quiet} vs loud ${loud}`);
});

test("pentatonic keys generate in-key without hanging; bars validated", () => {
  for (const key of ["C major-pentatonic", "A minor-pentatonic"]) {
    const m = generateMusic({ genre: "pop", key, seed: 4, bars: 8 });
    for (const track of m.tracks) {
      if (track.id === "drums") continue;
      for (const n of track.notes) assert.ok(isInKey(n.pitch, key), `${key} ${track.id} ${n.pitch}`);
    }
    const fitted = scoreToVideo({ durationMs: 20000, genre: "pop", key, seed: 2 });
    assert.ok(fitted.music.tracks.length > 0);
    const parsed = parseKey(key);
    for (const degree of [0, 5, 6, -1]) {
      for (const pitch of chordPitches(parsed, diatonicChord(parsed, degree))) {
        assert.ok(isInKey(pitch, key), `${key} degree ${degree} pitch ${pitch}`);
      }
    }
  }
  assert.throws(() => generateMusic({ bars: Number.NaN }), /bars/);
  assert.throws(() => generateMusic({ bars: Number.POSITIVE_INFINITY }), /bars/);
});

test("score-to-video keeps exact bpm in range; endpoint cuts reported exactly", () => {
  const exactDuration = (10 * 4 * 60000) / 80.0045; // 10 bars at 80.0045 bpm
  const r = scoreToVideo({ durationMs: exactDuration, bpmRange: [80.004, 80.005], targetBpm: 80.0045, genre: "lofi", seed: 1 });
  assert.ok(r.bpm >= 80.004 && r.bpm <= 80.005, `bpm ${r.bpm}`);
  assert.ok(Math.abs(r.durationMs - exactDuration) < 1e-6, `duration ${r.durationMs}`);
  const end = scoreToVideo({ durationMs: 16000, cutsMs: [15900, 16000], genre: "pop", seed: 1 });
  const endpoint = end.hitPoints[end.hitPoints.length - 1];
  assert.equal(endpoint.kind, "endpoint");
  assert.equal(endpoint.atMs, 16000);
  assert.ok(Math.abs(endpoint.offsetMs) <= 100);
  // No accent note is placed at/after the final bar line.
  const hits = end.music.tracks.find((t) => t.id === "hits");
  assert.ok(!hits || hits.notes.every((n) => n.startBeat < end.bars * 4));
});

test("reharmonise: empty degrees, event grouping, meter, pitch clamps", () => {
  const pop = generateMusic({ genre: "pop", seed: 3, bars: 2 });
  assert.throws(() => reharmonise(pop, { degrees: [] }), /degrees/);
  const reh = reharmonise(pop, { degrees: [0] });
  const chords = reh.tracks.find((t) => t.id === "chords")!;
  // Pop comping strikes on every quarter: each event keeps its own voicing
  // shape (same note count per start beat as the original).
  const counts = (notes: typeof chords.notes) => {
    const map = new Map<number, number>();
    for (const n of notes) map.set(n.startBeat, (map.get(n.startBeat) ?? 0) + 1);
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  };
  assert.deepEqual(counts(chords.notes), counts(pop.tracks.find((t) => t.id === "chords")!.notes));
  assert.ok(chords.notes.every((n) => n.pitch >= 0 && n.pitch <= 127));

  // 3/4 score: bar 2 starts at beat 3, bass root follows there.
  const waltz = {
    bpm: 120, key: "C major", timeSignature: [3, 4] as [number, number],
    tracks: [
      { id: "chords", name: "Chords", kind: "midi" as const, instrument: "piano", notes: [
        { pitch: 60, startBeat: 0, durationBeats: 3, velocity: 80 },
        { pitch: 64, startBeat: 0, durationBeats: 3, velocity: 80 },
        { pitch: 67, startBeat: 0, durationBeats: 3, velocity: 80 },
        { pitch: 60, startBeat: 3, durationBeats: 3, velocity: 80 },
        { pitch: 64, startBeat: 3, durationBeats: 3, velocity: 80 },
        { pitch: 67, startBeat: 3, durationBeats: 3, velocity: 80 },
      ] },
      { id: "bass", name: "Bass", kind: "midi" as const, instrument: "upright-bass", notes: [
        { pitch: 0, startBeat: 3, durationBeats: 1, velocity: 80 },
        { pitch: 127, startBeat: 0, durationBeats: 1, velocity: 80 },
      ] },
    ],
  };
  const rehWaltz = reharmonise(waltz, { degrees: [0, 4] }); // bar2 -> G
  const bass = rehWaltz.tracks.find((t) => t.id === "bass")!;
  assert.equal(bass.notes.find((n) => n.startBeat === 3)!.pitch % 12, 7); // G
  assert.ok(bass.notes.every((n) => n.pitch >= 0 && n.pitch <= 127));

  // Low-register chords cannot go below MIDI 0.
  const low = structuredClone(waltz);
  low.tracks[0].notes = low.tracks[0].notes.map((n) => ({ ...n, pitch: n.pitch - 60 }));
  assert.ok(reharmonise(low, { degrees: [6] }).tracks[0].notes.every((n) => n.pitch >= 0));
});

test("ducking options are validated", () => {
  assert.throws(() => computeDuckingEnvelope(1000, [], { hopMs: 0 }), /hopMs/);
  assert.throws(() => computeDuckingEnvelope(1000, [], { duckDb: Number.NaN }), /duckDb/);
  assert.throws(() => computeDuckingEnvelope(1000, [], { attackMs: Number.NaN }), /attackMs/);
  assert.throws(() => computeDuckingEnvelope(Number.NaN, []), /durationMs/);
  assert.throws(() => computeDuckingEnvelope(1000, [{ startMs: 5, endMs: 1 }]), /speech segment/);
});

test("MIDI import: first tempo wins, format-0 channels split (drums kept)", () => {
  // Hand-built format-0 file: two tempo events, notes on ch0 + ch9.
  const vlq = (v: number) => v < 128 ? [v] : [0x80 | (v >> 7), v & 0x7f];
  const events: number[] = [
    0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20,          // tempo 500000us = 120bpm
    0, 0xff, 0x51, 3, 0x03, 0xd0, 0x90,          // tempo 250000us = 240bpm (ignored)
    0, 0x90, 60, 100,                            // ch0 note on
    0, 0x99, 36, 110,                            // ch9 drum on
    ...vlq(480), 0x80, 60, 0,
    0, 0x89, 36, 0,
    0, 0xff, 0x2f, 0,
  ];
  const bytes = new Uint8Array([
    ..."MThd".split("").map((c) => c.charCodeAt(0)), 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0,
    ..."MTrk".split("").map((c) => c.charCodeAt(0)),
    (events.length >>> 24) & 255, (events.length >>> 16) & 255,
    (events.length >>> 8) & 255, events.length & 255,
    ...events,
  ]);
  const m = importMidi(bytes);
  assert.equal(m.bpm, 120);
  assert.equal(m.tracks.length, 2);
  const drums = m.tracks.find((t) => t.instrument === "drums")!;
  assert.deepEqual(drums.notes.map((n) => n.pitch), [36]);
  const melodic = m.tracks.find((t) => t.instrument !== "drums")!;
  assert.deepEqual(melodic.notes.map((n) => [n.pitch, n.velocity]), [[60, 100]]);
});
