/**
 * Provider invocation: actually call the brain the user chose.
 *
 * Three routes, matching detection (detect.ts) and the "no key required"
 * promise — a coding tool or a local model is a complete answer, an API
 * key is only ever an option the user opted into:
 *
 *  - coding-tool: spawn the detected binary with an argv array (never a
 *    shell, so prompt text can never become shell syntax), in a throwaway
 *    sandbox cwd, with a scrubbed environment (no API keys/tokens are
 *    handed to a child that does not need them), a timeout that kills the
 *    process tree root, and a hard output cap.
 *  - api-key: fetch the vendor's chat endpoint with the key read from the
 *    secret store (env today, OS keychain placeholder) at call time. The
 *    key is placed only in the auth header — never logged, never put in
 *    an error message (vendor error bodies are redacted against it).
 *  - local-model: probe the loopback server for models when none is
 *    known, then POST a chat completion. Non-loopback endpoints are
 *    refused here too, not just at detection time, so a hand-built
 *    Provider object cannot smuggle a remote endpoint in as "local".
 *
 * Every failure is a ProviderInvokeError with a stable `code`; callers
 * (daemon Director route, studio) decide whether to fall back to the
 * builtin brain, and must label that fallback — invocation failure is
 * never silently dressed up as a provider answer.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLoopbackUrl } from "./detect.ts";
import { routeCapability, type RoutePrefs } from "./route.ts";
import { EnvSecretStore, KeychainSecretStore, type SecretStore } from "./secrets.ts";
import type { Capability, Provider } from "./types.ts";

export interface InvokeRequest {
  prompt: string;
  system?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface InvokeResult {
  providerId: string;
  providerName: string;
  kind: Provider["kind"];
  text: string;
  model?: string;
  /** Token usage when the vendor/server reported it. */
  usage?: { inputTokens?: number; outputTokens?: number };
  durationMs: number;
}

export type InvokeErrorCode =
  | "unavailable" | "unsupported" | "missing_key" | "not_loopback"
  | "no_model" | "timeout" | "output_too_large" | "exit_nonzero"
  | "http_error" | "invalid_response" | "spawn_failed" | "no_provider"
  | "invalid_request";

export class ProviderInvokeError extends Error {
  code: InvokeErrorCode;
  providerId?: string;
  constructor(code: InvokeErrorCode, message: string, providerId?: string) {
    super(message);
    this.name = "ProviderInvokeError";
    this.code = code;
    this.providerId = providerId;
  }
}

/** Richer fetch surface for invocation (detect.ts keeps its narrow one). */
export type InvokeFetchFn = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}>;

export interface InvokeOptions {
  /** Per-call timeout. Default 180s (coding tools / local models are slow). */
  timeoutMs?: number;
  /** Hard cap on captured stdout+stderr / response body. Default 1 MB. */
  maxOutputBytes?: number;
  /** Sandbox cwd for coding tools. Default: fresh temp dir, removed after. */
  cwd?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: InvokeFetchFn;
  /** Secret source for API keys. Default: env, then OS keychain placeholder. */
  secretStore?: SecretStore;
  /** Extra env for a coding-tool child (secret-looking keys still scrubbed). */
  extraEnv?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT = 1_000_000;

/** Replace every occurrence of each secret (and bearer-looking tokens). */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
}

const SECRET_KEY_RE = /(API[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|AUTH)/i;
const ENV_ALLOWLIST = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "SHELL", "SystemRoot", "windir", "APPDATA", "LOCALAPPDATA",
  "USERPROFILE", "ProgramFiles", "ProgramData", "COMSPEC", "PATHEXT",
]);
// OPENCODE_ carries config (OPENCODE_CONFIG, OPENCODE_CONFIG_DIR, …);
// secret-looking keys under any prefix (e.g. OPENCODE_API_KEY) are still
// dropped by SECRET_KEY_RE above, which is checked first.
const ENV_ALLOW_PREFIXES = ["CLAUDE_", "CODEX_", "CURSOR_", "GEMINI_", "OPENCODE_", "XDG_", "LC_"];

