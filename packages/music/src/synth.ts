/**
 * Pure-JS synth: MusicIR -> stereo float buffer / WAV.
 * Oscillators (sine/triangle/saw) with ADSR + one-pole lowpass, synthesised
 * drums (pitch-swept kick, filtered noise snare/hats), Schroeder reverb,
 * feedback delay, per-track gain/pan, soft-clip master + loudness normalise.
 */
import type { MidiNote, MusicIR, MusicTrack } from "../../core-ir/src/types.ts";
import { musicDurationBeats } from "./generate.ts";
import { midiToFreq, seededRng } from "./theory.ts";
import { encodeWav, peakLevel, rmsLevel, type AudioBuffer } from "./wav.ts";
import { velocityToFraction } from "./velocity.ts";

export interface RenderOptions {
  sampleRate?: number;          // default 44100
  tailSec?: number;             // reverb/release tail, default 1.2
  durationBeats?: number;       // default: last note end
  reverb?: number;              // wet 0..1, default 0.22
  delay?: number;               // wet 0..1, default 0.12 (dotted-8th)
  normalize?: boolean;          // default true
  targetRmsDb?: number;         // loudness target, default -15 dBFS RMS
  masterGainDb?: number;
  /** Only render these track ids (stem rendering). */
  trackIds?: string[];
}

type Wave = "sine" | "triangle" | "saw";
interface Voice { wave: Wave; attack: number; decay: number; sustain: number; release: number; cutoff: number; level: number; harmonic?: number }

function voiceFor(track: MusicTrack): Voice {
  const name = `${track.instrument ?? ""} ${track.name}`.toLowerCase();
  if (/rhodes|piano|keys/.test(name)) return { wave: "sine", attack: 0.004, decay: 0.9, sustain: 0.35, release: 0.25, cutoff: 3800, level: 0.5, harmonic: 0.35 };
  if (/string|pad|cello/.test(name)) return { wave: "saw", attack: 0.25, decay: 0.4, sustain: 0.8, release: 0.6, cutoff: 1600, level: 0.32 };
  if (/stab/.test(name)) return { wave: "saw", attack: 0.003, decay: 0.18, sustain: 0.25, release: 0.12, cutoff: 3200, level: 0.4 };
  if (/bass/.test(name)) return { wave: "triangle", attack: 0.006, decay: 0.25, sustain: 0.7, release: 0.12, cutoff: 900, level: 0.75, harmonic: 0.2 };
  if (/saw-lead|lead/.test(name) && /saw/.test(name)) return { wave: "saw", attack: 0.01, decay: 0.2, sustain: 0.65, release: 0.18, cutoff: 4200, level: 0.34 };
  return { wave: "sine", attack: 0.01, decay: 0.3, sustain: 0.6, release: 0.25, cutoff: 5000, level: 0.45, harmonic: 0.15 };
}
const isDrums = (t: MusicTrack) => /drum|perc/.test(`${t.instrument ?? ""} ${t.name}`.toLowerCase()) || t.id === "drums";

function osc(wave: Wave, phase: number): number {
  const p = phase - Math.floor(phase);
  if (wave === "sine") return Math.sin(2 * Math.PI * p);
  if (wave === "triangle") return p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
  return 2 * p - 1; // saw
}
function adsr(t: number, dur: number, v: Voice): number {
  if (t < v.attack) return t / v.attack;
  if (t < v.attack + v.decay) return 1 - (1 - v.sustain) * ((t - v.attack) / v.decay);
  if (t < dur) return v.sustain;
  const r = (t - dur) / v.release;
  return r >= 1 ? 0 : v.sustain * (1 - r) * (1 - r);
}

function renderNote(out: Float32Array, sr: number, note: MidiNote, secPerBeat: number, v: Voice, gainL: number, gainR: number): void {
  const start = Math.floor(note.startBeat * secPerBeat * sr);
  const dur = note.durationBeats * secPerBeat;
  const total = Math.floor((dur + v.release) * sr);
  const freq = midiToFreq(note.pitch);
  const vel = velocityToFraction(note.velocity);
  const alpha = 1 - Math.exp((-2 * Math.PI * v.cutoff) / sr);
  let lp = 0;
  for (let i = 0; i < total; i++) {
    const idx = (start + i) * 2;
    if (idx + 1 >= out.length) break;
    const t = i / sr;
    let s = osc(v.wave, freq * t);
    if (v.harmonic) s += v.harmonic * Math.sin(4 * Math.PI * freq * t) * Math.exp(-t * 6);
    lp += alpha * (s - lp);
    const amp = lp * adsr(t, dur, v) * vel * v.level;
    out[idx] += amp * gainL; out[idx + 1] += amp * gainR;
  }
}

