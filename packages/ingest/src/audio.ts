/**
 * Audio extraction from local video/audio files (ffmpeg, argv only) and
 * stem-ready handoff descriptors for the music package.
 */
import { FFMPEG, assertReadableFile, ensureParentDir, hasFfmpeg, probe, run } from "../../engine/src/index.ts";
import { IngestError, type Provenance } from "./types.ts";
import type { AudioFormat } from "./ytdlp.ts";

// Explicit muxer per format: ffmpeg otherwise guesses the container from
// the output filename, so "out.bin" (or a mismatched extension) fails or
// silently writes a different container than the caller asked for.
const CODECS: Record<AudioFormat, string[]> = {
  mp3: ["-codec:a", "libmp3lame", "-q:a", "2", "-f", "mp3"],
  m4a: ["-codec:a", "aac", "-b:a", "192k", "-f", "ipod"],
  wav: ["-codec:a", "pcm_s16le", "-f", "wav"],
};

export interface ExtractAudioResult {
  path: string;
  format: AudioFormat;
  durationMs: number;
  sampleRate?: number;
  /** Handoff for music stem separation / remix (Demucs-style adapter). */
  stemHandoff: { inputPath: string; suggestedStems: string[]; provenance?: Provenance };
}

export async function extractAudio(
  inputPath: string,
  outputPath: string,
  format: AudioFormat = "wav",
  provenance?: Provenance,
): Promise<ExtractAudioResult> {
  // Own-property check: `in` also matches inherited names ("toString",
  // "constructor"), which would spread a function into ffmpeg argv.
  if (!Object.hasOwn(CODECS, format)) throw new IngestError("invalid_option", "audio format must be mp3|m4a|wav");
  if (!(await hasFfmpeg())) throw new IngestError("ffmpeg_missing", "ffmpeg is required for audio extraction");
  const src = await assertReadableFile(inputPath);
  const srcProbe = await probe(src);
  if (!srcProbe.hasAudio) throw new IngestError("no_audio", `"${src}" has no audio stream to extract`);
  const out = await ensureParentDir(outputPath);
  await run(FFMPEG, ["-hide_banner", "-y", "-i", src, "-vn", ...CODECS[format], out], { timeoutMs: 30 * 60_000 });
  const p = await probe(out);
  return {
    path: out, format, durationMs: p.durationMs,
    sampleRate: p.streams.find((s) => s.codecType === "audio")?.sampleRate,
    stemHandoff: { inputPath: out, suggestedStems: ["vocals", "drums", "bass", "other"], provenance },
  };
}
