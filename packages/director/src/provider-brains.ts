/**
 * Provider brain adapters. Detection reuses @10xeditor/providers (relative
 * import, same as the daemon). Honesty rule: a detected coding tool / local
 * model / API key is NOT an invoked brain. Coding tools direct 10xeditor by
 * calling MCP tools themselves; local/API invocation adapters are not wired
 * in this package yet, so plan() throws BrainNotInvokedError with the reason
 * instead of fabricating a plan. The builtin brain always works.
 */
import { listProviders, type DetectOptions, type Provider } from "../../providers/src/index.ts";
import { BuiltinBrain } from "./builtin-brain.ts";
import { DirectorError, type Brain, type BrainKind, type PlanStep, type ProjectSummary } from "./types.ts";

export class BrainNotInvokedError extends DirectorError {
  providerId: string;
  constructor(provider: Provider, detail: string) {
    super("brain_not_invoked", detail);
    this.name = "BrainNotInvokedError";
    this.providerId = provider.id;
  }
}

function brainKind(provider: Provider): BrainKind {
  return provider.kind === "coding-tool" ? "coding-tool" : provider.kind === "local-model" ? "local" : "api";
}

export function brainFromProvider(provider: Provider): Brain {
  const kind = brainKind(provider);
  const detail = !provider.available
    ? `${provider.name} is not available: ${provider.detail}`
    : kind === "coding-tool"
      ? `${provider.name} is detected (${provider.detail}) but directs 10xeditor by calling its MCP tools; it is not invoked from the Director. Point it at the 10xeditor MCP server instead.`
      : kind === "local"
        ? `${provider.name} is detected (${provider.detail}) but the local-model invocation adapter is not wired yet; no request was sent.`
        : `${provider.name} key is present but the API invocation adapter is not wired yet; no request was sent and the key was not read.`;
  return {
    name: provider.id,
    kind,
    status: { available: provider.available, invoked: false, detail },
    plan(_prompt: string, _summary: ProjectSummary): PlanStep[] {
      throw new BrainNotInvokedError(provider, detail);
    },
  };
}

export interface DiscoverBrainsOptions extends DetectOptions {
  /** Injectable for tests; defaults to real provider detection. */
  listProvidersFn?: (opts: DetectOptions) => Promise<Provider[]>;
}

export interface DiscoveredBrains {
  /** Builtin first (always invocable), then director-capable providers. */
  brains: Brain[];
  providers: Provider[];
}

export async function discoverBrains(opts: DiscoverBrainsOptions = {}): Promise<DiscoveredBrains> {
  const { listProvidersFn, ...detectOpts } = opts;
  const providers = listProvidersFn ? await listProvidersFn(detectOpts) : await listProviders(detectOpts);
  const brains: Brain[] = [
    new BuiltinBrain(),
    ...providers.filter((p) => p.capabilities.includes("director")).map(brainFromProvider),
  ];
  return { brains, providers };
}

/** The first brain that can actually plan right now (builtin, today). */
export function firstInvocableBrain(brains: Brain[]): Brain {
  // `status` is optional: a custom brain that omits it is invocable.
  // Only an explicit `invoked: false` (detected, not wired) is skipped.
  return brains.find((b) => b.status?.invoked !== false) ?? new BuiltinBrain();
}
