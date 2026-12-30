import { Injectable, Module } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { LivePushRepository } from "../infrastructure/live-push.repository.js";
import { PUSH_SUBSCRIPTION_CLEANER, type PushSubscriptionCleaner } from "./push-subscription-cleaner.port.js";

/** Structured log names (ALY-274 AC-14): never a user id, endpoint or key. */
export const PUSH_CLEANUP_FAILED_METRIC = "live_push_cleanup_failed";
export const PUSH_CLEANUP_METRIC = "live_push_cleanup";

/**
 * Deletes every push subscription of a user and SWALLOWS its own failures (logged with the error class only), so the security
 * action that called it can never fail because of it. PrismaService comes from the global DatabaseModule.
 */
@Injectable()
export class LivePushSubscriptionCleaner implements PushSubscriptionCleaner {
  constructor(private readonly repository: LivePushRepository) {}

  async deleteAllForUser(userId: string): Promise<void> {
    try {
      const removed = await this.repository.deleteAllForUser(userId);
      if (removed > 0) {
        LoggerService.logInfo(PUSH_CLEANUP_METRIC, { service: "LivePushSubscriptionCleaner", method: "deleteAllForUser", data: { metric: PUSH_CLEANUP_METRIC, removed } });
      }
    } catch (error) {
      LoggerService.logWarn(PUSH_CLEANUP_FAILED_METRIC, {
        service: "LivePushSubscriptionCleaner",
        method: "deleteAllForUser",
        data: { metric: PUSH_CLEANUP_FAILED_METRIC, errorType: error instanceof Error ? error.constructor.name : typeof error },
      });
    }
  }
}

/**
 * The push subscription store: the repository and the cleaner port, with nothing app-specific. LiveModule and the access layer
 * (AuthModule, AuthBridgeModule) import it, so there is one repository instance and no access -> live module cycle.
 */
@Module({
  providers: [LivePushRepository, LivePushSubscriptionCleaner, { provide: PUSH_SUBSCRIPTION_CLEANER, useExisting: LivePushSubscriptionCleaner }],
  exports: [LivePushRepository, PUSH_SUBSCRIPTION_CLEANER],
})
export class LivePushStoreModule {}
