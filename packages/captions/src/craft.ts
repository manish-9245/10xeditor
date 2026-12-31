/**
 * Professional caption craft: phrase-aware line breaking, reading-speed
 * budgets, cue segmentation, hook captions and style profiles.
 *
 * The defaults encode broadcast/social practice (Netflix/BBC-style timed
 * text, adapted in docs/captions-lyrics.md): break at phrase boundaries,
 * never strand articles/prepositions at a line end, keep a bottom-heavy
 * pyramid, target ~17 CPS with a 20 CPS hard ceiling for adult dialogue,
 * 0.83s minimum / 7s maximum cue duration, and two lines at most.
 * Everything is pure and deterministic; no model is required.
 */
import type { CaptionWord } from "../../core-ir/src/index.ts";
import type { Cue } from "./cues.ts";
import { normalizeWord, stripCaptionTags } from "./words.ts";

export type CaptionProfileId = "broadcast" | "social-vertical" | "karaoke" | "accessible" | "lyrics";

export interface CaptionProfile {
  id: CaptionProfileId;
  name: string;
  maxCharsPerLine: number;
  maxLines: number;
  targetCps: number;
  maxCps: number;
  minDurationMs: number;
  maxDurationMs: number;
  minGapMs: number;
  maxWordsPerCue: number;
  /** Fraction of frame height for the caption block centre (0 top, 1 bottom). */
  anchorY: number;
  uppercase: boolean;
  fontWeight: number;
  background: string;
  textColor: string;
  highlightColor: string;
  notes: string;
}

export const CAPTION_PROFILES: readonly CaptionProfile[] = [
  {
    id: "broadcast", name: "Broadcast (Netflix/BBC-style)",
    maxCharsPerLine: 42, maxLines: 2, targetCps: 17, maxCps: 20,
    minDurationMs: 833, maxDurationMs: 7000, minGapMs: 80, maxWordsPerCue: 14,
    anchorY: 0.9, uppercase: false, fontWeight: 500,
    background: "rgba(0,0,0,0.65)", textColor: "#ffffff", highlightColor: "#ffffff",
    notes: "Sentence case, phrase breaks, speaker labels only when needed, sound cues in brackets.",
  },
  {
    id: "social-vertical", name: "Social vertical (9:16)",
    maxCharsPerLine: 25, maxLines: 2, targetCps: 17, maxCps: 20,
    minDurationMs: 833, maxDurationMs: 4000, minGapMs: 40, maxWordsPerCue: 7,
    anchorY: 0.60, uppercase: false, fontWeight: 800,
    background: "transparent", textColor: "#ffffff", highlightColor: "#d4ff3a",
    notes: "Centre-lower safe zone (clear of platform UI), short phrases, keyword highlight, no pattern-interrupt spam.",
  },
  {
    id: "karaoke", name: "Karaoke word highlight",
    maxCharsPerLine: 32, maxLines: 2, targetCps: 20, maxCps: 24,
    minDurationMs: 700, maxDurationMs: 3500, minGapMs: 0, maxWordsPerCue: 8,
    anchorY: 0.78, uppercase: true, fontWeight: 800,
    background: "transparent", textColor: "#ffffff", highlightColor: "#ffd60a",
    notes: "Word timing within ±80ms; highlight is emphasis, not decoration on every word.",
  },
  {
    id: "accessible", name: "Accessible high-contrast",
    maxCharsPerLine: 37, maxLines: 2, targetCps: 15, maxCps: 17,
    minDurationMs: 1000, maxDurationMs: 7000, minGapMs: 120, maxWordsPerCue: 12,
    anchorY: 0.9, uppercase: false, fontWeight: 600,
    background: "rgba(0,0,0,0.85)", textColor: "#ffffff", highlightColor: "#ffff00",
    notes: "Slower reading speed, solid backing, speaker ID and meaningful sound cues retained.",
  },
  {
    id: "lyrics", name: "Lyrics",
    maxCharsPerLine: 42, maxLines: 2, targetCps: 20, maxCps: 25,
    minDurationMs: 1000, maxDurationMs: 6000, minGapMs: 0, maxWordsPerCue: 12,
    anchorY: 0.85, uppercase: false, fontWeight: 700,
    background: "transparent", textColor: "#ffffff", highlightColor: "#d4ff3a",
    notes: "One sung line per cue where possible; break at musical phrases, never mid-word/melisma.",
  },
];

