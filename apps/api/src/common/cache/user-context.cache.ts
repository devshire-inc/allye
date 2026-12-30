/**
 * In-memory cache of the user context (team and tenant), so that a request does not read it again.
 */

export interface UserContext {
  userId: string;
  tenantId?: string;
  teamId?: string;
  teamIds: string[];
  activeTeamId?: string;
  tenantMfaRequired?: boolean;
  hasMfaEnrolled?: boolean;
  /** True when any allowed active membership's tenant requires MFA (ALY-192 sudo step-up). */
  anyTenantMfaRequired?: boolean;
}

interface CacheEntry {
  data: UserContext;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

// 5 minutes. Status and teams are read again on every request, so this is no limit for a removal (ALY-99 D-04).
export const USER_CONTEXT_TTL_MS = 5 * 60 * 1000;

/**
 * The cached context, or null when there is none or it expired
 */
export function getUserContext(userId: string): UserContext | null {
  const entry = cache.get(userId);

  if (!entry) {
    return null;
  }

  // Verifica se expirou
  if (Date.now() > entry.expiresAt) {
    cache.delete(userId);
    return null;
  }

  return entry.data;
}

/**
 * True when a JWT-path entry carries its MFA facts (ALY-192 BR-03): a tenant, a boolean
 * `tenantMfaRequired`, a boolean `anyTenantMfaRequired` and, when `tenantMfaRequired` is true, a boolean
 * `hasMfaEnrolled`. Anything else is a miss,
 * so a failed factor lookup is never reused. Only the JWT path reads or writes this cache.
 */
export function isUsableJwtContext(
  context: UserContext | null | undefined,
): context is UserContext & { tenantId: string; tenantMfaRequired: boolean; anyTenantMfaRequired: boolean } {
  return (
    !!context &&
    typeof context.tenantId === "string" &&
    context.tenantId.length > 0 &&
    typeof context.tenantMfaRequired === "boolean" &&
    typeof context.anyTenantMfaRequired === "boolean" &&
    (context.tenantMfaRequired === false || typeof context.hasMfaEnrolled === "boolean")
  );
}

/**
 * Salva user context no cache com TTL
 */
export function setUserContext(
  userId: string,
  context: UserContext,
  ttlMs: number = USER_CONTEXT_TTL_MS
): void {
  cache.set(userId, {
    data: context,
    expiresAt: Date.now() + ttlMs,
  });
}

/**
 * Forgets one person, for example after a change of team or tenant
 */
export function invalidateUserContext(userId: string): void {
  cache.delete(userId);
}

/**
 * Empties the cache
 */
export function clearAllUserContext(): void {
  cache.clear();
}

/**
 * Size and keys of the cache
 */
export function getCacheStats(): { size: number; entries: string[] } {
  return {
    size: cache.size,
    entries: Array.from(cache.keys()),
  };
}
