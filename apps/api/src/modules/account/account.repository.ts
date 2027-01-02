import { Injectable } from "@nestjs/common";
import { Prisma, UserStatus } from "@prisma/client";
import { createHash } from "node:crypto";
import { normalizeWaitlistEmail } from "../../access/waitlist/email-normalize.js";
import { ANONYMIZED_USER_NAME, anonymizedUserEmail } from "../users/infrastructure/users.repository.js";
import { retentionDeleteRuns } from "../live/infrastructure/live-requests-retention.js";

/** Membership statuses that count as "someone else is still in the workspace" (BR-02). */
const BLOCKING_MEMBERSHIP_STATUSES = ["active", "invited", "suspended"] as const;

export interface AccountIdentity {
  id: string;
  email: string;
  status: string;
}

export interface LockedTenant {
  id: string;
  ownerId: string;
}

export type PersonalDeletionCounts = Record<string, number>;

/** One page of the export read (ALY-245.6). `select` never names a secret or vector column of the inventory. */
export interface ExportPageArgs {
  /** Prisma model name (data inventory). */
  model: string;
  where: Record<string, unknown>;
  select: Record<string, true>;
  orderBy: Record<string, "asc">[];
  take: number;
  skip?: number;
  cursor?: Record<string, unknown>;
  /** Single primary-key column usable as a keyset cursor; absent for composite keys (offset paging). */
  cursorField?: string;
}

type FindMany = { findMany(args: unknown): Promise<Record<string, unknown>[]> };

/**
 * Queries and writes of the personal part of the account deletion (ALY-245.3). Every method takes the caller's
 * transaction client; nothing here opens a transaction or holds state. Deletes are set-based (`deleteMany`), never
 * per row (NFR-01). The data inventory (data-inventory.ts) is the source of truth for what each table is.
 */
