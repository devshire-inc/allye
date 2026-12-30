import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { createHash } from 'node:crypto';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import type { Adapter } from 'oidc-provider';

const { testDatabaseUrl, seed, ids } = require('../../../../../scripts/oauth-v2/fixtures.cjs');
const { apply } = require('../../../../../scripts/oauth-v2/database.cjs');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

describe('PostgreSQL OAuth state across replicas', () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = new Pool({ connectionString: testDatabaseUrl() });
    await pool.query('SELECT 1');
    await seed(pool);
  });
  afterAll(async () => {
    try {
      await pool.query('DELETE FROM oauth_provider_artifacts');
      await pool.query('DELETE FROM oauth_grants');
      await pool.query(`DELETE FROM audit_logs WHERE entity='oauth_grant'`);
      await pool.query(`DELETE FROM team_members WHERE id LIKE 'oauth-test-%'`);
      await pool.query(`DELETE FROM teams WHERE id LIKE 'oauth-test-%'`);
      await pool.query(`DELETE FROM tenant_users WHERE id LIKE 'oauth-test-%'`);
      await pool.query(`DELETE FROM tenants WHERE id LIKE 'oauth-test-%'`);
      await pool.query(`DELETE FROM bko_plans WHERE id=$1`, [ids.plan]);
      await pool.query(`DELETE FROM users WHERE id IN ($1,$2)`, [ids.user, ids.otherUser]);
    } finally { await pool?.end(); }
  });

  async function instance() {
    // Resolve inside the scenario so baseline red identifies the missing state contract.
    const { OAuthTransactionService } = require('../../../../modules/oauth/infrastructure/oauth-transaction.service.js');
    const { OAuthGrantRepository } = require('../../../../modules/oauth/infrastructure/oauth-grant.repository.js');
    const { createPostgresOidcAdapter } = require('../../../../modules/oauth/infrastructure/postgres-oidc.adapter.js');
    const config = new ConfigService({ OAUTH_DATABASE_URL: testDatabaseUrl(), ENCRYPTION_KEY: process.env.ENCRYPTION_KEY });
    const tx = new OAuthTransactionService(config);
    const grants = new OAuthGrantRepository(tx);
    const encryption = new EncryptionService(config);
    encryption.onModuleInit();
    const Factory = createPostgresOidcAdapter(tx, grants, encryption);
    return { tx, grants, adapter: (name: string): Adapter => new Factory(name), close: () => tx.onModuleDestroy() };
  }

  async function pair() {
    const a = await instance();
    const b = await instance();
    await pool.query('DELETE FROM oauth_provider_artifacts');
    await pool.query('DELETE FROM oauth_grants');
    await pool.query(`DELETE FROM audit_logs WHERE entity='oauth_grant'`);
    return { a, b, close: async () => { await a.close(); await b.close(); } };
  }

  async function grant(store: { tx: { run(operation: () => Promise<void>): Promise<void> }; adapter(name: string): Adapter; grants: { create(record: object): Promise<void> } }, id: string) {
    const now = Math.floor(Date.now() / 1000);
    const record = { id, userId: ids.user, tenantId: ids.tenantA, clientId: 'oauth-test-client', resource: 'http://127.0.0.1:35891/mcp', scopes: ['mcp:tools'], createdAt: new Date(now * 1000), expiresAt: new Date((now + 7776000) * 1000), revokedAt: null, revokedBy: null, revokeReason: null };
    await store.tx.run(async () => {
      await store.adapter('Grant').upsert(id, { jti: id, accountId: ids.user, clientId: record.clientId, iat: now, exp: now + 7776000 }, 7776000);
      await store.grants.create(record);
    });
    return record;
  }

  test('persists encrypted payloads across independent pools and restart', async () => {
    const p = await pair();
    try {
      const payload = { jti: 'oauth-test-secret-canary', client_id: 'oauth-test-client', unknown: { refresh_token: 'oauth-test-secret-canary' } };
      await p.a.adapter('Client').upsert('oauth-test-client', payload);
      await p.a.close();
      expect(await p.b.adapter('Client').find('oauth-test-client')).toEqual(payload);
      const stored = await pool.query('SELECT * FROM oauth_provider_artifacts');
      expect(JSON.stringify(stored.rows)).not.toContain('oauth-test-secret-canary');
      expect(stored.rows[0].id_hash).toBe(hash('oauth-test-client'));
    } finally { await p.close(); }
  });

  test('stores the instants in UTC whatever the time zone of the process', async () => {
    const p = await pair();
    try {
      const record = await grant(p.a, 'oauth-test-zone');
      const usedAt = Math.floor(Date.now() / 1000);
      await p.a.adapter('RefreshToken').upsert('oauth-test-zone-token', { jti: 'oauth-test-zone-token', consumed: usedAt }, 600);
      const left = await pool.query(`SELECT EXTRACT(EPOCH FROM expires_at - clock_timestamp() AT TIME ZONE 'UTC')::double precision AS seconds FROM oauth_provider_artifacts WHERE model='RefreshToken'`);
      expect(left.rows[0].seconds).toBeGreaterThan(540);
      expect(left.rows[0].seconds).toBeLessThanOrEqual(600);
      expect((await p.b.adapter('RefreshToken').find('oauth-test-zone-token'))?.consumed).toBe(usedAt);
      expect((await p.b.grants.find(record.id))?.expiresAt).toEqual(record.expiresAt);
    } finally { await p.close(); }
  });

  test('rolls back consume after errors and serializes competing read-consume operations', async () => {
    const p = await pair();
    try {
      await p.a.adapter('RefreshToken').upsert('oauth-test-refresh', { jti: 'oauth-test-refresh' }, 600);
      await expect(p.a.tx.run(async () => { await p.a.adapter('RefreshToken').consume('oauth-test-refresh'); throw new Error('rollback probe'); })).rejects.toThrow('rollback probe');
      expect((await p.b.adapter('RefreshToken').find('oauth-test-refresh'))?.consumed).toBeUndefined();
      const consume = (i: typeof p.a) => i.tx.run(async () => {
        const token = await i.adapter('RefreshToken').find('oauth-test-refresh');
        if (!token || token.consumed) return false;
        await i.adapter('RefreshToken').consume('oauth-test-refresh');
        return true;
      });
      expect((await Promise.all([consume(p.a), consume(p.b)])).filter(Boolean)).toHaveLength(1);
      expect((await p.b.adapter('RefreshToken').find('oauth-test-refresh'))?.consumed).toBeGreaterThan(0);
    } finally { await p.close(); }
  });

  test('rolls back protocol errors unless the caller commits confirmed family revocation', async () => {
    const p = await pair();
    try {
      await p.a.adapter('RefreshToken').upsert('oauth-test-refresh', { jti: 'oauth-test-refresh' }, 600);
      expect(await p.a.tx.run(async () => { await p.a.adapter('RefreshToken').consume('oauth-test-refresh'); return 400; }, () => false)).toBe(400);
      expect((await p.b.adapter('RefreshToken').find('oauth-test-refresh'))?.consumed).toBeUndefined();
      await expect(p.a.tx.run(async () => {
        await p.a.adapter('RefreshToken').consume('oauth-test-refresh');
        try { await p.a.tx.query('SELECT 1 / 0'); } catch { /* provider may absorb an operational error */ }
        return 200;
      })).rejects.toThrow();
      expect((await p.b.adapter('RefreshToken').find('oauth-test-refresh'))?.consumed).toBeUndefined();
    } finally { await p.close(); }
  });

  test('revokes one installation atomically and keeps audit history idempotent', async () => {
    const p = await pair();
    try {
      await grant(p.a, 'oauth-test-grant-a');
      await grant(p.a, 'oauth-test-grant-b');
      await p.a.adapter('RefreshToken').upsert('oauth-test-refresh-a', { jti: 'oauth-test-refresh-a', grantId: 'oauth-test-grant-a' }, 600);
      expect(await p.a.tx.run(async () => {
        p.a.tx.setActor({ userId: null, correlationId: 'oauth-test-replay', reason: 'refresh_replay' });
        await p.a.adapter('Grant').destroy('oauth-test-grant-a');
        return 400;
      }, (status: number) => status < 400 || p.a.tx.hasGrantRevocation())).toBe(400);
      await expect(p.b.grants.requireActive('oauth-test-grant-a')).rejects.toMatchObject({ status: 401 });
      expect((await p.b.grants.requireActive('oauth-test-grant-b')).id).toBe('oauth-test-grant-b');
      expect(await p.b.adapter('RefreshToken').find('oauth-test-refresh-a')).toBeUndefined();
      await p.a.grants.revoke('oauth-test-grant-a', { userId: ids.user, correlationId: 'oauth-test-correlation', reason: 'user_request' });
      expect((await pool.query(`SELECT id FROM audit_logs WHERE entity_id='oauth-test-grant-a' AND action='OAUTH_GRANT_REVOKED'`)).rowCount).toBe(1);
      await expect(apply(pool, 'down')).rejects.toThrow('OAuth history');
    } finally { await p.close(); }
  });

  test('does not revive expired grants or extend their immutable lifetime', async () => {
    const p = await pair();
    try {
      const record = await grant(p.a, 'oauth-test-expiring');
      await expect(p.a.grants.create({ ...record, expiresAt: new Date(record.expiresAt.getTime() + 1000) })).rejects.toThrow();
      await pool.query(`UPDATE oauth_provider_artifacts SET expires_at=CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE model='Grant'`);
      await expect(p.b.grants.requireActive(record.id)).rejects.toMatchObject({ status: 401 });
      await p.a.adapter('Grant').upsert(record.id, { jti: record.id, exp: Math.floor(record.expiresAt.getTime() / 1000) }, 7776000);
      expect(await p.b.adapter('Grant').find(record.id)).toBeUndefined();
    } finally { await p.close(); }
  });

  test('binds a single interaction decision to its current identity and rolls it back with the grant', async () => {
    const p = await pair();
    try {
      await p.a.adapter('Interaction').upsert('oauth-test-interaction', { uid: 'oauth-test-uid' }, 600);
      await p.a.grants.bindInteraction('oauth-test-interaction', ids.user, hash('csrf-a'));
      await p.a.adapter('Interaction').upsert('oauth-test-interaction', { uid: 'oauth-test-uid', unknown: true }, 600);
      await expect(p.a.grants.consumeInteractionDecision('oauth-test-interaction', ids.otherUser, hash('csrf-a'))).rejects.toThrow('interaction_invalid');
      await expect(p.a.tx.run(async () => { await p.a.grants.consumeInteractionDecision('oauth-test-interaction', ids.user, hash('csrf-a')); throw new Error('rollback probe'); })).rejects.toThrow('rollback probe');
      const outcomes = await Promise.allSettled([p.a.grants.consumeInteractionDecision('oauth-test-interaction', ids.user, hash('csrf-a')), p.b.grants.consumeInteractionDecision('oauth-test-interaction', ids.user, hash('csrf-a'))]);
      expect(outcomes.filter(x => x.status === 'fulfilled')).toHaveLength(1);
      await expect(p.a.grants.bindInteraction('oauth-test-interaction', ids.otherUser, hash('csrf-b'))).rejects.toThrow('interaction_invalid');
    } finally { await p.close(); }
  });

  test('rejects incomplete revocation and lifetimes beyond the absolute cap at the database boundary', async () => {
    const p = await pair();
    try {
      await grant(p.a, 'oauth-test-invariants');
      await expect(pool.query(`UPDATE oauth_grants SET revoked_at=CURRENT_TIMESTAMP WHERE id='oauth-test-invariants'`)).rejects.toThrow();
      await expect(pool.query(`UPDATE oauth_grants SET expires_at=created_at + INTERVAL '90 days 1 second' WHERE id='oauth-test-invariants'`)).rejects.toThrow();
    } finally { await p.close(); }
  });

  test('never returns a generated result when PostgreSQL rejects COMMIT', async () => {
    const p = await pair();
    try {
      await pool.query('CREATE TABLE oauth_commit_probe(id integer UNIQUE DEFERRABLE INITIALLY DEFERRED)');
      await p.a.adapter('RefreshToken').upsert('oauth-test-commit-refresh', { jti: 'oauth-test-commit-refresh' }, 600);
      await expect(p.a.tx.run(async () => {
        await p.a.adapter('RefreshToken').consume('oauth-test-commit-refresh');
        await p.a.tx.query('INSERT INTO oauth_commit_probe VALUES(1),(1)');
        return 'must-not-escape';
      })).rejects.toMatchObject({ status: 503 });
      expect((await p.b.adapter('RefreshToken').find('oauth-test-commit-refresh'))?.consumed).toBeUndefined();
    } finally {
      await pool.query('DROP TABLE IF EXISTS oauth_commit_probe');
      await p.close();
    }
  });
});
