export type Capability = "director" | "vision" | "asr" | "tts" | "music" | "image";

export type ProviderKind = "coding-tool" | "local-model" | "api-key";

export interface ProviderBadges {
  /** local = never leaves the machine; cloud = sent to a vendor under the user's own account/key. */
  privacy: "local" | "cloud";
  cost: "free" | "subscription" | "metered";
  latency: "low" | "medium" | "high";
}

export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  capabilities: Capability[];
  available: boolean;
  /** Human-readable status / setup hint. Never contains a secret value. */
  detail: string;
  badges: ProviderBadges;
  /** Resolved binary path for coding tools. */
  binaryPath?: string;
  /** Localhost base URL for local model servers. */
  endpoint?: string;
  /** Model names reported by a local server, when it answered. */
  models?: string[];
  /** Env var that would enable this provider (name only, never the value). */
  envVar?: string;
}

/** Minimal fetch surface so tests can inject a fake without a network. */
export type FetchFn = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface DetectOptions {
  env?: Record<string, string | undefined>;
  fetchFn?: FetchFn;
  /** Per-probe timeout for localhost model servers. */
  timeoutMs?: number;
}
