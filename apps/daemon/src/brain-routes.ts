/**
 * Brain routes: Director planning through the provider the user chose,
 * generic provider invocation, and whisper transcription.
 *
 *   POST /director/plan   {projectId, prompt, providerId?, allowCloud?}
 *                         -> {plan, brain:{name,kind,invoked,providerId?,
 *                             model?}, providerError?, fallback?}
 *   POST /providers/invoke {providerId?|capability?, prompt, system?,
 *                           model?, allowCloud?, fallback?}
 *                         -> {result}
 *   POST /captions/transcribe {assetId, language?, prompt?}
 *                         -> {available, text, cues, words, reason?}
 *   GET  /captions/whisper -> {available, binaryPath?, modelPath?, reason?}
 *
 * Honesty rules: a requested provider that fails is reported in
 * `providerError` and the plan falls back to the builtin brain labelled
 * `fallback: "builtin"` — never dressed up as the provider's answer.
 * Whisper absence is a 200 {available:false}, not an error.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Director, summarizeProject,
  type Brain, type DirectorPlan, type PlanStep,
} from "../../../packages/director/src/index.ts";
import {
  invokeCapability, invokeProvider, ProviderInvokeError, redactSecrets,
  type InvokeOptions, type InvokeResult, type Provider,
} from "../../../packages/providers/src/index.ts";
import {
  createWhisperAdapter, type WhisperAdapter,
} from "../../../packages/captions/src/whisper.ts";
import type { Project } from "../../../packages/core-ir/src/index.ts";
import { MAX_BODY_BYTES, readJsonObject, sendJson } from "./http.ts";

export interface BrainContext {
  getProject: (id: string) => Project | undefined;
  getProviders: (refresh: boolean) => Promise<Provider[]>;
  /** Store a plan so /director/approve can apply it. */
  rememberPlan: (projectId: string, plan: DirectorPlan) => void;
  /** Resolve an uploaded asset id to its local path (transcribe). */
  assetPath?: (assetId: string) => Promise<string | undefined>;
  /** Injectable for tests; defaults to real provider invocation. */
  invokeFn?: (provider: Provider, req: { prompt: string; system?: string; model?: string },
    opts: InvokeOptions) => Promise<InvokeResult>;
  /** Injectable for tests; defaults to the real whisper.cpp adapter. */
  whisper?: WhisperAdapter;
  providerTimeoutMs?: number;
}

const DIRECTOR_SYSTEM = [
  "You are the Director brain of 10xeditor, a local-first video editor.",
  "Reply with ONLY a JSON object: {\"steps\":[{\"id\":string,\"title\":string,",
  "\"rationale\"?:string,\"confidence\"?:number (0..1),\"ops\":[core-ir ops],",
  "\"deferredReason\"?:string (required when ops is empty)}]}.",
  "Ops use these types: project.rename, asset.add, asset.remove,",
  "timeline.addTrack, timeline.removeTrack, timeline.addClip,",
  "timeline.removeClip, timeline.moveClip, timeline.trimClip,",
  "timeline.setCaption, timeline.clearCaption, timeline.addKeyframe,",
  "timeline.removeKeyframe, colour.upsertGrade, colour.removeGrade,",
  "colour.applyToClip, photo.set, photo.clear, photo.addLayer,",
  "photo.updateLayer, photo.removeLayer, music.set, music.clear,",
  "music.addTrack, music.removeTrack, music.addNote, music.removeNote,",
  "music.setTempo. All times are milliseconds. Only reference track/clip/",
  "asset ids that exist in the project summary (or that your own earlier",
  "steps create). Human-craft restraint: preserve breaths and natural",
  "pacing, never over-cut, keep captions readable (<=17 chars/sec).",
  "If a step needs transcription or another capability you cannot do",
  "from the summary, give it no ops and a deferredReason naming it.",
  "No markdown fences, no commentary outside the JSON.",
].join(" ");

