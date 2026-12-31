import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyDucking, audioDurationMs, changeTempo, computeDuckingEnvelope, decodeWav,
  duckingGainAt, encodeWav, exportMidi, generateMusic, importMidi, isInKey,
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
  const melody = back.tracks.find((t) => t.id === "melody")!;
  const orig = m.tracks.find((t) => t.id === "melody")!;
  assert.deepEqual(melody.notes.map((n) => n.pitch), orig.notes.map((n) => n.pitch));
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
