/** Resources a PAT scope can name (ALY-213 D-01). `modes` has no API resource and is not part of the vocabulary. */
const PAT_SCOPE_RESOURCES = ["memories", "projects", "kb", "skills", "todos", "api-catalog", "teams"] as const;

/** Canonical PAT scopes: read:/write: per resource, plus read:agent_runs (Live read). */
export const PAT_SCOPES: readonly string[] = [
  ...PAT_SCOPE_RESOURCES.flatMap((resource) => [`read:${resource}`, `write:${resource}`]),
  "read:agent_runs",
];

/** Accepted spellings that are normalized to a canonical scope. */
export const PAT_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  "agent_runs:read": "read:agent_runs",
};

const WRITE_PREFIX = "write:";
const READ_PREFIX = "read:";

/** Canonical form of a scope, or null when it is unknown or removed. */
export function normalizeScope(scope: string): string | null {
  const canonical = Object.hasOwn(PAT_SCOPE_ALIASES, scope) ? PAT_SCOPE_ALIASES[scope] : scope;
  return PAT_SCOPES.includes(canonical) ? canonical : null;
}

/** True when one of the granted scopes covers the required one (write:x also covers read:x). */
export function scopeCovers(granted: readonly string[], required: string): boolean {
  const need = normalizeScope(required);
  if (!need) return false;
  const writeEquivalent = need.startsWith(READ_PREFIX) ? `${WRITE_PREFIX}${need.slice(READ_PREFIX.length)}` : null;
  return granted.some((scope) => {
    const have = normalizeScope(scope);
    return have !== null && (have === need || have === writeEquivalent);
  });
}

export interface NormalizedScopeList {
  /** Canonical, deduplicated, in first-seen order. */
  scopes: string[];
  /** Entries (as given) that are unknown or removed. */
  invalid: string[];
}

/** Normalizes a list for storage on write. Coverage (write implies read) is resolved by scopeCovers, not stored. */
export function normalizeScopeList(input: readonly string[]): NormalizedScopeList {
  const scopes: string[] = [];
  const invalid: string[] = [];
  for (const entry of input) {
    const canonical = typeof entry === "string" ? normalizeScope(entry) : null;
    if (canonical === null) invalid.push(String(entry));
    else if (!scopes.includes(canonical)) scopes.push(canonical);
  }
  return { scopes, invalid };
}

export type StoredScopeState =
  | { kind: "malformed" }
  | {
      kind: "ok";
      /** Recognized scopes, alias-normalized and deduplicated; unknown entries are dropped. */
      scopes: string[];
      /** True when at least one recognized scope is present (strict enforcement). */
      recognized: boolean;
    };

/**
 * Reads the stored scope column (a JSON array in a text column, or an already parsed value).
 * Malformed JSON or a non-array is `malformed` (deny, ALY-213 AC-09). A valid array with no recognized
 * scope (empty, unknown only, or the removed `read:modes`) is `ok` with `recognized: false`, which is
 * legacy full access under D-03; with at least one recognized scope unknown extras are ignored.
 */
export function parseStoredScopes(raw: unknown): StoredScopeState {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { kind: "malformed" };
    }
  }
  if (!Array.isArray(value)) return { kind: "malformed" };
  const strings = value.filter((entry): entry is string => typeof entry === "string");
  const { scopes } = normalizeScopeList(strings);
  return { kind: "ok", scopes, recognized: scopes.length > 0 };
}

/** True for a valid list without any recognized scope (legacy full access until the sunset, D-03). */
export function isLegacyScopeState(state: StoredScopeState): boolean {
  return state.kind === "ok" && !state.recognized;
}
