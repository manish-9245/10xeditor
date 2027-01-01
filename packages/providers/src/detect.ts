import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Capability, DetectOptions, FetchFn, Provider } from "./types.ts";

/** Find an executable on PATH without spawning a shell. */
export async function which(
  binary: string,
  pathEnv: string | undefined = process.env.PATH,
): Promise<string | null> {
  if (!pathEnv) return null;
  const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, binary + suffix);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

interface CodingToolSpec {
  id: string;
  name: string;
  binaries: string[];
  capabilities: Capability[];
  setupHint: string;
  /** Appended to the detail line whether or not the binary was found. */
  detailNote?: string;
}

const CODING_TOOLS: CodingToolSpec[] = [
  {
    id: "claude-code", name: "Claude Code", binaries: ["claude"],
    capabilities: ["director", "vision"],
    setupHint: "Install Claude Code and sign in; it drives 10xeditor over MCP.",
  },
  {
    id: "codex", name: "Codex", binaries: ["codex"],
    capabilities: ["director"],
    setupHint: "Install the Codex CLI and sign in; it drives 10xeditor over MCP.",
  },
  {
    id: "cursor", name: "Cursor", binaries: ["cursor-agent", "cursor"],
    capabilities: ["director"],
    setupHint: "Install Cursor (or cursor-agent) and add the 10xeditor MCP server.",
  },
  {
    id: "gemini-cli", name: "Gemini CLI", binaries: ["gemini"],
    capabilities: ["director", "vision"],
    setupHint: "Install the Gemini CLI and sign in; it drives 10xeditor over MCP.",
  },
  {
    // OpenCode is model-agnostic: whether the configured model can see
    // frames depends on the user's opencode.json / `opencode auth login`
    // choices, so vision is deliberately not advertised — director only.
    id: "opencode", name: "OpenCode", binaries: ["opencode"],
    capabilities: ["director"],
    setupHint: "Install OpenCode (https://opencode.ai), run `opencode auth login`, " +
      "and check `opencode models`; it drives 10xeditor over MCP or as the " +
      "Director brain (`opencode run`, plan agent by default).",
    detailNote: "Vision depends on the model you configure in OpenCode, so it is not advertised.",
  },
];

export async function detectCodingTools(opts: DetectOptions = {}): Promise<Provider[]> {
  const env = opts.env ?? process.env;
  const providers: Provider[] = [];
  for (const spec of CODING_TOOLS) {
    let binaryPath: string | null = null;
    for (const binary of spec.binaries) {
      binaryPath = await which(binary, env.PATH);
      if (binaryPath) break;
    }
    providers.push({
      id: spec.id,
      name: spec.name,
      kind: "coding-tool",
      capabilities: spec.capabilities,
      available: binaryPath !== null,
      detail: (binaryPath ? `Found at ${binaryPath}` : `Not on PATH. ${spec.setupHint}`) +
        (spec.detailNote ? ` ${spec.detailNote}` : ""),
      badges: { privacy: "cloud", cost: "subscription", latency: "medium" },
      binaryPath: binaryPath ?? undefined,
    });
  }
  return providers;
}

interface LocalServerSpec {
  id: string;
  name: string;
  envVar: string;
  defaultBase?: string;
  modelsPath: string;
  parseModels: (body: unknown) => string[];
  capabilities: Capability[];
  setupHint: string;
}

function openAiModels(body: unknown): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data
    .map((m) => (m as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === "string");
}

const LOCAL_SERVERS: LocalServerSpec[] = [
  {
    id: "ollama", name: "Ollama", envVar: "TENX_OLLAMA_URL",
    defaultBase: "http://127.0.0.1:11434", modelsPath: "/api/tags",
    parseModels: (body) => {
      const models = (body as { models?: unknown })?.models;
      if (!Array.isArray(models)) return [];
      return models
        .map((m) => (m as { name?: unknown })?.name)
        .filter((n): n is string => typeof n === "string");
    },
    capabilities: ["director", "vision"],
    setupHint: "Install Ollama and pull a model, e.g. `ollama pull llama3.1`.",
  },
  {
    id: "lm-studio", name: "LM Studio", envVar: "TENX_LM_STUDIO_URL",
    defaultBase: "http://127.0.0.1:1234", modelsPath: "/v1/models",
    parseModels: openAiModels,
    capabilities: ["director", "vision"],
    setupHint: "Start the LM Studio local server (Developer tab).",
  },
  {
    id: "llama-cpp", name: "llama.cpp", envVar: "TENX_LLAMA_CPP_URL",
    defaultBase: "http://127.0.0.1:8080", modelsPath: "/v1/models",
    parseModels: openAiModels,
    capabilities: ["director"],
    setupHint: "Run `llama-server` with a GGUF model.",
  },
  {
    // mlx_lm.server also defaults to :8080, which would collide with the
    // llama.cpp probe, so MLX is only probed when explicitly configured.
    id: "mlx", name: "MLX (Apple silicon)", envVar: "TENX_MLX_URL",
    modelsPath: "/v1/models",
    parseModels: openAiModels,
    capabilities: ["director"],
    setupHint: "Run `mlx_lm.server` and set TENX_MLX_URL to its base URL.",
  },
];

