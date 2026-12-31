import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSUMED_CAPABILITIES, EQ_PRESETS, REPAIR_PRESETS, applyAudioRepair,
  buildRepairChain, compressorFilter, declickFilter, deessFilter,
  dehumFilter, denoiseFilter, detectAudioRepairCapabilities,
  eqPresetFilter, getRepairPreset, limiterFilter, loudnormApplyFilter,
  loudnormMeasureFilter, parseFfmpegFilters, parseLoudnormMeasured,
  planLoudnormTwoPass, type AudioRepairCapabilities,
} from "../src/audio-repair.ts";
import { decodeWav, encodeWav, peakLevel, rmsLevel } from "../../music/src/wav.ts";

const caps = (filters: string[], model?: string): AudioRepairCapabilities => ({
  hasFfmpeg: true, filters: new Set(filters), arnndnModelPath: model,
});

test("denoise: arnndn only with model, afftdn next, anlmdn, then honest skip", () => {
  const withModel = denoiseFilter({ method: "auto" }, caps(["arnndn", "afftdn"], "/models/rnnoise.rnnn"));
  assert.equal(withModel.method, "arnndn");
  assert.match(withModel.filter, /^arnndn=m=\/models\/rnnoise\.rnnn:mix=1$/);

  const noModel = denoiseFilter({ method: "arnndn" }, caps(["arnndn", "afftdn"]));
  assert.equal(noModel.method, "afftdn");
  assert.match(noModel.warnings[0], /no readable RNNoise model/);
  assert.match(noModel.filter, /^afftdn=nr=26:nf=-34:nt=w$/);

  const strong = denoiseFilter({ strength: 1 }, caps(["afftdn"]));
  assert.match(strong.filter, /nr=44/);
  const tracked = denoiseFilter({ strength: 0.5, trackNoise: true }, caps(["afftdn"]));
  assert.match(tracked.filter, /:tn=1$/);

  const nlmeans = denoiseFilter({}, caps(["anlmdn"]));
  assert.equal(nlmeans.method, "anlmdn");
  assert.match(nlmeans.filter, /^anlmdn=s=/);

  const none = denoiseFilter({}, caps([]));
  assert.equal(none.method, "none");
  assert.equal(none.filter, "");
  assert.match(none.warnings[0], /no denoise filter/);
});

test("dehum notches mains + harmonics; declick/deess degrade with warnings", () => {
  const hum = dehumFilter({ mainsHz: 60, harmonics: 3, depthDb: 30, q: 20 });
  assert.equal(hum.filter,
    "equalizer=f=60:t=q:w=20:g=-30,equalizer=f=120:t=q:w=20:g=-30,equalizer=f=180:t=q:w=20:g=-30");
  assert.equal(dehumFilter({ harmonics: 99 }).filter.split(",").length, 8, "harmonics clamped");

  assert.match(declickFilter({ declip: true }, caps(["adeclick", "adeclip"])).filter, /^adeclip,adeclick=/);
  const noClick = declickFilter({}, caps([]));
  assert.equal(noClick.filter, "");
  assert.match(noClick.warnings[0], /adeclick not in this ffmpeg/);

  assert.match(deessFilter({ intensity: 0.5, frequencyHz: 7000 }, caps(["deesser"])).filter,
    /^deesser=i=0\.5:m=0\.55:f=0\.5$/);
  const approx = deessFilter({ intensity: 1 }, caps([]));
  assert.match(approx.filter, /^equalizer=f=6500:t=q:w=1\.2:g=-7$/);
  assert.match(approx.warnings[0], /approximation/);
});

test("EQ presets voice/podcast/music exist, scale with intensity, reject unknown", () => {
  for (const id of ["voice", "podcast", "music"] as const) {
    assert.ok(EQ_PRESETS[id].bands.length >= 3, id);
    assert.ok(eqPresetFilter(id).filter.includes("equalizer=") || eqPresetFilter(id).filter.includes("bass="));
  }
  assert.match(eqPresetFilter("voice").filter, /^highpass=f=80/);
  const half = eqPresetFilter("voice", 0.5).filter;
  assert.match(half, /g=1\.8/, "presence gain halved (3.5 -> 1.8)");
  assert.throws(() => eqPresetFilter("nope" as never), /unknown EQ preset/);
});

test("compressor/limiter convert dB correctly and limiter cannot re-clip", () => {
  assert.match(compressorFilter({ thresholdDb: -20, ratio: 4, makeupDb: 6 }).filter,
    /^acompressor=threshold=0\.1:ratio=4:attack=10:release=180:makeup=1\.995:knee=2\.83$/);
  const lim = limiterFilter({ ceilingDb: -1 }).filter;
  assert.match(lim, /^alimiter=limit=0\.8913:/);
  assert.match(lim, /level=0/, "auto-level off so ceiling holds");
});

