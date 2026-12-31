/**
 * Editing-craft rules: Murch Rule-of-Six cut scoring, J/L cut planning,
 * silence/breath floors, and confidence routing (research §§0, 1.3, 1.6,
 * 1.7, 8). All pure functions; no I/O.
 */
import {
  getBudget, getPreset,
  type FormatName, type PresetName, type Violation,
} from "./presets.ts";

/* ------------------------- Murch Rule of Six ------------------------- */

/** Priority weights (§0): sacrifice from the bottom, never emotion. */
export const MURCH_WEIGHTS = {
  emotion: 0.51, story: 0.23, rhythm: 0.10,
  eyeTrace: 0.07, plane: 0.05, space: 0.04,
} as const;
export type MurchDimension = keyof typeof MURCH_WEIGHTS;
export type MurchScores = Record<MurchDimension, number>;

export type CutVerdict = "strong" | "acceptable" | "weak" | "reject";
export interface CutScore {
  /** Weighted score 0-1. */
  score: number;
  verdict: CutVerdict;
  /** Dimension with the largest weighted shortfall — fix this first. */
  weakest: MurchDimension;
  contributions: Record<MurchDimension, number>;
}

export function verdictForScore(score: number): CutVerdict {
  if (score >= 0.75) return "strong";
  if (score >= 0.6) return "acceptable";
  if (score >= 0.45) return "weak";
  return "reject";
}

/** Score one candidate cut. Each dimension is 0-1 (1 = fully served). */
export function scoreCut(scores: MurchScores): CutScore {
  const contributions = {} as Record<MurchDimension, number>;
  let score = 0;
  let weakest: MurchDimension = "emotion";
  let worstShortfall = -1;
  for (const dim of Object.keys(MURCH_WEIGHTS) as MurchDimension[]) {
    const v = scores[dim];
    if (typeof v !== "number" || !(v >= 0 && v <= 1)) {
      throw new RangeError(`scoreCut: ${dim} must be 0-1, got ${v}`);
    }
    contributions[dim] = MURCH_WEIGHTS[dim] * v;
    score += contributions[dim];
    const shortfall = MURCH_WEIGHTS[dim] * (1 - v);
    if (shortfall > worstShortfall) { worstShortfall = shortfall; weakest = dim; }
  }
  return { score, verdict: verdictForScore(score), weakest, contributions };
}

export interface PlannedCut {
  atMs?: number;
  scores: MurchScores;
  midWord?: boolean;
  /** Audio join crossfade; 5-20 ms avoids clicks (§1.2). */
  audioCrossfadeMs?: number;
}
export interface CutPlanValidation {
  pass: boolean;
  threshold: number;
  meanScore: number;
  minScore: number;
  flagged: Array<{ index: number; atMs?: number; score: number; verdict: CutVerdict; weakest: MurchDimension }>;
  violations: Violation[];
}

