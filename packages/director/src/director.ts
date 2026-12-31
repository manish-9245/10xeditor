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
        issues.push({ severity: "warning", code: "empty_step", message: `step "${step.id}" has no ops and no deferredReason`, stepId: step.id });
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
    const steps = opts.stepIds ? plan.steps.filter((s) => opts.stepIds?.includes(s.id)) : plan.steps;
    if (opts.stepIds && steps.length !== opts.stepIds.length) {
      const known = new Set(plan.steps.map((s) => s.id));
      const unknown = opts.stepIds.filter((id) => !known.has(id));
      throw new DirectorError("unknown_step", `unknown step id(s): ${unknown.join(", ")}`);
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
    };
  }
}