/** Extract PlanSteps from a provider reply (bare JSON or fenced). */
export function parsePlanSteps(text: string): PlanStep[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const startArr = candidate.indexOf("[");
  const from = start === -1 ? startArr : startArr === -1 ? start : Math.min(start, startArr);
  if (from === -1) throw new Error("provider reply contained no JSON plan");
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(from));
  } catch {
    // Trailing prose after the JSON: retry up to the last closing brace.
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    parsed = JSON.parse(candidate.slice(from, end + 1));
  }
  const rawSteps = Array.isArray(parsed)
    ? parsed
    : (parsed as { steps?: unknown })?.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error("provider plan JSON has no steps array");
  }
  if (rawSteps.length > 20) throw new Error(`provider plan has ${rawSteps.length} steps (cap 20)`);
  let opCount = 0;
  const steps: PlanStep[] = rawSteps.map((raw, i) => {
    const step = raw as Record<string, unknown>;
    if (!step || typeof step !== "object") throw new Error(`plan step ${i} is not an object`);
    const ops = Array.isArray(step.ops) ? step.ops : [];
    opCount += ops.length;
    return {
      id: typeof step.id === "string" && step.id ? step.id : `step-${i + 1}`,
      title: typeof step.title === "string" && step.title ? step.title : `Step ${i + 1}`,
      rationale: typeof step.rationale === "string" ? step.rationale : undefined,
      ops: ops as PlanStep["ops"],
      requires: Array.isArray(step.requires)
        ? step.requires.filter((r): r is string => typeof r === "string") : undefined,
      deferredReason: typeof step.deferredReason === "string" && step.deferredReason
        ? step.deferredReason
        : ops.length === 0 ? "Provider proposed this step without ops." : undefined,
      confidence: typeof step.confidence === "number" ? step.confidence : undefined,
      needsReview: step.needsReview === true ? true : undefined,
    };
  });
  if (opCount > 200) throw new Error(`provider plan has ${opCount} ops (cap 200)`);
  return steps;
}

function fail(req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(req, res, status, { error: { code, message } });
}

function invokeErrorStatus(code: string): number {
  if (code === "unavailable" || code === "missing_key" || code === "no_model" || code === "no_provider") return 503;
  if (code === "timeout") return 504;
  if (code === "unsupported" || code === "not_loopback" || code === "invalid_request") return 400;
  return 502;
}

