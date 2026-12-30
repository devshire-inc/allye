import { LoggerService } from "../../../common/logging/logger.service.js";

/**
 * ALY-274 AC-14, BR-06, D-13: the port the account-security paths (password reset and change, session revoke, MFA factor
 * removal) use to drop a user's web push subscriptions. It lives next to the push code but imports nothing from it, so the access
 * layer depends on a token and an interface only (never on LiveModule, its controllers or its guards).
 *
 * Contract: best effort. An implementation never rejects, so a caller can never fail because of it; the caller still runs it only
 * AFTER the security action succeeded and never changes that action's result or the session behaviour.
 */
export const PUSH_SUBSCRIPTION_CLEANER = Symbol("PUSH_SUBSCRIPTION_CLEANER");

export interface PushSubscriptionCleaner {
  deleteAllForUser(userId: string): Promise<void>;
}

/**
 * The one call every hook makes: a missing cleaner is a no-op and any failure (a rejection or a synchronous throw) is swallowed and
 * logged with the error class only, so the hook can never turn a successful security action into an error.
 */
export async function dropPushSubscriptions(cleaner: PushSubscriptionCleaner | undefined, userId: string): Promise<void> {
  if (!cleaner) return;
  try {
    await cleaner.deleteAllForUser(userId);
  } catch (error) {
    LoggerService.logWarn("live_push_cleanup_failed", {
      service: "PushSubscriptionCleaner",
      method: "deleteAllForUser",
      data: { metric: "live_push_cleanup_failed", errorType: error instanceof Error ? error.constructor.name : typeof error },
    });
  }
}
