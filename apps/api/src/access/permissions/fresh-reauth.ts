import { REQUIRE_FRESH_REAUTH_KEY } from './decorators/fresh-reauth.decorator.js';

/** Fresh re-authentication window (ALY-245 BR-01, D-99): an auth_time exactly 300 s old still passes. */
export const FRESH_REAUTH_WINDOW_SECONDS = 300;

export interface FreshReauthRefusal {
  /** auth.rejected reason. */
  reason: 'reauth_required' | 'reauth_principal_forbidden';
  code: 'REAUTH_REQUIRED';
  message: string;
}

const MESSAGE = 'Confirm your password or MFA code again to continue.';

const hasMetadata = (target: unknown): boolean =>
  (typeof target === 'function' || (typeof target === 'object' && target !== null)) &&
  Boolean(Reflect.getMetadata(REQUIRE_FRESH_REAUTH_KEY, target as object));

/** True when the handler or its class carries @RequireFreshReauth(). Raw metadata, like isSudoRoute (no Reflector). */
export function isFreshReauthRoute(handler: unknown, controller: unknown): boolean {
  return hasMetadata(handler) || hasMetadata(controller);
}

/**
 * The fresh re-authentication rule (ALY-245 BR-01, D-99, AC-17), default-deny. Only an interactive 'jwt' principal
 * whose API access token carries a finite numeric auth_time (seconds) between now-300s and now passes. Every other
 * principal (pat, delegation, execution, hook, unknown) is refused; all refusals use the single code
 * REAUTH_REQUIRED so no principal kind learns a different answer, and the logged reason tells them apart.
 * A missing, non-numeric, non-finite or future auth_time is stale (fail closed, no skew tolerance).
 * Returns null when the request may proceed.
 */
export function freshReauthRefusal(principal: unknown, authTime: unknown, nowMs = Date.now()): FreshReauthRefusal | null {
  if (principal !== 'jwt') {
    return { reason: 'reauth_principal_forbidden', code: 'REAUTH_REQUIRED', message: MESSAGE };
  }
  if (typeof authTime === 'number' && Number.isFinite(authTime)) {
    const ageSeconds = nowMs / 1000 - authTime;
    if (ageSeconds >= 0 && ageSeconds <= FRESH_REAUTH_WINDOW_SECONDS) return null;
  }
  return { reason: 'reauth_required', code: 'REAUTH_REQUIRED', message: MESSAGE };
}
