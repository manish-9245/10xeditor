/** WAV encode/decode (16-bit PCM write; 8/16/24/32-bit PCM + float32 read). */

/** Interleaved float samples in [-1, 1]. */
export interface AudioBuffer { sampleRate: number; channels: number; samples: Float32Array }

export function audioDurationMs(audio: AudioBuffer): number {
  return (audio.samples.length / audio.channels / audio.sampleRate) * 1000;
}
export function peakLevel(audio: AudioBuffer): number {
  let p = 0; for (const s of audio.samples) p = Math.max(p, Math.abs(s)); return p;
}
export function rmsLevel(audio: AudioBuffer): number {
  if (!audio.samples.length) return 0;
  let sum = 0; for (const s of audio.samples) sum += s * s;
  return Math.sqrt(sum / audio.samples.length);
}

export function encodeWav(audio: AudioBuffer): Uint8Array {
  const { sampleRate, channels, samples } = audio;
  const frames = Math.floor(samples.length / channels);
  const dataBytes = frames * channels * 2;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const ascii = (off: number, s: string) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  ascii(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); ascii(8, "WAVE");
  ascii(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, channels, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true); v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true); ascii(36, "data"); v.setUint32(40, dataBytes, true);
  for (let i = 0; i < frames * channels; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s < 0 ? s * 32768 : s * 32767), true);
  }
  return out;
}

export function decodeWav(bytes: Uint8Array): AudioBuffer {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (off: number, len: number) => String.fromCharCode(...bytes.subarray(off, off + len));
  if (bytes.length < 44 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") throw new Error("Not a WAV file");
  let format = 1, channels = 2, sampleRate = 44100, bits = 16, dataOff = -1, dataLen = 0;
  for (let off = 12; off + 8 <= bytes.length;) {
    const id = ascii(off, 4), size = v.getUint32(off + 4, true);
    if (id === "fmt ") {
      format = v.getUint16(off + 8, true); channels = v.getUint16(off + 10, true);
      sampleRate = v.getUint32(off + 12, true); bits = v.getUint16(off + 22, true);
    } else if (id === "data") { dataOff = off + 8; dataLen = Math.min(size, bytes.length - dataOff); break; }
    off += 8 + size + (size % 2);
  }
  if (dataOff < 0) throw new Error("WAV has no data chunk");
  const bytesPer = Math.ceil(bits / 8);
  const count = Math.floor(dataLen / bytesPer);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const o = dataOff + i * bytesPer;
    if (format === 3 && bits === 32) samples[i] = v.getFloat32(o, true);
    else if (bits === 8) samples[i] = (bytes[o] - 128) / 128;
    else if (bits === 16) samples[i] = v.getInt16(o, true) / 32768;
    else if (bits === 24) { const n = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16); samples[i] = ((n << 8) >> 8) / 8388608; }
    else if (bits === 32) samples[i] = v.getInt32(o, true) / 2147483648;
    else throw new Error(`Unsupported WAV bit depth ${bits}`);
  }
  return { sampleRate, channels, samples };
}
