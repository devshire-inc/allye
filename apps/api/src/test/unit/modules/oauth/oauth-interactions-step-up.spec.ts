import type { Request, Response } from 'express';
import { OAuthInteractionsService } from '../../../../modules/oauth/oauth-interactions.service.js';

/**
 * ALY-337 BR-04 (AC-07, AC-08): a code of the last 2 hours before an AI tool is approved. The provider, the database and
 * the sign-in provider are fakes; the whole way over HTTP and PostgreSQL is scripts/oauth-v2/consent.test.cjs.
 */
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const RESOURCE = 'https://mcp.allye.test';
const TOTP = { factors: [{ factor_type: 'totp', status: 'verified' }] };
const NO_FACTOR = { factors: [] };

function setup(opts: { codeAgeMs?: number; tenants?: Array<{ id: string; status: string; mfa_required: boolean }>; factors?: () => Promise<unknown> }) {
  let inTransaction = false;
  const grants = { consumeInteractionDecision: jest.fn(), create: jest.fn() };
  const listMfaFactors = jest.fn(async () => {
    expect(inTransaction).toBe(false); // a slow provider must not hold a database connection
    return (opts.factors ?? (async () => NO_FACTOR))();
  });
  class Grant {
    static find = async () => ({ iat: NOW / 1000, exp: NOW / 1000 + 60 });
    addResourceScope() {}
    async save() { return 'grant-1'; }
  }
  const provider = {
    interactionDetails: async () => ({ uid: 'uid-1', exp: NOW / 1000 + 600, params: { resource: RESOURCE, scope: 'mcp:tools', client_id: 'client-1' } }),
    interactionResult: jest.fn(async () => 'https://api.allye.test/next'),
    Client: { find: async () => ({ grantTypeAllowed: () => true }) },
    Grant,
  };
  const tx = {
    run: async (operation: () => Promise<unknown>) => {
      inTransaction = true;
      try { return await operation(); } finally { inTransaction = false; }
    },
    query: async () => ({ rows: opts.tenants ?? [{ id: 'tenant-1', status: 'active', mfa_required: false }] }),
    setActor: jest.fn(),
  };
  const identity = {
    authenticate: async () => ({
      userId: 'user-1', authTime: NOW / 1000, sessionStart: NOW / 1000,
      assurance: opts.codeAgeMs === undefined ? 'aal1' : 'aal2',
      mfaVerifiedAt: opts.codeAgeMs === undefined ? undefined : new Date(NOW - opts.codeAgeMs).toISOString(),
    }),
  };
  const service = new OAuthInteractionsService(
    { getProvider: async () => provider } as never, identity as never, grants as never, tx as never,
    { config: { resources: [RESOURCE] } } as never, { listMfaFactors } as never,
  );
  const decide = (decision: 'approve' | 'deny') =>
    service.decide({
      params: { uid: 'uid-1' }, get: () => 'Bearer token',
      body: { decision, csrf_token: 'c'.repeat(43), ...(decision === 'approve' && { tenant_id: 'tenant-1' }) },
    } as unknown as Request<{ uid: string }>, {} as Response);
  return { decide, grants, listMfaFactors };
}

describe('approving an AI tool (ALY-337 BR-04)', () => {
  beforeEach(() => void jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  const OWN = { factors: async () => TOTP };
  const DEMANDED = { tenants: [{ id: 'tenant-1', status: 'active', mfa_required: true }] };
  const DEMANDED_ELSEWHERE = { tenants: [{ id: 'tenant-1', status: 'active', mfa_required: false }, { id: 'tenant-2', status: 'trial', mfa_required: true }] };

  it.each([
    ['an own second factor and no code', OWN],
    ['an own second factor and a code older than 2 hours', { ...OWN, codeAgeMs: 2 * HOUR + 1 }],
    ['an organization that demands one and no code', DEMANDED],
    ['an organization that demands one and a code older than 2 hours', { ...DEMANDED, codeAgeMs: 2 * HOUR + 1 }],
    ['another organization that demands one', DEMANDED_ELSEWHERE],
    ['an organization that demands one, while the factors cannot be read', { ...DEMANDED, factors: async () => { throw new Error('down'); } }],
  ])('AC-08: %s gets mfa_required, and the request stays open', async (_label, opts) => {
    const { decide, grants } = setup(opts);
    await expect(decide('approve')).rejects.toMatchObject({ status: 403, message: 'mfa_required' });
    expect(grants.consumeInteractionDecision).not.toHaveBeenCalled();
    expect(grants.create).not.toHaveBeenCalled();
  });

  it.each([
    ['no second factor', {}],
    ['an own second factor and a code of the last 2 hours', { ...OWN, codeAgeMs: 2 * HOUR }],
    ['an organization that demands one and a code of the last 2 hours', { ...DEMANDED, codeAgeMs: 2 * HOUR }],
  ])('%s: the connection is created', async (_label, opts) => {
    const { decide, grants } = setup(opts);
    await expect(decide('approve')).resolves.toEqual({ redirect_uri: 'https://api.allye.test/next' });
    expect(grants.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['fails', async () => { throw Object.assign(new Error('limited'), { status: 429 }); }],
    ['has no list', async () => null],
  ])('AC-07: 503 and nothing done when the reading of the factors %s', async (_label, factors) => {
    const { decide, grants } = setup({ factors });
    await expect(decide('approve')).rejects.toMatchObject({ status: 503 });
    expect(grants.consumeInteractionDecision).not.toHaveBeenCalled();
    expect(grants.create).not.toHaveBeenCalled();
  });

  it('an organization that is not active cannot be connected', async () => {
    const { decide } = setup({ codeAgeMs: 0, tenants: [{ id: 'tenant-1', status: 'expired', mfa_required: false }] });
    await expect(decide('approve')).rejects.toMatchObject({ status: 403, message: 'membership_required' });
  });

  it('refusing needs no code and reads no factors', async () => {
    const { decide, grants, listMfaFactors } = setup({ ...OWN, ...DEMANDED });
    await expect(decide('deny')).resolves.toEqual({ redirect_uri: 'https://api.allye.test/next' });
    expect(grants.create).not.toHaveBeenCalled();
    expect(listMfaFactors).not.toHaveBeenCalled();
  });
});
