import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { UsersRepository } from "../users/infrastructure/users.repository.js";
import { EntitlementService } from "../billing/entitlement.service.js";
import { AccountRepository, type PersonalDeletionCounts } from "./account.repository.js";
import { TenantPurgeService } from "./tenant-purge.service.js";

export const ACCOUNT_DELETE_SHARED_TENANT = "ACCOUNT_DELETE_SHARED_TENANT";
export const ACCOUNT_DELETE_SHARED_TENANT_MESSAGE =
  "Your workspace still has other members or pending invitations. Remove them before deleting your account.";

export const ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION = "ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION";
export const ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION_MESSAGE =
  "Your organization has a subscription that will renew. Cancel it in Settings, Plan and usage, before deleting your account.";

export interface PersonalDeletionInput {
  userId: string;
}

export interface PersonalDeletionResult {
  userId: string;
  /** The email the account had BEFORE anonymization; for later in-transaction steps only, never log it. */
  originalEmail: string;
  /** Every tenant the user owns (all locked FOR UPDATE and verified single-member); the tenant purge input. */
  tenantIds: string[];
  /** Row counts by table (ids and counts only, safe to log). */
  counts: PersonalDeletionCounts;
}

/**
 * Personal part of the account deletion (ALY-245.3, D-91, D-92, BR-02..BR-04). It runs INSIDE the caller's
 * transaction (`deleteInTransaction(tx, ...)`), so the tenant purge, the audit scrub and the invite revocation (.11)
 * join the same transaction; nothing is committed or published here and nothing outside the database is touched.
 */
@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly repository: AccountRepository,
    private readonly tenantPurge: TenantPurgeService,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * 1. lock the user row, then the tenant rows (id order) FOR UPDATE; 2. refuse (409 ACCOUNT_DELETE_SHARED_TENANT,
   * nothing written) unless the caller owns every tenant they belong to and nobody else is active, invited or
   * suspended in them (a pending invite of the caller elsewhere is no membership and closes, ALY-332 AC-20), or when one of them has a
   * subscription that will renew (409 ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION, ALY-380 BR-08); 3. delete the personal rows and anonymize the identity in place.
   */
  async deleteInTransaction(tx: Prisma.TransactionClient, input: PersonalDeletionInput): Promise<PersonalDeletionResult> {
    const { userId } = input;
    await UsersRepository.lockUserRow(tx, userId);
    const identity = await this.repository.loadIdentity(tx, userId);
    if (!identity || identity.status === "deleted") throw new NotFoundException("users.not_found");

    const candidateIds = await this.repository.collectTenantIds(tx, userId);
    const locked = await this.repository.lockTenants(tx, candidateIds);
    if (locked.some((tenant) => tenant.ownerId !== userId)) throw sharedTenantConflict();
    const tenantIds = locked.map((tenant) => tenant.id);
    if ((await this.repository.countOtherLiveMembers(tx, tenantIds, userId)) > 0) throw sharedTenantConflict();
    if (await this.entitlements.hasRenewing(tx, tenantIds)) {
      throw new ConflictException({ code: ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION, message: ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION_MESSAGE });
    }

    const counts = await this.repository.deletePersonalData(tx, userId, identity.email);
    Object.assign(counts, await this.repository.anonymizeIdentity(tx, userId, tenantIds));
    return { userId, originalEmail: identity.email, tenantIds, counts };
  }

  /**
   * The whole database part of the account deletion in the caller's ONE transaction (ALY-245.3 + .11): the personal
   * part, then the tenant purge with invite revocation and the tenant marked cancelled, then the audit scrub. Nothing
   * outside the database is touched; the post-commit cleanup (.4) takes `userId` and `tenantIds` from the result.
   */
  async deleteAccountInTransaction(tx: Prisma.TransactionClient, input: PersonalDeletionInput): Promise<PersonalDeletionResult> {
    const result = await this.deleteInTransaction(tx, input);
    Object.assign(result.counts, await this.tenantPurge.purge(tx, result.tenantIds));
    Object.assign(result.counts, await this.repository.scrubAuditLogs(tx, input.userId, result.tenantIds));
    return result;
  }
}

function sharedTenantConflict(): ConflictException {
  return new ConflictException({ code: ACCOUNT_DELETE_SHARED_TENANT, message: ACCOUNT_DELETE_SHARED_TENANT_MESSAGE });
}
