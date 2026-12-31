/**
 * The Director loop: plan -> validate (dry-run ops) -> diff -> approve/reject
 * -> apply -> QC. A plan is never applied implicitly; approval is an explicit
 * state transition, and rejected/applied plans cannot transition again.
 */
import { applyOps, OpError, type Op, type Project } from "../../core-ir/src/index.ts";
import { BuiltinBrain, type BuiltinBrainOptions } from "./builtin-brain.ts";
import { resolveCraft, type CraftOptions, type ResolvedCraft } from "./craft.ts";
import { runQc } from "./qc.ts";
import { projectStats, summarizeProject } from "./summary.ts";
import {
  DirectorError,
  type Brain, type DirectorPlan, type PlanDiff, type PlanIssue, type PlanStep,
  type QcOptions, type QcReport, type RecipeLike, type RecipeResult, type RecipeStepResult,
} from "./types.ts";

export interface DirectorOptions {
  brain?: Brain;
  now?: () => string;
  /** Human-craft taste/restraint options; Natural preset by default.
   *  Coordinator can wire this shape from @10xeditor/craft. */
  craft?: CraftOptions;
}

export interface ApproveResult {
  project: Project;
  plan: DirectorPlan;
  diff: PlanDiff;
  qc: QcReport;
}

let planCounter = 0;

/** Stable-enough fingerprint of the exact project state a plan was made
 *  against (content hash + op-log length), for stale-plan detection. */
