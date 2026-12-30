import { hasValidMfaVerifiedAt } from '../jwt/jwt.service.js';
import { REQUIRE_SUDO_KEY } from './decorators/sudo.decorator.js';

/** Step-up window (ALY-192 BR-01): a last MFA exactly 2 hours old still passes. */
export const SUDO_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * Sudo routes MCP-delegated requests may call without step-up (ALY-192 D-03), as `METHOD /api/<path>` keys
 * from registeredRouteFor(). Shared with the sudo route census.
 */
export const SUDO_DELEGATION_EXEMPT_ROUTES: readonly string[] = ['DELETE /api/skills/:id'];

/** The principal kinds AuthGuard sets on req.user.principal. */
export type PrincipalKind = 'jwt' | 'pat' | 'delegation' | 'execution';

export interface StepUpSubject {
  principal?: unknown;
  /** True when any allowed active membership requires MFA; never the client-selected tenant alone. */
  anyTenantMfaRequired?: unknown;
  /** The person's own verified second factor (ALY-337 BR-03); absent while it has not been read. */
  hasSecondFactor?: unknown;
  mfaVerifiedAt?: unknown;
}

export interface StepUpRefusal {
  /** auth.rejected reason. */
  reason: 'sudo_required' | 'sudo_pat_forbidden' | 'sudo_delegation_forbidden' | 'interactive_session_required';
  code: 'SUDO_REQUIRED' | 'SUDO_PAT_FORBIDDEN' | 'SUDO_DELEGATION_FORBIDDEN' | 'INTERACTIVE_SESSION_REQUIRED';
  message: string;
}

const hasMetadata = (target: unknown): boolean =>
  (typeof target === 'function' || (typeof target === 'object' && target !== null)) &&
  Boolean(Reflect.getMetadata(REQUIRE_SUDO_KEY, target as object));

/**
 * True when the handler or its class carries @RequireSudo(). Raw metadata, never a Reflector: suites that stub
 * Reflector for other keys must not turn every route into a sudo route.
 */
export function isSudoRoute(handler: unknown, controller: unknown): boolean {
  return hasMetadata(handler) || hasMetadata(controller);
}

/**
 * True when the sign-in provider's list of factors holds a verified authenticator. An answer without a list throws: it
 * means "cannot be read", never "no factor" (ALY-337 AC-07).
 */
export function hasVerifiedSecondFactor(answer: { factors?: unknown } | null | undefined): boolean {
  if (!Array.isArray(answer?.factors)) throw new Error('The list of second factors could not be read');
  return (answer.factors as Array<{ factor_type?: unknown; status?: unknown }>).some((f) => f?.factor_type === 'totp' && f.status === 'verified');
}

/**
 * The step-up rule for a sudo route (ALY-192 BR-01, D-02, D-03; ALY-337 BR-03), default-deny: only a JWT that meets the
 * rule and a delegation on an exempt route pass. The rule: a person with an own second factor, or in an organization that
 * demands one, needs a code of the last 2 hours. `routeKey` is `METHOD /api/<path>` from registeredRouteFor().
 * Returns null when the request may proceed.
 */
export function stepUpRefusal(user: StepUpSubject | undefined, routeKey: string | null, nowMs = Date.now()): StepUpRefusal | null {
  switch (user?.principal) {
    case 'pat':
      return {
        reason: 'sudo_pat_forbidden',
        code: 'SUDO_PAT_FORBIDDEN',
        message: 'This action needs an interactive session with MFA step-up; personal access tokens cannot perform it.',
      };
    case 'delegation':
      return routeKey !== null && SUDO_DELEGATION_EXEMPT_ROUTES.includes(routeKey)
        ? null
        : { reason: 'sudo_delegation_forbidden', code: 'SUDO_DELEGATION_FORBIDDEN', message: 'This action is not available to MCP-delegated requests.' };
    case 'jwt': {
      // Only two explicit false (no membership requires MFA, no own factor) skip step-up; anything else fails closed.
      if (user.anyTenantMfaRequired === false && user.hasSecondFactor === false) return null;
      if (!hasValidMfaVerifiedAt(user.mfaVerifiedAt, nowMs)) {
        return { reason: 'sudo_required', code: 'SUDO_REQUIRED', message: 'Sudo verification required' };
      }
      if (nowMs - Date.parse(user.mfaVerifiedAt as string) > SUDO_WINDOW_MS) {
        return { reason: 'sudo_required', code: 'SUDO_REQUIRED', message: 'Sudo verification expired' };
      }
      return null;
    }
    default:
      return { reason: 'interactive_session_required', code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' };
  }
}