/**
 * Environment for a coding-tool child: allowlisted basics (PATH/HOME so
 * the tool finds its own sign-in) plus tool config prefixes, minus
 * anything secret-looking. The user's API keys are never inherited by a
 * subprocess that has no business seeing them.
 */
export function scrubEnv(
  env: Record<string, string | undefined>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...env, ...extra })) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (SECRET_KEY_RE.test(key)) continue;
    if (ENV_ALLOWLIST.has(key) || ENV_ALLOW_PREFIXES.some((p) => key.startsWith(p))) {
      out[key] = value;
    }
  }
  return out;
}

export interface CodingToolArgvOptions {
  /** Model override. OpenCode: `provider/model` (see `opencode models`). */
  model?: string;
  /** Agent override. OpenCode: built-in `plan`/`build` or a custom agent. */
  agent?: string;
}

/**
 * OpenCode model ids are `provider/model` (extra `/` segments allowed for
 * routers like openrouter). Each segment must start alphanumeric, which
 * rejects flag-like values (`--model`, `-m…`), paths (`../x`), whitespace
 * and shell/argv punctuation before they can reach the child.
 */
const OPENCODE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._~+:-]*(\/[A-Za-z0-9][A-Za-z0-9._~+:-]*)+$/;
const OPENCODE_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Default OpenCode agent: `plan` is read-only-ish, right for directing. */
export const OPENCODE_DEFAULT_AGENT = "plan";

function validateOpenCodeModel(model: string): string {
  if (model.length > 200 || !OPENCODE_MODEL_RE.test(model)) {
    throw new ProviderInvokeError(
      "invalid_request",
      `invalid OpenCode model "${model}": expected provider/model as listed by \`opencode models\``,
      "opencode",
    );
  }
  return model;
}

function validateOpenCodeAgent(agent: string): string {
  if (agent.length > 64 || !OPENCODE_AGENT_RE.test(agent)) {
    throw new ProviderInvokeError(
      "invalid_request",
      `invalid OpenCode agent "${agent}": expected an agent name like "plan" or "build"`,
      "opencode",
    );
  }
  return agent;
}

/**
 * Non-interactive argv per coding tool. The prompt is one argv element —
 * with shell:false it cannot be reinterpreted, however hostile its text.
 * Exported so tests (and curious users) can see exactly what would run.
 * Options only affect tools that take them (OpenCode today); invalid
 * model/agent values throw ProviderInvokeError("invalid_request").
 */
export function codingToolArgv(
  providerId: string, prompt: string, opts: CodingToolArgvOptions = {},
): string[] | null {
  switch (providerId) {
    case "claude-code": return ["-p", prompt];
    case "codex": return ["exec", prompt];
    case "cursor": return ["-p", prompt];
    case "gemini-cli": return ["-p", prompt];
    case "opencode": {
      // https://opencode.ai/v1/docs/cli/ — `opencode run --agent <name>
      // [--model provider/model] <message>`. No --format json: the
      // Director wants the reply text, not the event stream.
      const agent = validateOpenCodeAgent(opts.agent?.trim() || OPENCODE_DEFAULT_AGENT);
      const model = opts.model?.trim() ? validateOpenCodeModel(opts.model.trim()) : undefined;
      return ["run", "--agent", agent, ...(model ? ["--model", model] : []), prompt];
    }
    default: return null;
  }
}

interface ChildResult { code: number | null; stdout: string; stderr: string }

