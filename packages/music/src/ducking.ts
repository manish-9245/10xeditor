/** Sidechain ducking: lower music under speech segments, smoothly. */
import type { AudioBuffer } from "./wav.ts";

export interface SpeechSegment { startMs: number; endMs: number }
export interface DuckingOptions {
  duckDb?: number;      // default -12
  attackMs?: number;    // fade down, default 80
  releaseMs?: number;   // fade back up, default 350
  lookaheadMs?: number; // start ducking before speech, default 60
  hopMs?: number;       // envelope resolution, default 10
}
export interface DuckingEnvelope { hopMs: number; durationMs: number; duckDb: number; gains: Float32Array }

/** Gain envelope (linear, 1 = unity) sampled every hopMs. */
export function computeDuckingEnvelope(durationMs: number, speech: SpeechSegment[], opts: DuckingOptions = {}): DuckingEnvelope {
  const hopMs = opts.hopMs ?? 10;
  const duckDb = opts.duckDb ?? -12;
  const attack = opts.attackMs ?? 80, release = opts.releaseMs ?? 350, lookahead = opts.lookaheadMs ?? 60;
  if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error(`durationMs must be finite and >= 0, got ${durationMs}`);
  if (!Number.isFinite(hopMs) || hopMs <= 0) throw new Error(`hopMs must be finite and > 0, got ${hopMs}`);
  if (!Number.isFinite(duckDb)) throw new Error(`duckDb must be finite, got ${duckDb}`);
  for (const [name, value] of [["attackMs", attack], ["releaseMs", release], ["lookaheadMs", lookahead]] as const) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be finite and >= 0, got ${value}`);
  }
  for (const seg of speech) {
    if (!Number.isFinite(seg.startMs) || !Number.isFinite(seg.endMs) || seg.endMs < seg.startMs) {
      throw new Error(`invalid speech segment ${seg.startMs}-${seg.endMs}`);
    }
  }
  const duckGain = Math.pow(10, duckDb / 20);
  const count = Math.max(1, Math.ceil(durationMs / hopMs) + 1);
  const target = new Float32Array(count).fill(1);
  for (const seg of speech) {
    const from = Math.max(0, seg.startMs - lookahead), to = Math.min(durationMs, seg.endMs);
    for (let i = Math.floor(from / hopMs); i <= Math.ceil(to / hopMs) && i < count; i++) target[i] = duckGain;
  }
  // Smooth with asymmetric attack/release one-pole filters (forward pass is
  // enough because lookahead already starts the fade early).
  const gains = new Float32Array(count);
  let g = 1;
  for (let i = 0; i < count; i++) {
    const tau = target[i] < g ? attack : release;
    const alpha = 1 - Math.exp(-hopMs / Math.max(1, tau / 3));
    g += alpha * (target[i] - g);
    gains[i] = g;
  }
  return { hopMs, durationMs, duckDb, gains };
}

export function duckingGainAt(env: DuckingEnvelope, atMs: number): number {
  const pos = Math.max(0, atMs / env.hopMs);
  const i = Math.min(env.gains.length - 1, Math.floor(pos));
  const j = Math.min(env.gains.length - 1, i + 1);
  return env.gains[i] + (env.gains[j] - env.gains[i]) * (pos - i);
}

/** Apply an envelope (or compute one from speech segments) to a buffer. Returns a new buffer. */
export function applyDucking(audio: AudioBuffer, envOrSpeech: DuckingEnvelope | SpeechSegment[], opts: DuckingOptions = {}): AudioBuffer {
  const durationMs = (audio.samples.length / audio.channels / audio.sampleRate) * 1000;
  const env = Array.isArray(envOrSpeech) ? computeDuckingEnvelope(durationMs, envOrSpeech, opts) : envOrSpeech;
  const samples = new Float32Array(audio.samples);
  const frames = Math.floor(samples.length / audio.channels);
  for (let f = 0; f < frames; f++) {
    const g = duckingGainAt(env, (f / audio.sampleRate) * 1000);
    for (let c = 0; c < audio.channels; c++) samples[f * audio.channels + c] *= g;
  }
  return { sampleRate: audio.sampleRate, channels: audio.channels, samples };
}
