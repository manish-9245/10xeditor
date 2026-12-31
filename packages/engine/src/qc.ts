/**
 * QC pass over a rendered file: EBU R128 loudness (loudnorm analysis +
 * astats peaks), black-frame detection, silence detection, and a pure
 * caption safe-area / reading-speed check. Parsers are exported separately
 * so they can be unit-tested without ffmpeg.
 */
import { FFMPEG, assertReadableFile, probe, run } from "./ffmpeg.ts";
import { collectCaptions } from "./render.ts";
import type { TimelineIR } from "../../core-ir/src/types.ts";

export interface Segment { startMs: number; endMs: number; durationMs: number }

export interface Loudness {
  integratedLufs?: number; truePeakDbtp?: number; loudnessRangeLu?: number;
  thresholdLufs?: number; rmsDb?: number; peakDb?: number;
}

export interface QcIssue { code: string; severity: "error" | "warning"; message: string }

export interface QcReport {
  path: string; durationMs: number; width?: number; height?: number;
  hasVideo: boolean; hasAudio: boolean;
  loudness: Loudness;
  blackSegments: Segment[];
  silenceSegments: Segment[];
  captionIssues: QcIssue[];
  issues: QcIssue[];
  pass: boolean;
}

export interface QcOptions {
  /** Target integrated loudness; warn outside ±tolerance. Default -14 LUFS ±2 (social). */
  targetLufs?: number; loudnessToleranceLu?: number;
  maxTruePeakDbtp?: number;
  blackMinDurationSec?: number;
  silenceNoiseDb?: number; silenceMinDurationSec?: number;
  captions?: { text: string; startMs: number; endMs: number }[];
  timeline?: TimelineIR;
  width?: number; height?: number;
  signal?: AbortSignal;
}

/** Parse the JSON block loudnorm prints (print_format=json) from stderr. */
export function parseLoudnorm(stderr: string): Loudness {
  const match = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
  if (!match) return {};
  try {
    const j = JSON.parse(match[0]) as Record<string, string>;
    const num = (v: string | undefined) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    return {
      integratedLufs: num(j.input_i),
      truePeakDbtp: num(j.input_tp),
      loudnessRangeLu: num(j.input_lra),
      thresholdLufs: num(j.input_thresh),
    };
  } catch { return {}; }
}

/** Parse overall RMS/peak from astats metadata output. */
export function parseAstats(stderr: string): { rmsDb?: number; peakDb?: number } {
  // astats prints per-channel then "Overall"; take the last values seen.
  const rms = [...stderr.matchAll(/RMS level dB:\s*(-?[\d.]+|-inf)/g)];
  const peak = [...stderr.matchAll(/Peak level dB:\s*(-?[\d.]+|-inf)/g)];
  const val = (m: RegExpMatchArray | undefined) => {
    if (!m) return undefined;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : undefined;
  };
  return { rmsDb: val(rms[rms.length - 1]), peakDb: val(peak[peak.length - 1]) };
}

export function parseBlackdetect(stderr: string): Segment[] {
  const out: Segment[] = [];
  for (const m of stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)) {
    out.push({
      startMs: Math.round(Number(m[1]) * 1000),
      endMs: Math.round(Number(m[2]) * 1000),
      durationMs: Math.round(Number(m[3]) * 1000),
    });
  }
  return out;
}

export function parseSilencedetect(stderr: string, totalMs?: number): Segment[] {
  const out: Segment[] = [];
  let start: number | undefined;
  for (const line of stderr.split("\n")) {
    const s = line.match(/silence_start:\s*([\d.]+)/);
    const e = line.match(/silence_end:\s*([\d.]+)(?:\s*\|\s*silence_duration:\s*([\d.]+))?/);
    if (s) start = Number(s[1]);
    if (e && start !== undefined) {
      const end = Number(e[1]);
      out.push({ startMs: Math.round(start * 1000), endMs: Math.round(end * 1000), durationMs: Math.round((end - start) * 1000) });
      start = undefined;
    }
  }
  if (start !== undefined && totalMs !== undefined) {
    out.push({ startMs: Math.round(start * 1000), endMs: totalMs, durationMs: totalMs - Math.round(start * 1000) });
  }
  return out;
}

