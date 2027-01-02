/**
 * ALY-193.2 pairing service (AC-01, AC-02, AC-04, AC-05, AC-20, AC-22 unit part, BR-01..BR-03, BR-11, BR-12,
 * D-07, D-11, D-19, D-23, D-26). Real HookPairingsService and real HookCredentialsRepository over an in-memory
 * Prisma double that honours the `where` it receives, rolls transactions back on a throw and fails on any
 * statement it does not know; a fake clock pins every boundary. Every secret is a generated throwaway value.
 */
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { HookCredentialsRepository } from '../../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import type { StartHookPairingDto } from '../../../../access/hook-credentials/dto/start-hook-pairing.dto.js';
import { HookPairingsService } from '../../../../access/hook-credentials/hook-pairings.service.js';
import type { HookClock } from '../../../../access/hook-credentials/hook-clock.js';
import { sha256Hex } from '../../../../access/hook-credentials/hook-token.js';
import { ReadOnlyCheck } from '../../../../access/permissions/read-only-check.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import type { PrismaService } from '../../../../database/prisma.service.js';
import type { OAuthProviderService } from '../../../../modules/oauth/oauth-provider.service.js';

/**
 * In-memory Prisma double for the hook pairing paths (ALY-193 Validation strategy): it honours the `where`
 * it receives (equality, null, `gt`, `in`), rolls a `$transaction` back when its callback throws, and fails
 * on any model or raw statement it does not know, so an unexpected query is a test failure.
 */
type Row = Record<string, unknown>;

interface HookStore {
  pairings: Row[];
  credentials: Row[];
  grants: Row[];
  /** oauth_provider_artifacts rows (model, id_hash, expires_at): the oidc Grant artifact requireActive joins. */
  artifacts: Row[];
  users: Row[];
  tenants: Row[];
  tenantUsers: Row[];
  audits: Row[];
}

function valueMatches(actual: unknown, expected: unknown): boolean {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
  if (typeof expected === 'object' && expected !== null) {
    const condition = expected as { gt?: unknown; in?: unknown[]; not?: unknown };
    let ok = true;
    if ('gt' in condition) {
      ok &&= actual instanceof Date && condition.gt instanceof Date && actual.getTime() > condition.gt.getTime();
    }
    if ('in' in condition) ok &&= (condition.in ?? []).includes(actual);
    if ('not' in condition) ok &&= !valueMatches(actual, condition.not);
    const known = ['gt', 'in', 'not'];
    if (Object.keys(condition).some((key) => !known.includes(key))) {
      throw new Error(`fake prisma: unsupported condition ${JSON.stringify(Object.keys(condition))}`);
    }
    return ok;
  }
  return actual === expected;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, expected]) => valueMatches(row[key], expected));
}

function pick(row: Row, select: Record<string, boolean> | undefined): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]]));
}

function clone(store: HookStore): HookStore {
  const copy = (rows: Row[]) => rows.map((row) => ({ ...row, ...(Array.isArray(row.scopes) && { scopes: [...(row.scopes as unknown[])] }) }));
  return {
    pairings: copy(store.pairings),
    credentials: copy(store.credentials),
    grants: copy(store.grants),
    artifacts: copy(store.artifacts),
    users: copy(store.users),
    tenants: copy(store.tenants),
    tenantUsers: copy(store.tenantUsers),
    audits: copy(store.audits),
  };
}

interface RawCall {
  sql: string;
  values: unknown[];
}