/**
 * True only for loopback http(s) URLs (localhost, 127.0.0.0/8, ::1).
 * A configured TENX_*_URL pointing anywhere else is not a local model:
 * labelling it privacy:"local" would let a remote endpoint through the
 * allowCloud=0 routing filter, so such endpoints are never probed and
 * never get the local badge.
 */
export function isLoopbackUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  // URL parsing normalises exotic IPv4 forms (0x7f000001, 2130706433, 127.1)
  // to dotted-quad, so a plain 127/8 check covers them.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export async function detectLocalModels(opts: DetectOptions = {}): Promise<Provider[]> {
  const env = opts.env ?? process.env;
  const fetchFn: FetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = opts.timeoutMs ?? 800;
  const providers: Provider[] = [];

  for (const spec of LOCAL_SERVERS) {
    const base = (env[spec.envVar] ?? spec.defaultBase)?.replace(/\/+$/, "");
    if (!base) {
      providers.push({
        id: spec.id, name: spec.name, kind: "local-model",
        capabilities: spec.capabilities, available: false,
        detail: `Not configured. ${spec.setupHint}`,
        badges: { privacy: "local", cost: "free", latency: "low" },
        envVar: spec.envVar,
      });
      continue;
    }
    if (!isLoopbackUrl(base)) {
      providers.push({
        id: spec.id, name: spec.name, kind: "local-model",
        capabilities: spec.capabilities, available: false,
        detail: `Ignored ${spec.envVar}: "${base}" is not a loopback URL. ` +
          `Local models must run on this machine (localhost / 127.0.0.1 / ::1); ` +
          `a remote endpoint is never labelled local. ${spec.setupHint}`,
        badges: { privacy: "cloud", cost: "free", latency: "medium" },
        envVar: spec.envVar,
      });
      continue;
    }
    let models: string[] | undefined;
    let available = false;
    try {
      const res = await fetchFn(`${base}${spec.modelsPath}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        available = true;
        try {
          models = spec.parseModels(await res.json());
        } catch {
          models = [];
        }
      }
    } catch {
      available = false;
    }
    providers.push({
      id: spec.id, name: spec.name, kind: "local-model",
      capabilities: spec.capabilities, available,
      detail: available
        ? `Running at ${base}${models && models.length ? ` — models: ${models.join(", ")}` : ""}`
        : `Not answering at ${base}. ${spec.setupHint}`,
      badges: { privacy: "local", cost: "free", latency: "low" },
      endpoint: base,
      models,
      envVar: spec.envVar,
    });
  }
  return providers;
}

interface ApiKeySpec {
  id: string;
  name: string;
  envVars: string[];
  capabilities: Capability[];
}

const API_KEY_PROVIDERS: ApiKeySpec[] = [
  { id: "anthropic", name: "Anthropic API", envVars: ["ANTHROPIC_API_KEY"], capabilities: ["director", "vision"] },
  { id: "openai", name: "OpenAI API", envVars: ["OPENAI_API_KEY"], capabilities: ["director", "vision", "image", "tts", "asr"] },
  { id: "google", name: "Google AI API", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], capabilities: ["director", "vision", "image"] },
  { id: "elevenlabs", name: "ElevenLabs API", envVars: ["ELEVENLABS_API_KEY"], capabilities: ["tts", "music"] },
  { id: "stability", name: "Stability API", envVars: ["STABILITY_API_KEY"], capabilities: ["image"] },
];

/**
 * Detect API-key providers by env-var *presence* only. Values are never
 * copied into provider objects, returned over HTTP, or logged.
 */
export function detectApiKeyProviders(opts: DetectOptions = {}): Provider[] {
  const env = opts.env ?? process.env;
  return API_KEY_PROVIDERS.map((spec) => {
    const present = spec.envVars.find((name) => {
      const value = env[name];
      return typeof value === "string" && value.length > 0;
    });
    return {
      id: spec.id,
      name: spec.name,
      kind: "api-key" as const,
      capabilities: spec.capabilities,
      available: present !== undefined,
      detail: present
        ? `Key present in ${present} (value never leaves this machine except to ${spec.name}).`
        : `Optional. Set ${spec.envVars.join(" or ")} — or skip it and use a coding tool / local model.`,
      badges: { privacy: "cloud" as const, cost: "metered" as const, latency: "medium" as const },
      envVar: spec.envVars[0],
    };
  });
}

/** Full registry: coding tools + local models + API-key providers. */
export async function listProviders(opts: DetectOptions = {}): Promise<Provider[]> {
  const [codingTools, localModels] = await Promise.all([
    detectCodingTools(opts),
    detectLocalModels(opts),
  ]);
  return [...localModels, ...codingTools, ...detectApiKeyProviders(opts)];
}