test("repair chain order: declick -> dehum -> denoise -> EQ -> comp -> limiter last", () => {
  const built = buildRepairChain({
    declick: {}, dehum: {}, denoise: {}, deess: {}, eqPreset: "podcast",
    compressor: {}, limiter: {},
  }, ASSUMED_CAPABILITIES);
  const ids = built.steps.map((s) => s.id);
  assert.deepEqual(ids, ["declick", "dehum", "denoise", "deess", "eq", "compressor", "limiter"]);
  assert.ok(built.filter.endsWith(built.steps[built.steps.length - 1].filter));
  assert.equal(buildRepairChain({}, ASSUMED_CAPABILITIES).filter, "anull");
  for (const id of Object.keys(REPAIR_PRESETS) as (keyof typeof REPAIR_PRESETS)[]) {
    const chain = buildRepairChain(getRepairPreset(id), ASSUMED_CAPABILITIES);
    assert.ok(chain.steps.length >= 3, id);
    assert.equal(chain.steps[chain.steps.length - 1].id, "limiter", `${id} ends limited`);
  }
  // Preset copies are independent of the table.
  const tweaked = getRepairPreset("podcast");
  tweaked.eqPreset = "music";
  assert.equal(REPAIR_PRESETS.podcast.chain.eqPreset, "podcast");
});

test("loudnorm two-pass plan: measure args, measured parse, linear decision", () => {
  assert.equal(loudnormMeasureFilter({ integratedLufs: -16, truePeakDbtp: -1.5 }),
    "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json");
  const stderr = `blah\n{\n "input_i": "-30.25", "input_tp": "-18.10", "input_lra": "4.00",\n "input_thresh": "-40.25", "target_offset": "16.20"\n}\n`;
  const measured = parseLoudnormMeasured(stderr);
  assert.deepEqual(measured, {
    inputI: -30.25, inputTp: -18.1, inputLra: 4, inputThresh: -40.25, targetOffset: 16.2,
  });
  assert.equal(parseLoudnormMeasured("no json here"), undefined);

  // +16.25dB gain on -18.1dBTP peak = -1.85 <= -1 ceiling: linear OK.
  const linear = loudnormApplyFilter({}, measured!);
  assert.equal(linear.linear, true);
  assert.match(linear.filter, /measured_I=-30\.25/);
  assert.match(linear.filter, /,aresample=48000$/);
  // Hot peak forces dynamic (non-linear) normalisation.
  const dynamic = loudnormApplyFilter({}, { ...measured!, inputTp: -3 });
  assert.equal(dynamic.linear, false);
  assert.match(dynamic.filter, /linear=false/);

  const plan = planLoudnormTwoPass({
    input: "in.wav", output: "out.wav", preFilter: "afftdn=nr=26",
    target: { integratedLufs: -16 },
  });
  assert.ok(plan.measureArgs.join(" ").includes("afftdn=nr=26,loudnorm=I=-16"));
  const apply = plan.applyArgs(measured!);
  assert.ok(apply.args.join(" ").includes("afftdn=nr=26,loudnorm="), "pre-filter in both passes");
  assert.ok(apply.args.includes("pcm_s16le"));
});

test("parseFfmpegFilters reads real -filters output shape", () => {
  const sample = [
    "Filters:",
    "  T. = Timeline support",
    " TS afftdn            A->A       Denoise audio samples using FFT.",
    " .. loudnorm          A->A       EBU R128 loudness normalization",
    " TS scale             V->V       Scale the input video.",
  ].join("\n");
  const names = parseFfmpegFilters(sample);
  assert.ok(names.has("afftdn") && names.has("loudnorm") && names.has("scale"));
  assert.equal(names.size, 3);
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const SR = 48000;

function writeWav(dir: string, name: string, channels: number, samples: Float32Array): string {
  const path = join(dir, name);
  writeFileSync(path, encodeWav({ sampleRate: SR, channels, samples }));
  return path;
}
function goertzel(samples: Float32Array, freq: number, from = 0, to = samples.length): number {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * freq * i) / SR;
    re += samples[i] * Math.cos(a);
    im -= samples[i] * Math.sin(a);
  }
  return (Math.hypot(re, im) * 2) / (to - from);
}

