import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCentreStemGraph, buildDemucsCommand, buildRoformerCommand,
  buildStemMixGraph, centreChannelFilters, centreVocalIsolation,
  detectStemTools, duckStemBuffer, findExecutable, midSideStereo,
  mixStemBuffers, separateStems, type StemBuffer,
} from "../src/stems.ts";
import { decodeWav, encodeWav } from "../../music/src/wav.ts";

const SR = 48000;
const tone = (freq: number, amp: number, seconds = 1): Float32Array => {
  const out = new Float32Array(SR * seconds);
  for (let i = 0; i < out.length; i++) out[i] = Math.sin((2 * Math.PI * freq * i) / SR) * amp;
  return out;
};
const ampAt = (samples: Float32Array, freq: number): number => {
  let re = 0, im = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = (2 * Math.PI * freq * i) / SR;
    re += samples[i] * Math.cos(a); im -= samples[i] * Math.sin(a);
  }
  return (Math.hypot(re, im) * 2) / samples.length;
};

test("detection: graceful absence, PATH lookup, recommended backend", () => {
  const none = detectStemTools({ pathEnv: "/nonexistent", exists: () => false });
  assert.equal(none.demucs.available, false);
  assert.equal(none.roformer.available, false);
  assert.equal(none.centre.available, true);
  assert.equal(none.recommended, "centre");
  assert.match(none.demucs.installHint, /pip install demucs/);

  const fake = detectStemTools({
    pathEnv: "/opt/tools:/usr/bin",
    exists: (p) => p === "/opt/tools/audio-separator",
  });
  assert.equal(fake.roformer.available, true);
  assert.equal(fake.roformer.path, "/opt/tools/audio-separator");
  assert.equal(fake.recommended, "roformer");

  assert.equal(findExecutable("/bin/sh", "", (p) => p === "/bin/sh"), "/bin/sh");
  assert.equal(findExecutable("nope", "/a:/b", () => false), undefined);
});

test("demucs/roformer command builders: argv, expected outputs, model validation", () => {
  const demucs = buildDemucsCommand("/music/song.mp3", "/out", {});
  assert.equal(demucs.bin, "demucs");
  assert.deepEqual(demucs.args, ["-n", "htdemucs", "-o", "/out", "/music/song.mp3"]);
  assert.equal(demucs.expectedOutputs.vocals, "/out/htdemucs/song/vocals.wav");
  assert.equal(demucs.expectedOutputs.drums, "/out/htdemucs/song/drums.wav");
  assert.equal(demucs.expectedOutputs.bass, "/out/htdemucs/song/bass.wav");
  assert.equal(demucs.expectedOutputs.other, "/out/htdemucs/song/other.wav");

  const two = buildDemucsCommand("/music/song.wav", "/out", { twoStems: true, device: "cpu" });
  assert.ok(two.args.includes("--two-stems=vocals"));
  assert.equal(two.expectedOutputs.instrumental, "/out/htdemucs/song/no_vocals.wav");

  const six = buildDemucsCommand("/music/song.wav", "/out", { model: "htdemucs_6s" });
  assert.ok(six.expectedOutputs.guitar && six.expectedOutputs.piano);

  assert.throws(() => buildDemucsCommand("a.wav", "/out", { model: "x; rm -rf /" }), /invalid demucs model/);
  assert.throws(() => buildRoformerCommand("a.wav", "/out", { modelFilename: "../evil.ckpt" }), /invalid RoFormer/);

  const roformer = buildRoformerCommand("/music/song.wav", "/out", {});
  assert.equal(roformer.bin, "audio-separator");
  assert.deepEqual(roformer.args.slice(0, 3),
    ["/music/song.wav", "--model_filename", "model_bs_roformer_ep_317_sdr_12.9755.ckpt"]);
  assert.ok(roformer.args.includes("--output_dir"));
});

