import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readBillingSettings } from "../../../config/billing.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { AuditAction, AuditEntity } from "../../../modules/audit/types/audit.types.js";
import { ReadOnlyCheck } from "../../permissions/read-only-check.js";
import { sha256Hex } from "../hook-token.js";

/**
 * Audit contract of the hook credential paths (ALY-193 D-26, AC-20), shared by every writer (this repository
 * with Prisma, ALY-193.6 device revoke with Prisma, ALY-193.7 grant/user cascades with raw pg). Every entry is
 * written in the transaction of the change, never through @Auditable:
 * - audit_logs.entity = 'hook_credential', entity_id = the credential id, resource = 'hook_credentials',
 *   tenant_id = the credential's tenant, user_id = the credential's owner (the actor, when known, is in metadata);
 * - HOOK_PAIRING_EXCHANGED metadata: {tenantId, userId, credentialId, deviceName, clientKind, oauthClientId, grantId};
 * - HOOK_CREDENTIAL_REVOKED metadata: exactly {credentialId, reason, actorUserId (null when unknown), tenantId, userId}.
 * metadata is a JSON string; it never holds a token, token hash, pairing code, code hash, verifier or challenge.
 */
export const HOOK_CREDENTIAL_AUDIT_ENTITY = AuditEntity.HOOK_CREDENTIAL;
export const HOOK_CREDENTIAL_AUDIT_RESOURCE = "hook_credentials";

export type HookRevokeReason = "user" | "grant_revoked" | "limit" | "user_deleted";

export interface HookCredentialRevokedAuditMetadata {
  credentialId: string;
  reason: HookRevokeReason;
  actorUserId: string | null;
  tenantId: string;
  userId: string;
}

export interface HookPairingExchangedAuditMetadata {
  tenantId: string;
  userId: string;
  credentialId: string;
  deviceName: string;
  clientKind: string;
  oauthClientId: string;
  grantId: string;
}

export interface NewHookPairing {
  id: string;
  codeHash: string;
  challenge: string;
  userId: string;
  tenantId: string;
  grantId: string;
  oauthClientId: string;
  oauthClientName: string;
  deviceName: string;
  clientKind: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface ConsumedHookPairing {
  id: string;
  userId: string;
  tenantId: string;
  grantId: string;
  oauthClientId: string;
  oauthClientName: string;
  deviceName: string;
  clientKind: string;
}

export interface HookExchangeIdentity {
  userStatus: string | null;
  email: string | null;
  /** Every membership row of the user in the pairing's tenant, whatever its status (D-13), read FOR UPDATE. */
  membershipStatuses: Array<string | null>;
  tenantStatus: string | null;
  tenantName: string | null;
}

export interface ActiveHookCredential {
  id: string;
  lastUsedAt: Date | null;
  createdAt: Date;
}

export interface NewHookCredential {
  id: string;
  userId: string;
  tenantId: string;
  grantId: string;
  pairingId: string;
  oauthClientId: string;
  oauthClientName: string;
  deviceName: string;
  clientKind: string;
  scopes: string[];
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
}

/** One row of Settings → Devices (D-06): exactly the wire fields, never the token hash. */
export interface HookDevice {
  id: string;
  deviceName: string;
  clientKind: string;
  clientName: string;
  tenantId: string;
  tenantName: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
}

interface ConsumedPairingRow {
  id: string;
  user_id: string;
  tenant_id: string;
  mcp_grant_id: string;
  oauth_client_id: string;
  oauth_client_name: string;
  device_name: string;
  client_kind: string;
}

/** Prisma statements of one exchange transaction (D-19); the service decides, this class only reads and writes. */
export class HookExchangeTransaction {
  constructor(
    private readonly tx: Prisma.TransactionClient,
    private readonly readOnly: ReadOnlyCheck,
  ) {}

  /** Throws the refusal of a read-only organization (ALY-380). */
  assertWritable(tenantId: string): Promise<void> {
    return this.readOnly.assertWritable(tenantId, this.tx);
  }

  /**
   * The match-only conditional consume, first statement of the exchange (D-19): one UPDATE … RETURNING whose
   * WHERE holds every condition (code hash, challenge, pending, unexpired at `now`), so a concurrent second
   * exchange waits on the row lock, re-checks the WHERE and matches nothing. `now` is the application clock,
   * passed as a UTC parameter (D-11), never the database's now().
   */
  async consumePairing(codeHash: string, challenge: string, now: Date): Promise<ConsumedHookPairing | null> {
    const at = now.toISOString();
    const rows = await this.tx.$queryRaw<ConsumedPairingRow[]>(
      Prisma.sql`UPDATE hook_pairings SET consumed_at = (${at}::timestamptz AT TIME ZONE 'UTC')
        WHERE code_hash = ${codeHash} AND challenge = ${challenge} AND consumed_at IS NULL
        AND expires_at > (${at}::timestamptz AT TIME ZONE 'UTC')
        RETURNING id, user_id, tenant_id, mcp_grant_id, oauth_client_id, oauth_client_name, device_name, client_kind`,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tenantId: row.tenant_id,
      grantId: row.mcp_grant_id,
      oauthClientId: row.oauth_client_id,
      oauthClientName: row.oauth_client_name,
      deviceName: row.device_name,
      clientKind: row.client_kind,
    };
  }