function runChild(
  binary: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; maxOutputBytes: number },
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Own process group (POSIX) so a timeout/cap kill reaches helpers
      // the tool spawned, not just the root — otherwise grandchildren
      // keep the pipes (and the call) alive past the kill.
      detached: process.platform !== "win32",
    });
    const killTree = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, signal); return; } catch { /* group gone */ }
      }
      try { child.kill(signal); } catch { /* already gone */ }
    };
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      fn();
    };
    const kill = (code: InvokeErrorCode, message: string) => {
      // SIGTERM first so the tool can clean up; SIGKILL if it lingers.
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), 2_000);
      killTimer.unref?.();
      finish(() => reject(new ProviderInvokeError(code, message)));
    };
    const timer = setTimeout(
      () => kill("timeout", `timed out after ${opts.timeoutMs}ms and was killed`),
      opts.timeoutMs,
    );
    timer.unref?.();

    const onData = (sink: "stdout" | "stderr") => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > opts.maxOutputBytes) {
        kill("output_too_large", `output exceeded the ${opts.maxOutputBytes}-byte cap and was killed`);
        return;
      }
      if (sink === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    child.on("error", (err) => finish(() => reject(
      new ProviderInvokeError("spawn_failed", `could not start ${binary}: ${err.message}`),
    )));
    child.on("close", (code) => finish(() => resolve({ code, stdout, stderr })));
  });
}