export function projectFingerprint(project: Project): string {
  const json = JSON.stringify(project);
  let hash = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(36)}:${json.length}:${project.opLog?.length ?? 0}`;
}

/** Ids a step's ops create (tracks, clips, grades, assets). */
function createdIds(step: PlanStep): Set<string> {
  const ids = new Set<string>();
  for (const op of step.ops) {
    const o = op as unknown as Record<string, unknown>;
    if (op.type === "timeline.addTrack") {
      const track = o.track as { id?: string; clips?: { id?: string }[] } | undefined;
      if (track?.id) ids.add(track.id);
      for (const clip of track?.clips ?? []) if (clip.id) ids.add(clip.id);
    } else if (op.type === "timeline.addClip") {
      const clip = o.clip as { id?: string } | undefined;
      if (clip?.id) ids.add(clip.id);
    } else if (op.type === "colour.upsertGrade") {
      const grade = o.grade as { id?: string } | undefined;
      if (grade?.id) ids.add(grade.id);
    } else if (op.type === "asset.add") {
      const asset = o.asset as { id?: string } | undefined;
      if (asset?.id) ids.add(asset.id);
    }
  }
  return ids;
}

/** Existing ids a step's ops reference (must exist before the step runs). */
function referencedIds(step: PlanStep): Set<string> {
  const ids = new Set<string>();
  for (const op of step.ops) {
    const o = op as unknown as Record<string, unknown>;
    for (const field of ["trackId", "clipId", "gradeId", "assetId"]) {
      if (typeof o[field] === "string") ids.add(o[field] as string);
    }
    if (op.type === "timeline.addClip") {
      const clip = o.clip as { assetId?: string; gradeId?: string | null } | undefined;
      if (clip?.assetId) ids.add(clip.assetId);
      if (clip?.gradeId) ids.add(clip.gradeId);
    }
  }
  // Ids the step itself creates are not external references.
  for (const id of createdIds(step)) ids.delete(id);
  return ids;
}

export class Director {
  #brain: Brain;
  #now: () => string;
  #craft: ResolvedCraft;
  constructor(opts: DirectorOptions = {}) {
    this.#craft = resolveCraft(opts.craft);
    this.#brain = opts.brain ?? new BuiltinBrain({ craft: this.#craft });
    this.#now = opts.now ?? (() => new Date().toISOString());
  }

  get craft(): ResolvedCraft {
    return this.#craft;
  }

  get brain(): Brain {
    return this.#brain;
  }

  /** Ask the brain for a plan, dry-run its ops, and summarise the diff.
   *  The input project is never mutated. */
  async plan(prompt: string, project: Project): Promise<DirectorPlan> {
    const steps = await this.#brain.plan(prompt, summarizeProject(project));
    return this.#buildPlan(prompt, project, steps, this.#brain);
  }

  /** Validate arbitrary steps (e.g. from a pack recipe) the same way. */
  validatePlan(steps: PlanStep[], project: Project): { ok: boolean; issues: PlanIssue[]; diff: PlanDiff | null } {
    const issues: PlanIssue[] = [];
    const seen = new Set<string>();
    if (!Array.isArray(steps) || steps.length === 0) {
      issues.push({ severity: "error", code: "empty_plan", message: "plan has no steps" });
      return { ok: false, issues, diff: null };
    }
    steps.forEach((step, i) => {
      if (!step || typeof step.id !== "string" || !step.id) {
        issues.push({ severity: "error", code: "invalid_step", message: `step ${i} has no id` });
      } else if (seen.has(step.id)) {
        issues.push({ severity: "error", code: "duplicate_step", message: `duplicate step id "${step.id}"`, stepId: step.id });
      } else seen.add(step.id);
      if (!step || typeof step.title !== "string" || !step.title) {
        issues.push({ severity: "error", code: "invalid_step", message: `step ${i} has no title`, stepId: step?.id });
      }
      if (!step || !Array.isArray(step.ops)) {
        issues.push({ severity: "error", code: "invalid_step", message: `step "${step?.id}" ops must be an array`, stepId: step?.id });
      } else if (step.ops.length === 0 && !step.deferredReason) {
        // The PlanStep contract requires a deferredReason for no-op steps;
        // without one this is malformed brain output, not a valid plan.
        issues.push({ severity: "error", code: "empty_step", message: `step "${step.id}" has no ops and no deferredReason`, stepId: step.id });
      }
      if (step && step.confidence !== undefined
        && (typeof step.confidence !== "number" || !Number.isFinite(step.confidence)
          || step.confidence < 0 || step.confidence > 1)) {
        issues.push({
          severity: "error", code: "invalid_confidence", stepId: step.id,
          message: `step "${step.id}" confidence ${String(step.confidence)} is outside the documented 0..1 range`,
        });
      }
      if (step && step.ops?.length > 0 && (step.needsReview || (step.confidence !== undefined && step.confidence < this.#craft.confidenceThreshold))) {
        issues.push({
          severity: "warning", code: "low_confidence", stepId: step.id,
          message: `step "${step.id}" is flagged for review (confidence ${step.confidence ?? "n/a"}, threshold ${this.#craft.confidenceThreshold}); taste calls are never applied silently`,
        });
      }
    });
    if (issues.some((i) => i.severity === "error")) return { ok: false, issues, diff: null };

    const ops: Op[] = steps.flatMap((s) => s.ops);
    try {
      const { project: after, diff } = applyOps(project, ops, { actor: `director:${this.#brain.name}`, now: this.#now() });
      const before = projectStats(project);
      const afterStats = projectStats(after);
      return {
        ok: true,
        issues,
        diff: {
          ...diff,
          steps: steps.map((s) => ({
            id: s.id, title: s.title, opCount: s.ops.length, deferred: s.ops.length === 0,
            confidence: s.confidence,
            needsReview: s.ops.length > 0 && (s.needsReview === true || (s.confidence !== undefined && s.confidence < this.#craft.confidenceThreshold)),
          })),
          flaggedSteps: steps
            .filter((s) => s.ops.length > 0 && (s.needsReview === true || (s.confidence !== undefined && s.confidence < this.#craft.confidenceThreshold)))
            .map((s) => s.id),
          before,
          after: afterStats,
          durationDeltaMs: afterStats.durationMs - before.durationMs,
        },
      };
    } catch (e) {
      if (e instanceof OpError) {
        // Map the flat op index back to its step for a useful error.
        let stepId: string | undefined;
        if (e.opIndex !== undefined) {
          let cursor = 0;
          for (const step of steps) {
            if (e.opIndex < cursor + step.ops.length) { stepId = step.id; break; }
            cursor += step.ops.length;
          }
        }
        issues.push({ severity: "error", code: e.code, message: e.message, stepId, opIndex: e.opIndex });
        return { ok: false, issues, diff: null };
      }
      throw e;
    }
  }

  /** Approve (all steps, or a subset by id) and apply. Runs QC on the result. */
  approve(plan: DirectorPlan, project: Project, opts: { stepIds?: string[]; qc?: QcOptions; acknowledgeFlagged?: boolean } = {}): ApproveResult {
    if (plan.status !== "awaiting-approval") {
      throw new DirectorError("invalid_state", `plan ${plan.id} is "${plan.status}"; only awaiting-approval plans can be approved`);
    }
    if (plan.projectId !== project.id) {
      throw new DirectorError("project_mismatch", `plan was made for project ${plan.projectId}, not ${project.id}`);
    }
    if (plan.baseFingerprint !== undefined && plan.baseFingerprint !== projectFingerprint(project)) {
      throw new DirectorError(
        "stale_plan",
        "project has changed since this plan was made; the displayed diff no longer describes the state it would apply to. Re-plan before approving.",
      );
    }
    const steps = opts.stepIds ? plan.steps.filter((s) => opts.stepIds?.includes(s.id)) : plan.steps;
    if (opts.stepIds && steps.length !== opts.stepIds.length) {
      const known = new Set(plan.steps.map((s) => s.id));
      const unknown = opts.stepIds.filter((id) => !known.has(id));
      throw new DirectorError("unknown_step", `unknown step id(s): ${unknown.join(", ")}`);
    }
    if (opts.stepIds) {
      // Reject subsets whose ops depend on omitted steps (e.g. punch-in
      // targeting clips the cleanup step creates) with the dependency
      // named, instead of failing obscurely inside applyOps.
      const selected = new Set(steps.map((s) => s.id));
      const existing = new Set<string>([
        ...project.assets.map((a) => a.id),
        ...project.colourGrades.map((g) => g.id),
        ...project.timeline.tracks.flatMap((tr) => [tr.id, ...tr.clips.map((c) => c.id)]),
      ]);
      const createdBySelected = new Set<string>();
      for (const step of plan.steps) {
        if (selected.has(step.id)) {
          const missing = [...referencedIds(step)]
            .filter((id) => !existing.has(id) && !createdBySelected.has(id));
          if (missing.length > 0) {
            const providers = plan.steps
              .filter((s) => !selected.has(s.id) && missing.some((id) => createdIds(s).has(id)))
              .map((s) => s.id);
            throw new DirectorError(
              "dependent_steps",
              `step "${step.id}" depends on id(s) ${missing.join(", ")} created by omitted step(s) ${providers.join(", ") || "(unknown)"}; approve those steps too or re-plan without them`,
            );
          }
          for (const id of createdIds(step)) createdBySelected.add(id);
        }
      }
    }
    const flagged = (plan.diff?.flaggedSteps ?? []).filter((id) => steps.some((s) => s.id === id));
    if (flagged.length > 0 && !opts.acknowledgeFlagged) {
      throw new DirectorError(
        "flagged_steps",
        `plan has low-confidence/taste step(s) flagged for review: ${flagged.join(", ")}. Review the diff, then approve with acknowledgeFlagged: true.`,
      );
    }
    const validation = this.validatePlan(steps, project);
    if (!validation.ok || !validation.diff) {
      throw new DirectorError("invalid_plan", `plan no longer applies cleanly: ${validation.issues.map((i) => i.message).join("; ")}`);
    }
    const { project: applied } = applyOps(project, steps.flatMap((s) => s.ops), {
      actor: `director:${plan.brain.name}`, now: this.#now(),
    });
    plan.status = "applied";
    // Loudness target from a deferred loudness step feeds QC automatically.
    const loudnessStep = plan.steps.find((s) => s.id === "loudness" && typeof s.params?.targetLufs === "number");
    const qc = runQc(applied, {
      targetLufs: loudnessStep?.params?.targetLufs as number | undefined,
      warnCaptionCharsPerSec: this.#craft.captionTargetCps,
      maxCaptionCharsPerSec: this.#craft.captionMaxCps,
      truePeakCeilingDbtp: this.#craft.truePeakCeilingDbtp,
      maxCutsPerMinute: this.#craft.maxCutsPerMinute,
      ...opts.qc,
    });
    return { project: applied, plan, diff: validation.diff, qc };
  }

  reject(plan: DirectorPlan): DirectorPlan {
    if (plan.status !== "awaiting-approval" && plan.status !== "invalid") {
      throw new DirectorError("invalid_state", `plan ${plan.id} is "${plan.status}" and cannot be rejected`);
    }
    plan.status = "rejected";
    return plan;
  }

  qc(project: Project, opts: QcOptions = {}): QcReport {
    return runQc(project, {
      warnCaptionCharsPerSec: this.#craft.captionTargetCps,
      maxCaptionCharsPerSec: this.#craft.captionMaxCps,
      truePeakCeilingDbtp: this.#craft.truePeakCeilingDbtp,
      maxCutsPerMinute: this.#craft.maxCutsPerMinute,
      ...opts,
    });
  }

  /**
   * Execute a pack recipe (e.g. talking-head-cleanup). Known actions are
   * translated into one combined builtin plan so cuts/captions/grade stay
   * consistent; unknown actions and capability-gated steps are reported as
   * deferred/unknown instead of being silently dropped. Nothing is applied
   * unless { approve: true }.
   */
  executeRecipe(recipe: RecipeLike, project: Project, opts: { approve?: boolean; qc?: QcOptions } = {}): RecipeResult {
    const recipeSteps = Array.isArray(recipe) ? recipe : "payload" in recipe ? recipe.payload.steps : recipe.steps;
    const recipeId = Array.isArray(recipe) ? "recipe" : recipe.id ?? "recipe";
    const brainOpts: BuiltinBrainOptions = { craft: this.#craft };
    const promptParts: string[] = [];
    const actionToStep = new Map<string, string>();
    const results: RecipeStepResult[] = [];
    const hasWords = project.timeline.tracks.some((t) => t.clips.some((c) => (c.caption?.words?.length ?? 0) > 0));

    for (const step of recipeSteps) {
      const params = step.params ?? {};
      switch (step.action) {
        case "asr.transcribe":
          results.push({
            id: step.id, title: step.title, action: step.action,
            status: hasWords ? "skipped" : "deferred",
            detail: hasWords ? "Word timings already present." : "Needs an ASR provider; no transcript in project yet.",
            params: step.params,
          });
          break;
        case "timeline.removeSilence":
          if (typeof params.minSilenceMs === "number") brainOpts.minSilenceMs = params.minSilenceMs;
          if (typeof params.padMs === "number") brainOpts.padMs = params.padMs;
          promptParts.push("talking-head cleanup, remove silence");
          actionToStep.set(step.id, "cleanup");
          break;
        case "timeline.removeFillerWords":
          brainOpts.removeAllFiller = true;
          if (Array.isArray(params.words)) brainOpts.fillerWords = params.words.filter((w): w is string => typeof w === "string");
          promptParts.push("remove filler words");
          actionToStep.set(step.id, "cleanup");
          break;
        case "timeline.punchIn":
          if (typeof params.scale === "number") brainOpts.punchInScale = params.scale;
          promptParts.push("punch in");
          actionToStep.set(step.id, "punch-in");
          break;
        case "captions.generate":
          promptParts.push("regenerate captions");
          actionToStep.set(step.id, "captions");
          break;
        case "audio.normalizeLoudness":
          if (typeof params.targetLufs === "number") brainOpts.targetLufs = params.targetLufs;
          promptParts.push(`normalise loudness to ${params.targetLufs ?? -14} LUFS`);
          actionToStep.set(step.id, "loudness");
          break;
        case "colour.applyGrade":
        case "grade.apply":
          promptParts.push(`apply ${typeof params.preset === "string" ? params.preset : "cinematic"} grade`);
          actionToStep.set(step.id, "grade");
          break;
        case "timeline.reframe":
          promptParts.push(`reframe variants ${Array.isArray(params.variants) ? params.variants.join(" ") : "9:16"}`);
          actionToStep.set(step.id, "reframe");
          break;
        case "music.generate":
          promptParts.push(`generate ${typeof params.genre === "string" ? params.genre : "lofi"} music score`);
          actionToStep.set(step.id, "music");
          break;
        default:
          results.push({
            id: step.id, title: step.title, action: step.action, status: "unknown-action",
            detail: `No builtin executor for action "${step.action}"; a coding-tool/local brain can implement it via ops.`,
            params: step.params,
          });
      }
    }

    const brain = new BuiltinBrain(brainOpts);
    const steps = promptParts.length ? brain.plan(promptParts.join(", "), summarizeProject(project)) : [];
    // A recipe that only transcribes / has unknown actions still gets a plan
    // object (with a deferred marker step) so callers have one shape.
    if (steps.length === 0) {
      steps.push({ id: "recipe-deferred", title: "Recipe steps deferred", ops: [], deferredReason: "No executable builtin actions in this recipe yet." });
    }
    const plan = this.#buildPlan(`recipe:${recipeId}`, project, steps, brain);
    const planStepById = new Map(plan.steps.map((s) => [s.id, s]));
    for (const step of recipeSteps) {
      const mapped = actionToStep.get(step.id);
      if (!mapped) continue;
      const planStep = planStepById.get(mapped);
      results.push({
        id: step.id, title: step.title, action: step.action,
        status: planStep && planStep.ops.length > 0 ? "planned" : "deferred",
        detail: planStep?.deferredReason ?? planStep?.rationale ?? "Planned as ops; approve to apply.",
        params: step.params,
      });
    }
    // Preserve recipe order in the report.
    const order = new Map(recipeSteps.map((s, i) => [s.id, i]));
    results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

    if (opts.approve && plan.status === "awaiting-approval") {
      // executeRecipe({approve:true}) is the caller's explicit approval,
      // including flagged steps, which stay visible in plan.diff.flaggedSteps.
      const { project: applied, qc } = this.approve(plan, project, { qc: opts.qc, acknowledgeFlagged: true });
      return { plan, steps: results, project: applied, qc };
    }
    return { plan, steps: results };
  }

  #buildPlan(prompt: string, project: Project, steps: PlanStep[], brain: Brain): DirectorPlan {
    const validation = this.validatePlan(steps, project);
    planCounter += 1;
    return {
      id: `plan_${Date.now().toString(36)}${planCounter.toString(36)}`,
      prompt,
      brain: { name: brain.name, kind: brain.kind },
      projectId: project.id,
      steps,
      status: validation.ok ? "awaiting-approval" : "invalid",
      validation: { ok: validation.ok, issues: validation.issues },
      diff: validation.diff,
      createdAt: this.#now(),
      baseFingerprint: projectFingerprint(project),
      baseOpLogLength: project.opLog?.length ?? 0,
    };
  }
}