@Injectable()
export class AccountRepository {
  /** The user row (call after UsersRepository.lockUserRow). Null when it does not exist. */
  async loadIdentity(tx: Prisma.TransactionClient, userId: string): Promise<AccountIdentity | null> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, email: true, status: true } });
    return user ? { id: user.id, email: user.email, status: String(user.status) } : null;
  }

  /**
   * Tenants the user owns plus tenants where the user is a member, also a deactivated one (sorted, unique). A pending
   * invite of somebody else is not among them: what this returns is locked, purged and renamed (ALY-332 AC-20).
   */
  async collectTenantIds(tx: Prisma.TransactionClient, userId: string): Promise<string[]> {
    const [owned, memberships] = await Promise.all([
      tx.tenant.findMany({ where: { user_id: userId }, select: { id: true } }),
      tx.tenantUser.findMany({ where: { user_id: userId, status: { notIn: ["inactive", "invited"] } }, select: { tenant_id: true } }),
    ]);
    return [...new Set([...owned.map((t) => t.id), ...memberships.map((m) => m.tenant_id)])].sort();
  }

  /** `SELECT ... FOR UPDATE` on the tenant rows in id order (Prisma.sql tagged template, parameters only). */
  async lockTenants(tx: Prisma.TransactionClient, tenantIds: string[]): Promise<LockedTenant[]> {
    if (tenantIds.length === 0) return [];
    const rows = await tx.$queryRaw<{ id: string; user_id: string }[]>(
      Prisma.sql`SELECT id, user_id FROM tenants WHERE id IN (${Prisma.join(tenantIds)}) ORDER BY id FOR UPDATE`,
    );
    return rows.map((row) => ({ id: row.id, ownerId: row.user_id }));
  }

  /** Memberships of other users in active, invited or suspended status (read after the tenant lock). */
  countOtherLiveMembers(tx: Prisma.TransactionClient, tenantIds: string[], userId: string): Promise<number> {
    return tx.tenantUser.count({
      where: { tenant_id: { in: tenantIds }, user_id: { not: userId }, status: { in: [...BLOCKING_MEMBERSHIP_STATUSES] } },
    });
  }

  /**
   * Deletes the user's personal rows (inventory classes delete and the user-scoped parts of anonymize). Order
   * respects the Restrict FKs: agent runs -> hook credentials -> hook pairings -> OAuth artifacts -> OAuth grants.
   * Returns the row counts by table; no values are returned or logged.
   */
  async deletePersonalData(tx: Prisma.TransactionClient, userId: string, originalEmail: string): Promise<PersonalDeletionCounts> {
    const counts: PersonalDeletionCounts = {};
    const count = (key: string, result: { count: number }) => {
      counts[key] = result.count;
    };

    count("authPats", await tx.authPat.deleteMany({ where: { user_id: userId } }));
    // Those of every host; the row of the person stays, so no cascade removes them (ALY-404 BR-14)
    count("passkeys", await tx.passkey.deleteMany({ where: { user_id: userId } }));
    count("llmProviders", await tx.userLlmProvider.deleteMany({ where: { user_id: userId } }));
    count("conversationMessages", await tx.conversationMessage.deleteMany({ where: { conversation: { user_id: userId } } }));
    count("conversations", await tx.conversation.deleteMany({ where: { user_id: userId } }));
    // memory_relations and memory_skill_links of the user's memories go with them (ON DELETE CASCADE)
    count("memories", await tx.memory.deleteMany({ where: { user_id: userId } }));
    count("todoChecklistItems", await tx.todoChecklistItem.deleteMany({ where: { user_id: userId } }));
    count("todoItems", await tx.todoItem.deleteMany({ where: { user_id: userId } }));
    count("inviteTokens", await tx.inviteToken.deleteMany({ where: { user_id: userId } }));
    count("skillRatings", await tx.skillRating.deleteMany({ where: { user_id: userId } }));
    count("skillInstallEvents", await tx.skillInstallEvent.deleteMany({ where: { user_id: userId } }));
    count("skillMaintainerGrants", await tx.skillMaintainerGrant.deleteMany({ where: { user_id: userId } }));
    count("skillCorrelations", await tx.skillCorrelation.deleteMany({ where: { created_by: userId } }));

    // Hook credentials are referenced by agent runs (Restrict) and reference pairings (Restrict).
    const credentials = await tx.hookCredential.findMany({ where: { user_id: userId }, select: { id: true } });
    const credentialIds = credentials.map((c) => c.id);
    // ALY-268 AC-16: the runs' Live requests and audit rows go first through the security-definer retention function.
    const runWhere = { OR: [{ user_id: userId }, { hook_credential_id: { in: credentialIds } }] };
    const runs = await tx.agentRun.findMany({ where: runWhere, select: { id: true } });
    await retentionDeleteRuns(tx, runs.map((r) => r.id));
    count("agentRuns", await tx.agentRun.deleteMany({ where: runWhere }));
    count("livePushSubscriptions", await tx.livePushSubscription.deleteMany({ where: { user_id: userId } }));
    count("hookCredentials", await tx.hookCredential.deleteMany({ where: { user_id: userId } }));
    count("hookPairings", await tx.hookPairing.deleteMany({ where: { user_id: userId } }));

    const grants = await tx.oAuthGrant.findMany({ where: { user_id: userId }, select: { id: true } });
    const grantIds = grants.map((g) => g.id);
    const grantHashes = grantIds.map((id) => createHash("sha256").update(id).digest("hex"));
    count(
      "oauthArtifacts",
      await tx.oAuthProviderArtifact.deleteMany({
        where: {
          OR: [
            { interaction_user_id: userId },
            { grant_id: { in: grantIds } },
            { model: "Grant", id_hash: { in: grantHashes } },
          ],
        },
      }),
    );
    count("oauthGrants", await tx.oAuthGrant.deleteMany({ where: { user_id: userId } }));

    count("userSettings", await tx.userSettings.deleteMany({ where: { user_id: userId } }));
    count("userTenantSettings", await tx.userTenantSettings.deleteMany({ where: { user_id: userId } }));
    const memberships = await tx.tenantUser.findMany({ where: { user_id: userId }, select: { id: true } });
    count(
      "accessGroupLinks",
      await tx.tenantUserAccessGroup.deleteMany({ where: { user_id: { in: memberships.map((m) => m.id) } } }),
    );

    // Gated access (ALY-243, ALY-247): the waitlist entry by user id AND by the original email / identity key, so the
    // address is a brand-new waitlist entry afterwards (AC-20). Entries do not hold the codes: used_waitlist_id is SetNull.
    const normalized = normalizeWaitlistEmail(originalEmail);
    const identityKeys = [...new Set([originalEmail.trim().toLowerCase(), ...(normalized ? [normalized.identityKey] : [])])];
    const emails = [...new Set([originalEmail, originalEmail.trim().toLowerCase(), ...(normalized ? [normalized.email] : [])])];
    count(
      "waitlistEntries",
      await tx.waitlistEntry.deleteMany({
        where: { OR: [{ user_id: userId }, { identity_key: { in: identityKeys } }, { email: { in: emails } }] },
      }),
    );
    count("inviteCodesUnused", await tx.inviteCode.deleteMany({ where: { inviter_user_id: userId, used_at: null } }));
    // Used codes stay (the inviter is the anonymized row) but lose the link to the invitee's waitlist entry.
    count("inviteCodesUsed", await tx.inviteCode.updateMany({ where: { inviter_user_id: userId, used_at: { not: null } }, data: { used_waitlist_id: null } }));
    count("inviteInvitations", await tx.inviteInvitation.deleteMany({ where: { inviter_user_id: userId } }));

    // The sealed payload (which may carry the email) is keyed by user id on the row; email-keyed rows hold a keyed hash
    // and no user id (mail caps and MFA locks), expire on their own and need the store secret to address.
    count("authBridgeEntries", await tx.auth_bridge_entry.deleteMany({ where: { user_id: userId } }));

    // Consent record is kept (version and timestamp); only the network identifiers go.
    count("termsAcceptances", await tx.termsAcceptance.updateMany({ where: { user_id: userId }, data: { ip_address: null, user_agent: null } }));
    return counts;
  }

  /**
   * Anonymizes in place (D-92, BR-03): users, tenant_users and the name of the tenants the user owns (an individual
   * tenant is named after the person). The user row is kept, so no FK cascade fires. Team rows in the organizations of
   * others (a pending invite, ALY-332 AC-20) are deleted; those of the owned tenants go with the purge.
   */
  async anonymizeIdentity(tx: Prisma.TransactionClient, userId: string, ownedTenantIds: string[]): Promise<PersonalDeletionCounts> {
    const now = new Date();
    const email = anonymizedUserEmail(userId);
    await tx.user.update({
      where: { id: userId },
      data: {
        name: ANONYMIZED_USER_NAME,
        email,
        status: UserStatus.deleted,
        metadata: "",
        last_active_at: null,
        memory_relocation_prompted_at: null,
        sessions_valid_from: null,
        updated_at: now,
      },
    });
    // The row stays, so no cascade removes the signed-out sign-ins.
    await tx.endedSession.deleteMany({ where: { user_id: userId } });
    const teamMembers = await tx.teamMember.deleteMany({ where: { user_id: userId, team: { tenant_id: { notIn: ownedTenantIds } } } });
    // Per row (D-92): unique(tenant_id, email) must hold even when one user has several rows in a tenant.
    const memberships = await tx.$executeRaw(
      Prisma.sql`UPDATE tenant_users SET email = 'deleted-' || id || '@deleted.invalid', name = ${ANONYMIZED_USER_NAME}, status = 'inactive'::"TenantUserStatus", last_active_at = NULL, updated_at = ${now} WHERE user_id = ${userId}`,
    );
    const tenants =
      ownedTenantIds.length > 0
        ? await tx.tenant.updateMany({ where: { id: { in: ownedTenantIds } }, data: { name: "Deleted workspace", description: null, updated_at: now } })
        : { count: 0 };
    return { tenantUsers: memberships, tenants: tenants.count, teamMembersElsewhere: teamMembers.count };
  }

  /**
   * Audit scrub (BR-06, AC-06): rows written by the user, rows about the user entity and every row of the purged tenants, lose ip_address, user_agent,
   * old_values and new_values; action, entity, entity_id and timestamps stay. The free-text `metadata` is reset to '{}'
   * only when it contains an '@' (it may carry an email); other metadata (correlation ids) is kept. Set-based.
   */
  async scrubAuditLogs(tx: Prisma.TransactionClient, userId: string, tenantIds: string[] = []): Promise<PersonalDeletionCounts> {
    // Also every row of the purged tenants whatever the actor (null or system actor included): the tenant has one member.
    const where: Prisma.AuditLogWhereInput = {
      OR: [{ user_id: userId }, { entity: "user", entity_id: userId }, ...(tenantIds.length > 0 ? [{ tenant_id: { in: tenantIds } }] : [])],
    };
    const scrubbed = await tx.auditLog.updateMany({
      where,
      data: { ip_address: null, user_agent: null, old_values: null, new_values: null },
    });
    const metadata = await tx.auditLog.updateMany({ where: { AND: [where, { metadata: { contains: "@" } }] }, data: { metadata: "{}" } });
    return { auditLogsScrubbed: scrubbed.count, auditMetadataReset: metadata.count };
  }

  /** Tenants the user owns where nobody else is active, invited or suspended (same rule as the deletion). */
  async findSolelyOwnedTenantIds(tx: Prisma.TransactionClient, userId: string): Promise<string[]> {
    const owned = await tx.tenant.findMany({ where: { user_id: userId }, select: { id: true }, orderBy: { id: "asc" } });
    const sole: string[] = [];
    for (const tenant of owned) {
      if ((await this.countOtherLiveMembers(tx, [tenant.id], userId)) === 0) sole.push(tenant.id);
    }
    return sole;
  }

  /** Ids of the user's tenant_users rows (permission group links reference them). */
  async findMembershipIds(tx: Prisma.TransactionClient, userId: string): Promise<string[]> {
    const rows = await tx.tenantUser.findMany({ where: { user_id: userId }, select: { id: true } });
    return rows.map((row) => row.id);
  }

  /** Tenant records for the export: explicit select, no plan or billing columns. */
  readTenants(tx: Prisma.TransactionClient, tenantIds: string[]) {
    return tx.tenant.findMany({
      where: { id: { in: tenantIds } },
      select: { id: true, name: true, description: true, type: true, status: true, mfa_required: true, created_at: true, updated_at: true },
      orderBy: { id: "asc" },
    });
  }

  /** One batch of any inventory model, through its Prisma delegate (read only). */
  readPage(tx: Prisma.TransactionClient, args: ExportPageArgs): Promise<Record<string, unknown>[]> {
    const name = args.model.charAt(0).toLowerCase() + args.model.slice(1);
    const delegate = (tx as unknown as Record<string, FindMany | undefined>)[name];
    if (!delegate) throw new Error(`Export: no Prisma delegate for ${args.model}`);
    return delegate.findMany({
      where: args.where,
      select: args.select,
      orderBy: args.orderBy,
      take: args.take,
      skip: args.skip,
      cursor: args.cursor,
    });
  }
}