async function invokeCodingTool(
  provider: Provider, req: InvokeRequest, opts: InvokeOptions, started: number,
): Promise<InvokeResult> {
  if (!provider.binaryPath) {
    throw new ProviderInvokeError("unavailable", `${provider.name} has no detected binary. ${provider.detail}`, provider.id);
  }
  const prompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;
  // OpenCode model/agent: explicit request model wins, then
  // TENX_OPENCODE_MODEL / TENX_OPENCODE_AGENT, then OpenCode's own config
  // (no --model) and the read-only-ish `plan` agent. Values are validated
  // in codingToolArgv; a flag-like value is rejected, never passed on.
  const env = opts.env ?? process.env;
  const model = provider.id === "opencode"
    ? (req.model?.trim() || env.TENX_OPENCODE_MODEL?.trim() || undefined)
    : undefined;
  const agent = provider.id === "opencode"
    ? (env.TENX_OPENCODE_AGENT?.trim() || undefined)
    : undefined;
  const args = codingToolArgv(provider.id, prompt, { model, agent });
  if (!args) {
    throw new ProviderInvokeError("unsupported", `no non-interactive invocation is known for coding tool "${provider.id}"`, provider.id);
  }
  const ownSandbox = !opts.cwd;
  const cwd = opts.cwd ?? await mkdtemp(join(tmpdir(), "10xeditor-brain-"));
  try {
    const result = await runChild(provider.binaryPath, args, {
      cwd,
      env: scrubEnv(env, opts.extraEnv),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT,
    }).catch((e: unknown) => {
      if (e instanceof ProviderInvokeError && !e.providerId) e.providerId = provider.id;
      throw e;
    });
    if (result.code !== 0) {
      const tail = redactSecrets(result.stderr.trim().split("\n").slice(-4).join("\n")).slice(0, 500);
      throw new ProviderInvokeError(
        "exit_nonzero",
        `${provider.name} exited ${result.code}${tail ? `: ${tail}` : ""}`,
        provider.id,
      );
    }
    const text = result.stdout.trim();
    if (!text) {
      throw new ProviderInvokeError("invalid_response", `${provider.name} exited 0 but printed nothing`, provider.id);
    }
    return {
      providerId: provider.id, providerName: provider.name, kind: provider.kind,
      text, ...(model ? { model } : {}), durationMs: Date.now() - started,
    };
  } finally {
    if (ownSandbox) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- API keys

interface ApiKeyInvokeSpec {
  envVars: string[];
  modelEnvVar: string;
  defaultModel: string;
  build: (model: string, req: InvokeRequest, key: string) => { url: string; headers: Record<string, string>; body: unknown };
  parse: (body: unknown) => { text: string; model?: string; usage?: InvokeResult["usage"] };
}

const API_KEY_SPECS: Record<string, ApiKeyInvokeSpec> = {
  anthropic: {
    envVars: ["ANTHROPIC_API_KEY"],
    modelEnvVar: "TENX_ANTHROPIC_MODEL",
    defaultModel: "claude-sonnet-4-5",
    build: (model, req, key) => ({
      url: "https://api.anthropic.com/v1/messages",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model,
        max_tokens: req.maxTokens ?? 4096,
        ...(req.system ? { system: req.system } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        messages: [{ role: "user", content: req.prompt }],
      },
    }),
    parse: (body) => {
      const b = body as { content?: { type?: string; text?: string }[]; model?: string;
        usage?: { input_tokens?: number; output_tokens?: number } };
      return {
        text: (b.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""),
        model: b.model,
        usage: { inputTokens: b.usage?.input_tokens, outputTokens: b.usage?.output_tokens },
      };
    },
  },
  openai: {
    envVars: ["OPENAI_API_KEY"],
    modelEnvVar: "TENX_OPENAI_MODEL",
    defaultModel: "gpt-4o-mini",
    build: (model, req, key) => ({
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: {
        model,
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        messages: [
          ...(req.system ? [{ role: "system", content: req.system }] : []),
          { role: "user", content: req.prompt },
        ],
      },
    }),
    parse: (body) => {
      const b = body as { choices?: { message?: { content?: string } }[]; model?: string;
        usage?: { prompt_tokens?: number; completion_tokens?: number } };
      return {
        text: b.choices?.[0]?.message?.content ?? "",
        model: b.model,
        usage: { inputTokens: b.usage?.prompt_tokens, outputTokens: b.usage?.completion_tokens },
      };
    },
  },
  google: {
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    modelEnvVar: "TENX_GOOGLE_MODEL",
    defaultModel: "gemini-2.0-flash",
    build: (model, req, key) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: {
        ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
        contents: [{ role: "user", parts: [{ text: req.prompt }] }],
        generationConfig: {
          ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        },
      },
    }),
    parse: (body) => {
      const b = body as { candidates?: { content?: { parts?: { text?: string }[] } }[];
        modelVersion?: string; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
      return {
        text: (b.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join(""),
        model: b.modelVersion,
        usage: { inputTokens: b.usageMetadata?.promptTokenCount, outputTokens: b.usageMetadata?.candidatesTokenCount },
      };
    },
  },
};

async function readSecret(
  spec: ApiKeyInvokeSpec, opts: InvokeOptions,
): Promise<string | null> {
  const stores: SecretStore[] = opts.secretStore
    ? [opts.secretStore]
    : [new EnvSecretStore(opts.env ?? process.env), new KeychainSecretStore()];
  for (const store of stores) {
    for (const name of spec.envVars) {
      const value = await store.get(name).catch(() => null);
      if (value) return value;
    }
  }
  return null;
}

async function fetchJson(
  fetchFn: InvokeFetchFn,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  opts: InvokeOptions,
  provider: Provider,
  secrets: readonly (string | null)[] = [],
): Promise<unknown> {
  let res: Awaited<ReturnType<InvokeFetchFn>>;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new ProviderInvokeError("timeout", `${provider.name} did not answer within ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`, provider.id);
    }
    throw new ProviderInvokeError(
      "http_error",
      redactSecrets(`${provider.name} request failed: ${e instanceof Error ? e.message : String(e)}`, secrets),
      provider.id,
    );
  }
  const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  let text: string;
  if (res.text) {
    text = await res.text().catch(() => "");
  } else {
    const json = await res.json().catch(() => null);
    text = json === null ? "" : JSON.stringify(json);
  }
  if (text.length > max) {
    throw new ProviderInvokeError("output_too_large", `${provider.name} response exceeded the ${max}-byte cap`, provider.id);
  }
  if (!res.ok) {
    throw new ProviderInvokeError(
      "http_error",
      redactSecrets(`${provider.name} answered HTTP ${res.status}: ${text.slice(0, 300)}`, secrets),
      provider.id,
    );
  }
  try {
    return text ? JSON.parse(text) as unknown : null;
  } catch {
    throw new ProviderInvokeError("invalid_response", `${provider.name} returned non-JSON output`, provider.id);
  }
}

