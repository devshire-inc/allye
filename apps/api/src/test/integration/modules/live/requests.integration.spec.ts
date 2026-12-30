import { randomUUID } from 'node:crypto';
import { EventsService } from '../../../../modules/events/events.service.js';
import { LiveBus } from '../../../../modules/live/live-bus.js';
import { LiveRequestEventsPublisher } from '../../../../modules/live/requests/requests.events.js';
import { LiveRequestsService, LIVE_WAIT_POLL_MS } from '../../../../modules/live/requests/requests.service.js';
import {
  FakeWaitRuntime,
  applyDbObjects,
  auditOf,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  decisionBody,
  describeDb,
  freshAuthTime,
  hex64,
  insertRequest,
  outcome,
  rowOf,
  seedOwner,
  setExpiry,
  tally,
  type AgentRunsSeedTracker,
  type RequestsNode,
} from './live-requests-db.harness.js';
import { LiveRequestNonce } from '../../../../modules/live/requests/nonce.js';

/**
 * ALY-268.10 on real PostgreSQL (AC-06, AC-09, AC-15, AC-26, AC-25, NFR-01): decisions, races, the nonce lock, the decision rate
 * limit, expiry by the database clock, isolation and two service instances over one database. Skipped locally without
 * OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence. No assertion measures elapsed time.
 */
const OFFERED = ['allow_once', 'allow_session', 'allow_always', 'deny'];

