/**
 * SRT + WebVTT parse/serialise. Pure, zero-dependency, erasable TS.
 * Times are milliseconds (core-ir convention). Round-trip guarantee:
 * parse(serialize(parse(text))) deep-equals parse(text) for both formats,
 * and serialize(parse(serialize(cues))) === serialize(cues).
 * Cue text is preserved verbatim (including WebVTT inline tags such as
 * <b> or <00:00:01.000>); stripping for display/timing lives in words.ts.
 */
import type { CaptionWord } from "../../core-ir/src/index.ts";

export interface Cue {
  /** WebVTT cue identifier, if present. SRT numeric indices are not kept. */
  id?: string;
  startMs: number;
  endMs: number;
  text: string;
  /** WebVTT cue settings verbatim, e.g. "align:center line:90%". */
  settings?: string;
  /** Word timings when known (e.g. from whisper); not stored in SRT/VTT text. */
  words?: CaptionWord[];
}

export class CaptionParseError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`${message} (line ${line})`);
    this.name = "CaptionParseError";
    this.line = line;
  }
}

function checkCue(cue: Cue, line = 0): void {
  if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs) || cue.startMs < 0) {
    throw new CaptionParseError(`invalid cue times ${cue.startMs}..${cue.endMs}`, line);
  }
  if (cue.endMs <= cue.startMs) {
    throw new CaptionParseError(`cue end ${cue.endMs} must be after start ${cue.startMs}`, line);
  }
}

/** "HH:MM:SS,mmm" (SRT) or "HH:MM:SS.mmm" (VTT). Hours may exceed 99. */
export function formatTimestampMs(ms: number, separator: "," | "." = "."): string {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`timestamp must be >= 0, got ${ms}`);
  const total = Math.round(ms);
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const milli = total % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(milli, 3)}`;
}

const TS_RE = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)[.,](\d{1,3})$/;

/** Parse "MM:SS.mmm" / "HH:MM:SS,mmm" (fraction is right-padded to ms). */
export function parseTimestampMs(value: string, line = 0): number {
  const match = TS_RE.exec(value.trim());
  if (!match) throw new CaptionParseError(`invalid timestamp "${value}"`, line);
  const [, h, m, s, frac] = match;
  return Number(h ?? 0) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000
    + Number(frac.padEnd(3, "0"));
}

function blocks(text: string): { lines: string[]; startLine: number }[] {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const out: { lines: string[]; startLine: number }[] = [];
  let current: string[] = [];
  let startLine = 1;
  clean.split("\n").forEach((line, i) => {
    if (line.trim() === "") {
      if (current.length) out.push({ lines: current, startLine });
      current = [];
      startLine = i + 2;
    } else {
      if (current.length === 0) startLine = i + 1;
      current.push(line);
    }
  });
  if (current.length) out.push({ lines: current, startLine });
  return out;
}

function parseTimingLine(line: string, lineNo: number): { startMs: number; endMs: number; settings?: string } {
  const arrow = line.indexOf("-->");
  if (arrow < 0) throw new CaptionParseError(`expected timing line, got "${line}"`, lineNo);
  const startMs = parseTimestampMs(line.slice(0, arrow), lineNo);
  const rest = line.slice(arrow + 3).trim();
  const [endToken, ...settingParts] = rest.split(/\s+/);
  const endMs = parseTimestampMs(endToken ?? "", lineNo);
  const settings = settingParts.join(" ").trim();
  return settings ? { startMs, endMs, settings } : { startMs, endMs };
}

export function parseSrt(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of blocks(text)) {
    const lines = [...block.lines];
    // Optional numeric index line.
    if (lines.length > 1 && /^\d+$/.test(lines[0].trim())) lines.shift();
    if (lines.length === 0) continue;
    const timing = parseTimingLine(lines[0], block.startLine);
    const cue: Cue = { startMs: timing.startMs, endMs: timing.endMs, text: lines.slice(1).join("\n") };
    checkCue(cue, block.startLine);
    cues.push(cue);
  }
  return cues;
}

export function serializeSrt(cues: readonly Cue[]): string {
  return cues.map((cue, i) => {
    checkCue(cue);
    return `${i + 1}\n${formatTimestampMs(cue.startMs, ",")} --> ${formatTimestampMs(cue.endMs, ",")}\n${cue.text}`;
  }).join("\n\n") + (cues.length ? "\n" : "");
}

export function parseVtt(text: string): Cue[] {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = clean.split("\n", 1)[0] ?? "";
  if (!/^WEBVTT($|[ \t])/.test(firstLine)) {
    throw new CaptionParseError('WebVTT must start with "WEBVTT"', 1);
  }
  const cues: Cue[] = [];
  for (const block of blocks(clean)) {
    const lines = [...block.lines];
    const head = lines[0].trim();
    if (head.startsWith("WEBVTT")) {
      lines.shift();
      if (lines.length === 0) continue;
      // Header metadata (X-TIMESTAMP-MAP=..., Kind: captions, Language: en)
      // belongs to the header block and is dropped. Anything else — a cue
      // glued to the header with no blank line — is malformed VTT.
      const isMetadata = (line: string) => /^[A-Za-z][A-Za-z0-9-]*\s*[:=]/.test(line.trim())
        && !line.includes("-->");
      if (lines.every(isMetadata)) continue;
      throw new CaptionParseError("expected blank line after WEBVTT header", block.startLine);
    }
    if (/^(NOTE|STYLE|REGION)($|[ \t])/.test(head)) continue;
    let id: string | undefined;
    if (!lines[0].includes("-->")) {
      id = lines.shift()?.trim();
      if (lines.length === 0) throw new CaptionParseError("cue identifier without timing line", block.startLine);
    }
    const timing = parseTimingLine(lines[0], block.startLine);
    const cue: Cue = {
      ...(id ? { id } : {}),
      startMs: timing.startMs, endMs: timing.endMs,
      ...(timing.settings ? { settings: timing.settings } : {}),
      text: lines.slice(1).join("\n"),
    };
    checkCue(cue, block.startLine);
    cues.push(cue);
  }
  return cues;
}

export function serializeVtt(cues: readonly Cue[]): string {
  const body = cues.map((cue) => {
    checkCue(cue);
    const timing = `${formatTimestampMs(cue.startMs)} --> ${formatTimestampMs(cue.endMs)}`
      + (cue.settings ? ` ${cue.settings}` : "");
    return `${cue.id ? `${cue.id}\n` : ""}${timing}\n${cue.text}`;
  }).join("\n\n");
  return `WEBVTT\n\n${body}${body ? "\n" : ""}`;
}

/** Sniff format: WEBVTT header => VTT, otherwise SRT. */
export function parseCaptions(text: string): { format: "srt" | "vtt"; cues: Cue[] } {
  const format = /^\uFEFF?WEBVTT($|[ \t\r\n])/.test(text) ? "vtt" : "srt";
  return { format, cues: format === "vtt" ? parseVtt(text) : parseSrt(text) };
}

export function serializeCaptions(cues: readonly Cue[], format: "srt" | "vtt"): string {
  return format === "vtt" ? serializeVtt(cues) : serializeSrt(cues);
}

/** Sort by start (stable) and drop empty-text cues; returns a new array. */
export function normalizeCues(cues: readonly Cue[]): Cue[] {
  return cues
    .filter((c) => c.text.trim() !== "")
    .map((c) => ({ ...c, startMs: Math.round(c.startMs), endMs: Math.round(c.endMs) }))
    .sort((a, b) => a.startMs - b.startMs); // stable: input order kept for equal starts
}