async function invokeApiKey(
  provider: Provider, req: InvokeRequest, opts: InvokeOptions, started: number,
): Promise<InvokeResult> {
  const spec = API_KEY_SPECS[provider.id];
  if (!spec) {
    throw new ProviderInvokeError(
      "unsupported",
      `${provider.name} has no text/director invocation adapter (it serves other capabilities); pick a coding tool, local model, or a director-capable API key`,
      provider.id,
    );
  }
  const key = await readSecret(spec, opts);
  if (!key) {
    throw new ProviderInvokeError(
      "missing_key",
      `no key found for ${provider.name} (set ${spec.envVars.join(" or ")} — or skip the key and use a coding tool / local model)`,
      provider.id,
    );
  }
  const env = opts.env ?? process.env;
  const model = req.model ?? env[spec.modelEnvVar] ?? spec.defaultModel;
  const { url, headers, body } = spec.build(model, req, key);
  const fetchFn = opts.fetchFn ?? ((u, init) => fetch(u, init));
  const json = await fetchJson(fetchFn, url, {
    method: "POST", headers, body: JSON.stringify(body),
  }, opts, provider, [key]);
  const parsed = spec.parse(json);
  if (!parsed.text.trim()) {
    throw new ProviderInvokeError("invalid_response", `${provider.name} returned an empty completion`, provider.id);
  }
  return {
    providerId: provider.id, providerName: provider.name, kind: provider.kind,
    text: parsed.text, model: parsed.model ?? model, usage: parsed.usage,
    durationMs: Date.now() - started,
  };
}

// ------------------------------------------------------------- local models

const LOCAL_MODELS_PATH: Record<string, string> = {
  ollama: "/api/tags",
  "lm-studio": "/v1/models",
  "llama-cpp": "/v1/models",
  mlx: "/v1/models",
};

/** Probe a local server for its model list (loopback only, short timeout). */
export async function probeLocalModel(
  provider: Provider, opts: InvokeOptions = {},
): Promise<string[]> {
  if (!provider.endpoint || !isLoopbackUrl(provider.endpoint)) {
    throw new ProviderInvokeError(
      "not_loopback",
      `${provider.name} endpoint ${provider.endpoint ?? "(none)"} is not a loopback URL; refusing to treat it as a local model`,
      provider.id,
    );
  }
  const fetchFn = opts.fetchFn ?? ((u, init) => fetch(u, init));
  const path = LOCAL_MODELS_PATH[provider.id] ?? "/v1/models";
  const json = await fetchJson(fetchFn, `${provider.endpoint.replace(/\/+$/, "")}${path}`, {
    method: "GET",
  }, { ...opts, timeoutMs: opts.timeoutMs ?? 5_000 }, provider);
  if (provider.id === "ollama") {
    const models = (json as { models?: { name?: unknown }[] })?.models;
    return Array.isArray(models)
      ? models.map((m) => m.name).filter((n): n is string => typeof n === "string")
      : [];
  }
  const data = (json as { data?: { id?: unknown }[] })?.data;
  return Array.isArray(data)
    ? data.map((m) => m.id).filter((n): n is string => typeof n === "string")
    : [];
}

