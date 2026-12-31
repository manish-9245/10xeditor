/**
 * Word timing: interpolation from cue text, grouping words into cues,
 * and filler-word detection. Word times are absolute timeline ms.
 */
import type { CaptionWord } from "../../core-ir/src/index.ts";
import type { Cue } from "./cues.ts";

/** Remove WebVTT/HTML-ish inline tags and collapse whitespace. */
export function stripCaptionTags(text: string): string {
  return text.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

export interface InterpolateOptions {
  /** "chars" (default) weights by word length; "equal" splits evenly. */
  weighting?: "chars" | "equal";
}

/**
 * Split cue text into words and allocate the cue duration across them.
 * Boundaries are contiguous, monotonic, start exactly at startMs and end
 * exactly at endMs. Punctuation pauses: a word ending in . ! ? gets extra
 * weight, , ; : a little — speech is not metronomic.
 */
export function interpolateWords(
  text: string, startMs: number, endMs: number, options: InterpolateOptions = {},
): CaptionWord[] {
  if (!(endMs > startMs)) throw new RangeError(`endMs ${endMs} must be > startMs ${startMs}`);
  const tokens = stripCaptionTags(text).split(" ").filter(Boolean);
  if (tokens.length === 0) return [];
  const weights = tokens.map((token) => {
    if (options.weighting === "equal") return 1;
    const letters = [...token.replace(/[^\p{L}\p{N}]/gu, "")].length;
    let w = Math.max(1, letters);
    if (/[.!?…]["'”’)]?$/.test(token)) w += 3;
    else if (/[,;:]["'”’)]?$/.test(token)) w += 1.5;
    return w;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const duration = endMs - startMs;
  const words: CaptionWord[] = [];
  let acc = 0;
  tokens.forEach((token, i) => {
    const start = i === 0 ? startMs : words[i - 1].endMs;
    acc += weights[i];
    const end = i === tokens.length - 1
      ? endMs
      : Math.max(start, Math.min(endMs, Math.round(startMs + (acc / totalWeight) * duration)));
    words.push({ text: token, startMs: start, endMs: end });
  });
  return words;
}

/** Words for a cue: its stored words if present, else interpolated. */
export function wordsForCue(cue: Cue, options: InterpolateOptions = {}): CaptionWord[] {
  return cue.words?.length ? cue.words.map((w) => ({ ...w })) : interpolateWords(cue.text, cue.startMs, cue.endMs, options);
}

export function wordsForCues(cues: readonly Cue[], options: InterpolateOptions = {}): CaptionWord[] {
  return cues.flatMap((cue) => wordsForCue(cue, options));
}

export interface GroupWordsOptions {
  maxWordsPerCue?: number;
  maxDurationMs?: number;
  /** Split when the gap before a word exceeds this. */
  maxGapMs?: number;
  maxCharsPerCue?: number;
}

/** Group transcript words into display cues (karaoke/short-form defaults). */
export function groupWordsIntoCues(words: readonly CaptionWord[], options: GroupWordsOptions = {}): Cue[] {
  const maxWords = options.maxWordsPerCue ?? 6;
  const maxDuration = options.maxDurationMs ?? 2500;
  const maxGap = options.maxGapMs ?? 700;
  const maxChars = options.maxCharsPerCue ?? 42;
  const cues: Cue[] = [];
  let current: CaptionWord[] = [];
  const flush = () => {
    if (!current.length) return;
    cues.push({
      startMs: current[0].startMs,
      endMs: current[current.length - 1].endMs,
      text: current.map((w) => w.text).join(" "),
      words: current.map((w) => ({ ...w })),
    });
    current = [];
  };
  for (const word of [...words].sort((a, b) => a.startMs - b.startMs)) {
    if (current.length) {
      const prev = current[current.length - 1];
      const chars = current.reduce((n, w) => n + w.text.length + 1, 0) + word.text.length;
      const sentenceEnd = /[.!?…]["'”’)]?$/.test(prev.text);
      if (current.length >= maxWords || word.endMs - current[0].startMs > maxDuration
        || word.startMs - prev.endMs > maxGap || chars > maxChars || sentenceEnd) flush();
    }
    current.push(word);
  }
  flush();
  return cues;
}

/* ---------------- filler words ---------------- */

/** Unambiguous fillers: safe to auto-remove. */
export const DEFAULT_FILLER_WORDS: readonly string[] = [
  "um", "umm", "uh", "uhh", "er", "erm", "ah", "eh", "hmm", "mm", "mhm", "uh-huh",
];
/** Real words used as fillers; flagged with lower confidence. */
export const AMBIGUOUS_FILLER_WORDS: readonly string[] = [
  "like", "basically", "actually", "literally", "right", "so", "well",
];
export const FILLER_PHRASES: readonly string[] = [
  "you know", "i mean", "sort of", "kind of", "you see",
];

export interface FillerHit {
  text: string;
  startMs: number;
  endMs: number;
  /** Indices into the input words array. */
  wordIndices: number[];
  confidence: number;
  kind: "filler" | "ambiguous" | "phrase";
}

export interface DetectFillersOptions {
  extraWords?: readonly string[];
  /** Include like/basically/... (default true, confidence 0.55). */
  includeAmbiguous?: boolean;
  includePhrases?: boolean;
}

export function normalizeWord(text: string): string {
  return stripCaptionTags(text).toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}-]+$/gu, "");
}

export function detectFillers(words: readonly CaptionWord[], options: DetectFillersOptions = {}): FillerHit[] {
  const plain = new Set([...DEFAULT_FILLER_WORDS, ...(options.extraWords ?? []).map(normalizeWord)]);
  const ambiguous = new Set(AMBIGUOUS_FILLER_WORDS);
  const phrases = (options.includePhrases === false ? [] : FILLER_PHRASES)
    .map((p) => p.split(" "));
  const normalized = words.map((w) => normalizeWord(w.text));
  const hits: FillerHit[] = [];
  const consumed = new Set<number>();
  // Phrases first so "you know" is one hit, not two ambiguous singles.
  for (let i = 0; i < words.length; i++) {
    for (const phrase of phrases) {
      if (phrase.every((p, j) => normalized[i + j] === p)) {
        const idx = phrase.map((_, j) => i + j);
        idx.forEach((k) => consumed.add(k));
        hits.push({
          text: idx.map((k) => words[k].text).join(" "),
          startMs: words[i].startMs, endMs: words[i + phrase.length - 1].endMs,
          wordIndices: idx, confidence: 0.8, kind: "phrase",
        });
        i += phrase.length - 1;
        break;
      }
    }
  }
  words.forEach((word, i) => {
    if (consumed.has(i)) return;
    const n = normalized[i];
    if (plain.has(n)) {
      hits.push({ text: word.text, startMs: word.startMs, endMs: word.endMs, wordIndices: [i], confidence: 0.95, kind: "filler" });
    } else if (options.includeAmbiguous !== false && ambiguous.has(n)) {
      hits.push({ text: word.text, startMs: word.startMs, endMs: word.endMs, wordIndices: [i], confidence: 0.55, kind: "ambiguous" });
    }
  });
  return hits.sort((a, b) => a.startMs - b.startMs);
}