/** Flag every cut below `threshold` (default: "acceptable" floor, 0.6). */
export function validateCutPlan(cuts: PlannedCut[], threshold = 0.6): CutPlanValidation {
  // NaN threshold would disable every below-threshold comparison.
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError(`validateCutPlan: threshold must be 0-1, got ${threshold}`);
  }
  const flagged: CutPlanValidation["flagged"] = [];
  const violations: Violation[] = [];
  let sum = 0, min = 1;
  cuts.forEach((cut, index) => {
    const s = scoreCut(cut.scores);
    sum += s.score; min = Math.min(min, s.score);
    if (s.score < threshold) {
      flagged.push({ index, atMs: cut.atMs, score: s.score, verdict: s.verdict, weakest: s.weakest });
      violations.push({
        code: "cut.below-murch-threshold",
        severity: s.verdict === "reject" ? "hard" : "warn",
        message: `Cut ${index} scores ${s.score.toFixed(2)} (${s.verdict}); weakest: ${s.weakest}. Never sacrifice emotion for continuity.`,
        value: s.score, limit: threshold, index, atMs: cut.atMs,
      });
    }
    if (cut.midWord) violations.push({
      code: "cut.mid-word", severity: "hard",
      message: `Cut ${index} lands mid-word; cut in a pause or on a blink/thought change.`,
      index, atMs: cut.atMs,
    });
    if (cut.audioCrossfadeMs !== undefined
        && (!Number.isFinite(cut.audioCrossfadeMs) || cut.audioCrossfadeMs < 5)) violations.push({
      code: "cut.audio-click",
      severity: !Number.isFinite(cut.audioCrossfadeMs) || cut.audioCrossfadeMs <= 0 ? "hard" : "warn",
      message: `Cut ${index} audio join crossfade ${cut.audioCrossfadeMs} ms; use 5-20 ms or snap to zero crossing.`,
      value: cut.audioCrossfadeMs, limit: 5, index, atMs: cut.atMs,
    });
    else if (cut.audioCrossfadeMs !== undefined && cut.audioCrossfadeMs > 20) violations.push({
      code: "cut.audio-crossfade-too-long", severity: "warn",
      message: `Cut ${index} audio join crossfade ${cut.audioCrossfadeMs} ms exceeds the documented 5-20 ms range; long joins smear transients.`,
      value: cut.audioCrossfadeMs, limit: 20, index, atMs: cut.atMs,
    });
  });
  return {
    pass: !violations.some((v) => v.severity === "hard") && flagged.length === 0,
    threshold, meanScore: cuts.length ? sum / cuts.length : 1,
    minScore: cuts.length ? min : 1, flagged, violations,
  };
}

/* --------------------------- silence floors --------------------------- */

export type PauseContext =
  | "intra-sentence" | "sentence" | "pre-punchline" | "post-punchline"
  | "emotional-beat" | "section-change";

/**
 * Residual pause floor for a context — the pause that must *remain* after
 * tightening. Never zero: zero-silence edits read anxious/robotic (§§1.6-1.7).
 */
export function silenceFloorMs(
  context: PauseContext = "sentence",
  opts: { preset?: PresetName; format?: FormatName } = {},
): number {
  const sentence = opts.format
    ? getBudget(opts.format).silence.residualPauseFloorMs
    : getPreset(opts.preset).silence.residualPauseFloorMs;
  switch (context) {
    case "intra-sentence": return Math.max(80, Math.round(sentence / 2));
    case "sentence": return sentence;
    case "pre-punchline": return Math.max(400, sentence);
    case "post-punchline": return Math.max(500, sentence);
    case "emotional-beat": return Math.max(600, sentence);
    case "section-change": return Math.max(350, sentence);
  }
}

/** Shorten a pause toward, but never below, its floor. */
export function clampPauseMs(
  pauseMs: number, context: PauseContext = "sentence",
  opts: { preset?: PresetName; format?: FormatName } = {},
): number {
  return Math.max(pauseMs, silenceFloorMs(context, opts));
}

/**
 * Breath handling: attenuate loud breaths -6..-10 dB, never delete (§1.6).
 * A deletion request (-Infinity / very deep cut) becomes -8 dB.
 */
export function clampBreathGainDb(requestedDb: number): number {
  if (!Number.isFinite(requestedDb) || requestedDb < -14) return -8;
  if (requestedDb > 0) return 0;
  if (requestedDb < -10) return -10;
  if (requestedDb > -6) return requestedDb; // gentle/no attenuation is fine
  return requestedDb;
}

/* ------------------------------ J/L cuts ------------------------------ */

export interface DialogueSegment {
  id?: string;
  speakerId?: string;
  startMs: number;
  endMs: number;
  kind?: "dialogue" | "broll" | "section" | "reaction";
}
export interface CutBoundary {
  atMs: number;
  fromSpeakerId?: string;
  toSpeakerId?: string;
  sectionChange?: boolean;
  /** Duration available either side, for clamping offsets. */
  prevDurationMs?: number;
  nextDurationMs?: number;
}
export interface JlSuggestion {
  boundaryMs: number;
  type: "J" | "L" | "straight";
  /** False for mandatory straight cuts (same-speaker jump cuts): excluded
   *  from the jlShare denominator. Absent = eligible (external plans). */
  eligible?: boolean;
  /** Audio offset vs picture cut: negative = next audio leads (J),
   *  positive = previous audio trails over new picture (L). */
  audioOffsetMs: number;
  reason: string;
}