async function invokeLocalModel(
  provider: Provider, req: InvokeRequest, opts: InvokeOptions, started: number,
): Promise<InvokeResult> {
  if (!provider.endpoint || !isLoopbackUrl(provider.endpoint)) {
    throw new ProviderInvokeError(
      "not_loopback",
      `${provider.name} endpoint ${provider.endpoint ?? "(none)"} is not a loopback URL; refusing to send the prompt to a remote endpoint labelled local`,
      provider.id,
    );
  }
  const base = provider.endpoint.replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? ((u, init) => fetch(u, init));
  let model = req.model ?? provider.models?.[0];
  if (!model) {
    const probed = await probeLocalModel(provider, opts).catch(() => [] as string[]);
    model = probed[0];
  }
  if (!model) {
    throw new ProviderInvokeError(
      "no_model",
      `${provider.name} is answering at ${base} but reports no loaded model. ${provider.detail}`,
      provider.id,
    );
  }
  const messages = [
    ...(req.system ? [{ role: "system", content: req.system }] : []),
    { role: "user", content: req.prompt },
  ];
  let text: string;
  let usage: InvokeResult["usage"];
  if (provider.id === "ollama") {
    const json = await fetchJson(fetchFn, `${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model, messages, stream: false,
        options: {
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.maxTokens !== undefined ? { num_predict: req.maxTokens } : {}),
        },
      }),
    }, opts, provider);
    const b = json as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    text = b.message?.content ?? "";
    usage = { inputTokens: b.prompt_eval_count, outputTokens: b.eval_count };
  } else {
    // LM Studio / llama.cpp / MLX all speak the OpenAI chat shape locally.
    const json = await fetchJson(fetchFn, `${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model, messages,
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      }),
    }, opts, provider);
    const b = json as { choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number } };
    text = b.choices?.[0]?.message?.content ?? "";
    usage = { inputTokens: b.usage?.prompt_tokens, outputTokens: b.usage?.completion_tokens };
  }
  if (!text.trim()) {
    throw new ProviderInvokeError("invalid_response", `${provider.name} (${model}) returned an empty completion`, provider.id);
  }
  return {
    providerId: provider.id, providerName: provider.name, kind: provider.kind,
    text, model, usage, durationMs: Date.now() - started,
  };
}

/** Invoke one detected provider. Throws ProviderInvokeError on failure. */
export async function invokeProvider(
  provider: Provider, req: InvokeRequest, opts: InvokeOptions = {},
): Promise<InvokeResult> {
  if (!req.prompt?.trim()) {
    throw new ProviderInvokeError("invalid_response", "prompt must not be empty", provider.id);
  }
  if (!provider.available) {
    throw new ProviderInvokeError("unavailable", `${provider.name} is not available: ${provider.detail}`, provider.id);
  }
  const started = Date.now();
  switch (provider.kind) {
    case "coding-tool": return invokeCodingTool(provider, req, opts, started);
    case "api-key": return invokeApiKey(provider, req, opts, started);
    case "local-model": return invokeLocalModel(provider, req, opts, started);
  }
}

export interface InvokeCapabilityResult extends InvokeResult {
  /** Provider ids tried, in order (length > 1 only with fallback on). */
  attempted: string[];
}

/**
 * Route a capability to the best provider and invoke it. By default only
 * the top-ranked provider is tried — silently retrying a metered API
 * after a failure could double-bill. Pass `fallback: true` to walk the
 * ranked list, collecting (redacted) errors if every provider fails.
 */
export async function invokeCapability(
  providers: Provider[],
  capability: Capability,
  req: InvokeRequest,
  opts: InvokeOptions & RoutePrefs & { fallback?: boolean } = {},
): Promise<InvokeCapabilityResult> {
  const ranked = routeCapability(providers, capability, opts);
  if (ranked.length === 0) {
    throw new ProviderInvokeError(
      "no_provider",
      `no available provider offers "${capability}" — install a coding tool, start a local model, or set an API key (none is required for the builtin brain)`,
    );
  }
  const attempted: string[] = [];
  const errors: string[] = [];
  for (const { provider } of ranked) {
    attempted.push(provider.id);
    try {
      const result = await invokeProvider(provider, req, opts);
      return { ...result, attempted };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.push(`${provider.id}: ${redactSecrets(message)}`);
      if (!opts.fallback) throw e;
    }
  }
  throw new ProviderInvokeError(
    "no_provider",
    `every ranked provider failed for "${capability}": ${errors.join("; ")}`,
  );
}
