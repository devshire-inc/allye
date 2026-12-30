import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";

/**
 * The guard path's one read (ALY-193 D-13): the credential by token hash with its user's status, every
 * membership row of that user in the CREDENTIAL'S tenant whatever its status, and that tenant's status.
 * Never ALY-192's identity loader (it falls back to another active membership). Statuses are returned as read;
 * a missing row or value is null. The service decides.
 */
export interface HookCredentialIdentityRow {
  id: string;
  userId: string;
  tenantId: string;
  grantId: string;
  clientId: string;
  scopes: string[];
  expiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
  userStatus: string | null;
  /** Membership rows of the user in `tenantId` only (tenant_users has no unique (tenant_id, user_id)). */
  membershipStatuses: Array<string | null>;
  tenantStatus: string | null;
}

@Injectable()
export class HookCredentialAuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findByTokenHashWithIdentity(tokenHash: string): Promise<HookCredentialIdentityRow | null> {
    const row = await this.prisma.hookCredential.findUnique({
      where: { token_hash: tokenHash },
      select: {
        id: true,
        user_id: true,
        tenant_id: true,
        mcp_grant_id: true,
        oauth_client_id: true,
        scopes: true,
        expires_at: true,
        absolute_expires_at: true,
        revoked_at: true,
        owner: { select: { status: true, tenant_users: { select: { tenant_id: true, status: true } } } },
        tenant: { select: { status: true } },
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tenantId: row.tenant_id,
      grantId: row.mcp_grant_id,
      clientId: row.oauth_client_id,
      scopes: [...row.scopes],
      expiresAt: row.expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
      revokedAt: row.revoked_at,
      userStatus: row.owner?.status ?? null,
      membershipStatuses: (row.owner?.tenant_users ?? [])
        .filter((membership) => membership.tenant_id === row.tenant_id)
        .map((membership) => membership.status ?? null),
      tenantStatus: row.tenant?.status ?? null,
    };
  }

  /**
   * Renewal on use (ALY-193 BR-06, D-11): one conditional write that sets `last_used_at` to the request time and
   * `expires_at` to the given value only while the row is still unrevoked and unexpired at that time. `now` is
   * the application clock, passed as a parameter (never the database's now()). False when no row matched (the
   * credential was revoked or expired between the read and the write): nothing was written.
   */
  async renew(id: string, now: Date, newExpiresAt: Date): Promise<boolean> {
    const { count } = await this.prisma.hookCredential.updateMany({
      where: { id, revoked_at: null, expires_at: { gt: now }, absolute_expires_at: { gt: now } },
      data: { last_used_at: now, expires_at: newExpiresAt },
    });
    return count === 1;
  }
}