function renderDrum(out: Float32Array, sr: number, note: MidiNote, secPerBeat: number, gainL: number, gainR: number): void {
  const start = Math.floor(note.startBeat * secPerBeat * sr);
  const vel = velocityToFraction(note.velocity);
  const rng = seededRng(`drum-${note.pitch}-${note.startBeat.toFixed(3)}`); // deterministic noise
  const put = (i: number, s: number) => {
    const idx = (start + i) * 2;
    if (idx + 1 < out.length) { out[idx] += s * gainL; out[idx + 1] += s * gainR; }
  };
  if (note.pitch === 36 || note.pitch === 35) { // kick: pitch sweep 140->45Hz
    let phase = 0;
    for (let i = 0; i < sr * 0.35; i++) {
      const t = i / sr, f = 45 + 95 * Math.exp(-t * 28);
      phase += f / sr;
      put(i, Math.sin(2 * Math.PI * phase) * Math.exp(-t * 11) * vel * 0.95);
    }
  } else if (note.pitch === 38 || note.pitch === 39 || note.pitch === 40) { // snare/clap: noise + body
    let lp = 0;
    for (let i = 0; i < sr * 0.22; i++) {
      const t = i / sr, noise = rng() * 2 - 1;
      lp += 0.55 * (noise - lp);
      const body = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t * 30) * 0.5;
      put(i, ((noise - lp) * 0.75 + body) * Math.exp(-t * 16) * vel * 0.7);
    }
  } else { // hats/shaker: highpassed noise, open hat rings longer
    const len = note.pitch === 46 ? 0.4 : 0.07;
    let lp = 0, prev = 0;
    for (let i = 0; i < sr * len; i++) {
      const t = i / sr, noise = rng() * 2 - 1;
      lp += 0.12 * (noise - lp);
      const hp = noise - lp;
      put(i, (hp - prev * 0.4) * Math.exp(-t * (note.pitch === 46 ? 9 : 55)) * vel * 0.42);
      prev = hp;
    }
  }
}

/** Schroeder reverb: 4 feedback combs -> 2 series allpasses, per channel. */
function reverb(samples: Float32Array, sr: number, wet: number): void {
  if (wet <= 0) return;
  const frames = samples.length / 2;
  const combMs = [29.7, 31.1, 34.5, 37.1], allpassMs = [5.0, 1.7];
  for (let ch = 0; ch < 2; ch++) {
    const combs = combMs.map((ms) => ({ buf: new Float32Array(Math.max(1, Math.round((ms / 1000) * sr))), i: 0 }));
    const aps = allpassMs.map((ms) => ({ buf: new Float32Array(Math.max(1, Math.round((ms / 1000) * sr))), i: 0 }));
    for (let f = 0; f < frames; f++) {
      const idx = f * 2 + ch, dry = samples[idx];
      let sum = 0;
      for (const c of combs) { const y = c.buf[c.i]; c.buf[c.i] = dry * 0.5 + y * 0.78; c.i = (c.i + 1) % c.buf.length; sum += y; }
      let s = sum * 0.25;
      for (const a of aps) { const y = a.buf[a.i]; const x = s; a.buf[a.i] = x + y * 0.5; a.i = (a.i + 1) % a.buf.length; s = y - x * 0.5; }
      samples[idx] = dry + s * wet;
    }
  }
}

function delayFx(samples: Float32Array, sr: number, wet: number, secPerBeat: number): void {
  if (wet <= 0) return;
  const delayFrames = Math.max(1, Math.round(secPerBeat * 0.75 * sr)); // dotted 8th
  const bufL = new Float32Array(delayFrames), bufR = new Float32Array(delayFrames);
  let i = 0;
  for (let f = 0; f < samples.length / 2; f++) {
    const l = samples[f * 2], r = samples[f * 2 + 1];
    const dl = bufL[i], dr = bufR[i];
    bufL[i] = l + dr * 0.32; bufR[i] = r + dl * 0.32; // ping-pong
    samples[f * 2] = l + dl * wet; samples[f * 2 + 1] = r + dr * wet;
    i = (i + 1) % delayFrames;
  }
}