function createHookPrismaFake(initial: Partial<HookStore> = {}) {
  const store: HookStore = {
    pairings: [],
    credentials: [],
    grants: [],
    artifacts: [],
    users: [],
    tenants: [],
    tenantUsers: [],
    audits: [],
    ...initial,
  };
  const rawCalls: RawCall[] = [];
  /**
   * Runs just before a raw statement is answered: models a concurrent transaction that commits while the locking
   * read waits, so the read re-evaluates against the committed row (READ COMMITTED).
   */
  const beforeRaw: { hook?: (sql: string) => void } = {};
  let transactions = 0;

  const model = (rows: () => Row[]) => ({
    create: async ({ data }: { data: Row }) => {
      rows().push({ ...data });
      return { ...data };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      let count = 0;
      for (const row of rows()) {
        if (matches(row, where)) {
          Object.assign(row, data);
          count += 1;
        }
      }
      return { count };
    },
    findUnique: async ({ where, select }: { where: Row; select?: Record<string, boolean> }) => {
      const found = rows().filter((row) => matches(row, where));
      if (found.length > 1) throw new Error('fake prisma: findUnique matched several rows');
      return found[0] ? pick(found[0], select) : null;
    },
    findFirst: async ({ where, select }: { where: Row; select?: Record<string, boolean> }) => {
      const found = rows().find((row) => matches(row, where));
      return found ? pick(found, select) : null;
    },
    findMany: async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
      rows().filter((row) => matches(row, where)).map((row) => pick(row, select)),
  });

  const client = {
    hookPairing: model(() => store.pairings),
    hookCredential: model(() => store.credentials),
    user: model(() => store.users),
    tenant: model(() => store.tenants),
    auditLog: model(() => store.audits),
    $queryRaw: async (query: Prisma.Sql) => {
      if (typeof query?.text !== 'string' || !Array.isArray(query.values)) throw new Error('fake prisma: $queryRaw needs a Prisma.sql template');
      rawCalls.push({ sql: query.text, values: query.values });
      const sql = query.text.replace(/\s+/g, ' ');
      beforeRaw.hook?.(sql);
      const grantLock =
        /^SELECT g\.id FROM oauth_grants g JOIN oauth_provider_artifacts a ON a\.model = 'Grant' AND a\.id_hash = \$1 WHERE g\.id = \$2 AND g\.user_id = \$3 AND g\.tenant_id = \$4 AND g\.revoked_at IS NULL AND g\.expires_at > \(\$5::timestamptz AT TIME ZONE 'UTC'\) AND a\.expires_at > \(\$6::timestamptz AT TIME ZONE 'UTC'\) FOR SHARE OF g$/;
      if (grantLock.test(sql.trim())) {
        const [idHash, grantId, userId, tenantId, grantAt, artifactAt] = query.values as string[];
        const after = (value: unknown, at: string) => value instanceof Date && value.getTime() > new Date(at).getTime();
        const artifact = store.artifacts.find((row) => row.model === 'Grant' && row.id_hash === idHash && after(row.expires_at, artifactAt));
        if (!artifact) return [];
        return store.grants
          .filter((row) => row.id === grantId && row.user_id === userId && row.tenant_id === tenantId && (row.revoked_at ?? null) === null && after(row.expires_at, grantAt))
          .map((row) => ({ id: row.id }));
      }
      if (/^SELECT status::text AS status, email FROM users WHERE id = \$1 FOR SHARE$/.test(sql.trim())) {
        const [userId] = query.values;
        return store.users.filter((row) => row.id === userId).map((row) => ({ status: row.status ?? null, email: row.email ?? null }));
      }
      if (/FROM tenant_users WHERE tenant_id = \$1 AND user_id = \$2 FOR UPDATE/.test(sql)) {
        const [tenantId, userId] = query.values;
        return store.tenantUsers
          .filter((row) => row.tenant_id === tenantId && row.user_id === userId)
          .map((row) => ({ status: row.status ?? null }));
      }
      const consume =
        /^UPDATE hook_pairings SET consumed_at = \(\$1::timestamptz AT TIME ZONE 'UTC'\) WHERE code_hash = \$2 AND challenge = \$3 AND consumed_at IS NULL AND expires_at > \(\$4::timestamptz AT TIME ZONE 'UTC'\) RETURNING id, user_id, tenant_id, mcp_grant_id, oauth_client_id, oauth_client_name, device_name, client_kind$/;
      if (consume.test(sql.trim())) {
        const [setAt, codeHash, challenge, whereAt] = query.values as [string, string, string, string];
        const now = new Date(whereAt);
        const row = store.pairings.find(
          (pairing) =>
            pairing.code_hash === codeHash &&
            pairing.challenge === challenge &&
            (pairing.consumed_at ?? null) === null &&
            (pairing.expires_at as Date).getTime() > now.getTime(),
        );
        if (!row) return [];
        row.consumed_at = new Date(setAt);
        return [pick(row, { id: true, user_id: true, tenant_id: true, mcp_grant_id: true, oauth_client_id: true, oauth_client_name: true, device_name: true, client_kind: true })];
      }
      throw new Error(`fake prisma: unexpected raw statement ${sql}`);
    },
    $transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      transactions += 1;
      const snapshot = clone(store);
      try {
        return await work(client);
      } catch (error) {
        Object.assign(store, snapshot);
        throw error;
      }
    },
  };

  return { client, store, rawCalls, beforeRaw, transactions: () => transactions };
}

