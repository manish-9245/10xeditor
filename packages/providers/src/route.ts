import type { Capability, Provider } from "./types.ts";

export interface RoutePrefs {
  /** Default true. When false, only local providers are eligible. */
  allowCloud?: boolean;
  /** Ranking emphasis. Default "privacy". */
  prefer?: "privacy" | "cost" | "speed";
}

export interface RankedProvider {
  provider: Provider;
  score: number;
  reasons: string[];
}

/**
 * Rank available providers for a capability. Default policy is
 * privacy-first: local models, then the user's own coding tool
 * (already signed in / subscribed), then metered APIs. Scores are
 * explainable via `reasons` so the studio can show *why*.
 */
export function routeCapability(
  providers: Provider[],
  capability: Capability,
  prefs: RoutePrefs = {},
): RankedProvider[] {
  const allowCloud = prefs.allowCloud ?? true;
  const prefer = prefs.prefer ?? "privacy";
  const ranked: RankedProvider[] = [];

  for (const provider of providers) {
    if (!provider.available) continue;
    if (!provider.capabilities.includes(capability)) continue;
    if (!allowCloud && provider.badges.privacy !== "local") continue;

    const reasons: string[] = [];
    let score = 0;

    if (provider.badges.privacy === "local") {
      score += prefer === "privacy" ? 100 : 40;
      reasons.push("runs locally — media never leaves this machine");
    } else if (provider.kind === "coding-tool") {
      score += prefer === "privacy" ? 60 : 50;
      reasons.push("your existing coding tool account, no extra key");
    } else {
      score += 30;
      reasons.push("cloud API under your own key");
    }

    if (provider.badges.cost === "free") {
      score += prefer === "cost" ? 50 : 20;
      reasons.push("free");
    } else if (provider.badges.cost === "subscription") {
      score += prefer === "cost" ? 25 : 10;
      reasons.push("covered by your subscription");
    } else {
      reasons.push("metered per use");
    }

    if (provider.badges.latency === "low") {
      score += prefer === "speed" ? 40 : 10;
      reasons.push("low latency");
    } else if (provider.badges.latency === "medium") {
      score += prefer === "speed" ? 15 : 5;
    }

    if (provider.models && provider.models.length > 0) {
      score += Math.min(provider.models.length * 2, 10);
      reasons.push(`${provider.models.length} model(s) ready`);
    }

    ranked.push({ provider, score, reasons });
  }

  ranked.sort((a, b) => b.score - a.score || a.provider.name.localeCompare(b.provider.name));
  return ranked;
}