  /**
   * The approving grant is active at `now` exactly as OAuthGrantRepository.requireActive defines it (unrevoked,
   * unexpired, and its oidc Grant artifact, keyed by the SHA-256 hex of the grant id, unexpired), and still belongs
   * to the pairing's user and tenant. The row is read FOR SHARE (only `g`, not the artifact), which conflicts with
   * the grant revoke's UPDATE: under READ COMMITTED either the revoke waits for this exchange to commit and its
   * later hook_credentials cascade sees the new credential, or this read waits for the revoke and re-evaluates to
   * no row (ALY-193 AC-23, D-17).
   */
  async isGrantActive(grantId: string, userId: string, tenantId: string, now: Date): Promise<boolean> {
    const at = now.toISOString();
    const rows = await this.tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT g.id FROM oauth_grants g
        JOIN oauth_provider_artifacts a ON a.model = 'Grant' AND a.id_hash = ${sha256Hex(grantId)}
        WHERE g.id = ${grantId} AND g.user_id = ${userId} AND g.tenant_id = ${tenantId} AND g.revoked_at IS NULL
        AND g.expires_at > (${at}::timestamptz AT TIME ZONE 'UTC') AND a.expires_at > (${at}::timestamptz AT TIME ZONE 'UTC')
        FOR SHARE OF g`,
    );
    return rows.length > 0;
  }

  /**
   * User status (the users row read FOR SHARE, which conflicts with UsersRepository.deleteInTenant's UPDATE: either
   * the deletion waits and its credential revoke sees the new credential, or this read waits and sees `deleted`,
   * AC-18, D-21), the user's membership rows in the pairing's tenant (locked FOR UPDATE: serialises the exchanges
   * of one user and tenant, so the cap holds under concurrency) and that tenant's status. No fallback to another
   * membership (D-13).
   *
   * Lock order of the exchange transaction, kept consistent with its concurrent writers to avoid deadlocks:
   * hook_pairings (consume) → oauth_grants FOR SHARE (isGrantActive) → users FOR SHARE → tenant_users FOR UPDATE →
   * hook_credentials (cap, insert). OAuthGrantRepository.revoke locks oauth_grants then hook_credentials;
   * deleteInTenant locks users, then tenant_users, then hook_credentials; neither touches hook_pairings.
   */
  async lockIdentity(userId: string, tenantId: string): Promise<HookExchangeIdentity> {
    const users = await this.tx.$queryRaw<Array<{ status: string | null; email: string | null }>>(
      Prisma.sql`SELECT status::text AS status, email FROM users WHERE id = ${userId} FOR SHARE`,
    );
    const memberships = await this.tx.$queryRaw<Array<{ status: string | null }>>(
      Prisma.sql`SELECT status::text AS status FROM tenant_users WHERE tenant_id = ${tenantId} AND user_id = ${userId} FOR UPDATE`,
    );
    const user = users[0];
    const tenant = await this.tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true, name: true } });
    return {
      userStatus: user?.status ?? null,
      email: user?.email ?? null,
      membershipStatuses: memberships.map((row) => row.status ?? null),
      tenantStatus: tenant?.status ?? null,
      tenantName: tenant?.name ?? null,
    };
  }

  /** Credentials of the user in the tenant that are unrevoked and unexpired at `now`. */
  async listActiveCredentials(userId: string, tenantId: string, now: Date): Promise<ActiveHookCredential[]> {
    const rows = await this.tx.hookCredential.findMany({
      where: {
        user_id: userId,
        tenant_id: tenantId,
        revoked_at: null,
        expires_at: { gt: now },
        absolute_expires_at: { gt: now },
      },
      select: { id: true, last_used_at: true, created_at: true },
    });
    return rows.map((row) => ({ id: row.id, lastUsedAt: row.last_used_at, createdAt: row.created_at }));
  }

  /** Soft revoke of one unrevoked credential; false when it was already revoked. */
  async revokeCredential(id: string, now: Date, reason: HookRevokeReason, actorUserId: string | null): Promise<boolean> {
    const result = await this.tx.hookCredential.updateMany({
      where: { id, revoked_at: null },
      data: { revoked_at: now, revoke_reason: reason, revoked_by: actorUserId },
    });
    return result.count === 1;
  }

  async insertCredential(credential: NewHookCredential): Promise<void> {
    await this.tx.hookCredential.create({
      data: {
        id: credential.id,
        user_id: credential.userId,
        tenant_id: credential.tenantId,
        mcp_grant_id: credential.grantId,
        pairing_id: credential.pairingId,
        oauth_client_id: credential.oauthClientId,
        oauth_client_name: credential.oauthClientName,
        device_name: credential.deviceName,
        client_kind: credential.clientKind,
        scopes: credential.scopes,
        token_hash: credential.tokenHash,
        created_at: credential.createdAt,
        expires_at: credential.expiresAt,
        absolute_expires_at: credential.absoluteExpiresAt,
        last_used_at: null,
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
      },
    });
  }

  async auditExchanged(metadata: HookPairingExchangedAuditMetadata, now: Date): Promise<void> {
    await this.audit(AuditAction.HOOK_PAIRING_EXCHANGED, metadata.credentialId, metadata.tenantId, metadata.userId, metadata, now);
  }

  async auditRevoked(metadata: HookCredentialRevokedAuditMetadata, now: Date): Promise<void> {
    await this.audit(AuditAction.HOOK_CREDENTIAL_REVOKED, metadata.credentialId, metadata.tenantId, metadata.userId, metadata, now);
  }

  private async audit(
    action: AuditAction,
    credentialId: string,
    tenantId: string,
    userId: string,
    metadata: HookPairingExchangedAuditMetadata | HookCredentialRevokedAuditMetadata,
    now: Date,
  ): Promise<void> {
    await this.tx.auditLog.create({
      data: {
        id: randomUUID(),
        action,
        entity: HOOK_CREDENTIAL_AUDIT_ENTITY,
        entity_id: credentialId,
        resource: HOOK_CREDENTIAL_AUDIT_RESOURCE,
        tenant_id: tenantId,
        user_id: userId,
        metadata: JSON.stringify(metadata),
        created_at: now,
      },
    });
  }
}

@Injectable()
export class HookCredentialsRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly readOnly: ReadOnlyCheck = new ReadOnlyCheck(prisma, readBillingSettings()),
  ) {}

  /** The account email and organization name shown by the start response (D-07). */
  async findStartContext(userId: string, tenantId: string): Promise<{ email: string; tenantName: string } | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } });
    if (!user || !tenant) return null;
    return { email: user.email, tenantName: tenant.name };
  }

  async createPairing(pairing: NewHookPairing): Promise<void> {
    await this.prisma.hookPairing.create({
      data: {
        id: pairing.id,
        code_hash: pairing.codeHash,
        challenge: pairing.challenge,
        user_id: pairing.userId,
        tenant_id: pairing.tenantId,
        mcp_grant_id: pairing.grantId,
        oauth_client_id: pairing.oauthClientId,
        oauth_client_name: pairing.oauthClientName,
        device_name: pairing.deviceName,
        client_kind: pairing.clientKind,
        created_at: pairing.createdAt,
        expires_at: pairing.expiresAt,
        consumed_at: null,
      },
    });
  }

  /**
   * Settings → Devices list (D-06): the user's credentials unrevoked and unexpired at `now` (both expiries) in
   * every tenant where the user's membership is active, with the tenant name, newest first. Never the token hash.
   */
  async listDevices(userId: string, now: Date): Promise<HookDevice[]> {
    const memberships = await this.prisma.tenantUser.findMany({
      where: { user_id: userId, status: "active" },
      select: { tenant_id: true },
    });
    const tenantIds = [...new Set(memberships.map((row) => row.tenant_id))];
    if (tenantIds.length === 0) return [];
    const rows = await this.prisma.hookCredential.findMany({
      where: {
        user_id: userId,
        tenant_id: { in: tenantIds },
        revoked_at: null,
        expires_at: { gt: now },
        absolute_expires_at: { gt: now },
      },
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      select: {
        id: true,
        device_name: true,
        client_kind: true,
        oauth_client_name: true,
        tenant_id: true,
        created_at: true,
        last_used_at: true,
        expires_at: true,
        tenant: { select: { name: true } },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      deviceName: row.device_name,
      clientKind: row.client_kind,
      clientName: row.oauth_client_name,
      tenantId: row.tenant_id,
      tenantName: row.tenant.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
    }));
  }

  /**
   * The owner's revoke (BR-08 reason `user`): one conditional UPDATE matching id, owner and `revoked_at IS NULL`
   * (any tenant), and the HOOK_CREDENTIAL_REVOKED audit in the same transaction (D-26). False when nothing
   * matched (unknown, another user's or already revoked id; the loser of a concurrent revoke).
   */
  async revokeOwnedDevice(userId: string, credentialId: string, now: Date): Promise<boolean> {
    const reason: HookRevokeReason = "user";
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.hookCredential.updateMany({
        where: { id: credentialId, user_id: userId, revoked_at: null },
        data: { revoked_at: now, revoked_by: userId, revoke_reason: reason },
      });
      if (result.count !== 1) return false;
      const credential = await tx.hookCredential.findUniqueOrThrow({ where: { id: credentialId }, select: { tenant_id: true } });
      await new HookExchangeTransaction(tx, this.readOnly).auditRevoked(
        { credentialId, reason, actorUserId: userId, tenantId: credential.tenant_id, userId },
        now,
      );
      return true;
    });
  }

  /** One interactive transaction for the whole exchange (D-19); a throw inside `work` rolls everything back. */
  async runExchange<T>(work: (tx: HookExchangeTransaction) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => work(new HookExchangeTransaction(tx, this.readOnly)));
  }
}
