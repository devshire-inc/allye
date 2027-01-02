import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { BillingService } from "../billing/billing.service.js";
import { AccountCleanupService, type AccountCleanupStatus } from "./account-cleanup.service.js";
import { AccountDeletionService } from "./account-deletion.service.js";
import { AccountRepository } from "./account.repository.js";

export const ACCOUNT_DELETE_CONFIRMATION_MISMATCH = "ACCOUNT_DELETE_CONFIRMATION_MISMATCH";
export const ACCOUNT_DELETE_CONFIRMATION_MISMATCH_MESSAGE = "Type your account email exactly to confirm.";

/** Database transaction budget for the whole deletion (NFR-01 is set-based; this only bounds a pathological tenant). */
const DELETE_TX_TIMEOUT_MS = 30_000;
const DELETE_TX_MAX_WAIT_MS = 10_000;

/**
 * Orchestrates DELETE /api/account (ALY-245.5, D-90, D-93): confirm the typed email against the DB email (strict
 * equality, evaluated before any ownership check so a mismatch never reveals whether the account is shared), run the
 * whole database part in ONE transaction, and only after it commits run the post-commit cleanup. The email is never
 * logged and never leaves this method.
 */
@Injectable()
export class AccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AccountRepository,
    private readonly deletion: AccountDeletionService,
    private readonly cleanup: AccountCleanupService,
    private readonly billing: BillingService,
  ) {}

  async deleteAccount(userId: string, confirmEmail: string): Promise<{ status: AccountCleanupStatus }> {
    const identity = await this.repository.loadIdentity(this.prisma, userId);
    if (!identity || identity.status === "deleted") throw new NotFoundException("users.not_found");
    if (identity.email !== confirmEmail) {
      throw new BadRequestException({
        code: ACCOUNT_DELETE_CONFIRMATION_MISMATCH,
        message: ACCOUNT_DELETE_CONFIRMATION_MISMATCH_MESSAGE,
      });
    }

    // ALY-380 BR-08: before the transaction, because no request goes out while it holds locks. Only organizations that go with the account
    for (const tenantId of await this.repository.findSolelyOwnedTenantIds(this.prisma, userId)) await this.billing.refreshBeforeDeletion(tenantId);

    const result = await this.prisma.$transaction((tx) => this.deletion.deleteAccountInTransaction(tx, { userId }), {
      timeout: DELETE_TX_TIMEOUT_MS,
      maxWait: DELETE_TX_MAX_WAIT_MS,
    });
    LoggerService.logInfo("account_deletion_db_done", {
      user: { id: userId },
      data: { tenantIds: result.tenantIds, counts: result.counts },
    });

    return this.cleanup.run({ userId, tenantIds: result.tenantIds, counts: result.counts });
  }
}