// ---------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '55555555-5555-4555-8555-555555555555';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const GRANT = 'grant-throwaway-1';
const CLIENT = 'client-throwaway-1';
const T0 = new Date('2026-10-22T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 86_400_000;

/** Throwaway verifier/challenge pair: 64 lowercase hex, challenge = SHA-256 of the verifier's text. */
function verifierPair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('hex');
  return { verifier, challenge: sha256Hex(verifier) };
}

const delegated = (overrides: Record<string, unknown> = {}) => {
  const principal = {
    userId: USER,
    tenantId: TENANT,
    teamId: undefined,
    teamIds: ['team-1', 'team-2'],
    grantId: GRANT,
    clientId: CLIENT,
    resource: 'https://mcp.allye.test/mcp',
    scopes: ['memories:read'],
    isMcpDelegation: true as const,
    ...overrides,
  };
  return { user: { ...principal, principal: 'delegation' }, mcpDelegation: principal };
};

function baseStore(): Partial<HookStore> {
  return {
    users: [
      { id: USER, email: 'user@example.test', status: 'active' },
      { id: OTHER_USER, email: 'other@example.test', status: 'active' },
    ],
    tenants: [
      { id: TENANT, name: 'Acme', status: 'active' },
      { id: TENANT_B, name: 'Beta', status: 'active' },
    ],
    tenantUsers: [
      { id: 'tu-1', tenant_id: TENANT, user_id: USER, status: 'active' },
      { id: 'tu-2', tenant_id: TENANT_B, user_id: USER, status: 'active' },
      { id: 'tu-3', tenant_id: TENANT, user_id: OTHER_USER, status: 'active' },
    ],
    grants: [
      { id: GRANT, user_id: USER, tenant_id: TENANT, client_id: CLIENT, revoked_at: null, expires_at: new Date(T0.getTime() + 30 * DAY) },
    ],
    // The oidc Grant artifact, keyed as OAuthGrantRepository.requireActive keys it: SHA-256 hex of the grant id.
    artifacts: [{ model: 'Grant', id_hash: sha256Hex(GRANT), expires_at: new Date(T0.getTime() + 30 * DAY) }],
  };
}

