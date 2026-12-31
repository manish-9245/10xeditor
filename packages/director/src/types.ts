/**
 * Director loop types: plan -> ops -> diff -> approve -> QC.
 * Erasable TypeScript only: runs directly under Node type stripping.
 */
import type { CaptionWord, DiffSummary, Id, Keyframe, Op, Project } from "../../core-ir/src/index.ts";

export type BrainKind = "coding-tool" | "api" | "local" | "builtin";

/** One planned unit of work. `ops` are real core-ir ops; a step with no ops
 *  must say why via `deferredReason` (e.g. it needs ASR or an audio engine). */
export interface PlanStep {
  id: string;
  title: string;
  rationale?: string;
  ops: Op[];
  /** Capabilities the step needs before it can produce ops, e.g. ["asr"]. */
  requires?: string[];
  /** Set when the step intentionally produces no ops yet. */
  deferredReason?: string;
  params?: Record<string, unknown>;
  /** 0..1. Below 0.7 the step is diff-flagged for review — low-confidence
   *  taste calls are never applied silently (see docs/human-craft.md). */
  confidence?: number;
  needsReview?: boolean;
}

export interface SummaryClip {
  id: Id;
  startMs: number;
  durationMs: number;
  inMs?: number;
  assetId?: Id;
  label?: string;
  opacity?: number;
  gainDb?: number;
  gradeId?: Id | null;
  captionText?: string;
  /** Clip-relative word timings, when a transcript exists. */
  words?: CaptionWord[];
  keyframes?: Keyframe[];
}

export interface SummaryTrack {
  id: Id;
  kind: "video" | "audio" | "caption" | "effect";
  name: string;
  clips: SummaryClip[];
}

/** Everything a brain is allowed to see. Deliberately JSON-serialisable so
 *  the same summary can be handed to a coding tool over MCP. */
export interface ProjectSummary {
  projectId: Id;
  name: string;
  durationMs: number;
  timeline: { width: number; height: number; fps: number; aspect: number };
  tracks: SummaryTrack[];
  assets: { id: Id; kind: string; name: string; durationMs?: number }[];
  grades: { id: Id; name: string }[];
  hasMusic: boolean;
  music?: { bpm: number; key?: string; trackCount: number };
  counts: { videoClips: number; audioClips: number; captionClips: number; assets: number; ops: number };
}

export interface BrainStatus {
  available: boolean;
  /** False for detected-but-not-invoked providers: detection is not a call. */
  invoked: boolean;
  detail: string;
}

export interface Brain {
  name: string;
  kind: BrainKind;
  status?: BrainStatus;
  plan(prompt: string, projectSummary: ProjectSummary): PlanStep[] | Promise<PlanStep[]>;
}

export type PlanStatus = "awaiting-approval" | "invalid" | "applied" | "rejected";

export interface PlanIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  stepId?: string;
  opIndex?: number;
}

export interface ProjectStats {
  durationMs: number;
  videoClips: number;
  audioClips: number;
  captionClips: number;
  grades: number;
  hasMusic: boolean;
  musicBpm?: number;
}

export interface PlanDiff extends DiffSummary {
  steps: { id: string; title: string; opCount: number; deferred: boolean; confidence?: number; needsReview: boolean }[];
  /** Step ids the human should look at before approving (low confidence). */
  flaggedSteps: string[];
  before: ProjectStats;
  after: ProjectStats;
  durationDeltaMs: number;
}

export interface DirectorPlan {
  id: string;
  prompt: string;
  brain: { name: string; kind: BrainKind };
  projectId: Id;
  steps: PlanStep[];
  status: PlanStatus;
  validation: { ok: boolean; issues: PlanIssue[] };
  /** Null when the plan is invalid (dry-run failed). */
  diff: PlanDiff | null;
  createdAt: string;
  /** Fingerprint + op-log length of the project the plan was made against.
   *  approve() rejects the plan as stale if the project has since changed,
   *  so the displayed diff always describes the state being applied to. */
  baseFingerprint?: string;
  baseOpLogLength?: number;
}

export interface QcIssue {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  path?: string;
  trackId?: Id;
  clipId?: Id;
  fix?: string;
}

export interface QcOptions {
  /** Integrated loudness target in LUFS. Default -14 (shorts/YouTube). */
  targetLufs?: number;
  /** Measured integrated loudness, when an analyser has run. */
  measuredLufs?: number;
  /** Allowed deviation from target. Default 1 LU. */
  loudnessToleranceLu?: number;
  /** Caption font size used for safe-area / line estimates. Default 54. */
  captionFontSizePx?: number;
  /** Comfortable caption speed; above this QC warns. Default 17 chars/sec. */
  warnCaptionCharsPerSec?: number;
  /** Hard caption speed ceiling; above this QC errors. Default 20 chars/sec. */
  maxCaptionCharsPerSec?: number;
  /** Measured true peak in dBTP, when an analyser has run. */
  measuredTruePeakDbtp?: number;
  /** True only when picture clips are known to carry embedded audio.
   *  MIDI music (project.music) is not rendered as audio, and a video
   *  asset's audio stream cannot be assumed from the IR alone. */
  hasEmbeddedAudio?: boolean;
  /** True-peak ceiling. Default -1 dBTP. */
  truePeakCeilingDbtp?: number;
  /** Restraint budget: video cuts per minute before QC warns. Default 12 (natural). */
  maxCutsPerMinute?: number;
  /** Measured skin hue deviation from the skin-tone line, degrees. */
  measuredSkinHueDeviationDeg?: number;
  /** Skin texture retention ratio after retouch (1 = untouched). */
  textureRetention?: number;
}

export interface QcReport {
  ok: boolean;
  issues: QcIssue[];
  counts: { error: number; warning: number; info: number };
  loudness: {
    targetLufs: number;
    measuredLufs?: number;
    status: "pass" | "fail" | "unmeasured" | "no-audio";
    truePeakCeilingDbtp: number;
    measuredTruePeakDbtp?: number;
  };
  /** Human-craft metrics (docs/human-craft.md). Skin hue is a grade-based
   *  proxy until pixel analysis exists — labelled as such, never faked. */
  metrics: {
    cutDensityPerMinute: number;
    captionMaxCharsPerSec: number;
    captionMaxLines: number;
    skinHueDeviationProxy: number;
    maxZoomJump: number;
    maxReframeJump: number;
    wordsPerMinute?: number;
    shotLengthCv?: number;
  };
  stats: ProjectStats;
}

/** Structural shape of a packs recipe (avoids a director -> packs dependency). */
export interface RecipeStepLike {
  id: string;
  title: string;
  action: string;
  params?: Record<string, unknown>;
}
export type RecipeLike =
  | RecipeStepLike[]
  | { id?: string; payload: { steps: RecipeStepLike[] } }
  | { id?: string; steps: RecipeStepLike[] };

export interface RecipeStepResult {
  id: string;
  title: string;
  action: string;
  status: "planned" | "deferred" | "skipped" | "unknown-action";
  detail: string;
  params?: Record<string, unknown>;
}

export interface RecipeResult {
  plan: DirectorPlan;
  steps: RecipeStepResult[];
  /** Present only when executed with { approve: true } and the plan was valid. */
  project?: Project;
  qc?: QcReport;
}

export class DirectorError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DirectorError";
    this.code = code;
  }
}