export interface CaptionCueInput { text: string; startMs: number; endMs: number }

/**
 * Pure caption safe-area check. Estimates rendered width from character
 * count (0.52em average glyph) at the renderer's font size (4.5% of
 * height), wraps at the 6% side margins, and flags cues that need more
 * than 2 lines, run faster than 20 chars/sec, are too short to read,
 * overlap, or have non-positive duration.
 */
export function captionSafeAreaCheck(
  cues: CaptionCueInput[], width: number, height: number,
  opts: { maxCharsPerSec?: number; maxLines?: number } = {},
): QcIssue[] {
  const issues: QcIssue[] = [];
  const maxCps = opts.maxCharsPerSec ?? 20;
  const maxLines = opts.maxLines ?? 2;
  const fontSize = Math.max(14, height * 0.045);
  const usableWidth = width * 0.88; // 6% margins each side, as in captionsToAss
  const charsPerLine = Math.max(1, Math.floor(usableWidth / (fontSize * 0.52)));
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs);
  sorted.forEach((cue, i) => {
    const label = `caption ${i + 1} ("${cue.text.slice(0, 32)}")`;
    const durationMs = cue.endMs - cue.startMs;
    if (durationMs <= 0) {
      issues.push({ code: "caption_duration", severity: "error", message: `${label} has non-positive duration` });
      return;
    }
    const lines = Math.ceil(cue.text.trim().length / charsPerLine);
    if (lines > maxLines) {
      issues.push({ code: "caption_safe_area", severity: "warning", message: `${label} needs ~${lines} lines at ${width}x${height} (safe area allows ${maxLines}); shorten or split it` });
    }
    const cps = cue.text.trim().length / (durationMs / 1000);
    if (cps > maxCps) {
      issues.push({ code: "caption_reading_speed", severity: "warning", message: `${label} runs at ${cps.toFixed(1)} chars/sec (max ${maxCps})` });
    }
    if (durationMs < 800) {
      issues.push({ code: "caption_too_short", severity: "warning", message: `${label} is on screen for only ${durationMs}ms` });
    }
    const next = sorted[i + 1];
    if (next && next.startMs < cue.endMs) {
      issues.push({ code: "caption_overlap", severity: "warning", message: `${label} overlaps the next caption` });
    }
  });
  return issues;
}

/**
 * Pure loudness gate. A missing loudnorm measurement on a file with audio
 * is an error, not a silent pass. The dBTP check uses true peak only:
 * `peakDb` is a sample peak (dBFS), reported separately, never as dBTP.
 */
export function loudnessIssues(
  loudness: Loudness,
  opts: { hasAudio: boolean; targetLufs?: number; loudnessToleranceLu?: number; maxTruePeakDbtp?: number },
): QcIssue[] {
  const issues: QcIssue[] = [];
  if (!opts.hasAudio) return issues;
  const target = opts.targetLufs ?? -14;
  const tolerance = opts.loudnessToleranceLu ?? 2;
  if (loudness.integratedLufs === undefined || !Number.isFinite(loudness.integratedLufs)) {
    issues.push({ code: "loudness_unmeasured", severity: "error",
      message: "loudnorm produced no integrated loudness measurement; QC cannot pass without a LUFS reading" });
  } else if (Math.abs(loudness.integratedLufs - target) > tolerance) {
    issues.push({ code: "loudness_off_target", severity: "warning",
      message: `integrated loudness ${loudness.integratedLufs.toFixed(1)} LUFS is outside ${target}\u00b1${tolerance} LUFS` });
  }
  const maxPeak = opts.maxTruePeakDbtp ?? -1;
  if (loudness.truePeakDbtp !== undefined && loudness.truePeakDbtp > maxPeak) {
    issues.push({ code: "true_peak_hot", severity: "warning",
      message: `true peak ${loudness.truePeakDbtp.toFixed(1)} dBTP exceeds ${maxPeak} dBTP` });
  } else if (loudness.truePeakDbtp === undefined
      && loudness.peakDb !== undefined && loudness.peakDb > maxPeak) {
    issues.push({ code: "sample_peak_hot", severity: "warning",
      message: `sample peak ${loudness.peakDb.toFixed(1)} dBFS exceeds ${maxPeak} dBFS (true peak not measured)` });
  }
  return issues;
}

