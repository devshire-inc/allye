import { Inject, Injectable, Optional } from "@nestjs/common";
import { SupabaseService } from "../../access/supabase/supabase.service.js";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { StorageService } from "../storage/storage.service.js";

export type AccountCleanupStatus = "completed" | "auth_cleanup_pending";

export interface AccountCleanupInput {
  userId: string;
  tenantIds: string[];
  /** Row counts from the deletion transaction (ids and counts only, safe to log). */
  counts?: Record<string, number>;
}

/** Test seam for the retry backoff (no real timers in tests). */
export const ACCOUNT_CLEANUP_SLEEP = Symbol("ACCOUNT_CLEANUP_SLEEP");
export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const AUTH_ATTEMPTS = 3;
const AUTH_BACKOFF_MS = [250, 1000];

/**
 * Post-commit cleanup of an account deletion (ALY-245.4, BR-07, D-93). It receives ONLY ids: never the e-mail, so
 * nothing here can log it. Order: (1) clear the user context cache so the next request is rejected (AC-10);
 * (2) remove the storage objects of the purged tenants (AC-07; failures are logged by id and never block);
 * (3) delete the Supabase Auth user inline, 3 attempts with short backoff (AC-09). Never throws.
 */
@Injectable()
export class AccountCleanupService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly storage: StorageService,
    @Optional() @Inject(ACCOUNT_CLEANUP_SLEEP) private readonly sleep: Sleep = defaultSleep,
  ) {}

  async run(input: AccountCleanupInput): Promise<{ status: AccountCleanupStatus }> {
    const { userId, tenantIds } = input;
    invalidateUserContext(userId);

    for (const tenantId of tenantIds) {
      try {
        const result = await this.storage.removeTenantObjects(tenantId);
        if (result.failedBuckets > 0) {
          LoggerService.logError("account_deletion_storage_incomplete", {
            user: { id: userId },
            data: { tenantId, failedBuckets: result.failedBuckets },
          });
        }
      } catch {
        LoggerService.logError("account_deletion_storage_incomplete", { user: { id: userId }, data: { tenantId } });
      }
    }

    const deleted = await this.deleteAuthUserWithRetry(userId);
    if (!deleted) {
      LoggerService.logError("account_deletion_auth_failed", { user: { id: userId } });
      return { status: "auth_cleanup_pending" };
    }
    LoggerService.logInfo("account_deletion_completed", {
      user: { id: userId },
      data: { tenantIds, counts: input.counts },
    });
    return { status: "completed" };
  }

  private async deleteAuthUserWithRetry(userId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= AUTH_ATTEMPTS; attempt++) {
      try {
        await this.supabase.deleteAuthUser(userId);
        return true;
      } catch {
        if (attempt < AUTH_ATTEMPTS) await this.sleep(AUTH_BACKOFF_MS[attempt - 1]);
      }
    }
    return false;
  }
}
