import { createHash } from 'node:crypto';
import type { Adapter, AdapterConstructor, AdapterPayload } from 'oidc-provider';
import type { QueryResultRow } from 'pg';
import { EncryptionService } from '../../../common/security/encryption.service.js';
import { OAuthGrantRepository } from './oauth-grant.repository.js';
import { OAuthTransactionService } from './oauth-transaction.service.js';

interface ArtifactRow extends QueryResultRow {
  payload_ciphertext: string;
  consumed: number | null;
}

export function createPostgresOidcAdapter(tx: OAuthTransactionService, grants: OAuthGrantRepository, encryption: EncryptionService): AdapterConstructor {
  return class PostgresOidcAdapter implements Adapter {
    constructor(private readonly name: string) {}

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
      try {
        const expiry = expiresIn === undefined ? null : new Date(Date.now() + expiresIn * 1000);
        const consumed = typeof payload.consumed === 'number' ? new Date(payload.consumed * 1000) : null;
        await tx.query(`INSERT INTO oauth_provider_artifacts(model,id_hash,payload_ciphertext,expires_at,consumed_at,grant_id,uid_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT(model,id_hash) DO UPDATE SET payload_ciphertext=EXCLUDED.payload_ciphertext,
          expires_at=CASE WHEN EXCLUDED.model IN ('Grant','RefreshToken') THEN LEAST(oauth_provider_artifacts.expires_at,EXCLUDED.expires_at) ELSE EXCLUDED.expires_at END,
          consumed_at=COALESCE(oauth_provider_artifacts.consumed_at,EXCLUDED.consumed_at),
          grant_id=EXCLUDED.grant_id,uid_hash=EXCLUDED.uid_hash`,
          [this.name, createHash('sha256').update(id).digest('hex'), encryption.encrypt(JSON.stringify(payload)), expiry, consumed,
          this.name === 'Grant' ? id : payload.grantId ?? null, payload.uid ? createHash('sha256').update(payload.uid).digest('hex') : null]);
      } catch (error) { tx.markOperationalFailure(); throw error; }
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      return this.lookup('id_hash', id);
    }

    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return this.lookup('uid_hash', uid);
    }

    // Required by the upstream type even when device/CIBA flows are disabled.
    // No user-code storage or lookup is implemented.
    async findByUserCode(): Promise<never> {
      throw new Error('User-code OAuth flows are disabled');
    }

    private async lookup(column: 'id_hash' | 'uid_hash', id: string): Promise<AdapterPayload | undefined> {
      try {
        const result = await tx.query<ArtifactRow>(`SELECT payload_ciphertext,EXTRACT(EPOCH FROM consumed_at)::double precision AS consumed
          FROM oauth_provider_artifacts WHERE model=$1 AND ${column}=$2
          AND (expires_at IS NULL OR expires_at > clock_timestamp() AT TIME ZONE 'UTC')`, [this.name, createHash('sha256').update(id).digest('hex')]);
        const row = result.rows[0];
        if (!row) return undefined;
        const payload: AdapterPayload = JSON.parse(encryption.decrypt(row.payload_ciphertext));
        if (row.consumed !== null) payload.consumed = Math.floor(row.consumed);
        return payload;
      } catch (error) { tx.markOperationalFailure(); throw error; }
    }

    async consume(id: string): Promise<void> {
      await tx.query(`UPDATE oauth_provider_artifacts SET consumed_at=COALESCE(consumed_at,clock_timestamp() AT TIME ZONE 'UTC') WHERE model=$1 AND id_hash=$2`, [this.name, createHash('sha256').update(id).digest('hex')]);
    }

    async destroy(id: string): Promise<void> {
      if (this.name === 'Grant') await grants.revoke(id, tx.getActor());
      else await tx.query('DELETE FROM oauth_provider_artifacts WHERE model=$1 AND id_hash=$2', [this.name, createHash('sha256').update(id).digest('hex')]);
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await grants.revoke(grantId, tx.getActor());
    }
  };
}