export function getCaptionProfile(id: CaptionProfileId): CaptionProfile {
  const profile = CAPTION_PROFILES.find((p) => p.id === id);
  if (!profile) throw new Error(`unknown caption profile "${id}"`);
  return profile;
}

/* ---------------- line breaking ---------------- */

/** Words that must not end a line: the phrase they introduce belongs with them. */
const NO_BREAK_AFTER = new Set([
  "a", "an", "the", "of", "to", "in", "on", "at", "for", "with", "from", "by",
  "and", "or", "but", "if", "than", "as", "into", "onto", "over", "under",
  "my", "your", "his", "her", "its", "our", "their", "this", "that", "these", "those",
  "is", "are", "was", "were", "be", "been", "am", "will", "would", "can", "could",
  "should", "may", "might", "must", "do", "does", "did", "have", "has", "had",
  "mr", "mrs", "ms", "dr", "st",
]);
const CLAUSE_STARTERS = new Set([
  "because", "when", "while", "although", "though", "unless", "until", "so",
  "then", "which", "who", "where", "before", "after", "since",
]);

export interface BreakLinesOptions {
  maxCharsPerLine?: number;
  maxLines?: number;
  profile?: CaptionProfileId;
}

export interface BrokenCaption {
  lines: string[];
  text: string;
  /** Lower is better; 0 is a clean phrase break within budget. */
  penalty: number;
  warnings: string[];
}

