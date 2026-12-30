import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import {
  HOOK_CREDENTIAL_AUDIT_ENTITY,
  HOOK_CREDENTIAL_AUDIT_RESOURCE,
  type HookCredentialRevokedAuditMetadata,
} from '../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { AuditAction } from '../../audit/types/audit.types.js';
import type { GrantActor, OAuthGrantRecord } from '../oauth-contracts.js';
import { OAuthTransactionService } from './oauth-transaction.service.js';

interface GrantRow extends QueryResultRow, OAuthGrantRecord {}
interface RevokedHookCredentialRow extends QueryResultRow { id: string; user_id: string; tenant_id: string }
const columns = `g.id, g.user_id AS "userId", g.tenant_id AS "tenantId", g.client_id AS "clientId", g.resource, g.scopes,
 g.created_at AT TIME ZONE 'UTC' AS "createdAt", g.expires_at AT TIME ZONE 'UTC' AS "expiresAt",
 g.revoked_at AT TIME ZONE 'UTC' AS "revokedAt", g.revoked_by AS "revokedBy", g.revoke_reason AS "revokeReason"`;

@Injectable()
export class OAuthGrantRepository {
  constructor(private readonly tx: OAuthTransactionService) {}

  async create(record: OAuthGrantRecord): Promise<void> {
    await this.tx.run(async () => {
      await this.tx.query(`INSERT INTO oauth_grants(id,user_id,tenant_id,client_id,resource,scopes,created_at,expires_at,revoked_at,revoked_by,revoke_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [record.id, record.userId, record.tenantId, record.clientId, record.resource, record.scopes, record.createdAt, record.expiresAt, record.revokedAt, record.revokedBy, record.revokeReason]);
      await this.audit(record, 'OAUTH_GRANT_GRANTED', this.tx.getActor());
    });
  }

  async find(id: string): Promise<OAuthGrantRecord | null> {
    const result = await this.tx.query<GrantRow>(`SELECT ${columns} FROM oauth_grants g WHERE g.id=$1`, [id]);
    return result.rows[0] ?? null;
  }

  /**
   * ALY-99.3: ids of every unrevoked grant of the user, across tenants (full member removal revokes them all).
   * ALY-214: with `tenantId`, only the grants of that tenant (partial removal).
   */
  async listActiveGrantIdsForUser(userId: string, tenantId?: string): Promise<string[]> {
    const result = await this.tx.query<{ id: string }>(`SELECT id FROM oauth_grants WHERE user_id=$1 AND revoked_at IS NULL AND ($2::text IS NULL OR tenant_id=$2)`, [userId, tenantId ?? null]);
    return result.rows.map((row) => row.id);
  }

  async listOwned(userId: string, tenantId: string | undefined, cursor: string | undefined, limit: number): Promise<{ items: OAuthGrantRecord[]; nextCursor: string | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('invalid_grant_page');
    let before: [string, string] | undefined;
    if (cursor !== undefined) {
      try {
        if (cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
        const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' || parsed[1].length === 0 || Buffer.byteLength(parsed[1]) > 256 || !Number.isFinite(Date.parse(parsed[0])) || new Date(parsed[0]).toISOString() !== parsed[0]) throw new Error();
        before = [parsed[0], parsed[1]];
      } catch { throw new BadRequestException('invalid_grant_page'); }
    }
    const result = await this.tx.query<GrantRow>(`SELECT ${columns} FROM oauth_grants g
      WHERE g.user_id=$1 AND ($2::text IS NULL OR g.tenant_id=$2)
      AND ($3::timestamp IS NULL OR (g.created_at,g.id) < ($3::timestamp,$4::text))
      ORDER BY g.created_at DESC,g.id DESC LIMIT $5`, [userId, tenantId, before?.[0], before?.[1], limit + 1]);
    const more = result.rows.length > limit;
    if (more) result.rows.pop();
    const last = result.rows.at(-1);
    return { items: result.rows, nextCursor: more && last ? Buffer.from(JSON.stringify([last.createdAt.toISOString(), last.id])).toString('base64url') : null };
  }

  async requireActive(id: string): Promise<OAuthGrantRecord> {
    const result = await this.tx.query<GrantRow>(`SELECT ${columns} FROM oauth_grants g
      JOIN oauth_provider_artifacts a ON a.model='Grant' AND a.id_hash=$2
      WHERE g.id=$1 AND g.revoked_at IS NULL AND g.expires_at > $3::timestamp
      AND a.expires_at > $3::timestamp`, [id, createHash('sha256').update(id).digest('hex'), new Date(Date.now()).toISOString()]);
    if (!result.rows[0]) throw new UnauthorizedException({ code: 'MCP_GRANT_INVALID', message: 'MCP grant is no longer active' });
    return result.rows[0];
  }

  async revoke(id: string, actor: GrantActor): Promise<void> {
    await this.tx.run(async () => {
      const result = await this.tx.query<GrantRow>(`UPDATE oauth_grants g SET revoked_at=clock_timestamp() AT TIME ZONE 'UTC',revoked_by=$2,revoke_reason=$3
        WHERE g.id=$1 AND g.revoked_at IS NULL RETURNING ${columns}`, [id, actor.userId, actor.reason]);
      await this.tx.query(`DELETE FROM oauth_provider_artifacts WHERE grant_id=$1 OR (model='Grant' AND id_hash=$2)`, [id, createHash('sha256').update(id).digest('hex')]);
      if (result.rows[0]) {
        await this.audit(result.rows[0], 'OAUTH_GRANT_REVOKED', actor);
        await this.revokeHookCredentials(id, actor);
        this.tx.markGrantRevocation();
      }
    });
  }

  async bindInteraction(id: string, userId: string, csrfHash: string): Promise<void> {
    await this.tx.run(async () => {
      const result = await this.tx.query(`UPDATE oauth_provider_artifacts SET interaction_user_id=$2,csrf_hash=$3
        WHERE model='Interaction' AND id_hash=$1 AND decided_at IS NULL AND expires_at > clock_timestamp() AT TIME ZONE 'UTC'`, [createHash('sha256').update(id).digest('hex'), userId, csrfHash]);
      if (result.rowCount !== 1) throw new BadRequestException('interaction_invalid');
    });
  }

  async consumeInteractionDecision(id: string, userId: string, csrfHash: string): Promise<void> {
    await this.tx.run(async () => {
      const result = await this.tx.query(`UPDATE oauth_provider_artifacts SET decided_at=clock_timestamp() AT TIME ZONE 'UTC'
        WHERE model='Interaction' AND id_hash=$1 AND interaction_user_id=$2 AND csrf_hash=$3 AND decided_at IS NULL
        AND expires_at > clock_timestamp() AT TIME ZONE 'UTC'`, [createHash('sha256').update(id).digest('hex'), userId, csrfHash]);
      if (result.rowCount !== 1) throw new BadRequestException('interaction_invalid');
    });
  }

  /**
   * ALY-193 D-17 / AC-23: revoking the grant revokes every active hook credential it approved, in this same
   * transaction and only when the grant row itself was just revoked (grant expiry has no write path and revokes
   * nothing). The credentials take the grant's own revoked_at (one database instant for the whole revocation; the
   * D-11 app clock governs expiry comparisons, which this write does not make). One HOOK_CREDENTIAL_REVOKED audit per
   * credential with the contract of hook-credentials.repository.ts; no token or hash is read or written.
   */
  private async revokeHookCredentials(grantId: string, actor: GrantActor): Promise<void> {
    const revoked = await this.tx.query<RevokedHookCredentialRow>(`UPDATE hook_credentials
      SET revoked_at = (SELECT revoked_at FROM oauth_grants WHERE id = $1), revoke_reason = 'grant_revoked', revoked_by = $2
      WHERE mcp_grant_id = $1 AND revoked_at IS NULL RETURNING id, user_id, tenant_id`, [grantId, actor.userId]);
    for (const credential of revoked.rows) {
      const metadata: HookCredentialRevokedAuditMetadata = {
        credentialId: credential.id,
        reason: 'grant_revoked',
        actorUserId: actor.userId ?? null,
        tenantId: credential.tenant_id,
        userId: credential.user_id,
      };
      await this.tx.query(`INSERT INTO audit_logs(id,action,entity,entity_id,metadata,resource,tenant_id,user_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [randomUUID(), AuditAction.HOOK_CREDENTIAL_REVOKED, HOOK_CREDENTIAL_AUDIT_ENTITY,
        credential.id, JSON.stringify(metadata), HOOK_CREDENTIAL_AUDIT_RESOURCE, credential.tenant_id, credential.user_id]);
    }
  }

  private async audit(record: OAuthGrantRecord, action: 'OAUTH_GRANT_GRANTED' | 'OAUTH_GRANT_REVOKED', actor: GrantActor): Promise<void> {
    await this.tx.query(`INSERT INTO audit_logs(id,action,entity,entity_id,metadata,resource,tenant_id,user_id)
      VALUES($1,$2,'oauth_grant',$3,$4,$5,$6,$7)`, [randomUUID(), action, record.id,
      JSON.stringify({ clientId: record.clientId, scopes: record.scopes, expiresAt: record.expiresAt.toISOString(), reason: actor.reason, correlationId: actor.correlationId }), record.resource, record.tenantId, actor.userId]);
  }
}