export async function runQc(path: string, opts: QcOptions = {}): Promise<QcReport> {
  const p = await assertReadableFile(path);
  const info = await probe(p, { signal: opts.signal });
  const issues: QcIssue[] = [];
  let loudness: Loudness = {};
  let blackSegments: Segment[] = [];
  let silenceSegments: Segment[] = [];

  if (info.hasAudio) {
    // One pass. Measuring filters (astats, silencedetect) run BEFORE
    // loudnorm: loudnorm gain-stages toward its -24 LUFS default, which
    // would corrupt silence/peak measurements of the original audio.
    // loudnorm still reports input_* analysis of the stream it receives.
    const noise = opts.silenceNoiseDb ?? -45;
    const minSilence = opts.silenceMinDurationSec ?? 1;
    const { stderr } = await run(FFMPEG, [
      "-v", "info", "-i", p, "-vn",
      "-af", `astats=metadata=1:reset=0,silencedetect=noise=${noise}dB:d=${minSilence},loudnorm=print_format=json`,
      "-f", "null", "-",
    ], { signal: opts.signal });
    loudness = { ...parseLoudnorm(stderr), ...parseAstats(stderr) };
    silenceSegments = parseSilencedetect(stderr, info.durationMs);
  } else {
    issues.push({ code: "no_audio", severity: "error", message: "file has no audio stream" });
  }

  if (info.hasVideo) {
    const minBlack = opts.blackMinDurationSec ?? 0.5;
    const { stderr } = await run(FFMPEG, [
      "-v", "info", "-i", p, "-an",
      "-vf", `blackdetect=d=${minBlack}:pic_th=0.98:pix_th=0.10`,
      "-f", "null", "-",
    ], { signal: opts.signal });
    blackSegments = parseBlackdetect(stderr);
  } else {
    issues.push({ code: "no_video", severity: "error", message: "file has no video stream" });
  }

  issues.push(...loudnessIssues(loudness, {
    hasAudio: info.hasAudio, targetLufs: opts.targetLufs,
    loudnessToleranceLu: opts.loudnessToleranceLu,
    maxTruePeakDbtp: opts.maxTruePeakDbtp,
  }));
  for (const seg of blackSegments) {
    if (seg.durationMs >= 1000) {
      issues.push({ code: "black_segment", severity: "warning",
        message: `black frames from ${(seg.startMs / 1000).toFixed(2)}s to ${(seg.endMs / 1000).toFixed(2)}s` });
    }
  }
  for (const seg of silenceSegments) {
    if (seg.durationMs >= 2000 && seg.durationMs < info.durationMs * 0.95) {
      issues.push({ code: "long_silence", severity: "warning",
        message: `silence from ${(seg.startMs / 1000).toFixed(2)}s to ${(seg.endMs / 1000).toFixed(2)}s` });
    }
  }
  if (info.durationMs > 0 && silenceSegments.some((s) => s.durationMs >= info.durationMs * 0.95)) {
    issues.push({ code: "silent_file", severity: "error", message: "audio is silent for (almost) the whole file" });
  }

  const cues = opts.captions ?? (opts.timeline ? collectCaptions(opts.timeline) : []);
  const captionIssues = cues.length > 0
    ? captionSafeAreaCheck(cues, opts.width ?? info.width ?? 1920, opts.height ?? info.height ?? 1080)
    : [];

  const all = [...issues, ...captionIssues];
  return {
    path: p, durationMs: info.durationMs, width: info.width, height: info.height,
    hasVideo: info.hasVideo, hasAudio: info.hasAudio,
    loudness, blackSegments, silenceSegments, captionIssues,
    issues: all,
    pass: !all.some((i) => i.severity === "error"),
  };
}