function breakPenalty(words: string[], at: number): number {
  // Breaking after words[at - 1], before words[at].
  const prev = words[at - 1] ?? "";
  const next = words[at] ?? "";
  const prevNorm = normalizeWord(prev);
  let penalty = 0;
  if (/[.!?…]["'”’)]?$/.test(prev)) penalty -= 30; // sentence boundary: best
  else if (/[,;:—–-]["'”’)]?$/.test(prev)) penalty -= 18; // clause boundary
  if (CLAUSE_STARTERS.has(normalizeWord(next))) penalty -= 10;
  if (NO_BREAK_AFTER.has(prevNorm)) penalty += 60; // "the / quick brown fox"
  if (/^\p{Ll}/u.test(next) && /^[A-Z]/.test(prev) && !/[.!?]$/.test(prev)) penalty += 4;
  if (/^(n't|'s|'re|'ve|'ll|'d)$/i.test(next)) penalty += 80;
  if (/^\d+$/.test(prevNorm) && /^[a-z]/i.test(next)) penalty += 25; // number + unit
  return penalty;
}

/**
 * Break caption text into at most maxLines lines at phrase boundaries.
 * Dynamic programming over word positions minimises overflow, imbalance,
 * orphan words and grammatically bad breaks; ties prefer a longer bottom
 * line (the broadcast "pyramid" shape).
 */
export function breakCaptionLines(text: string, options: BreakLinesOptions = {}): BrokenCaption {
  const profile = options.profile ? getCaptionProfile(options.profile) : undefined;
  const maxChars = options.maxCharsPerLine ?? profile?.maxCharsPerLine ?? 42;
  const maxLines = Math.max(1, options.maxLines ?? profile?.maxLines ?? 2);
  const words = stripCaptionTags(text).split(/\s+/).filter(Boolean);
  if (!words.length) return { lines: [], text: "", penalty: 0, warnings: ["empty caption"] };

  interface State { penalty: number; lines: string[] }
  // dp[i][l] = best layout for words[i:] using at most l lines.
  const memo = new Map<string, State>();
  const solve = (i: number, linesLeft: number): State => {
    const key = `${i}:${linesLeft}`;
    const hit = memo.get(key);
    if (hit) return hit;
    let best: State | undefined;
    let line = "";
    for (let j = i; j < words.length; j++) {
      line = line ? `${line} ${words[j]}` : words[j];
      const overflow = Math.max(0, line.length - maxChars);
      const isLast = j === words.length - 1;
      if (isLast) {
        const candidate: State = { penalty: overflow * 40 + (line.length < maxChars * 0.35 && i > 0 ? 6 : 0), lines: [line] };
        if (!best || candidate.penalty < best.penalty) best = candidate;
      } else if (linesLeft > 1) {
        const rest = solve(j + 1, linesLeft - 1);
        // Pyramid preference: penalise a top line much longer than the rest.
        const restMax = Math.max(...rest.lines.map((l) => l.length), 1);
        const pyramid = Math.max(0, line.length - restMax) * 0.35;
        const candidate: State = {
          penalty: overflow * 40 + breakPenalty(words, j + 1) + pyramid + rest.penalty,
          lines: [line, ...rest.lines],
        };
        if (!best || candidate.penalty < best.penalty) best = candidate;
      }
      // A single word longer than the line must still be placed; stop
      // extending once well past budget to keep the search small.
      if (line.length > maxChars * 1.6 && j > i) break;
    }
    const result = best ?? { penalty: 1e9, lines: [words.slice(i).join(" ")] };
    memo.set(key, result);
    return result;
  };
  const { lines, penalty } = solve(0, maxLines);
  const warnings: string[] = [];
  if (lines.some((l) => l.length > maxChars)) warnings.push(`line exceeds ${maxChars} chars`);
  if (lines.length > 1 && NO_BREAK_AFTER.has(normalizeWord(lines[0].split(/\s+/).at(-1) ?? ""))) {
    warnings.push("line ends on an article/preposition — rephrase or widen the line");
  }
  return { lines, text: lines.join("\n"), penalty: Math.round(penalty * 10) / 10, warnings };
}

/* ---------------- reading speed + validation ---------------- */

export function captionCps(text: string, durationMs: number): number {
  if (!(durationMs > 0)) return Infinity;
  const chars = stripCaptionTags(text).replace(/\n/g, " ").length;
  return chars / (durationMs / 1000);
}

export interface CaptionIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  cueIndex?: number;
}

export function validateCaptionCues(
  cues: readonly Cue[], options: { profile?: CaptionProfileId } = {},
): { ok: boolean; issues: CaptionIssue[]; maxCps: number } {
  const profile = getCaptionProfile(options.profile ?? "broadcast");
  const issues: CaptionIssue[] = [];
  let maxCps = 0;
  cues.forEach((cue, i) => {
    const duration = cue.endMs - cue.startMs;
    const lines = cue.text.split("\n").filter((l) => l.trim());
    const cps = captionCps(cue.text, duration);
    maxCps = Math.max(maxCps, cps);
    if (duration < profile.minDurationMs) issues.push({ severity: "error", code: "cue_too_short", cueIndex: i, message: `cue ${i + 1} is ${duration}ms (< ${profile.minDurationMs}ms minimum)` });
    if (duration > profile.maxDurationMs) issues.push({ severity: "warning", code: "cue_too_long", cueIndex: i, message: `cue ${i + 1} is ${duration}ms (> ${profile.maxDurationMs}ms)` });
    if (lines.length > profile.maxLines) issues.push({ severity: "error", code: "too_many_lines", cueIndex: i, message: `cue ${i + 1} has ${lines.length} lines (max ${profile.maxLines})` });
    for (const line of lines) {
      if (line.length > profile.maxCharsPerLine) issues.push({ severity: "error", code: "line_too_long", cueIndex: i, message: `cue ${i + 1} line is ${line.length} chars (max ${profile.maxCharsPerLine}): "${line.slice(0, 48)}"` });
    }
    if (cps > profile.maxCps) issues.push({ severity: "error", code: "cps_too_high", cueIndex: i, message: `cue ${i + 1} reads at ${cps.toFixed(1)} CPS (hard ceiling ${profile.maxCps})` });
    else if (cps > profile.targetCps) issues.push({ severity: "warning", code: "cps_above_target", cueIndex: i, message: `cue ${i + 1} reads at ${cps.toFixed(1)} CPS (target ${profile.targetCps})` });
    const next = cues[i + 1];
    if (next && next.startMs < cue.endMs) issues.push({ severity: "error", code: "cue_overlap", cueIndex: i, message: `cue ${i + 1} overlaps cue ${i + 2}` });
    else if (next && next.startMs - cue.endMs < profile.minGapMs && next.startMs > cue.endMs) {
      issues.push({ severity: "warning", code: "cue_gap_small", cueIndex: i, message: `gap after cue ${i + 1} is ${next.startMs - cue.endMs}ms (< ${profile.minGapMs}ms)` });
    }
  });
  return { ok: !issues.some((i) => i.severity === "error"), issues, maxCps: Math.round(maxCps * 10) / 10 };
}

/* ---------------- speaker + sound cues, edited captions ---------------- */

/** Netflix-style "[Maya] ..." only when the speaker is not obvious on screen. */
export function formatSpeakerCue(speaker: string, text: string, options: { label?: boolean } = {}): string {
  const clean = stripCaptionTags(text);
  return options.label === false ? clean : `[${speaker.trim()}] ${clean}`;
}

/** Meaningful non-speech audio: [door slams], [music fades]. Lowercase, present tense. */
export function formatSoundCue(description: string): string {
  return `[${stripCaptionTags(description).replace(/^\[|\]$/g, "").toLowerCase()}]`;
}

const EDIT_FILLERS = new Set(["um", "umm", "uh", "uhh", "er", "erm", "hmm", "mm", "mhm"]);

/**
 * Edited (not verbatim) caption text: drop unambiguous fillers and false
 * starts marked with "--", collapse repeats ("the the"), keep meaning words.
 * Verbatim mode returns the text untouched — accessibility captions for
 * scripted content should stay verbatim.
 */
export function editedCaptionText(text: string, options: { verbatim?: boolean } = {}): string {
  const clean = stripCaptionTags(text);
  if (options.verbatim) return clean;
  const out: string[] = [];
  for (const token of clean.split(/\s+/).filter(Boolean)) {
    const norm = normalizeWord(token);
    if (EDIT_FILLERS.has(norm)) continue;
    if (token.endsWith("--")) continue; // false start fragment
    if (out.length && normalizeWord(out[out.length - 1]) === norm && norm.length > 1) continue;
    out.push(token);
  }
  let result = out.join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
  if (result) result = result[0].toUpperCase() + result.slice(1);
  return result;
}

/* ---------------- segmentation ---------------- */

export interface SegmentOptions {
  profile?: CaptionProfileId;
  /** Shot-change times: cues snap to them instead of crossing a cut. */
  shotChangesMs?: readonly number[];
  speaker?: string;
  labelSpeaker?: boolean;
}

/**
 * Segment word timings into professional cues: phrase/sentence boundaries
 * first, then profile budgets (chars, CPS, duration). Cue end extends to
 * the reading-time floor when the next cue allows it, and never crosses a
 * shot change by more than the snap tolerance.
 */
export function segmentWordsIntoCues(words: readonly CaptionWord[], options: SegmentOptions = {}): Cue[] {
  const profile = getCaptionProfile(options.profile ?? "broadcast");
  // Drop unusable timings (non-finite, negative, empty text) and clamp
  // inverted word spans; ASR output with one bad word must not poison
  // every cue boundary after it.
  const sorted = words
    .filter((w) => w && typeof w.text === "string" && w.text.trim() !== ""
      && Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.startMs >= 0)
    .map((w) => ({ ...w, endMs: Math.max(w.endMs, w.startMs) }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const groups: CaptionWord[][] = [];
  let group: CaptionWord[] = [];
  const charsOf = (ws: CaptionWord[]) => ws.map((w) => w.text).join(" ").length;
  const flush = () => { if (group.length) groups.push(group); group = []; };
  for (const word of sorted) {
    if (group.length) {
      const prev = group[group.length - 1];
      const gap = word.startMs - prev.endMs;
      const sentenceEnd = /[.!?…]["'”’)]?$/.test(prev.text);
      const wouldChars = charsOf([...group, word]);
      const wouldSpan = word.endMs - group[0].startMs;
      const crossesShot = (options.shotChangesMs ?? []).some(
        (t) => t > group[0].startMs + 120 && t < word.startMs - 40,
      );
      if (sentenceEnd || gap > 700 || crossesShot
        || group.length >= profile.maxWordsPerCue
        || wouldChars > profile.maxCharsPerLine * profile.maxLines
        || wouldSpan > profile.maxDurationMs) flush();
    }
    group.push(word);
  }
  flush();

  // A cue that cannot reach the minimum duration before the next speech
  // starts would flash unreadably; merge it forward when budgets allow
  // (two short sentences in one cue beats a 0.5s flash).
  for (let i = 0; i < groups.length - 1; i++) {
    const ws = groups[i];
    const next = groups[i + 1];
    const available = next[0].startMs - ws[0].startMs;
    const combined = [...ws, ...next];
    const shotBetween = (options.shotChangesMs ?? []).some(
      (t) => t > ws[0].startMs && t < next[0].startMs,
    );
    if (available < profile.minDurationMs && !shotBetween
      && combined.length <= profile.maxWordsPerCue
      && charsOf(combined) <= profile.maxCharsPerLine * profile.maxLines) {
      groups.splice(i, 2, combined);
      i--;
    }
  }

  const cues = groups.map((ws, i) => {
    const rawText = ws.map((w) => w.text).join(" ");
    const text = options.speaker
      ? formatSpeakerCue(options.speaker, rawText, { label: options.labelSpeaker })
      : rawText;
    const broken = breakCaptionLines(text, { profile: profile.id });
    const startMs = ws[0].startMs;
    // Speech can run past the next group's first word (overlapping ASR
    // timings, a long final word); the cue must still end before the
    // next cue starts, or validateCaptionCues flags cue_overlap and
    // players render both at once.
    const speechEnd = Math.max(...ws.map((w) => w.endMs));
    const needMs = Math.max(profile.minDurationMs, Math.ceil((broken.text.length / profile.targetCps) * 1000));
    const nextStart = groups[i + 1]?.[0].startMs ?? Infinity;
    const desired = Math.max(
      speechEnd,
      Math.min(startMs + needMs, startMs + profile.maxDurationMs),
    );
    // Cap at the next cue (minus the profile gap when there is room for
    // it); a very short available slot yields a short cue, never overlap.
    const cap = nextStart === Infinity
      ? Infinity
      : Math.max(nextStart - profile.minGapMs, Math.min(startMs + 200, nextStart));
    const endMs = Math.min(Math.max(desired, startMs + 200), cap);
    return {
      startMs, endMs: Math.max(endMs, Math.min(startMs + 200, cap)),
      text: broken.text, words: ws.map((w) => ({ ...w })),
    };
  });
  // Groups starting at (or before) the previous cue's start cannot be
  // sequenced without overlap; merge them into the previous cue.
  const merged: Cue[] = [];
  for (const cue of cues) {
    const prev = merged[merged.length - 1];
    if (prev && cue.startMs <= prev.startMs) {
      prev.text = breakCaptionLines(
        `${prev.text.replace(/\n/g, " ")} ${cue.text.replace(/\n/g, " ")}`,
        { profile: profile.id },
      ).text;
      prev.words = [...(prev.words ?? []), ...(cue.words ?? [])];
      prev.endMs = Math.max(prev.endMs, cue.endMs);
    } else if (prev && cue.startMs < prev.endMs) {
      prev.endMs = Math.max(prev.startMs + 1, cue.startMs);
      merged.push(cue);
    } else {
      merged.push(cue);
    }
  }
  // Merging may have extended a cue into its successor; re-cap.
  for (let i = 0; i + 1 < merged.length; i++) {
    if (merged[i].endMs > merged[i + 1].startMs) {
      merged[i].endMs = Math.max(merged[i].startMs + 1, merged[i + 1].startMs);
    }
  }
  return merged;
}

/* ---------------- hook captions ---------------- */

export interface HookCaption {
  text: string;
  /** 0..100; specificity + curiosity, minus clickbait/overload penalties. */
  score: number;
  kind: "transcript" | "question" | "number" | "contrast" | "promise";
  warnings: string[];
}

const CLICKBAIT = [
  /you won'?t believe/i, /shocking/i, /mind.?blown/i, /secret (they|nobody)/i,
  /one weird trick/i, /gone wrong/i, /!!!/, /\b100% guaranteed\b/i,
];

function hookScore(text: string): { score: number; warnings: string[] } {
  const warnings: string[] = [];
  let score = 45;
  const words = text.split(/\s+/).filter(Boolean);
  if (/\d/.test(text)) score += 14; // specificity
  if (/\?$/.test(text.trim())) score += 10; // open loop
  if (/\b(but|instead|actually|stop|never|why|how)\b/i.test(text)) score += 8;
  if (words.length >= 4 && words.length <= 9) score += 12;
  if (words.length > 11) { score -= 18; warnings.push("hook is long for the first 2 seconds"); }
  if (text.length > 48) { score -= 12; warnings.push("hook exceeds 48 chars"); }
  for (const pattern of CLICKBAIT) {
    if (pattern.test(text)) { score -= 25; warnings.push("clickbait phrasing — promise must match the video"); }
  }
  if (/^[A-Z ]+$/.test(text) && text.length > 18) { score -= 6; warnings.push("all-caps hook reads as shouting"); }
  return { score: Math.max(0, Math.min(100, score)), warnings };
}

/**
 * Hook caption candidates for the first ~2 seconds, derived from the
 * transcript's own strongest early phrases (never inventing claims).
 * Optional topic adds question/contrast framings the creator must verify.
 */
export function generateHookCaptions(
  input: { words?: readonly CaptionWord[]; transcript?: string; topic?: string },
  options: { maxCandidates?: number } = {},
): HookCaption[] {
  const candidates: HookCaption[] = [];
  const text = input.transcript
    ?? (input.words ?? []).filter((w) => w.startMs < 20000).map((w) => w.text).join(" ");
  const sentences = stripCaptionTags(text).split(/(?<=[.!?])\s+/).filter(Boolean);
  for (const sentence of sentences.slice(0, 6)) {
    const trimmed = sentence.replace(/[.!]+$/, "").trim();
    if (trimmed.split(/\s+/).length < 3) continue;
    const kind: HookCaption["kind"] = /\d/.test(trimmed) ? "number"
      : /\?$/.test(sentence.trim()) ? "question"
      : /\b(but|instead|actually)\b/i.test(trimmed) ? "contrast" : "transcript";
    const { score, warnings } = hookScore(trimmed);
    candidates.push({ text: trimmed, score, kind, warnings });
  }
  if (input.topic?.trim()) {
    const topic = input.topic.trim().replace(/[.!?]+$/, "");
    for (const [kind, candidate] of [
      ["question", `Why ${topic} actually works?`],
      ["contrast", `Stop doing ${topic} the hard way`],
      ["promise", `${topic}, explained simply`],
    ] as const) {
      const { score, warnings } = hookScore(candidate);
      candidates.push({
        text: candidate, score: score - 5, kind,
        warnings: [...warnings, "framing generated from topic — verify the video delivers this promise"],
      });
    }
  }
  const seen = new Set<string>();
  return candidates
    .filter((c) => { const k = c.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.score - a.score)
    .slice(0, options.maxCandidates ?? 5);
}