export async function handleBrainRoute(
  req: IncomingMessage, res: ServerResponse, ctx: BrainContext,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = req.method ?? "GET";
  const isBrainRoute =
    (method === "POST" && ["/director/plan", "/providers/invoke", "/captions/transcribe"].includes(path)) ||
    (method === "GET" && path === "/captions/whisper");
  if (!isBrainRoute) return false;

  const invoke = ctx.invokeFn ?? invokeProvider;
  const invokeOpts: InvokeOptions = { timeoutMs: ctx.providerTimeoutMs ?? 180_000 };

  try {
    if (method === "GET" && path === "/captions/whisper") {
      const whisper = ctx.whisper ?? createWhisperAdapter();
      sendJson(req, res, 200, await whisper.detect());
      return true;
    }

    const body = await readJsonObject(req, MAX_BODY_BYTES,
      (code, message) => Object.assign(new Error(message), { code }));

    if (path === "/captions/transcribe") {
      const assetId = typeof body.assetId === "string" ? body.assetId : "";
      if (!assetId) { fail(req, res, 400, "missing_asset", "transcribe needs {assetId} of an uploaded asset"); return true; }
      const audioPath = ctx.assetPath ? await ctx.assetPath(assetId) : undefined;
      if (!audioPath) { fail(req, res, 404, "asset_not_found", `no uploaded asset "${assetId}"`); return true; }
      const whisper = ctx.whisper ?? createWhisperAdapter();
      const result = await whisper.transcribe(audioPath, {
        language: typeof body.language === "string" ? body.language : undefined,
        prompt: typeof body.prompt === "string" ? body.prompt : undefined,
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
      });
      sendJson(req, res, 200, result);
      return true;
    }

    if (path === "/providers/invoke") {
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      if (!prompt.trim()) { fail(req, res, 400, "missing_prompt", "invoke needs a non-empty {prompt}"); return true; }
      const providers = await ctx.getProviders(body.refresh === true);
      const request = {
        prompt,
        system: typeof body.system === "string" ? body.system : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
      };
      if (typeof body.providerId === "string" && body.providerId) {
        const provider = providers.find((p) => p.id === body.providerId);
        if (!provider) { fail(req, res, 404, "provider_not_found", `no provider "${body.providerId}"`); return true; }
        const result = await invoke(provider, request, invokeOpts);
        sendJson(req, res, 200, { result });
        return true;
      }
      const capability = typeof body.capability === "string" ? body.capability : "director";
      const result = ctx.invokeFn
        ? await (async () => {
            // Test injection replaces single-provider invocation; routing
            // still picks the provider the same way production does.
            const { routeCapability } = await import("../../../packages/providers/src/index.ts");
            const ranked = routeCapability(providers, capability as never, {
              allowCloud: body.allowCloud !== false,
            });
            if (!ranked.length) {
              throw new ProviderInvokeError("no_provider", `no available provider offers "${capability}"`);
            }
            return { ...await invoke(ranked[0].provider, request, invokeOpts), attempted: [ranked[0].provider.id] };
          })()
        : await invokeCapability(providers, capability as never, request, {
            ...invokeOpts,
            allowCloud: body.allowCloud !== false,
            fallback: body.fallback === true,
          });
      sendJson(req, res, 200, { result });
      return true;
    }

    // POST /director/plan — builtin by default, provider when asked.
    const project = typeof body.projectId === "string" ? ctx.getProject(body.projectId) : undefined;
    if (!project) { fail(req, res, 404, "project_not_found", "director needs a valid projectId"); return true; }
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!prompt.trim()) { fail(req, res, 400, "missing_prompt", "director plan needs a non-empty {prompt}"); return true; }

    const providerId = typeof body.providerId === "string" && body.providerId !== "builtin"
      ? body.providerId : undefined;
    if (!providerId) {
      const director = new Director();
      const plan = await director.plan(prompt, project);
      ctx.rememberPlan(project.id, plan);
      sendJson(req, res, 200, {
        plan,
        brain: { name: plan.brain.name, kind: plan.brain.kind, invoked: true },
      });
      return true;
    }

    const providers = await ctx.getProviders(body.refresh === true);
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) { fail(req, res, 404, "provider_not_found", `no provider "${providerId}"`); return true; }

    try {
      const summary = summarizeProject(project);
      const result = await invoke(provider, {
        system: DIRECTOR_SYSTEM,
        prompt: `Project summary (JSON):\n${JSON.stringify(summary)}\n\nEdit request: ${prompt}`,
        model: typeof body.model === "string" ? body.model : undefined,
      }, invokeOpts);
      const steps = parsePlanSteps(result.text);
      const brain: Brain = {
        name: provider.id,
        kind: provider.kind === "coding-tool" ? "coding-tool" : provider.kind === "local-model" ? "local" : "api",
        status: { available: true, invoked: true, detail: `Invoked ${provider.name} via the daemon.` },
        plan: () => steps,
      };
      const director = new Director({ brain });
      const plan = await director.plan(prompt, project);
      ctx.rememberPlan(project.id, plan);
      sendJson(req, res, 200, {
        plan,
        brain: {
          name: provider.id, kind: brain.kind, invoked: true,
          providerId: provider.id, providerName: provider.name, model: result.model,
          durationMs: result.durationMs,
        },
      });
      return true;
    } catch (e) {
      // Labelled fallback: the user still gets a reviewable plan, and the
      // response says plainly that their chosen brain did not produce it.
      const providerError = redactSecrets(e instanceof Error ? e.message : String(e));
      const director = new Director();
      const plan = await director.plan(prompt, project);
      ctx.rememberPlan(project.id, plan);
      sendJson(req, res, 200, {
        plan,
        brain: { name: plan.brain.name, kind: plan.brain.kind, invoked: true },
        fallback: "builtin",
        providerError: `${provider.name} could not plan: ${providerError}`,
      });
      return true;
    }
  } catch (e) {
    if (e instanceof ProviderInvokeError) {
      fail(req, res, invokeErrorStatus(e.code), e.code, redactSecrets(e.message));
      return true;
    }
    const code = (e as { code?: string })?.code;
    if (code === "body_too_large") { fail(req, res, 413, code, (e as Error).message); return true; }
    if (code === "invalid_json") { fail(req, res, 400, code, (e as Error).message); return true; }
    console.error("brain route error:", e);
    fail(req, res, 500, "internal_error", "unexpected brain-route error");
    return true;
  }
}