test("centre filters/graph and pure-JS mid/side isolation", () => {
  const filters = centreChannelFilters();
  assert.match(filters.vocals, /^pan=mono\|c0=0\.5\*c0\+0\.5\*c1,highpass=f=90/);
  assert.equal(filters.instrumental, "pan=stereo|c0=c0-c1|c1=c1-c0");
  assert.match(buildCentreStemGraph(), /asplit=2\[mid\]\[side\].*\[vocals\].*\[instrumental\]$/);

  // L = vocal + backing, R = vocal - backing (backing fully wide).
  const vocal = tone(440, 0.4), backing = tone(220, 0.3);
  const stereo = new Float32Array(SR * 2);
  for (let i = 0; i < SR; i++) {
    stereo[i * 2] = vocal[i] + backing[i];
    stereo[i * 2 + 1] = vocal[i] - backing[i];
  }
  const buffer: StemBuffer = { sampleRate: SR, channels: 2, samples: stereo };
  const { mid, side } = midSideStereo(buffer);
  assert.ok(ampAt(mid.samples, 440) > 0.39 && ampAt(mid.samples, 220) < 0.01, "mid = vocal");
  assert.ok(ampAt(side.samples, 220) > 0.29 && ampAt(side.samples, 440) < 0.01, "side = backing");

  const isolated = centreVocalIsolation(buffer);
  assert.equal(isolated.vocals.channels, 1);
  assert.equal(isolated.instrumental.channels, 2);
  assert.match(isolated.warnings[0], /leaks centred backing/);

  const mono = centreVocalIsolation({ sampleRate: SR, channels: 1, samples: vocal });
  assert.deepEqual([...mono.vocals.samples.slice(0, 4)], [...vocal.slice(0, 4)]);
  assert.ok(mono.instrumental.samples.every((v) => v === 0));
  assert.match(mono.warnings[0], /mono input/);
  assert.throws(() => midSideStereo({ sampleRate: SR, channels: 1, samples: vocal }), /stereo/);
});

test("mixStemBuffers: gain, mute, solo-wins, pan, mono->stereo, rate check", () => {
  const a: StemBuffer = { sampleRate: SR, channels: 1, samples: tone(440, 0.5, 0.1) };
  const b: StemBuffer = { sampleRate: SR, channels: 1, samples: tone(220, 0.5, 0.1) };
  const mixed = mixStemBuffers([
    { id: "vocals", buffer: a },
    { id: "other", buffer: b, gainDb: -6 },
  ], { channels: 1 });
  assert.ok(Math.abs(ampAt(mixed.samples, 440) - 0.5) < 0.02);
  assert.ok(Math.abs(ampAt(mixed.samples, 220) - 0.25) < 0.02, "-6dB halves amplitude");

  const muted = mixStemBuffers([
    { id: "vocals", buffer: a }, { id: "other", buffer: b, muted: true },
  ], { channels: 1 });
  assert.ok(ampAt(muted.samples, 220) < 0.01);

  const soloed = mixStemBuffers([
    { id: "vocals", buffer: a, muted: true, solo: true }, { id: "other", buffer: b },
  ], { channels: 1 });
  assert.ok(ampAt(soloed.samples, 440) > 0.4 && ampAt(soloed.samples, 220) < 0.01, "solo beats mute");

  const panned = mixStemBuffers([{ id: "vocals", buffer: a, pan: -1 }], { channels: 2 });
  const left = panned.samples.filter((_, i) => i % 2 === 0);
  const right = panned.samples.filter((_, i) => i % 2 === 1);
  assert.ok(ampAt(left, 440) > 0.6 && ampAt(right, 440) < 0.01, "hard-left pan");

  assert.throws(() => mixStemBuffers([
    { id: "x", buffer: a }, { id: "y", buffer: { ...b, sampleRate: 44100 } },
  ]), /44100Hz/);
  assert.throws(() => mixStemBuffers([]), /at least one/);
});