describeDb('ALY-268.10 requests: decisions, races, isolation and two instances on PostgreSQL (CI-only)', () => {
  let a: RequestsNode;
  let b: RequestsNode;
  let tracker: AgentRunsSeedTracker;

  beforeAll(async () => {
    await applyDbObjects();
    a = await createNode();
    b = await createNode();
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupLiveSeeds(a.prisma, tracker);
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
  });

  const answeredAudits = async (id: string) => (await auditOf(a.prisma, id)).filter((r) => r.event === 'answered');

  describe('AC-09 / AC-26 concurrent decisions', () => {
    it('5 concurrent different decisions: exactly one wins, the others get 409 already_answered by allye, one answered audit row', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const results = await Promise.all(
        // a legacy allow carries no message (ALY-289 AC-10): the five different bodies are deny messages
        ['A', 'B', 'C', 'D', 'E'].map((message) => outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny', message }) as never, null))),
      );
      expect(tally(results.map((r) => r.replace(/"id":"[^"]+"/, '"id":"_"')))).toEqual({
        'OK:{"id":"_","state":"answered"}': 1,
        'ERR:409:already_answered:by=allye': 4,
      });
      expect((await rowOf(a.prisma, req.id)).state).toBe('answered');
      expect(await answeredAudits(req.id)).toHaveLength(1);
    });

    it('5 concurrent identical decisions: all answer 200 with the original result (AC-26) and there is one answered audit row', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const same = () => a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny', message: 'no' }) as never, 'My Phone');
      const results = await Promise.all(Array.from({ length: 5 }, () => outcome(same())));
      expect(new Set(results.map((r) => r.replace(/"id":"[^"]+"/, '"id":"_"')))).toEqual(new Set(['OK:{"id":"_","state":"answered"}']));
      expect(await answeredAudits(req.id)).toHaveLength(1);
    });

    it('a later identical replay is 200; the same body from another device is 409 already_answered by allye; the audit stays at one row', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const body = () => decisionBody(a, req, { behavior: 'allow' }) as never;
      expect(await outcome(a.service.decide(owner.caller, req.id, body(), 'My Phone'))).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
      expect(await outcome(a.service.decide(owner.caller, req.id, body(), 'My Phone'))).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
      expect(await outcome(a.service.decide(owner.caller, req.id, body(), 'Other'))).toBe('ERR:409:already_answered:by=allye');
      const audit = await answeredAudits(req.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_kind: 'user', client_kind: 'interactive', device: 'My Phone', decision_summary: 'allow' });
    });

    it('a decision racing the plugin cancel: exactly one terminal fact (answered or terminal), consistent results, one audit event', async () => {
      const wins = { answered: 0, terminal: 0 };
      for (let i = 0; i < 10; i++) {
        const owner = await seedOwner(a.prisma, tracker);
        const req = await insertRequest(a, owner);
        const [decided, cancelled] = await Promise.all([
          outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null)),
          outcome(a.service.cancel(owner.principal, req.id)),
        ]);
        const state = (await rowOf(a.prisma, req.id)).state as 'answered' | 'terminal';
        const events = (await auditOf(a.prisma, req.id)).map((r) => r.event);
        wins[state] += 1;
        if (state === 'answered') {
          expect(decided).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
          expect(cancelled).toBe(`OK:{"id":"${req.id}","state":"answered"}`); // a cancel never flips an answer
          expect(events).toEqual(['answered']);
        } else {
          expect(decided).toBe('ERR:409:already_answered:by=terminal');
          expect(cancelled).toBe(`OK:{"id":"${req.id}","state":"terminal"}`);
          expect(events).toEqual(['terminal']);
        }
      }
      expect(wins.answered + wins.terminal).toBe(10);
    });

    it('ALY-289 AC-15 four concurrent decisions with different options on one pending row: exactly one wins, the others get 409 already_answered by allye, and the audit names the winner', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const ids = ['allow_once', 'allow_session', 'allow_always', 'deny'];
      const results = await Promise.all(ids.map((option) => outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { option }) as never, null))));
      expect(tally(results.map((r) => r.replace(/"id":"[^"]+"/, '"id":"_"')))).toEqual({
        'OK:{"id":"_","state":"answered"}': 1,
        'ERR:409:already_answered:by=allye': 3,
      });
      const winner = ids[results.findIndex((r) => r.startsWith('OK:'))];
      const stored = await rowOf(a.prisma, req.id);
      expect(stored.state).toBe('answered');
      expect(stored.decision).toMatchObject({ option: winner });
      const audit = await answeredAudits(req.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ option_id: winner, decision_summary: winner === 'deny' ? 'deny' : 'allow' });
    });

    it('ALY-289 AC-15 a decision with a persistent option racing the plugin cancel over 10 rounds: exactly one terminal fact, the loser gets 409 (decide) or the answered state (cancel)', async () => {
      for (let i = 0; i < 10; i++) {
        const owner = await seedOwner(a.prisma, tracker);
        const req = await insertRequest(a, owner, { options: OFFERED });
        const [decided, cancelled] = await Promise.all([
          outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { option: 'allow_always' }) as never, null)),
          outcome(a.service.cancel(owner.principal, req.id)),
        ]);
        const state = (await rowOf(a.prisma, req.id)).state;
        const events = (await auditOf(a.prisma, req.id)).map((r) => r.event);
        if (state === 'answered') {
          expect(decided).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
          expect(cancelled).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
          expect(events).toEqual(['answered']);
        } else {
          expect(state).toBe('terminal');
          expect(decided).toBe('ERR:409:already_answered:by=terminal');
          expect(events).toEqual(['terminal']);
        }
      }
    });

    it('ALY-289 AC-15 a decision arriving after the terminal answer is 409 already_answered by terminal and writes nothing', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      await a.service.cancel(owner.principal, req.id);
      expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { option: 'allow_always' }) as never, null))).toBe('ERR:409:already_answered:by=terminal');
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });

    it('a question answer is stored in the wire shape, its audit summary carries no typed text, and a high-risk request is deny-only', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const question = await insertRequest(a, owner, {
        kind: 'question',
        tool: 'AskUserQuestion',
        phrase: null,
        questions: [{ question: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }],
      });
      const sentinel = `FREE_TEXT_${randomUUID()}`;
      expect(await outcome(a.service.decide(owner.caller, question.id, decisionBody(a, question, { answers: [{ q: 0, picks: [1], other: sentinel }] }) as never, null))).toBe(
        `OK:{"id":"${question.id}","state":"answered"}`,
      );
      const stored = await rowOf(a.prisma, question.id);
      expect(stored.decision).toMatchObject({ answers: [{ q: 0, picks: [1], other: sentinel }] });
      expect(stored.questions).toBeNull();
      expect(JSON.stringify(await auditOf(a.prisma, question.id))).not.toContain(sentinel);

      const high = await insertRequest(a, owner, { risk: 'high' });
      expect(await outcome(a.service.decide(owner.caller, high.id, decisionBody(a, high, { behavior: 'allow' }) as never, null))).toBe('ERR:403:option_not_offered');
      expect((await rowOf(a.prisma, high.id)).state).toBe('pending');
      expect(await outcome(a.service.decide(owner.caller, high.id, decisionBody(a, high, { behavior: 'deny' }) as never, null))).toBe(`OK:{"id":"${high.id}","state":"answered"}`);
    });
  });

  describe('ALY-289 AC-14 the D-06 checks hold with a persistent option in the body', () => {
    const persistent = { option: 'allow_always' };
    const unchanged = async (id: string) => {
      expect((await rowOf(a.prisma, id)).state).toBe('pending');
      expect(await answeredAudits(id)).toHaveLength(0);
    };

    it.each([
      ['pat', undefined],
      ['hook', undefined],
      ['delegation', freshAuthTime()],
      ['execution', freshAuthTime()],
      [undefined, freshAuthTime()],
      ['jwt', undefined],
      ['jwt', freshAuthTime() - 301],
      ['jwt', freshAuthTime() + 3600],
    ])('token class %s with auth_time %s is 403 REAUTH_REQUIRED and the row stays pending', async (principal, authTime) => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const caller = { userId: owner.caller.userId, tenantId: owner.caller.tenantId, principal, authTime };
      expect(await outcome(a.service.decide(caller as never, req.id, decisionBody(a, req, persistent) as never, null))).toBe('ERR:403:REAUTH_REQUIRED');
      await unchanged(req.id);
    });

    it('a fresh jwt reaches the update and the answered row exists; allow_once at normal risk needs no fresh sign-in, at high risk it does', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const stale = { userId: owner.caller.userId, tenantId: owner.caller.tenantId, principal: 'jwt', authTime: freshAuthTime() - 3600 };
      const normal = await insertRequest(a, owner, { options: OFFERED });
      expect(await outcome(a.service.decide(stale as never, normal.id, decisionBody(a, normal, { option: 'allow_once' }) as never, null))).toMatch(/^OK:/);
      const high = await insertRequest(a, owner, { options: OFFERED, risk: 'high' });
      expect(await outcome(a.service.decide(stale as never, high.id, decisionBody(a, high, { option: 'allow_once' }) as never, null))).toBe('ERR:403:REAUTH_REQUIRED');
      await unchanged(high.id);
      expect(await outcome(a.service.decide(owner.caller, high.id, decisionBody(a, high, persistent) as never, null))).toMatch(/^OK:/);
    });

    it('another user of the tenant, another tenant and the same user id in another tenant get not_found and change nothing', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const member = await seedOwner(a.prisma, tracker);
      const otherTenant = await seedOwner(a.prisma, tracker);
      const sameUserOtherTenant = await seedOwner(a.prisma, tracker, { userId: owner.user.userId });
      const callers = [
        { ...member.caller, tenantId: owner.user.tenantId },
        otherTenant.caller,
        sameUserOtherTenant.caller,
      ];
      for (const caller of callers) {
        expect(await outcome(a.service.decide(caller, req.id, decisionBody(a, req, persistent) as never, null))).toBe('ERR:404:not_found');
      }
      await unchanged(req.id);
      expect(await rowOf(a.prisma, req.id)).toMatchObject({ nonce_failures: 0 });
    });

    it('a wrong hash is 409 hash_mismatch and a wrong nonce is 403 nonce_mismatch; neither answers', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const wrongHash = { ...decisionBody(a, req, persistent), hash: 'b'.repeat(64) };
      expect(await outcome(a.service.decide(owner.caller, req.id, wrongHash as never, null))).toBe('ERR:409:hash_mismatch');
      expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, persistent, 'f'.repeat(64)) as never, null))).toBe('ERR:403:nonce_mismatch');
      await unchanged(req.id);
    });

    it('three nonce mismatches carrying a persistent option lock the request: nonce_mismatch, nonce_mismatch, request_locked, then a correct nonce is 423', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const wrong = (n: number) => outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, persistent, String(n).repeat(64)) as never, null));
      expect(await wrong(1)).toBe('ERR:403:nonce_mismatch');
      expect(await wrong(2)).toBe('ERR:403:nonce_mismatch');
      expect(await wrong(3)).toBe('ERR:423:request_locked');
      expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, persistent) as never, null))).toBe('ERR:423:request_locked');
      expect(await rowOf(a.prisma, req.id)).toMatchObject({ state: 'pending', nonce_failures: 3 });
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });

    it('an expired request (database clock) is 410 expired for a persistent option and stays pending', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { options: OFFERED });
      const body = decisionBody(a, req, persistent);
      await setExpiry(a.prisma, req.id, -5);
      expect(await outcome(a.service.decide(owner.caller, req.id, body as never, null))).toBe('ERR:410:expired');
      await unchanged(req.id);
    });

    it('a not answerable request is 409 not_answerable for a persistent option and an option the row does not offer is 403 option_not_offered', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const closed = await insertRequest(a, owner, { options: null, answerable: false });
      expect(await outcome(a.service.decide(owner.caller, closed.id, decisionBody(a, closed, persistent) as never, null))).toBe('ERR:409:not_answerable');
      await unchanged(closed.id);
      const narrow = await insertRequest(a, owner, { options: ['allow_once', 'deny'] });
      expect(await outcome(a.service.decide(owner.caller, narrow.id, decisionBody(a, narrow, persistent) as never, null))).toBe('ERR:403:option_not_offered');
      await unchanged(narrow.id);
    });
  });

  describe('AC-25 nonce lock under concurrency', () => {
    it('8 concurrent wrong nonces count atomically: the third locks the request, none answers, a correct nonce is then 423', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const wrong = 'f'.repeat(64);
      const results = await Promise.all(Array.from({ length: 8 }, () => outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }, wrong) as never, null))));
      expect(results.every((r) => r === 'ERR:403:nonce_mismatch' || r === 'ERR:423:request_locked')).toBe(true);
      expect(results.filter((r) => r === 'ERR:403:nonce_mismatch').length).toBeLessThanOrEqual(2);
      const row = await rowOf(a.prisma, req.id);
      expect(row).toMatchObject({ state: 'pending', nonce_failures: 3 });
      expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null))).toBe('ERR:423:request_locked');
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });

    it('the counter itself: 8 parallel recordNonceFailure calls give distinct counts 1..3 and null once locked', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const counts = await Promise.all(Array.from({ length: 8 }, () => a.repository.recordNonceFailure(owner.caller.tenantId, req.id, 3)));
      expect(counts.filter((c): c is number => c !== null).sort()).toEqual([1, 2, 3]);
      expect(counts.filter((c) => c === null)).toHaveLength(5);
      expect((await rowOf(a.prisma, req.id)).nonce_failures).toBe(3);
    });

    it('a correct nonce that read the row at 2 failures while the database is already at 3 is still refused (no answer past the lock)', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      await a.prisma.$executeRaw`UPDATE live_requests SET nonce_failures = 3 WHERE id = ${req.id}`;
      const real = a.repository.findForWait.bind(a.repository);
      let first = true;
      const spy = jest.spyOn(a.repository, 'findForWait').mockImplementation(async (...args) => {
        const row = await real(...args);
        if (first && row) {
          first = false;
          return { ...row, nonce_failures: 2 };
        }
        return row;
      });
      try {
        expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null))).toBe('ERR:423:request_locked');
      } finally {
        spy.mockRestore();
      }
      expect(await rowOf(a.prisma, req.id)).toMatchObject({ state: 'pending', nonce_failures: 3 });
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });

    it('invariant over 8 rounds of 1 wrong + 3 correct decisions at 2 failures: answered implies fewer than 3 failures and one audit row', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      for (let i = 0; i < 8; i++) {
        const req = await insertRequest(a, owner, { tu: `tu-stress-${i}` });
        await a.prisma.$executeRaw`UPDATE live_requests SET nonce_failures = 2 WHERE id = ${req.id}`;
        await Promise.all([
          outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny' }, 'e'.repeat(64)) as never, null)),
          ...Array.from({ length: 3 }, () => outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny' }) as never, null))),
        ]);
        const row = await rowOf(a.prisma, req.id);
        if (row.state === 'answered') expect(row.nonce_failures).toBeLessThan(3);
        else expect(row).toMatchObject({ state: 'pending', nonce_failures: 3 });
        expect((await answeredAudits(req.id)).length).toBeLessThanOrEqual(1);
      }
    });
  });

  describe('AC-05 decision rate limit and AC-09 expiry by the database clock', () => {
    it('the 11th decision of a user within a minute is 429 rate_limited with a retryAfter; another user is not limited', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const other = await seedOwner(a.prisma, tracker);
      const results: string[] = [];
      for (let i = 0; i < 11; i++) {
        const req = await insertRequest(a, owner);
        results.push(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null)));
      }
      expect(results.slice(0, 10).every((r) => r.startsWith('OK:'))).toBe(true);
      expect(results[10]).toBe('ERR:429:rate_limited');
      const fresh = await insertRequest(a, other);
      expect(await outcome(a.service.decide(other.caller, fresh.id, decisionBody(a, fresh, { behavior: 'allow' }) as never, null))).toMatch(/^OK:/);
      expect(await a.repository.countRecentAnswers(owner.caller.tenantId, owner.caller.userId, 60)).toMatchObject({ count: 10 });
      expect((await a.repository.countRecentAnswers(owner.caller.tenantId, 'nobody', 60)).count).toBe(0);
    });

    it('a request past expires_at by the database clock is 410 expired, stays pending and writes no audit row', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const body = decisionBody(a, req, { behavior: 'allow' });
      await setExpiry(a.prisma, req.id, -5);
      expect(await outcome(a.service.decide(owner.caller, req.id, body as never, null))).toBe('ERR:410:expired');
      expect((await rowOf(a.prisma, req.id)).state).toBe('pending');
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });

    it('the conditional UPDATE refuses an expired row itself (requireUnexpired) and builds no audit', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      await setExpiry(a.prisma, req.id, -5);
      const build = jest.fn(() => {
        throw new Error('audit must not be built for a lost update');
      });
      const moved = await a.repository.transitionWithAudit(
        { tenantId: owner.caller.tenantId, id: req.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' }, requireUnexpired: true, maxNonceFailures: 3 },
        build,
      );
      expect(moved).toBeNull();
      expect(build).not.toHaveBeenCalled();
    });

    it('a service that read the row as unexpired while the database clock has just expired it is still refused (no answer on an expired row)', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const body = decisionBody(a, req, { behavior: 'allow' });
      await setExpiry(a.prisma, req.id, -5);
      const real = a.repository.findForWait.bind(a.repository);
      let first = true;
      const spy = jest.spyOn(a.repository, 'findForWait').mockImplementation(async (...args) => {
        const row = await real(...args);
        if (first && row) {
          first = false;
          return { ...row, past_expiry: false, expires_at: req.expires_at };
        }
        return row;
      });
      try {
        expect(await outcome(a.service.decide(owner.caller, req.id, body as never, null))).toBe('ERR:410:expired');
      } finally {
        spy.mockRestore();
      }
      expect((await rowOf(a.prisma, req.id)).state).toBe('pending');
      expect(await answeredAudits(req.id)).toHaveLength(0);
    });
  });

  describe('AC-15 isolation', () => {
    it('another user of the tenant, another tenant (even with the same user id) and a foreign credential get not_found everywhere and change nothing', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      // another member of the owner's tenant (the service compares users, never trusting a tenant alone)
      const member = await seedOwner(a.prisma, tracker);
      const sameTenantOther = { userId: member.user.userId, tenantId: owner.user.tenantId };
      const sameTenantOtherPrincipal = { userId: member.user.userId, tenantId: owner.user.tenantId, hookCredentialId: member.user.credentialId };
      const otherTenant = await seedOwner(a.prisma, tracker);
      // the same user id in another tenant (a user with two memberships)
      const sameUserOtherTenant = await seedOwner(a.prisma, tracker, { userId: owner.user.userId });
      // a second credential of the owner (a re-paired device) is another credential: wait/ack/cancel are bound to the opener
      const secondCredential = { ...owner.principal, hookCredentialId: otherTenant.user.credentialId };

      const decide = (caller: { userId: string; tenantId: string }) => outcome(a.service.decide(caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null));
      expect(await decide(sameTenantOther)).toBe('ERR:404:not_found');
      expect(await decide(otherTenant.caller)).toBe('ERR:404:not_found');
      expect(await decide(sameUserOtherTenant.caller)).toBe('ERR:404:not_found');

      for (const principal of [sameTenantOtherPrincipal, otherTenant.principal, sameUserOtherTenant.principal, secondCredential]) {
        expect(await outcome(a.service.ack(principal, req.id))).toBe('ERR:404:not_found');
        expect(await outcome(a.service.cancel(principal, req.id))).toBe('ERR:404:not_found');
        expect(await outcome(a.service.wait(principal, req.id))).toBe('ERR:404:not_found');
      }
      // a random id is the same answer as a foreign one
      expect(await outcome(a.service.wait(owner.principal, randomUUID()))).toBe('ERR:404:not_found');

      for (const caller of [sameTenantOther, otherTenant.caller, sameUserOtherTenant.caller]) {
        expect(await outcome(a.reader.list(caller, owner.run.id))).toBe('ERR:404:not_found');
      }
      expect(await outcome(a.reader.list(owner.caller, randomUUID()))).toBe('ERR:404:not_found');
      expect(await rowOf(a.prisma, req.id)).toMatchObject({ state: 'pending', nonce_failures: 0 });
      expect(await auditOf(a.prisma, req.id)).toEqual([]);

      // the owner still sees it
      expect((await a.reader.list(owner.caller, owner.run.id)).requests.map((r) => r.id)).toEqual([req.id]);

    });

    it('a non-owner stream gets nothing: the opened and state events reach the owner stream only', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const sameTenantOther = await seedOwner(a.prisma, tracker);
      const otherTenantSameUserId = await seedOwner(a.prisma, tracker, { userId: owner.user.userId });
      // the real publisher over the real in-process bus and events service (no HTTP)
      const events = new EventsService({} as never);
      const bus = new LiveBus(events, { query: jest.fn() }, jest.fn() as never, { url: undefined, production: false }, { list: () => [] });
      const publisher = new LiveRequestEventsPublisher(bus);
      const service = new LiveRequestsService(a.repository, { ownerSeenWithin: () => true }, a.texts, publisher, a.nonce);
      const stream = (tenant: string, user: string) => {
        const seen: Array<{ type: string; payload: Record<string, unknown> }> = [];
        events.subscribeUser(tenant, user, (e) => seen.push({ type: e.event_type, payload: e.payload as Record<string, unknown> }), () => undefined);
        return seen;
      };
      const ownerSeen = stream(owner.user.tenantId, owner.user.userId);
      // the other streams must never receive this request, whatever their identity
      const otherSeen = [
        stream(owner.user.tenantId, sameTenantOther.user.userId),
        stream(otherTenantSameUserId.user.tenantId, otherTenantSameUserId.user.userId),
      ];
      try {
        const opened = await service.open(owner.principal, {
          run_id: owner.run.id,
          kind: 'permission',
          tu: 'tu-stream',
          hash: hex64(),
          risk: 'normal',
          tool: 'Read',
          phrase: 'Read a file',
        } as never);
        expect(opened.answerable).toBe(true);
        await service.cancel(owner.principal, opened.id);
        await new Promise((resolve) => setImmediate(resolve));
        expect(ownerSeen.map((e) => e.type)).toEqual(['request', 'request']);
        expect(ownerSeen[0].payload).toMatchObject({ id: opened.id, state: 'pending', phrase: 'Read a file', nonce: expect.any(String) });
        expect(ownerSeen[1].payload).toMatchObject({ id: opened.id, state: 'terminal' });
        expect(ownerSeen[1].payload).not.toHaveProperty('nonce');
        for (const seen of otherSeen) expect(seen).toEqual([]);
      } finally {
        events.onModuleDestroy();
      }
    });
  });

  describe('AC-06 / NFR-01 two service instances over one database', () => {
    it('a decision made through instance A is seen by a wait running in instance B at its next poll, with no transaction held while it waits', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const runtime = new FakeWaitRuntime();
      b.service.waitRuntime = runtime;
      const transaction = jest.spyOn(b.prisma, '$transaction');
      const sessionsInTransaction: number[] = [];
      runtime.onSleep = async (call) => {
        if (call === 2) {
          // the wait is parked in its sleep: the database holds no open transaction for it
          const idle = await a.prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`;
          sessionsInTransaction.push(idle[0].n);
          // the decision handled by ANOTHER instance
          expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny', message: 'go' }) as never, null))).toMatch(/^OK:/);
        }
      };
      let result;
      try {
        result = await b.service.wait(owner.principal, req.id);
      } finally {
        b.service.waitRuntime = new FakeWaitRuntime();
        transaction.mockRestore();
      }
      expect(result).toMatchObject({ status: 'answered', decision: { behavior: 'deny', message: 'go' } });
      // two sleeps passed with nothing to read, the third read (the poll right after the decision) saw it: within ONE poll
      expect(runtime.sleeps).toEqual([LIVE_WAIT_POLL_MS, LIVE_WAIT_POLL_MS]);
      expect(sessionsInTransaction).toEqual([0]);
      expect(transaction).not.toHaveBeenCalled();
    });

    it('the wait answer is the allow-list: nothing of the row (fingerprint, openSeq, hash, ids, texts) is in it', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner, { phrase: `PHRASE_${randomUUID()}`, openSeq: 987654 });
      await a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'deny', message: 'nope' }) as never, null);
      const result = await b.service.wait(owner.principal, req.id);
      expect(result).toEqual({ status: 'answered', decision: { behavior: 'deny', message: 'nope' } });
      const dump = JSON.stringify(result);
      for (const leak of ['fp', 'openSeq', '987654', req.hash, req.id, owner.user.credentialId, 'PHRASE_']) expect(dump).not.toContain(leak);
    });

    it('a cancel made through instance A is seen by a wait in instance B; expiry by the database clock ends a wait with expired', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const cancelled = await insertRequest(a, owner);
      const runtime = new FakeWaitRuntime();
      b.service.waitRuntime = runtime;
      runtime.onSleep = async (call) => {
        if (call === 1) await a.service.cancel(owner.principal, cancelled.id);
      };
      try {
        expect(await b.service.wait(owner.principal, cancelled.id)).toEqual({ status: 'terminal', reason: 'plugin_cancel' });
        const expiring = await insertRequest(a, owner);
        await setExpiry(a.prisma, expiring.id, -1);
        expect(await b.service.wait(owner.principal, expiring.id)).toEqual({ status: 'expired', reason: 'expired' });
        expect((await auditOf(a.prisma, expiring.id)).map((r) => r.event)).toEqual(['expired']);
        expect(await rowOf(a.prisma, expiring.id)).toMatchObject({ state: 'expired', phrase: null });
      } finally {
        b.service.waitRuntime = new FakeWaitRuntime();
      }
    });

    it('the nonce key is part of the contract: a replica without the key cannot answer and a different key cannot forge a nonce', async () => {
      const owner = await seedOwner(a.prisma, tracker);
      const req = await insertRequest(a, owner);
      const keyless = await createNode({ nonceKey: undefined });
      try {
        expect(await outcome(keyless.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }) as never, null))).toBe('ERR:409:not_answerable');
        const forged = new LiveRequestNonce({ get: () => 'z'.repeat(40) } as never).issue(req) as string;
        expect(forged).not.toBe(a.nonce.issue(req));
        expect(await outcome(a.service.decide(owner.caller, req.id, decisionBody(a, req, { behavior: 'allow' }, forged) as never, null))).toBe('ERR:403:nonce_mismatch');
        } finally {
        await keyless.close();
      }
      expect((await rowOf(a.prisma, req.id)).state).toBe('pending');
    });
  });
});