describe('HookPairingsService (ALY-193.2)', () => {
  let fake: ReturnType<typeof createHookPrismaFake>;
  let now: Date;
  let service: HookPairingsService;
  let clientLookup: jest.Mock;
  let logWarn: jest.SpyInstance;
  let logInfo: jest.SpyInstance;
  let logError: jest.SpyInstance;

  function build(store: Partial<HookStore> = baseStore()) {
    fake = createHookPrismaFake(store);
    now = new Date(T0);
    clientLookup = jest.fn(async () => ({ metadata: () => ({ client_name: 'Claude Code' }) }));
    const provider = { getProvider: async () => ({ Client: { find: clientLookup } }) } as unknown as OAuthProviderService;
    const clock: HookClock = { now: () => new Date(now) };
    service = new HookPairingsService(
      new HookCredentialsRepository(fake.client as unknown as PrismaService),
      clock,
      provider,
    );
  }

  beforeEach(() => {
    logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    logInfo = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    build();
  });

  afterEach(() => jest.restoreAllMocks());

  async function startPairing(challenge: string, deviceName = 'laptop-1', clientKind: StartHookPairingDto['clientKind'] = 'claude-code') {
    return service.start(delegated(), { challenge, deviceName, clientKind });
  }

  async function errorOf(promise: Promise<unknown>): Promise<HttpException> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) return error;
      throw error;
    }
    throw new Error('expected the call to fail');
  }

  describe('start (AC-01, AC-02, BR-01, BR-02, D-07)', () => {
    it('creates a pending pairing bound to the grant, stores only the code hash and answers exactly the start fields', async () => {
      const { challenge } = verifierPair();
      const response = await startPairing(challenge);

      expect(Object.keys(response).sort()).toEqual(['deviceName', 'email', 'expiresAt', 'pairingCode', 'tenantName']);
      expect(response.pairingCode).toMatch(/^alyp_[0-9a-f]{32}$/);
      expect(response).toMatchObject({
        email: 'user@example.test',
        tenantName: 'Acme',
        deviceName: 'laptop-1',
        expiresAt: new Date(T0.getTime() + 5 * MINUTE).toISOString(),
      });

      expect(fake.store.pairings).toHaveLength(1);
      const row = fake.store.pairings[0];
      expect(row).toMatchObject({
        code_hash: sha256Hex(response.pairingCode),
        challenge,
        user_id: USER,
        tenant_id: TENANT,
        mcp_grant_id: GRANT,
        oauth_client_id: CLIENT,
        oauth_client_name: 'Claude Code',
        device_name: 'laptop-1',
        client_kind: 'claude-code',
        consumed_at: null,
      });
      expect(row.id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
      expect(row.created_at).toEqual(T0);
      expect(row.expires_at).toEqual(new Date(T0.getTime() + 5 * MINUTE));
      expect(JSON.stringify(row)).not.toContain(response.pairingCode);
      expect(clientLookup).toHaveBeenCalledWith(CLIENT);
    });

    it('falls back to the client id when the client lookup fails and cuts a long client name to 200 characters', async () => {
      clientLookup.mockRejectedValueOnce(new Error('provider down'));
      await startPairing(verifierPair().challenge);
      expect(fake.store.pairings[0].oauth_client_name).toBe(CLIENT);

      clientLookup.mockResolvedValueOnce({ metadata: () => ({ client_name: 'x'.repeat(300) }) });
      await startPairing(verifierPair().challenge);
      expect(fake.store.pairings[1].oauth_client_name).toBe('x'.repeat(200));

      clientLookup.mockResolvedValueOnce(undefined);
      await startPairing(verifierPair().challenge);
      expect(fake.store.pairings[2].oauth_client_name).toBe(CLIENT);
    });

    it.each([
      ['a JWT web session', { user: { userId: USER, tenantId: TENANT, teamIds: [], principal: 'jwt' } }],
      ['a PAT', { user: { userId: USER, tenantId: TENANT, teamIds: [], principal: 'pat', isPat: true } }],
      ['a forged isMcpDelegation flag without the verified delegation', { user: { ...delegated().user } }],
      ['no principal', {}],
    ])('refuses %s with 403 HOOK_PAIRING_MCP_ONLY and creates nothing', async (_label, caller) => {
      const error = await errorOf(service.start(caller as never, { challenge: verifierPair().challenge, deviceName: 'd', clientKind: 'claude-code' }));
      expect(error.getStatus()).toBe(403);
      expect(error.getResponse()).toEqual({ code: 'HOOK_PAIRING_MCP_ONLY', message: 'Start pairing from the Allye MCP connected through OAuth.' });
      expect(fake.store.pairings).toHaveLength(0);
      expect(clientLookup).not.toHaveBeenCalled();
    });
  });

  it('ALY-380 AC-10: refuses to pair a device with a read-only organization and gives the code back', async () => {
    const { verifier, challenge } = verifierPair();
    const { pairingCode } = await startPairing(challenge);
    const day = 24 * 3_600_000;
    const findUnique = jest.fn(async () => ({ plan: 'team', read_only_at: new Date(Date.now() - day), checked_at: new Date(Date.now() - day), reason: 'cancelled' }));
    Object.assign(fake.client, { organizationEntitlement: { findUnique } });
    const prisma = fake.client as unknown as PrismaService;
    const withCheck = (enforceReadOnly: boolean) =>
      new HookPairingsService(new HookCredentialsRepository(prisma, new ReadOnlyCheck(prisma, { enforceReadOnly })), { now: () => new Date(now) }, {} as OAuthProviderService);
    const error = await errorOf(withCheck(true).exchange({ pairingCode, verifier }));
    expect([error.getStatus(), (error.getResponse() as { code: string }).code]).toEqual([403, 'ORGANIZATION_READ_ONLY']);
    expect([fake.store.credentials.length, fake.store.pairings[0].consumed_at]).toEqual([0, null]);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { tenant_id: TENANT } }));
    expect(await withCheck(false).exchange({ pairingCode, verifier })).toMatchObject({ tenantName: 'Acme' });
  });

  describe('exchange success (AC-04, BR-03, BR-11, D-19, D-26)', () => {
    it('consumes the pairing, creates one credential with both scopes and the 30/90-day expiries, audits once and answers exactly the exchange fields', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      now = new Date(T0.getTime() + MINUTE);

      const response = await service.exchange({ pairingCode, verifier });

      expect(Object.keys(response).sort()).toEqual(['absoluteExpiresAt', 'deviceName', 'email', 'tenantName', 'token']);
      expect(response.token).toMatch(/^alyh_[A-Za-z0-9_-]{43}$/);
      expect(response).toMatchObject({
        email: 'user@example.test',
        tenantName: 'Acme',
        deviceName: 'laptop-1',
        absoluteExpiresAt: new Date(now.getTime() + 90 * DAY).toISOString(),
      });

      expect(fake.store.pairings[0].consumed_at).toEqual(now);
      expect(fake.store.credentials).toHaveLength(1);
      const credential = fake.store.credentials[0];
      expect(credential).toMatchObject({
        user_id: USER,
        tenant_id: TENANT,
        mcp_grant_id: GRANT,
        pairing_id: fake.store.pairings[0].id,
        oauth_client_id: CLIENT,
        oauth_client_name: 'Claude Code',
        device_name: 'laptop-1',
        client_kind: 'claude-code',
        scopes: ['memories:preferences:read', 'agent_runs:write'],
        token_hash: sha256Hex(response.token),
        created_at: now,
        expires_at: new Date(now.getTime() + 30 * DAY),
        absolute_expires_at: new Date(now.getTime() + 90 * DAY),
        last_used_at: null,
        revoked_at: null,
      });
      expect(JSON.stringify(credential)).not.toContain(response.token);

      expect(fake.store.audits).toHaveLength(1);
      const audit = fake.store.audits[0];
      expect(audit).toMatchObject({
        action: 'HOOK_PAIRING_EXCHANGED',
        entity: 'hook_credential',
        entity_id: credential.id,
        resource: 'hook_credentials',
        tenant_id: TENANT,
        user_id: USER,
      });
      expect(JSON.parse(audit.metadata as string)).toEqual({
        tenantId: TENANT,
        userId: USER,
        credentialId: credential.id,
        deviceName: 'laptop-1',
        clientKind: 'claude-code',
        oauthClientId: CLIENT,
        grantId: GRANT,
      });
      expect(fake.transactions()).toBe(1);
    });

    it.each(['codex', 'opencode'] as const)('copies the kind %s to the credential, the audit and the log, with the same scopes and expiries (ALY-351 AC-01, BR-02)', async (clientKind) => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge, 'laptop-1', clientKind);
      expect(logInfo).toHaveBeenCalledWith('hook_pairing.started', expect.objectContaining({ data: expect.objectContaining({ clientKind }) }));

      await service.exchange({ pairingCode, verifier });

      expect(fake.store.credentials).toHaveLength(1);
      expect(fake.store.credentials[0]).toMatchObject({
        client_kind: clientKind,
        scopes: ['memories:preferences:read', 'agent_runs:write'],
        expires_at: new Date(T0.getTime() + 30 * DAY),
        absolute_expires_at: new Date(T0.getTime() + 90 * DAY),
      });
      expect(JSON.parse(fake.store.audits[0].metadata as string)).toMatchObject({ clientKind });
    });

    it('locks the membership row of the pairing tenant FOR UPDATE inside the exchange (serialises the cap)', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await service.exchange({ pairingCode, verifier });
      const locks = fake.rawCalls.filter((call) => /FOR UPDATE/.test(call.sql));
      expect(locks).toHaveLength(1);
      expect(locks[0].values).toEqual([TENANT, USER]);
      // The consume is the first statement of the transaction and binds the clock as a parameter (D-11, D-19).
      expect(fake.rawCalls[0].sql).toMatch(/^UPDATE hook_pairings SET consumed_at/);
      expect(fake.rawCalls[0].sql).not.toMatch(/now\(\)/i);
    });

    it('takes the grant and user locks inside the transaction in the documented order: consume, grant FOR SHARE OF g, users FOR SHARE, tenant_users FOR UPDATE', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      now = new Date(T0.getTime() + MINUTE);
      await service.exchange({ pairingCode, verifier });
      const statements = fake.rawCalls.map((call) => call.sql.replace(/\s+/g, ' ').trim());
      expect(statements).toHaveLength(4);
      expect(statements[0]).toMatch(/^UPDATE hook_pairings SET consumed_at/);
      expect(statements[1]).toMatch(/^SELECT g\.id FROM oauth_grants g JOIN oauth_provider_artifacts a .* FOR SHARE OF g$/);
      expect(statements[2]).toMatch(/FROM users WHERE id = \$1 FOR SHARE$/);
      expect(statements[3]).toMatch(/FROM tenant_users WHERE tenant_id = \$1 AND user_id = \$2 FOR UPDATE$/);
      // The grant lock binds the requireActive artifact hash, the pairing's grant/user/tenant and the app clock (D-11).
      expect(fake.rawCalls[1].values).toEqual([sha256Hex(GRANT), GRANT, USER, TENANT, now.toISOString(), now.toISOString()]);
      expect(fake.rawCalls[2].values).toEqual([USER]);
      expect(fake.transactions()).toBe(1);
    });

        it('redeems one millisecond before expiresAt and not at expiresAt (fake clock, D-11)', async () => {
      const first = verifierPair();
      const { pairingCode, expiresAt } = await startPairing(first.challenge);
      now = new Date(Date.parse(expiresAt) - 1);
      await expect(service.exchange({ pairingCode, verifier: first.verifier })).resolves.toHaveProperty('token');

      now = new Date(T0);
      const second = verifierPair();
      const late = await startPairing(second.challenge);
      now = new Date(Date.parse(late.expiresAt));
      const error = await errorOf(service.exchange({ pairingCode: late.pairingCode, verifier: second.verifier }));
      expect(error.getResponse()).toEqual({ code: 'HOOK_PAIRING_INVALID', message: 'This pairing code is invalid or expired; start a new pairing.' });
      expect(fake.store.pairings[1].consumed_at).toBeNull();
    });
  });

  describe('exchange refusals (AC-05, BR-03, D-19)', () => {
    const INVALID = { code: 'HOOK_PAIRING_INVALID', message: 'This pairing code is invalid or expired; start a new pairing.' };

    async function expectInvalid(promise: Promise<unknown>, reason: string, pairingId?: unknown) {
      const error = await errorOf(promise);
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toEqual(INVALID);
      const failed = logWarn.mock.calls.filter(([message]) => message === 'hook_pairing.failed');
      expect(failed.at(-1)?.[1]).toMatchObject({
        data: { event: 'hook_pairing.failed', reason, ...(pairingId !== undefined && { pairingId }) },
      });
      if (pairingId === undefined) expect(failed.at(-1)?.[1].data).not.toHaveProperty('pairingId');
    }

    it('answers the same HOOK_PAIRING_INVALID for an unknown code and leaves everything as it was', async () => {
      const { verifier } = verifierPair();
      await expectInvalid(service.exchange({ pairingCode: `alyp_${randomBytes(16).toString('hex')}`, verifier }), 'no_match');
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
    });

    it('answers HOOK_PAIRING_INVALID for a wrong verifier and keeps the pairing pending', async () => {
      const { challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await expectInvalid(service.exchange({ pairingCode, verifier: verifierPair().verifier }), 'no_match');
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
    });

    it('answers HOOK_PAIRING_INVALID for a consumed code and creates no second credential', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await service.exchange({ pairingCode, verifier });
      const consumedAt = fake.store.pairings[0].consumed_at;
      now = new Date(T0.getTime() + MINUTE);
      await expectInvalid(service.exchange({ pairingCode, verifier }), 'no_match');
      expect(fake.store.credentials).toHaveLength(1);
      expect(fake.store.audits).toHaveLength(1);
      expect(fake.store.pairings[0].consumed_at).toEqual(consumedAt);
    });

    it.each([
      ['revoked', { revoked_at: new Date(T0.getTime() - MINUTE) }],
      ['expired', { expires_at: new Date(T0.getTime() + MINUTE) }],
      ['expiring exactly now', { expires_at: new Date(T0.getTime() + 2 * MINUTE) }],
    ])('answers the same HOOK_PAIRING_INVALID when the grant is %s and rolls the consumption back', async (_label, patch) => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      Object.assign(fake.store.grants[0], patch);
      now = new Date(T0.getTime() + 2 * MINUTE);
      await expectInvalid(service.exchange({ pairingCode, verifier }), 'grant_inactive', fake.store.pairings[0].id);
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
    });

    it.each([
      ['missing', () => { fake.store.artifacts = []; }],
      ['expired', () => { fake.store.artifacts[0].expires_at = new Date(T0.getTime() + 2 * MINUTE); }],
      ['for another grant', () => { fake.store.artifacts[0].id_hash = sha256Hex('another-grant'); }],
    ])('answers HOOK_PAIRING_INVALID when the oidc Grant artifact is %s (as requireActive) and rolls the consumption back', async (_label, patch) => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      patch();
      now = new Date(T0.getTime() + 2 * MINUTE);
      await expectInvalid(service.exchange({ pairingCode, verifier }), 'grant_inactive', fake.store.pairings[0].id);
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
    });

    it('answers HOOK_PAIRING_INVALID when the grant is revoked by a transaction that commits while the locking read waits', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      fake.beforeRaw.hook = (sql) => {
        if (/FROM oauth_grants g/.test(sql)) {
          fake.store.grants[0].revoked_at = T0;
          fake.store.artifacts = [];
        }
      };
      await expectInvalid(service.exchange({ pairingCode, verifier }), 'grant_inactive', fake.store.pairings[0].id);
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
    });

    it('answers 401 USER_INACTIVE when the user is deleted by a transaction that commits while the users lock waits', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      fake.beforeRaw.hook = (sql) => {
        if (/FROM users WHERE id = \$1 FOR SHARE/.test(sql)) {
          fake.store.users[0].status = 'deleted';
          fake.store.tenantUsers[0].status = 'inactive';
        }
      };
      const error = await errorOf(service.exchange({ pairingCode, verifier }));
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toEqual({ code: 'USER_INACTIVE', message: 'Your account is not active. Contact your organization administrator.' });
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
    });

        it('gives byte-identical error bodies for every well-formed non-match', async () => {
      const bodies: unknown[] = [];
      const pair = verifierPair();
      const { pairingCode } = await startPairing(pair.challenge);
      bodies.push((await errorOf(service.exchange({ pairingCode, verifier: verifierPair().verifier }))).getResponse());
      bodies.push((await errorOf(service.exchange({ pairingCode: `alyp_${randomBytes(16).toString('hex')}`, verifier: pair.verifier }))).getResponse());
      fake.store.grants[0].revoked_at = T0;
      bodies.push((await errorOf(service.exchange({ pairingCode, verifier: pair.verifier }))).getResponse());
      expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    });

    it.each([
      ['user', () => { fake.store.users[0].status = 'suspended'; }, { code: 'USER_INACTIVE', message: 'Your account is not active. Contact your organization administrator.' }],
      ['user with no status', () => { fake.store.users[0].status = null; }, { code: 'USER_INACTIVE', message: 'Your account is not active. Contact your organization administrator.' }],
      ['membership', () => { fake.store.tenantUsers[0].status = 'inactive'; }, { code: 'MEMBERSHIP_INACTIVE', message: 'Your membership in this organization is not active. Contact your organization administrator.' }],
      ['missing membership', () => { fake.store.tenantUsers.splice(0, 1); }, { code: 'MEMBERSHIP_INACTIVE', message: 'Your membership in this organization is not active. Contact your organization administrator.' }],
      ['tenant (suspended)', () => { fake.store.tenants[0].status = 'suspended'; }, { code: 'TENANT_INACTIVE', message: 'Your organization is not active. Contact support.' }],
      ['tenant (cancelled)', () => { fake.store.tenants[0].status = 'cancelled'; }, { code: 'TENANT_INACTIVE', message: 'Your organization is not active. Contact support.' }],
      ['tenant (inactive)', () => { fake.store.tenants[0].status = 'inactive'; }, { code: 'TENANT_INACTIVE', message: 'Your organization is not active. Contact support.' }],
      ['tenant (no status)', () => { fake.store.tenants[0].status = null; }, { code: 'TENANT_INACTIVE', message: 'Your organization is not active. Contact support.' }],
    ])('answers 401 for an inactive %s, keeps the pairing pending, and redeems it after reactivation', async (_label, deactivate, body) => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      const before = JSON.parse(JSON.stringify(baseStore()));
      deactivate();

      const error = await errorOf(service.exchange({ pairingCode, verifier }));
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toEqual(body);
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.credentials).toHaveLength(0);
      expect(fake.store.audits).toHaveLength(0);
      expect(logWarn).toHaveBeenCalledWith('hook_pairing.failed', expect.objectContaining({
        data: { event: 'hook_pairing.failed', reason: 'identity_inactive', pairingId: fake.store.pairings[0].id },
      }));

      fake.store.users = before.users;
      fake.store.tenants = before.tenants;
      fake.store.tenantUsers = before.tenantUsers;
      await expect(service.exchange({ pairingCode, verifier })).resolves.toHaveProperty('token');
    });

    it.each(['trial', 'expired'])('accepts a %s tenant', async (status) => {
      fake.store.tenants[0].status = status;
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await expect(service.exchange({ pairingCode, verifier })).resolves.toHaveProperty('token');
    });

    it('fails closed when the database fails: the error propagates and nothing is created', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      fake.client.hookCredential.create = async () => { throw new Error('connection reset'); };
      await expect(service.exchange({ pairingCode, verifier })).rejects.toThrow('connection reset');
      expect(fake.store.pairings[0].consumed_at).toBeNull();
      expect(fake.store.audits).toHaveLength(0);
    });
  });

  describe('cap of 10 active credentials per user and tenant (BR-12, AC-22 unit part, D-23)', () => {
    function seedCredential(id: string, tenantId: string, fields: Record<string, unknown> = {}) {
      fake.store.credentials.push({
        id,
        user_id: USER,
        tenant_id: tenantId,
        mcp_grant_id: GRANT,
        pairing_id: `pairing-${id}`,
        token_hash: sha256Hex(`seed-${id}`),
        created_at: new Date(T0.getTime() - 20 * DAY),
        expires_at: new Date(T0.getTime() + 10 * DAY),
        absolute_expires_at: new Date(T0.getTime() + 70 * DAY),
        last_used_at: new Date(T0.getTime() - DAY),
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
        ...fields,
      });
    }

    it('revokes the least recently used active credential of that tenant (reason limit, audited) and keeps 10', async () => {
      for (let index = 0; index < 9; index += 1) seedCredential(`a-${index}`, TENANT, { last_used_at: new Date(T0.getTime() - (index + 1) * 60 * MINUTE) });
      // Never used: its recency is its createdAt, older than every lastUsedAt above.
      seedCredential('a-never-used', TENANT, { last_used_at: null, created_at: new Date(T0.getTime() - 2 * DAY) });
      // Not active: never counted, never revoked again.
      seedCredential('a-revoked', TENANT, { last_used_at: null, created_at: new Date(T0.getTime() - 30 * DAY), revoked_at: new Date(T0.getTime() - DAY), revoke_reason: 'user' });
      seedCredential('a-expired', TENANT, { last_used_at: null, created_at: new Date(T0.getTime() - 40 * DAY), expires_at: T0 });
      // Another tenant: never touched.
      for (let index = 0; index < 10; index += 1) seedCredential(`b-${index}`, TENANT_B, { last_used_at: null, created_at: new Date(T0.getTime() - 50 * DAY) });

      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await service.exchange({ pairingCode, verifier });

      const byId = new Map(fake.store.credentials.map((row) => [row.id, row]));
      expect(byId.get('a-never-used')).toMatchObject({ revoked_at: T0, revoke_reason: 'limit', revoked_by: null });
      expect(byId.get('a-revoked')).toMatchObject({ revoke_reason: 'user' });
      expect(byId.get('a-expired')).toMatchObject({ revoked_at: null });
      for (let index = 0; index < 10; index += 1) expect(byId.get(`b-${index}`)).toMatchObject({ revoked_at: null });
      const activeInA = fake.store.credentials.filter(
        (row) => row.tenant_id === TENANT && row.revoked_at === null && (row.expires_at as Date) > T0,
      );
      expect(activeInA).toHaveLength(10);

      const revokedAudits = fake.store.audits.filter((row) => row.action === 'HOOK_CREDENTIAL_REVOKED');
      expect(revokedAudits).toHaveLength(1);
      expect(revokedAudits[0]).toMatchObject({ entity: 'hook_credential', entity_id: 'a-never-used', resource: 'hook_credentials', tenant_id: TENANT, user_id: USER });
      expect(JSON.parse(revokedAudits[0].metadata as string)).toEqual({
        credentialId: 'a-never-used',
        reason: 'limit',
        actorUserId: null,
        tenantId: TENANT,
        userId: USER,
      });
      expect(fake.store.audits.filter((row) => row.action === 'HOOK_PAIRING_EXCHANGED')).toHaveLength(1);
    });

    it('revokes nothing below the cap', async () => {
      for (let index = 0; index < 9; index += 1) seedCredential(`a-${index}`, TENANT);
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      await service.exchange({ pairingCode, verifier });
      expect(fake.store.credentials.filter((row) => row.revoked_at !== null)).toHaveLength(0);
      expect(fake.store.audits.map((row) => row.action)).toEqual(['HOOK_PAIRING_EXCHANGED']);
    });
  });

  describe('no secret in audit entries, log lines or error bodies (AC-20, BR-11, NFR-02)', () => {
    it('never writes the token, its hash, the code, its hash, the verifier or the challenge', async () => {
      const { verifier, challenge } = verifierPair();
      const { pairingCode } = await startPairing(challenge);
      const errors: unknown[] = [];
      errors.push((await errorOf(service.exchange({ pairingCode, verifier: verifierPair().verifier }))).getResponse());
      fake.store.users[0].status = 'suspended';
      errors.push((await errorOf(service.exchange({ pairingCode, verifier }))).getResponse());
      fake.store.users[0].status = 'active';
      const { token } = await service.exchange({ pairingCode, verifier });

      const written = JSON.stringify({
        audits: fake.store.audits,
        logs: [...logWarn.mock.calls, ...logInfo.mock.calls, ...logError.mock.calls],
        errors,
      });
      for (const secret of [token, sha256Hex(token), pairingCode, sha256Hex(pairingCode), verifier, challenge]) {
        expect(written).not.toContain(secret);
      }
      expect(logInfo).toHaveBeenCalledWith('hook_pairing.started', expect.anything());
    });
  });
});
