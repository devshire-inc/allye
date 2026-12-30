import { createHash } from "node:crypto";
import { LoggerService } from "../../common/logging/logger.service.js";

/**
 * Pieces of the team-header hook of AuthGuard (ALY-36 AC-26, D-06): memory-route
 * detection, the trusted client key and the in-process rejection counter.
 * Nothing here ever carries a team id, a user id, a header value or content.
 */

/**
 * Route bases that make a request a "memory route" (no leading slash, no /api prefix).
 * Single source of truth shared with the route-to-scope table (memory-route-scopes.ts, ALY-36.16):
 * the table derives its memory-route predicate from these bases and a reflection test asserts that
 * isMemoryRoute and the table agree.
 */
export const MEMORY_ROUTE_BASES = [
  "memories",
  "embeddings/index/memories",
] as const;

/** Memory routes only: /memories[/...] and the memories index route (optional /api prefix). */
const MEMORY_ROUTE = new RegExp(
  `^/(?:api/)?(?:${MEMORY_ROUTE_BASES.join("|")})(?:/|$)`,
  "i",
);

export function isMemoryRoute(req: {
  originalUrl?: unknown;
  url?: unknown;
}): boolean {
  const raw = String(req.originalUrl ?? req.url ?? "");
  return MEMORY_ROUTE.test(raw.split("?")[0]);
}

/**
 * Trusted client key of a rejection: derived ONLY from server-side data, never
 * from a request header, User-Agent, route or user id.
 * - PAT: `pat:` + the first 8 hex chars of sha256(PAT id) (never the raw id).
 * - JWT: `jwt` (the verified token exposes no client claim to this layer).
 * MCP delegation never reaches the hook (its guard rejects a foreign team itself).
 */
export function trustedClientKey(auth: "pat" | "jwt", patId?: string): string {
  if (auth === "pat" && patId) {
    return `pat:${createHash("sha256").update(patId).digest("hex").slice(0, 8)}`;
  }
  return auth;
}

/** At most this many distinct keys are tracked; further keys share `other`. */
export const MAX_TEAM_HEADER_CLIENT_KEYS = 50;
const OTHER_KEY = "other";
const rejectionCounts = new Map<string, number>();

/** Counts a rejected header per trusted client key and logs an event-only line. */
export function recordTeamHeaderIgnored(clientKey: string): void {
  const key =
    rejectionCounts.has(clientKey) ||
    rejectionCounts.size < MAX_TEAM_HEADER_CLIENT_KEYS
      ? clientKey
      : OTHER_KEY;
  rejectionCounts.set(key, (rejectionCounts.get(key) ?? 0) + 1);
  LoggerService.logWarn("team_header.ignored", {
    service: "AuthGuard",
    method: "canActivate",
    data: {
      event: "team_header.ignored",
      reason: "not_a_member",
      clientKey: key,
    },
  });
}

export function getTeamHeaderIgnoredCount(clientKey: string): number {
  return rejectionCounts.get(clientKey) ?? 0;
}

export function resetTeamHeaderIgnoredCounts(): void {
  rejectionCounts.clear();
}
