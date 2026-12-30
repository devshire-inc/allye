import { AGENT_KIND_NAMES } from "@/lib/agent-kinds";
import type { OAuthGrant } from "@/services/oauth.service";

// Harness ids, names and the clientName heuristic (ALY-254 BR-02, BR-04). Small on purpose: it lives in the
// shell chunk, next to the nav entry; the guide copy is in harness-guides.ts (dialog chunk).
export const HARNESS_IDS = ["claude-code", "codex", "opencode", "pi", "omp", "openbot"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const DEFAULT_HARNESS: HarnessId = "claude-code";

export const HARNESS_NAMES: Readonly<Record<HarnessId, string>> = {
  ...AGENT_KIND_NAMES,
  pi: "Pi",
  omp: "OMP",
  openbot: "OpenBot",
};

const CLIENT_LABEL_MAX = 32;
const UNKNOWN_CLIENT = "unknown client";

/** Whitelist: anything that is not a harness id (deep link, storage) falls back to the default. */
export function parseHarnessId(raw: unknown): HarnessId {
  return typeof raw === "string" && (HARNESS_IDS as readonly string[]).includes(raw) ? (raw as HarnessId) : DEFAULT_HARNESS;
}

/** Case-insensitive, first rule wins; "opencode" never reaches the "pi" word rule. */
export function matchHarness(clientName: string): HarnessId | null {
  const name = clientName.toLowerCase();
  if (name.includes("claude")) return "claude-code";
  if (name.includes("codex")) return "codex";
  if (name.includes("opencode")) return "opencode";
  if (/\bomp\b/.test(name) || name.includes("oh my pi") || name.includes("oh-my-pi")) return "omp";
  if (/\bpi\b/.test(name)) return "pi";
  if (name.includes("openbot")) return "openbot";
  return null;
}

/** Text to render for a client name (React escapes it): trimmed, 32 characters at most, never empty. */
export function clientLabel(clientName: string): string {
  const label = Array.from(clientName.trim()).slice(0, CLIENT_LABEL_MAX).join("");
  return label === "" ? UNKNOWN_CLIENT : label;
}

export interface ConnectedSummary {
  count: number;
  /** Matched harnesses, harness order, unique. */
  matched: HarnessId[];
  /** Labels of the grants that match no harness, unique, in grant order. */
  unmatched: string[];
  /** ISO `createdAt` of the newest grant per matched harness. */
  newestByHarness: Partial<Record<HarnessId, string>>;
}

export function summarizeGrants(grants: readonly OAuthGrant[]): ConnectedSummary {
  const newestByHarness: Partial<Record<HarnessId, string>> = {};
  const unmatched: string[] = [];
  for (const grant of grants) {
    const id = matchHarness(grant.clientName);
    if (id === null) {
      const label = clientLabel(grant.clientName);
      if (!unmatched.includes(label)) unmatched.push(label);
      continue;
    }
    const current = newestByHarness[id];
    if (current === undefined || Date.parse(grant.createdAt) > Date.parse(current)) newestByHarness[id] = grant.createdAt;
  }
  const matched = HARNESS_IDS.filter((id) => newestByHarness[id] !== undefined);
  return { count: grants.length, matched, unmatched, newestByHarness };
}