test("duckStemBuffer drops music under vocals, recovers in gaps", () => {
  const music: StemBuffer = { sampleRate: SR, channels: 1, samples: tone(220, 0.5, 2) };
  const vocalSamples = new Float32Array(SR * 2);
  vocalSamples.set(tone(440, 0.5, 1), SR); // vocal only in second half
  const vocal: StemBuffer = { sampleRate: SR, channels: 1, samples: vocalSamples };
  const ducked = duckStemBuffer(music, vocal, { duckDb: -12, thresholdDb: -35 });
  const rms = (buf: Float32Array, from: number, to: number) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / (to - from));
  };
  const gap = rms(ducked.samples, SR * 0.2, SR * 0.8);
  const under = rms(ducked.samples, SR * 1.4, SR * 1.9);
  assert.ok(gap > 0.3, `gap stays loud ${gap.toFixed(3)}`);
  assert.ok(under < gap * 0.4, `ducked under vocal ${under.toFixed(3)} vs ${gap.toFixed(3)}`);
});

test("buildStemMixGraph: gains, sidechain duck, mute/solo, limiter, empty", () => {
  const graph = buildStemMixGraph([
    { label: "1:a", kind: "vocals" },
    { label: "2:a", kind: "instrumental", gainDb: -3 },
    { label: "3:a", kind: "drums", muted: true },
  ], { duck: { duckDb: -9 } });
  assert.match(graph, /\[1:a\]asplit=2\[vocalmix\]\[vocalside\]/);
  assert.match(graph, /\[2:a\]\[vocalside\]sidechaincompress=threshold=0\.0316:ratio=4/);
  assert.match(graph, /\[ducked\]volume=-3dB\[stem1\]/);
  assert.match(graph, /amix=inputs=2:duration=longest:normalize=0,alimiter=/);
  assert.ok(graph.endsWith("[aout]"));
  assert.ok(!graph.includes("[3:a]"), "muted stem excluded");

  const solo = buildStemMixGraph([
    { label: "1:a", kind: "vocals", solo: true },
    { label: "2:a", kind: "instrumental" },
  ], { duck: {} });
  assert.ok(!solo.includes("sidechaincompress"), "no duck target when soloed out");
  assert.match(solo, /\[stem0\]anull,alimiter=.*\[aout\]$/);

  assert.equal(buildStemMixGraph([{ label: "1:a", kind: "vocals", muted: true }]), "");
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("separateStems: missing model falls back to centre (or throws strict), real files out",
  { skip: hasFfmpeg ? false : "ffmpeg not available" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "10x-stems-"));
    const vocal = tone(440, 0.4), backing = tone(220, 0.3);
    const stereo = new Float32Array(SR * 2);
    for (let i = 0; i < SR; i++) {
      stereo[i * 2] = vocal[i] + backing[i];
      stereo[i * 2 + 1] = vocal[i] - backing[i];
    }
    const input = join(dir, "song.wav");
    writeFileSync(input, encodeWav({ sampleRate: SR, channels: 2, samples: stereo }));
    const noTools = detectStemTools({ pathEnv: "/nonexistent", exists: () => false });

    await assert.rejects(
      separateStems(input, join(dir, "strict"), { backend: "demucs", strict: true, tools: noTools }),
      /demucs is not installed.*pip install demucs/s,
    );

    const result = await separateStems(input, join(dir, "stems"),
      { backend: "demucs", tools: noTools });
    assert.equal(result.backend, "centre", "honest backend reporting");
    assert.match(result.warnings[0], /falling back to centre/);
    assert.ok(result.stems.vocals && existsSync(result.stems.vocals));
    assert.ok(result.stems.instrumental && existsSync(result.stems.instrumental));

    const vocals = decodeWav(readFileSync(result.stems.vocals!));
    assert.equal(vocals.channels, 1);
    assert.ok(ampAt(vocals.samples, 440) > 0.35, "vocal tone isolated");
    assert.ok(ampAt(vocals.samples, 220) < 0.03, "wide backing rejected from vocals");
    const instrumental = decodeWav(readFileSync(result.stems.instrumental!));
    const instLeft = instrumental.samples.filter((_, i) => i % 2 === 0);
    assert.ok(ampAt(instLeft, 220) > 0.45, "backing in instrumental");
    assert.ok(ampAt(instLeft, 440) < 0.03, "centred vocal removed from instrumental");
  });