test("ffmpeg integration: denoise cuts noise segment, keeps tone; dehum kills 50Hz",
  { skip: hasFfmpeg ? false : "ffmpeg not available" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "10x-repair-"));
    // 1s noise-only, then 1s noise + 440Hz tone.
    let seed = 7;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
    const samples = new Float32Array(SR * 2);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = rand() * 0.08 + (i > SR ? Math.sin((2 * Math.PI * 440 * i) / SR) * 0.3 : 0);
    }
    const input = writeWav(dir, "noisy.wav", 1, samples);
    const result = await applyAudioRepair(input, join(dir, "clean.wav"), {
      chain: { denoise: { strength: 0.6 } },
    });
    assert.ok(existsSync(result.path));
    const clean = decodeWav(readFileSync(result.path));
    const noiseRms = (buf: Float32Array) =>
      rmsLevel({ sampleRate: SR, channels: 1, samples: buf.subarray(SR * 0.1, SR * 0.9) });
    const before = noiseRms(samples), after = noiseRms(clean.samples);
    assert.ok(after < before * 0.65, `noise RMS ${before.toFixed(3)} -> ${after.toFixed(3)}`);
    const toneBefore = goertzel(samples, 440, SR * 1.2, SR * 1.9);
    const toneAfter = goertzel(clean.samples, 440, SR * 1.2, SR * 1.9);
    assert.ok(toneAfter > toneBefore * 0.8, `tone kept ${toneBefore.toFixed(3)} -> ${toneAfter.toFixed(3)}`);

    // Hum: loud 50Hz + 440Hz voice tone.
    const hum = new Float32Array(SR);
    for (let i = 0; i < SR; i++) {
      hum[i] = Math.sin((2 * Math.PI * 50 * i) / SR) * 0.5
        + Math.sin((2 * Math.PI * 440 * i) / SR) * 0.2;
    }
    const humIn = writeWav(dir, "hum.wav", 1, hum);
    await applyAudioRepair(humIn, join(dir, "dehum.wav"), { chain: { dehum: { mainsHz: 50 } } });
    const dehum = decodeWav(readFileSync(join(dir, "dehum.wav")));
    const humAfter = goertzel(dehum.samples, 50, SR / 2);
    assert.ok(humAfter < 0.06, `50Hz 0.5 -> ${humAfter.toFixed(3)}`);
    assert.ok(goertzel(dehum.samples, 440, SR / 2) > 0.17, "440Hz survives dehum");

    // Voice EQ preset runs end-to-end and stays under the limiter ceiling.
    const eq = await applyAudioRepair(input, join(dir, "voice.wav"), { preset: "voice-clean" });
    const voiced = decodeWav(readFileSync(eq.path));
    assert.ok(peakLevel(voiced) <= 0.9, `peak ${peakLevel(voiced).toFixed(3)}`);
    assert.ok(eq.steps.some((s) => s.id === "eq"));
  });

test("ffmpeg integration: loudnorm two-pass brings quiet tone to target",
  { skip: hasFfmpeg ? false : "ffmpeg not available" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "10x-loudnorm-"));
    const quiet = new Float32Array(SR * 2);
    for (let i = 0; i < quiet.length; i++) quiet[i] = Math.sin((2 * Math.PI * 1000 * i) / SR) * 0.02;
    const input = writeWav(dir, "quiet.wav", 1, quiet);
    const result = await applyAudioRepair(input, join(dir, "loud.wav"), {
      chain: {}, loudnorm: { integratedLufs: -14, truePeakDbtp: -1 },
    });
    assert.ok(result.loudnorm);
    assert.ok(result.loudnorm!.measured.inputI < -30, "measured quiet input");
    assert.equal(result.loudnorm!.linear, true);
    const loud = decodeWav(readFileSync(result.path));
    assert.equal(loud.sampleRate, 48000, "resampled back from loudnorm 192k");
    const rmsDb = 20 * Math.log10(rmsLevel(loud));
    // 1kHz sine at -14 LUFS has RMS near -14dBFS (K-weighting ~unity there).
    assert.ok(rmsDb > -17 && rmsDb < -11, `output RMS ${rmsDb.toFixed(1)}dBFS`);
    assert.ok(peakLevel(loud) <= 0.92, "true-peak ceiling respected");
  });

test("capability detection against the real ffmpeg",
  { skip: hasFfmpeg ? false : "ffmpeg not available" }, async () => {
    const detected = await detectAudioRepairCapabilities();
    assert.equal(detected.hasFfmpeg, true);
    assert.ok(detected.filters.has("afftdn"), "afftdn present in stock build");
    assert.equal(detected.arnndnModelPath, undefined, "no model supplied -> no arnndn claim");
    const bogus = await detectAudioRepairCapabilities({ arnndnModelPath: "/nonexistent/model.rnnn" });
    assert.equal(bogus.arnndnModelPath, undefined, "unreadable model rejected");
  });
