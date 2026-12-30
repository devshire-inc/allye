/** Legacy full-access PAT policy helpers (ALY-213 D-03, AC-08). Pure: the clock is always injected. */

export const PAT_LEGACY_DENIED_MESSAGE =
  "This token is a legacy full-access token and its grace period ended. Create a new token with explicit scopes in Settings → Tokens.";

/** A legacy PAT use is logged at most once per PAT per hour. */
export const PAT_LEGACY_LOG_THROTTLE_MS = 3_600_000;

/** Upper bound of throttled PAT ids kept in memory; the oldest entry is evicted beyond it. */
export const PAT_LEGACY_LOG_MAX_ENTRIES = 10_000;

/** Before the sunset a legacy PAT is allowed; at or after it, or with no valid sunset, it is denied (fail closed). */
export function evaluateLegacyAccess(now: number, until: Date | null): "allowed" | "expired" {
  if (!until || !Number.isFinite(until.getTime()) || !Number.isFinite(now)) return "expired";
  return now < until.getTime() ? "allowed" : "expired";
}

export interface LegacyUseLogThrottle {
  /** True when this PAT's legacy use should be logged now (and records it). */
  shouldLog(patId: string): boolean;
  size(): number;
}

export function createLegacyUseLogThrottle(now: () => number): LegacyUseLogThrottle {
  const lastLogged = new Map<string, number>();

  function evictExpired(at: number): void {
    // Insertion order is time order (entries are re-inserted on every log), so expired ones are at the front.
    for (const [id, loggedAt] of lastLogged) {
      if (at - loggedAt < PAT_LEGACY_LOG_THROTTLE_MS) break;
      lastLogged.delete(id);
    }
  }

  return {
    shouldLog(patId: string): boolean {
      const at = now();
      const previous = lastLogged.get(patId);
      if (previous !== undefined && at - previous < PAT_LEGACY_LOG_THROTTLE_MS) return false;
      lastLogged.delete(patId);
      evictExpired(at);
      if (lastLogged.size >= PAT_LEGACY_LOG_MAX_ENTRIES) {
        while (lastLogged.size >= PAT_LEGACY_LOG_MAX_ENTRIES) {
          const oldest = lastLogged.keys().next().value;
          if (oldest === undefined) break;
          lastLogged.delete(oldest);
        }
      }
      lastLogged.set(patId, at);
      return true;
    },
    size: () => lastLogged.size,
  };
}