/** Research ranges (§1.3): J lead 0.3-1.5 s, default 0.5-1.0 s. */
export const JL_RANGES = {
  jLeadMs: { min: 300, max: 1500, defaultMin: 500, defaultMax: 1000 },
  lTrailMs: { min: 300, max: 1200, defaultMin: 400, defaultMax: 900 },
} as const;

function isSegment(x: DialogueSegment | CutBoundary): x is DialogueSegment {
  return "startMs" in x && "endMs" in x;
}

/**
 * Suggest J/L/straight for each picture boundary. Rules:
 * - Same-speaker jump cut: straight (offset audio over a jump cut of the
 *   same face reads as a mistake; disguise with punch-in/B-roll instead).
 * - Section change: J-cut, next audio leads 0.5-1.0 s.
 * - Speaker/picture change: alternate J and L deterministically so the
 *   plan clears the ≥40% J/L share target without monotony.
 * Offsets are clamped to the neighbouring segment durations and ranges.
 */
export function planJlCuts(
  input: DialogueSegment[] | CutBoundary[],
  opts: { preset?: PresetName } = {},
): JlSuggestion[] {
  const boundaries: CutBoundary[] = input.length && isSegment(input[0])
    ? (input as DialogueSegment[]).slice(1).map((seg, i) => {
        const prev = (input as DialogueSegment[])[i];
        return {
          atMs: seg.startMs,
          fromSpeakerId: prev.speakerId, toSpeakerId: seg.speakerId,
          sectionChange: seg.kind === "section" || prev.kind === "section"
            || (seg.kind !== undefined && prev.kind !== undefined && seg.kind !== prev.kind),
          prevDurationMs: prev.endMs - prev.startMs,
          nextDurationMs: seg.endMs - seg.startMs,
        };
      })
    : (input as CutBoundary[]);
  const target = getPreset(opts.preset).jlCutShareTarget;
  let jlCount = 0;
  let eligibleSeen = 0; // boundaries where J/L is actually an option
  return boundaries.map((b) => {
    const sameSpeaker = b.fromSpeakerId !== undefined
      && b.fromSpeakerId === b.toSpeakerId && !b.sectionChange;
    if (sameSpeaker) {
      return { boundaryMs: b.atMs, type: "straight" as const, audioOffsetMs: 0, eligible: false,
        reason: "Same-speaker jump cut: keep audio straight; disguise with 110-120% punch-in or B-roll cover." };
    }
    const eligibleIndex = eligibleSeen++;
    // Deterministic alternation, biased to keep cumulative share >= target.
    const shareIfStraight = jlCount / (eligibleIndex + 1);
    const wantJl = b.sectionChange || shareIfStraight < target || eligibleIndex % 2 === 0;
    if (!wantJl) {
      return { boundaryMs: b.atMs, type: "straight" as const, audioOffsetMs: 0, eligible: true,
        reason: "Straight cut for variety; J/L share already at target." };
    }
    // Alternate J/L by how many J/L cuts have been placed, not by boundary
    // index: index parity + the share rule otherwise yields J,straight,J,...
    // and never an L cut. Section changes always lead with J.
    const type = b.sectionChange || jlCount % 2 === 0 ? "J" as const : "L" as const;
    // Room is on the picture side the offset audio plays over: a J lead
    // plays over the PREVIOUS picture, an L trail over the NEXT picture.
    const roomMs = type === "J" ? b.prevDurationMs : b.nextDurationMs;
    const room = roomMs !== undefined && Number.isFinite(roomMs)
      ? Math.max(0, roomMs - 200) : Infinity;
    const range = type === "J" ? JL_RANGES.jLeadMs : JL_RANGES.lTrailMs;
    if (room < range.min) {
      // Not enough adjacent picture for even the minimum offset: fall back
      // to straight rather than emitting an impossible offset.
      return { boundaryMs: b.atMs, type: "straight" as const, audioOffsetMs: 0, eligible: true,
        reason: `Adjacent picture too short for a ${type}-cut offset (room ${Math.round(room)} ms < ${range.min} ms minimum); straight cut.` };
    }
    jlCount++;
    const offset = Math.min(range.defaultMax, Math.max(range.min, Math.min(type === "J" ? 750 : 600, room)));
    return type === "J"
      ? { boundaryMs: b.atMs, type, audioOffsetMs: -offset, eligible: true,
          reason: b.sectionChange
            ? "Section change: next scene audio leads picture (J-cut)."
            : "Speaker change: incoming voice leads picture (J-cut)." }
      : { boundaryMs: b.atMs, type, audioOffsetMs: offset, eligible: true,
          reason: "Previous voice trails over new picture/reaction (L-cut)." };
  });
}