/** Gain that loudness-normalisation would apply to this buffer (1 = none). */
function normalizationGain(audio: AudioBuffer, opts: RenderOptions): number {
  const rms = rmsLevel(audio), peak = peakLevel(audio);
  if (!(rms > 0 && peak > 0)) return 1;
  const target = Math.pow(10, (opts.targetRmsDb ?? -15) / 20);
  return Math.min(target / rms, 0.92 / peak);
}
function applyGain(audio: AudioBuffer, gain: number): void {
  if (gain === 1) return;
  for (let i = 0; i < audio.samples.length; i++) audio.samples[i] *= gain;
}

/** Render a score to a stereo float buffer. */
export function renderMusic(music: MusicIR, opts: RenderOptions = {}): AudioBuffer {
  const sr = opts.sampleRate ?? 44100;
  const secPerBeat = 60 / music.bpm;
  const beats = opts.durationBeats ?? musicDurationBeats(music);
  const frames = Math.ceil((beats * secPerBeat + (opts.tailSec ?? 1.2)) * sr);
  const samples = new Float32Array(frames * 2);
  const tracks = opts.trackIds ? music.tracks.filter((t) => opts.trackIds!.includes(t.id)) : music.tracks;
  for (const track of tracks) {
    const gain = Math.pow(10, (track.gainDb ?? 0) / 20);
    const pan = Math.max(-1, Math.min(1, track.pan ?? 0));
    const gainL = gain * Math.cos(((pan + 1) * Math.PI) / 4);
    const gainR = gain * Math.sin(((pan + 1) * Math.PI) / 4);
    const voice = voiceFor(track), drums = isDrums(track);
    for (const note of track.notes) {
      if (drums) renderDrum(samples, sr, note, secPerBeat, gainL, gainR);
      else renderNote(samples, sr, note, secPerBeat, voice, gainL, gainR);
    }
  }
  delayFx(samples, sr, opts.delay ?? 0.12, secPerBeat);
  reverb(samples, sr, opts.reverb ?? 0.22);
  // Master: soft clip, then loudness-normalise (RMS target, peak-capped).
  const master = Math.pow(10, (opts.masterGainDb ?? 0) / 20);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.tanh(samples[i] * master * 1.15);
  const audio: AudioBuffer = { sampleRate: sr, channels: 2, samples };
  if (opts.normalize !== false) applyGain(audio, normalizationGain(audio, opts));
  return audio;
}

export function renderToWav(music: MusicIR, opts: RenderOptions = {}): Uint8Array {
  return encodeWav(renderMusic(music, opts));
}

export interface Stem { trackId: string; name: string; instrument?: string; audio: AudioBuffer; wav: Uint8Array }
/**
 * Render each track solo (same length/fx settings) for stem export.
 * Stems share ONE master gain (derived from the full mix, peak-capped
 * across stems) instead of each being normalised independently, so the
 * score's mix balance survives stem export.
 */
export function renderStems(music: MusicIR, opts: RenderOptions = {}): Stem[] {
  const beats = opts.durationBeats ?? musicDurationBeats(music);
  const raw = music.tracks.map((t) =>
    renderMusic(music, { ...opts, normalize: false, trackIds: [t.id], durationBeats: beats }));
  let gain = 1;
  if (opts.normalize !== false) {
    const mix = renderMusic(music, { ...opts, normalize: false, durationBeats: beats });
    gain = normalizationGain(mix, opts);
    const stemPeak = Math.max(0, ...raw.map((a) => peakLevel(a)));
    if (stemPeak > 0) gain = Math.min(gain, 0.92 / stemPeak);
  }
  return music.tracks.map((t, i) => {
    const audio = raw[i];
    applyGain(audio, gain);
    return { trackId: t.id, name: t.name, instrument: t.instrument, audio, wav: encodeWav(audio) };
  });
}