/**
 * Share of eligible boundaries that are J/L. Mandatory same-speaker
 * straight cuts are excluded from the denominator — otherwise timelines
 * dominated by them could never reach the target. No eligible boundaries
 * (or no suggestions) is defined as 1 for a non-empty plan: nothing
 * eligible was missed. Empty plan stays 0.
 */
export function jlShare(suggestions: JlSuggestion[]): number {
  if (!suggestions.length) return 0;
  const eligible = suggestions.filter((s) => s.eligible !== false);
  if (!eligible.length) return 1;
  return eligible.filter((s) => s.type !== "straight").length / eligible.length;
}

/* ------------------------- confidence routing ------------------------- */

/** Detection confidence floors below which ops must not guess (§8). */
export const CONFIDENCE_FLOORS = {
  asrWord: 0.85,        // below: flag caption, don't burn as emphasis
  skinDetection: 0.8,   // below: no skin secondary
  reframeTracking: 0.8, // below: centre crop + flag
  speakerDiarisation: 0.8, // overlap: hold wide/grid
} as const;

export type Impact = "low" | "medium" | "high" | "critical";
export type Route = "auto" | "diff-approve" | "ask" | "block";

/**
 * Route an operation by confidence × impact (§8).
 * - auto: only high-confidence, reversible, low-taste-risk ops.
 * - diff-approve: propose in diff (reordering, B-roll, look >60% LUT,
 *   skin retouch, music generation, meaning-changing cuts never auto).
 * - ask: too uncertain to even propose cleanly; ask the human.
 * - block: do not apply; guessing here damages meaning/trust.
 * Numeric impact 0-1 maps: <0.25 low, <0.5 medium, <0.8 high, else critical.
 */
export function routeDecision(confidence: number, impact: Impact | number): Route {
  if (!(confidence >= 0 && confidence <= 1)) {
    throw new RangeError(`routeDecision: confidence must be 0-1, got ${confidence}`);
  }
  if (typeof impact === "number" && !(impact >= 0 && impact <= 1)) {
    throw new RangeError(`routeDecision: numeric impact must be 0-1, got ${impact}`);
  }
  if (typeof impact !== "number"
      && !["low", "medium", "high", "critical"].includes(impact)) {
    throw new RangeError(`routeDecision: unknown impact ${String(impact)}`);
  }
  const level: Impact = typeof impact === "number"
    ? impact < 0.25 ? "low" : impact < 0.5 ? "medium" : impact < 0.8 ? "high" : "critical"
    : impact;
  switch (level) {
    case "low":
      return confidence >= 0.85 ? "auto" : confidence >= 0.65 ? "diff-approve"
        : confidence >= 0.45 ? "ask" : "block";
    case "medium":
      return confidence >= 0.9 ? "diff-approve" : confidence >= 0.6 ? "ask" : "block";
    case "high":
      return confidence >= 0.9 ? "diff-approve" : confidence >= 0.7 ? "ask" : "block";
    case "critical":
      return confidence >= 0.95 ? "diff-approve" : confidence >= 0.8 ? "ask" : "block";
  }
}
