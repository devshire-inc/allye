import { randomUUID } from 'node:crypto';
import { AccountRepository } from '../../../../modules/account/account.repository.js';
import { TenantPurgeService } from '../../../../modules/account/tenant-purge.service.js';
import { LIVE_REQUEST_TEXT_MAX_AGE_SECONDS } from '../../../../modules/live/requests/requests.sweeper.js';
import { LIVE_STALE_TEXT_BATCH } from '../../../../modules/live/infrastructure/live-requests.repository.js';
import { LIVE_OPEN_LIMITS, LIVE_UNDELIVERED_GRACE_SECONDS } from '../../../../modules/live/requests/requests.service.js';
import { createAgentRunsWorld, type AgentRunsWorld } from '../../agent-runs/agent-runs-db.harness.js';
import {
  DAY_MS,
  applyDbObjects,
  auditOf,
  backdateCreated,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  decisionBody,
  describeDb,
  hex64,
  insertRequest,
  outcome,
  ownerWithRun,
  rowOf,
  seedOwner,
  seedRun,
  setExpiry,
  tally,
  TestClock,
  type AgentRunsSeedTracker,
  type Owner,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-268.10 on real PostgreSQL: AC-16 retention on every run-delete path, the sweeper (expiry, undelivered grace, 24 h text
 * nulling), AC-24 / BR-03 text purges and the Detailed Live race, the open limits (AC-04, AC-05), idempotent
 * open and the repository SQL contracts. Time is the database clock: rows are expired or backdated with SQL, never with a JS date,
 * and no assertion measures elapsed time. Skipped locally without OAUTH_DATABASE_URL, failed in CI without it.
 */
describeDb('ALY-268.10 requests: retention, sweeper, text purges and open limits on PostgreSQL (CI-only)', () => {
  let node: RequestsNode;
  let tracker: AgentRunsSeedTracker;

  beforeAll(async () => {
    await applyDbObjects();
    node = await createNode();
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupLiveSeeds(node.prisma, tracker);
  });
  afterAll(async () => {
    await node?.close();
  });

  const openDto = (owner: Owner, over: Record<string, unknown> = {}) =>
    ({ run_id: owner.run.id, kind: 'permission', tu: `tu${randomUUID().slice(0, 8)}`, hash: hex64(), risk: 'normal', tool: 'Read', phrase: 'Read a file', ...over }) as never;
  const events = async (id: string) => (await auditOf(node.prisma, id)).map((r) => r.event);
  const count = async (sql: Promise<Array<{ n: number }>>) => (await sql)[0].n;
  const auditCount = (runIds: string[]) => count(node.prisma.$queryRaw`SELECT count(*)::int AS n FROM live_request_audit WHERE run_id = ANY(${runIds}::text[])`);
  const requestCount = (runIds: string[]) => count(node.prisma.$queryRaw`SELECT count(*)::int AS n FROM live_requests WHERE run_id = ANY(${runIds}::text[])`);

  /** A run with an answered and a pending request, each with its audit rows (written through the service: real code paths). */
  async function seedWithRequests(owner: Owner) {
    const opened = await node.service.open(owner.principal, openDto(owner));
    expect(opened.answerable).toBe(true);
    const row = (await node.repository.findById(owner.user.tenantId, opened.id)) as NonNullable<Awaited<ReturnType<typeof node.repository.findById>>>;
    await node.service.decide(owner.caller, opened.id, decisionBody(node, row, { behavior: 'allow' }) as never, null);
    const second = await node.service.open(owner.principal, openDto(owner));
    return [opened.id, second.id];
  }

  describe('AC-16 retention on the three run-delete paths (no orphan audit rows, requests gone)', () => {
    it('sweeper: deleteExpiredRuns removes an old ended run with its requests and audit rows, and leaves a recent one', async () => {
      const clock = new TestClock(new Date(Math.floor(Date.now() / 1000) * 1000));
      const world: AgentRunsWorld = await createAgentRunsWorld(clock);
      try {
        const owner = await seedOwner(node.prisma, tracker);
        const old = await seedRun(node.prisma, {
          tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: owner.user.credentialId,
          receivedAt: new Date(clock.now().getTime() - 40 * DAY_MS), endedAt: new Date(clock.now().getTime() - 35 * DAY_MS),
        });
        const recent = await seedRun(node.prisma, {
          tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: owner.user.credentialId,
          receivedAt: new Date(clock.now().getTime() - 2 * DAY_MS), endedAt: new Date(clock.now().getTime() - DAY_MS),
        });
        const audited = async (runId: string) => {
          const request = await insertRequest(node, { ...owner, run: { ...old, id: runId } });
          await node.repository.appendAudit({
            id: randomUUID(), tenantId: owner.user.tenantId, requestId: request.id, runId, event: 'opened', actorKind: 'plugin', actorUserId: null,
            clientKind: 'plugin', device: null, latencyMs: null, tool: 'Bash', risk: 'normal', inputHash: request.hash, phraseHash: null, decisionSummary: null, credentialId: null,
          });
        };
        await audited(old.id);
        await audited(recent.id);
        expect([await requestCount([old.id]), await auditCount([old.id])]).toEqual([1, 1]);

        const summary = await world.sweeper.runOnce();
        expect(summary.deletedRuns).toBeGreaterThanOrEqual(1);
        expect(await node.prisma.agentRun.findUnique({ where: { id: old.id } })).toBeNull();
        expect([await requestCount([old.id]), await auditCount([old.id])]).toEqual([0, 0]);
        expect(await node.prisma.agentRun.findUnique({ where: { id: recent.id } })).not.toBeNull();
        expect([await requestCount([recent.id]), await auditCount([recent.id])]).toEqual([1, 1]);
      } finally {
        await world.moduleRef.close();
      }
    });

    it('account deletion: the user\'s runs lose their requests, audit rows and push subscriptions; another user\'s run is untouched', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const other = await seedOwner(node.prisma, tracker);
      const ids = await seedWithRequests(owner);
      await seedWithRequests(other);
      await node.push.upsert(owner.user.userId, `https://push.example.test/${randomUUID()}`, { p256dh: 'p', auth: 'a' }, 10);
      const run = owner.run.id;
      expect(await auditCount([run])).toBeGreaterThan(0);
      const email = (await node.prisma.user.findUniqueOrThrow({ where: { id: owner.user.userId }, select: { email: true } })).email;

      await node.prisma.$transaction((tx) => new AccountRepository().deletePersonalData(tx, owner.user.userId, email), { timeout: 30_000 });

      expect(await node.prisma.agentRun.findUnique({ where: { id: run } })).toBeNull();
      expect([await requestCount([run]), await auditCount([run])]).toEqual([0, 0]);
      for (const id of ids) expect(await node.repository.findById(owner.user.tenantId, id)).toBeNull();
      expect(await node.prisma.livePushSubscription.count({ where: { user_id: owner.user.userId } })).toBe(0);
      expect(await requestCount([other.run.id])).toBe(2);
      expect(await auditCount([other.run.id])).toBeGreaterThan(0);
    });

    it('tenant purge: every run of the purged tenant loses its requests and audit rows; another tenant is untouched', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const secondRun = await ownerWithRun(node.prisma, owner.user);
      const other = await seedOwner(node.prisma, tracker);
      await seedWithRequests(owner);
      await seedWithRequests(secondRun);
      await seedWithRequests(other);
      const runs = [owner.run.id, secondRun.run.id];
      expect(await auditCount(runs)).toBeGreaterThan(0);

      await node.prisma.$transaction((tx) => new TenantPurgeService().purge(tx, [owner.user.tenantId]), { timeout: 60_000 });

      expect(await node.prisma.agentRun.count({ where: { id: { in: runs } } })).toBe(0);
      expect([await requestCount(runs), await auditCount(runs)]).toEqual([0, 0]);
      expect(await requestCount([other.run.id])).toBe(2);
      expect(await auditCount([other.run.id])).toBeGreaterThan(0);
    });
  });

  describe('AC-16 / AC-18 the sweeper on the database clock', () => {
    it('expires a stale pending request (state, texts nulled, one audit row) and never a live one', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const stale = await insertRequest(node, owner, { phrase: 'will go' });
      const live = await insertRequest(node, owner, { phrase: 'stays', ttlSeconds: 600 });
      await setExpiry(node.prisma, stale.id, -1);
      const summary = await node.sweeper.runOnce();
      expect(summary.expired).toBeGreaterThanOrEqual(1);
      expect(await rowOf(node.prisma, stale.id)).toMatchObject({ state: 'expired', phrase: null, decision: { reason: 'expired' } });
      expect(await events(stale.id)).toEqual(['expired']);
      expect(await rowOf(node.prisma, live.id)).toMatchObject({ state: 'pending', phrase: 'stays' });
      await node.sweeper.runOnce();
      expect(await events(stale.id)).toEqual(['expired']); // idempotent
    });

    it('undelivered grace boundaries: 14 s past expiry stays answered, 16 s becomes undelivered; a future expiry never does', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const make = async (seconds: number) => {
        const row = await insertRequest(node, owner);
        await node.repository.transition({ tenantId: owner.user.tenantId, id: row.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow', message: 'SECRET_MSG' } });
        await setExpiry(node.prisma, row.id, seconds);
        return row.id;
      };
      expect(LIVE_UNDELIVERED_GRACE_SECONDS).toBe(15);
      const [inside, outside, future] = [await make(-14), await make(-16), await make(300)];
      await node.sweeper.runOnce();
      expect((await rowOf(node.prisma, inside)).state).toBe('answered');
      expect(await rowOf(node.prisma, outside)).toMatchObject({ state: 'undelivered' });
      expect((await rowOf(node.prisma, outside)).decision).not.toHaveProperty('message');
      expect(await events(outside)).toEqual(['undelivered']);
      expect((await rowOf(node.prisma, future)).state).toBe('answered');
      expect(await events(inside)).toEqual([]);
    });

    it('a delivered request is untouched by the undelivered transition (no rows, no audit)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner);
      await node.repository.transition({ tenantId: owner.user.tenantId, id: row.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' } });
      expect(await node.service.ack(owner.principal, row.id)).toEqual({ id: row.id, state: 'delivered' });
      await setExpiry(node.prisma, row.id, -60);
      expect(await node.service.markUndelivered(owner.user.tenantId, row.id)).toBe(false);
      expect((await rowOf(node.prisma, row.id)).state).toBe('delivered');
      expect(await events(row.id)).toEqual(['delivered']);
    });

    it('ack racing the sweeper\'s undelivered transition: exactly one wins and exactly one audit row is written', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const finals = { delivered: 0, undelivered: 0 };
      for (let i = 0; i < 6; i++) {
        const row = await insertRequest(node, owner);
        await node.repository.transition({ tenantId: owner.user.tenantId, id: row.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' } });
        await setExpiry(node.prisma, row.id, -16);
        await Promise.all([node.service.ack(owner.principal, row.id), node.service.markUndelivered(owner.user.tenantId, row.id)]);
        const state = (await rowOf(node.prisma, row.id)).state as 'delivered' | 'undelivered';
        finals[state] += 1;
        expect(await events(row.id)).toEqual([state]);
      }
      expect(finals.delivered + finals.undelivered).toBe(6);
    });

    it('cancel nulls phrase and questions in the same statement, records decision.reason plugin_cancel and stamps resolved_at from the database', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner, { phrase: 'text', openSeq: 1 });
      expect(await node.service.cancel(owner.principal, row.id)).toEqual({ id: row.id, state: 'terminal' });
      expect(await rowOf(node.prisma, row.id)).toMatchObject({ state: 'terminal', phrase: null, questions: null, decision: { reason: 'plugin_cancel' } });
      const stamps = await node.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT (resolved_at >= created_at AND delivered_at IS NULL) AS ok FROM live_requests WHERE id = ${row.id}`;
      expect(stamps[0].ok).toBe(true);
      expect(await node.service.cancel(owner.principal, row.id)).toEqual({ id: row.id, state: 'terminal' }); // idempotent
      expect(await events(row.id)).toEqual(['terminal']);
    });

    it('ack stamps delivered_at from the database clock and strips the typed texts of the decision', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner, { kind: 'question', tool: 'AskUserQuestion', phrase: null, questions: [{ question: 'Q', options: [{ label: 'a' }] }] });
      await node.service.decide(owner.caller, row.id, decisionBody(node, row, { answers: [{ q: 0, picks: [0], other: 'TYPED' }] }) as never, null);
      expect(await rowOf(node.prisma, row.id)).toMatchObject({ decision: { answers: [{ other: 'TYPED' }] } });
      expect(await node.service.ack(owner.principal, row.id)).toEqual({ id: row.id, state: 'delivered' });
      expect((await rowOf(node.prisma, row.id)).decision).toMatchObject({ answers: [{ q: 0, picks: [0] }] });
      expect(JSON.stringify((await rowOf(node.prisma, row.id)).decision)).not.toContain('TYPED');
      const stamps = await node.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT (delivered_at >= resolved_at AND resolved_at >= created_at) AS ok FROM live_requests WHERE id = ${row.id}`;
      expect(stamps[0].ok).toBe(true);
      expect(await events(row.id)).toEqual(['answered', 'delivered']);
    });
  });

  describe('AC-24 texts: the 24 h backstop in every state, and the repository SQL contracts', () => {
    const LEAKY_DECISION = { behavior: 'allow', q: 1, reason: 'run_ended', message: 'LEAK_MSG', answers: [{ q: 0, picks: [1], other: 'LEAK_OTHER' }, 'str', 5, null] };

    it('after the sweeper no phrase, questions, decision.message or answers[].other remains in any state; the other keys stay', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const ids: string[] = [];
      for (const state of ['pending', 'answered', 'delivered', 'undelivered', 'terminal', 'expired'] as const) {
        const row = await insertRequest(node, owner, { phrase: 'LEAK_PHRASE', questions: [{ question: 'LEAK_Q', options: [] }] });
        await node.prisma.$executeRaw`UPDATE live_requests SET state = ${state}, decision = ${JSON.stringify(LEAKY_DECISION)}::jsonb WHERE id = ${row.id}`;
        await backdateCreated(node.prisma, row.id, 2 * 24 * 3600);
        ids.push(row.id);
      }
      // a decision without answers and one whose answers is not an array
      for (const decision of [{ message: 'LEAK_MSG', behavior: 'deny' }, { answers: 'notarray', message: 'LEAK_MSG' }]) {
        const row = await insertRequest(node, owner, { phrase: null });
        await node.prisma.$executeRaw`UPDATE live_requests SET state = 'answered', decision = ${JSON.stringify(decision)}::jsonb WHERE id = ${row.id}`;
        await backdateCreated(node.prisma, row.id, 2 * 24 * 3600);
        ids.push(row.id);
      }
      const summary = await node.sweeper.runOnce();
      expect(summary.textsCleared).toBeGreaterThanOrEqual(ids.length);
      for (const id of ids) {
        const row = await rowOf(node.prisma, id);
        expect(row.phrase).toBeNull();
        expect(row.questions).toBeNull();
        const dump = JSON.stringify(row.decision);
        expect(dump).not.toMatch(/LEAK_/);
      }
      expect((await rowOf(node.prisma, ids[1])).decision).toEqual({ behavior: 'allow', q: 1, reason: 'run_ended', answers: [{ q: 0, picks: [1] }, 'str', 5, null] });
      expect((await rowOf(node.prisma, ids[6])).decision).toEqual({ behavior: 'deny' });
      expect(await node.repository.stripStaleDecisionTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(0); // idempotent
      expect(await node.repository.nullStaleTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(0);
    });

    it('a second sweeper run touches 0 rows, and each backstop statement handles at most one batch per call', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const seed = await insertRequest(node, owner, { phrase: 'BULK_PHRASE' });
      await node.prisma.$executeRaw`UPDATE live_requests SET state = 'answered', decision = ${JSON.stringify({ behavior: 'allow', message: 'BULK_MSG' })}::jsonb WHERE id = ${seed.id}`;
      await backdateCreated(node.prisma, seed.id, 2 * 24 * 3600);
      const extra = LIVE_STALE_TEXT_BATCH + 20;
      await node.prisma.$executeRaw`
        INSERT INTO live_requests (id, tenant_id, run_id, user_id, credential_id, kind, tu, h, hash, risk, tool, phrase, questions,
                                   state, answerable, decision, expires_at, created_at)
        SELECT gen_random_uuid()::text, tenant_id, run_id, user_id, credential_id, kind, NULL, NULL, hash, risk, tool, phrase, questions,
               state, answerable, decision, expires_at, created_at
          FROM live_requests, generate_series(1, ${extra}) WHERE id = ${seed.id}`;
      const total = extra + 1;
      const dirty = () => node.prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM live_requests WHERE run_id = ${owner.run.id} AND (phrase IS NOT NULL OR decision ? 'message')`;

      expect(await node.repository.nullStaleTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(LIVE_STALE_TEXT_BATCH);
      expect(await node.repository.stripStaleDecisionTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(LIVE_STALE_TEXT_BATCH);
      expect(await node.repository.nullStaleTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(total - LIVE_STALE_TEXT_BATCH);
      expect(await node.repository.stripStaleDecisionTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(total - LIVE_STALE_TEXT_BATCH);
      expect(Number((await dirty())[0].n)).toBe(0);
      // the run is clean: another sweeper tick touches 0 rows
      expect(await node.repository.nullStaleTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(0);
      expect(await node.repository.stripStaleDecisionTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS)).toBe(0);
      const second = await node.sweeper.runOnce();
      expect(second.textsCleared).toBe(0);
    });

    it('the partial index covers exactly the rows that may still hold a text (ALY-268.9)', async () => {
      const rows = await node.prisma.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE indexname = 'live_requests_stale_text_idx'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].indexdef).toMatch(/\(created_at\) WHERE/);
    });

    it('a row younger than 24 h keeps its texts', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner, { phrase: 'KEEP' });
      await backdateCreated(node.prisma, row.id, 23 * 3600);
      await node.sweeper.runOnce();
      expect((await rowOf(node.prisma, row.id)).phrase).toBe('KEEP');
    });

    it('findForWait: past_expiry follows expires_at by the database clock; a foreign tenant or id reads nothing', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner);
      expect((await node.repository.findForWait(owner.user.tenantId, row.id))?.past_expiry).toBe(false);
      await setExpiry(node.prisma, row.id, -1);
      expect((await node.repository.findForWait(owner.user.tenantId, row.id))?.past_expiry).toBe(true);
      expect(await node.repository.findForWait('other-tenant', row.id)).toBeNull();
      expect(await node.repository.findForWait(owner.user.tenantId, randomUUID())).toBeNull();
    });

    it('requirePastExpiry: a request before expires_at is not expired, after it is (texts nulled, audit expired)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const row = await insertRequest(node, owner);
      expect(await node.service.expireStale(owner.user.tenantId, row.id)).toBeNull();
      expect((await rowOf(node.prisma, row.id)).state).toBe('pending');
      await setExpiry(node.prisma, row.id, -1);
      expect((await node.service.expireStale(owner.user.tenantId, row.id))?.state).toBe('expired');
      expect(await rowOf(node.prisma, row.id)).toMatchObject({ phrase: null });
      expect(await events(row.id)).toEqual(['expired']);
    });

    it('createRequest stores decision = {openSeq} from agent_runs.last_seq; findOpenRun returns it as a number and refuses foreign and ended runs', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const run = await node.repository.findOpenRun(owner.user.tenantId, owner.user.userId, owner.run.id);
      expect(run).toEqual({ id: owner.run.id, last_seq: 1 });
      expect(typeof run?.last_seq).toBe('number');
      const row = await insertRequest(node, owner, { openSeq: run?.last_seq });
      expect(row.decision).toEqual({ openSeq: 1 });
      const noSeq = await insertRequest(node, owner);
      expect(noSeq.decision).toBeNull();
      expect(await node.repository.findOpenRun(owner.user.tenantId, 'someone-else', owner.run.id)).toBeNull();
      expect(await node.repository.findOpenRun('other-tenant', owner.user.userId, owner.run.id)).toBeNull();
      const ended = await seedRun(node.prisma, { tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: owner.user.credentialId, receivedAt: new Date(), endedAt: new Date() });
      expect(await node.repository.findOpenRun(owner.user.tenantId, owner.user.userId, ended.id)).toBeNull();
    });

    it('terminate: stop ends every pending request of the run only; left_waiting_input ends a request only for a seq above its open seq', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const other = await seedOwner(node.prisma, tracker);
      const a = await insertRequest(node, owner, { openSeq: 1, h: hex64() });
      const b = await insertRequest(node, owner, { openSeq: 1 });
      const foreign = await insertRequest(node, other, { openSeq: 1 });
      await node.service.terminate(owner.run.id, 'left_waiting_input', undefined, undefined, 1);
      expect((await rowOf(node.prisma, a.id)).state).toBe('pending'); // an event that was already in flight cannot end it
      await node.service.terminate(owner.run.id, 'left_waiting_input', undefined, undefined, 2);
      expect([(await rowOf(node.prisma, a.id)).state, (await rowOf(node.prisma, b.id)).state]).toEqual(['terminal', 'terminal']);
      expect((await rowOf(node.prisma, a.id)).decision).toEqual({ reason: 'left_waiting_input' });
      expect(await events(a.id)).toEqual(['terminal']);
      const c = await insertRequest(node, owner);
      await node.service.terminate(owner.run.id, 'stop');
      expect((await rowOf(node.prisma, c.id)).state).toBe('terminal');
      expect((await rowOf(node.prisma, foreign.id)).state).toBe('pending');
      expect((await node.repository.findPendingByRun(other.run.id)).map((r) => r.id)).toEqual([foreign.id]);
    });
  });

  describe('AC-11 cmd_end termination by tu and by h (real service, findPendingByRun)', () => {
    const questionDto = (owner: Owner, over: Record<string, unknown> = {}) =>
      openDto(owner, { kind: 'question', tool: 'AskUserQuestion', phrase: undefined, questions: [{ question: 'Which one?', options: [{ label: 'a' }] }], ...over });
    const openQuestion = async (owner: Owner, over: Record<string, unknown> = {}) => {
      const dto = questionDto(owner, over) as { hash: string };
      const opened = await node.service.open(owner.principal, dto as never);
      expect(opened.answerable).toBe(true);
      return { id: opened.id, hash: dto.hash };
    };
    const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

    it('a pending question is terminated by cmd_end h (reason cmd_end, audit terminal, texts nulled); a different h does not', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const q = await openQuestion(owner);
      expect((await node.repository.findPendingByRun(owner.run.id)).map((r) => r.id)).toEqual([q.id]);
      expect((await rowOf(node.prisma, q.id)).questions).not.toBeNull();
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, hex64(), 2, iso());
      expect((await rowOf(node.prisma, q.id)).state).toBe('pending');
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, q.hash, 2, iso());
      expect(await rowOf(node.prisma, q.id)).toMatchObject({ state: 'terminal', questions: null, phrase: null, decision: { reason: 'cmd_end' } });
      expect(await events(q.id)).toEqual(['opened', 'terminal']);
      expect(await node.repository.findPendingByRun(owner.run.id)).toEqual([]);
    });

    it('an h cmd_end with seq <= openSeq, or an `at` older than created_at - 5 s, does not end a new request; a tu match does', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const q = await openQuestion(owner, { tu: 'tu-cmd-end' });
      const created = (await node.repository.findById(owner.user.tenantId, q.id))!.created_at.getTime();
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, q.hash, 1, iso()); // seq == openSeq (1)
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, q.hash, undefined, iso()); // no seq
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, q.hash, 5, new Date(created - 60_000).toISOString()); // an older call
      expect((await rowOf(node.prisma, q.id)).state).toBe('pending');
      expect(await events(q.id)).toEqual(['opened']);
      // a tool_use_id names one call: it ends it unconditionally, whatever seq and time
      await node.service.terminate(owner.run.id, 'cmd_end', 'tu-cmd-end', undefined, 0, new Date(created - 60_000).toISOString());
      expect(await rowOf(node.prisma, q.id)).toMatchObject({ state: 'terminal', decision: { reason: 'cmd_end' } });
    });

    it('a request without an open seq is never ended by h; the 5 s allowance boundary holds on the database created_at', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const noSeq = await insertRequest(node, owner, { h: hex64() });
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, noSeq.h as string, 9, iso());
      expect((await rowOf(node.prisma, noSeq.id)).state).toBe('pending');
      const edge = await insertRequest(node, owner, { h: hex64(), openSeq: 1 });
      const created = (await node.repository.findById(owner.user.tenantId, edge.id))!.created_at.getTime();
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, edge.h as string, 2, new Date(created - 6000).toISOString());
      expect((await rowOf(node.prisma, edge.id)).state).toBe('pending');
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, edge.h as string, 2, new Date(created - 4000).toISOString());
      expect((await rowOf(node.prisma, edge.id)).state).toBe('terminal');
    });

    it('cross-run isolation: the same h on another run (same user) or another user is not ended by this run\'s cmd_end', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const secondRun = await ownerWithRun(node.prisma, owner.user);
      const other = await seedOwner(node.prisma, tracker);
      const shared = hex64();
      const mine = await insertRequest(node, owner, { h: shared, hash: shared, openSeq: 1 });
      const sameUserOtherRun = await insertRequest(node, secondRun, { h: shared, hash: shared, openSeq: 1 });
      const otherUser = await insertRequest(node, other, { h: shared, hash: shared, openSeq: 1 });
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, shared, 2, iso());
      expect((await rowOf(node.prisma, mine.id)).state).toBe('terminal');
      expect((await rowOf(node.prisma, sameUserOtherRun.id)).state).toBe('pending');
      expect((await rowOf(node.prisma, otherUser.id)).state).toBe('pending');
      // a run id of another user cannot reach this user's requests either
      await node.service.terminate(other.run.id, 'stop');
      expect((await rowOf(node.prisma, sameUserOtherRun.id)).state).toBe('pending');
      expect((await rowOf(node.prisma, otherUser.id)).state).toBe('terminal');
    });
  });

  describe('ALY-268.12 optional `after` on the open (decision.openAfter)', () => {
    const decisionOf = async (id: string) => (await rowOf(node.prisma, id)).decision as Record<string, unknown>;
    const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
    const questionDto = (owner: Owner, over: Record<string, unknown> = {}) =>
      openDto(owner, { kind: 'question', tool: 'AskUserQuestion', phrase: undefined, questions: [{ question: 'Which?', options: [{ label: 'a' }] }], ...over });

    it('open with after=N persists decision.openAfter=N next to openSeq; without it there is no openAfter key', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const withAfter = await node.service.open(owner.principal, openDto(owner, { after: 7 }));
      const without = await node.service.open(owner.principal, openDto(owner));
      expect(await decisionOf(withAfter.id)).toEqual({ openSeq: 1, openAfter: 7 });
      expect(await decisionOf(without.id)).toEqual({ openSeq: 1 });
      expect(await decisionOf(without.id)).not.toHaveProperty('openAfter');
    });

    it.each([
      ['permission', (o: Owner, over: Record<string, unknown>) => openDto(o, over)],
      ['question', questionDto],
    ] as const)('%s: cmd_end by h with seq <= after does not end it, seq > after ends it even with an old `at`', async (_kind, build) => {
      const owner = await seedOwner(node.prisma, tracker);
      const dto = build(owner, { after: 10 }) as { hash: string };
      const opened = await node.service.open(owner.principal, dto as never);
      expect(opened.answerable).toBe(true);
      const old = new Date(Date.now() - 3_600_000).toISOString();
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, dto.hash, 10, iso());
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, dto.hash, 3, iso());
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, dto.hash, undefined, iso());
      expect((await rowOf(node.prisma, opened.id)).state).toBe('pending');
      await node.service.terminate(owner.run.id, 'cmd_end', undefined, dto.hash, 11, old);
      expect(await rowOf(node.prisma, opened.id)).toMatchObject({ state: 'terminal', decision: { reason: 'cmd_end' } });
      expect(await events(opened.id)).toEqual(['opened', 'terminal']);
    });

    it('an idempotent replay with another `after` keeps the first request and its openAfter', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const dto = openDto(owner, { tu: 'tu-after', after: 5 }) as { hash: string };
      const first = await node.service.open(owner.principal, dto as never);
      const again = await node.service.open(owner.principal, { ...dto, after: 99 } as never);
      expect(again.id).toBe(first.id);
      expect(await decisionOf(first.id)).toEqual({ openSeq: 1, openAfter: 5 });
      expect(await requestCount([owner.run.id])).toBe(1);
    });

    it('after / openAfter never reach the open result, the request event, the wait result or the owner read', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const opened = await node.service.open(owner.principal, openDto(owner, { after: 424243 }));
      const row = (await node.repository.findById(owner.user.tenantId, opened.id))!;
      const publishedOpen = node.events.opened_.filter((e) => e.event.id === opened.id).map((e) => e.event);
      expect(publishedOpen).toHaveLength(1);
      const read = await node.reader.list(owner.caller, owner.run.id);
      await node.service.decide(owner.caller, opened.id, decisionBody(node, row, { behavior: 'allow' }) as never, null);
      const waited = await node.service.wait(owner.principal, opened.id);
      const changed = node.events.changed.filter((e) => e.change.id === opened.id).map((e) => e.change);
      for (const body of [opened, publishedOpen, read, waited, changed]) {
        const dump = JSON.stringify(body);
        for (const leak of ['after', 'openAfter', 'openSeq', '424243']) expect([leak, dump.includes(leak)]).toEqual([leak, false]);
      }
    });
  });

  describe('AC-13 / AC-24 Detailed Live off', () => {
    it('the sweeper nulls the texts of pending rows of an owner whose Detailed Live is off and makes them not answerable; audit rows stay', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const pending = await insertRequest(node, owner, { phrase: 'PRIVATE' });
      const answered = await insertRequest(node, owner, { phrase: null });
      await node.repository.transition({ tenantId: owner.user.tenantId, id: answered.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow' } });
      await node.repository.appendAudit({
        id: randomUUID(), tenantId: owner.user.tenantId, requestId: pending.id, runId: owner.run.id, event: 'opened', actorKind: 'plugin', actorUserId: null,
        clientKind: 'plugin', device: null, latencyMs: null, tool: 'Bash', risk: 'normal', inputHash: pending.hash, phraseHash: hex64(), decisionSummary: null, credentialId: null,
      });
      await node.prisma.userSettings.upsert({ where: { user_id: owner.user.userId }, create: { user_id: owner.user.userId, detailed_live: false }, update: { detailed_live: false } });
      await node.sweeper.runOnce();
      expect(await rowOf(node.prisma, pending.id)).toMatchObject({ state: 'pending', phrase: null, questions: null, answerable: false });
      expect((await rowOf(node.prisma, answered.id)).state).toBe('answered'); // non-pending rows are left alone by this path
      expect(await events(pending.id)).toEqual(['opened']);
      // and a decision on it is refused: not answerable
      expect(await outcome(node.service.decide(owner.caller, pending.id, decisionBody(node, pending, { behavior: 'allow' }) as never, null))).toBe('ERR:409:not_answerable');
    });

    it('turning it off through the settings repository purges pending texts, answerable and the typed decision texts in one transaction', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const pending = await insertRequest(node, owner, { phrase: 'PRIVATE', questions: [{ question: 'PQ', options: [] }] });
      const answered = await insertRequest(node, owner, { phrase: null });
      await node.repository.transition({
        tenantId: owner.user.tenantId, id: answered.id, from: ['pending'], to: 'answered',
        decision: { behavior: 'allow', message: 'TYPED', answers: [{ q: 0, picks: [0], other: 'TYPED2' }] },
      });
      await node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: false });
      expect(await rowOf(node.prisma, pending.id)).toMatchObject({ state: 'pending', phrase: null, questions: null, answerable: false });
      expect((await rowOf(node.prisma, answered.id)).decision).toEqual({ behavior: 'allow', answers: [{ q: 0, picks: [0] }] });
    });

    it('rollback: when a later statement of the off transaction fails nothing of it is kept (flag, pending texts)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      await node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: true });
      const pending = await insertRequest(node, owner, { phrase: 'STAYS' });
      const probe = await insertRequest(node, owner, { phrase: null, tool: 'Ly10RollbackProbe' });
      await node.repository.transition({ tenantId: owner.user.tenantId, id: probe.id, from: ['pending'], to: 'answered', decision: { behavior: 'allow', message: 'TYPED' } });
      await node.prisma.$executeRawUnsafe(`CREATE FUNCTION public.ly10_probe_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.tool = 'Ly10RollbackProbe' THEN RAISE EXCEPTION 'ly10 probe'; END IF; RETURN NEW; END $$`);
      await node.prisma.$executeRawUnsafe('CREATE TRIGGER ly10_probe BEFORE UPDATE ON public.live_requests FOR EACH ROW EXECUTE FUNCTION public.ly10_probe_fail()');
      try {
        await expect(node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: false })).rejects.toThrow();
      } finally {
        await node.prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS ly10_probe ON public.live_requests');
        await node.prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS public.ly10_probe_fail()');
      }
      expect(await node.settings.findDetailedLive(owner.user.userId)).toBe(true);
      expect(await rowOf(node.prisma, pending.id)).toMatchObject({ phrase: 'STAYS', answerable: true });
      expect((await rowOf(node.prisma, probe.id)).decision).toMatchObject({ message: 'TYPED' });
    });

    it('deterministic order: an open that locked the setting and inserted its texts commits first, then the off purges them', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      let off: Promise<unknown> | undefined;
      let blocked = false;
      let id = '';
      await node.prisma.$transaction(async (tx) => {
        expect(await node.repository.findOpenRun(owner.user.tenantId, owner.user.userId, owner.run.id, tx)).not.toBeNull();
        expect(await node.repository.lockDetailedLive(owner.user.userId, tx)).toBe(true);
        id = (await insertRequest({ repository: { createRequest: (input: never) => node.repository.createRequest(input, tx) } as never }, owner, { phrase: 'RACING' })).id;
        off = node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: false });
        // the off must be waiting on the open's locks, not racing past them
        for (let i = 0; i < 200 && !blocked; i++) {
          const waiting = await node.prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
          blocked = waiting[0].n > 0;
          if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25));
        }
      });
      expect(blocked).toBe(true);
      await off;
      expect(await rowOf(node.prisma, id)).toMatchObject({ state: 'pending', phrase: null, questions: null, answerable: false });
      expect(await node.settings.findDetailedLive(owner.user.userId)).toBe(false);
    });

    it('race: an open against the off, many times with fresh users: no deadlock and never a committed text after the off', async () => {
      for (let i = 0; i < 12; i++) {
        const owner = await seedOwner(node.prisma, tracker);
        const [opened] = await Promise.all([
          node.service.open(owner.principal, openDto(owner)),
          node.settings.upsertWithDetailedLive(owner.user.userId, { detailedLive: false }),
        ]);
        const stored = await rowOf(node.prisma, opened.id);
        expect(stored.phrase).toBeNull();
        expect(stored.answerable).toBe(false);
        expect(stored.state).toBe('pending');
      }
    });
  });

  describe('AC-03, AC-04, AC-05 the open limits', () => {
    it('answerable only while the pending caps (3 per run, 3 per user) and the texts gate allow; the 7th open in a minute is 429', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const results = [];
      for (let i = 0; i < LIVE_OPEN_LIMITS.opensPerMinute; i++) results.push(await node.service.open(owner.principal, openDto(owner)));
      expect(results.map((r) => r.answerable)).toEqual([true, true, true, false, false, false]);
      for (const r of results.slice(3)) expect(await rowOf(node.prisma, r.id)).toMatchObject({ phrase: null, questions: null });
      expect(await rowOf(node.prisma, results[0].id)).toMatchObject({ phrase: 'Read a file' });
      for (const r of results) expect(await events(r.id)).toEqual(['opened']);
      expect(await outcome(node.service.open(owner.principal, openDto(owner)))).toBe('ERR:429:rate_limited');
      expect(await requestCountForRun(owner.run.id)).toBe(6);
    });

    it('the per-user cap spans runs: a second run of the same user is not answerable once three are pending', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const second = await ownerWithRun(node.prisma, owner.user);
      for (let i = 0; i < 3; i++) expect((await node.service.open(owner.principal, openDto(owner))).answerable).toBe(true);
      expect((await node.service.open(second.principal, openDto(second))).answerable).toBe(false);
      const other = await seedOwner(node.prisma, tracker);
      expect((await node.service.open(other.principal, openDto(other))).answerable).toBe(true); // another user is not capped
    });

    it('the circuit breaker: three answerable requests that expired unseen make the next open not answerable', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 3; i++) {
        const row = await insertRequest(node, owner);
        await setExpiry(node.prisma, row.id, -5); // still `pending` in the table but past its expiry: counts as expired unseen
      }
      const opened = await node.service.open(owner.principal, openDto(owner));
      expect(opened.answerable).toBe(false);
      expect(await rowOf(node.prisma, opened.id)).toMatchObject({ phrase: null, answerable: false });
      // swept requests count too (state expired within the window)
      const fresh = await seedOwner(node.prisma, tracker);
      for (let i = 0; i < 3; i++) {
        const row = await insertRequest(node, fresh);
        await node.repository.transition({ tenantId: fresh.user.tenantId, id: row.id, from: ['pending'], to: 'expired', decision: { reason: 'expired' } });
      }
      expect((await node.service.open(fresh.principal, openDto(fresh))).answerable).toBe(false);
    });

    it('idempotent open: the same (tu, hash) is the same request, written once; another hash for the same tu is 409 hash_conflict', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const dto = openDto(owner, { tu: 'tu-same' }) as { hash: string };
      const first = await node.service.open(owner.principal, dto as never);
      const again = await node.service.open(owner.principal, dto as never);
      // ALY-289.2: `created` is true on the opening call and false on a replay; everything else is the same request
      expect(again).toEqual({ ...first, created: false });
      expect(await requestCountForRun(owner.run.id)).toBe(1);
      expect(await events(first.id)).toEqual(['opened']);
      expect(node.events.opened_.filter((e) => e.event.id === first.id)).toHaveLength(1); // published once, not on the replay
      expect(await outcome(node.service.open(owner.principal, openDto(owner, { tu: 'tu-same', hash: hex64() })))).toBe('ERR:409:hash_conflict');
      // without a tu another hash is another request
      const a = await node.service.open(owner.principal, openDto(owner, { tu: undefined }));
      const b = await node.service.open(owner.principal, openDto(owner, { tu: undefined }));
      expect(a.id).not.toBe(b.id);
    });

    it('races: 6 concurrent opens give exactly 3 answerable and 3 not (one transaction at a time per user); 4 concurrent identical opens write one row', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const opened = await Promise.all(Array.from({ length: 6 }, () => node.service.open(owner.principal, openDto(owner))));
      expect(tally(opened.map((o) => String(o.answerable)))).toEqual({ true: 3, false: 3 });
      expect(await requestCountForRun(owner.run.id)).toBe(6);
      const audits = await auditCountForRun(owner.run.id);
      expect(audits).toBe(6);

      const solo = await seedOwner(node.prisma, tracker);
      const dto = openDto(solo, { tu: 'tu-dup' });
      const same = await Promise.all(Array.from({ length: 4 }, () => node.service.open(solo.principal, dto)));
      expect(new Set(same.map((o) => o.id)).size).toBe(1);
      expect(await requestCountForRun(solo.run.id)).toBe(1);
    });

    it('a foreign or ended run cannot be opened on (run_not_found), and no key / no Detailed Live reads as not answerable', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const other = await seedOwner(node.prisma, tracker);
      expect(await outcome(node.service.open(owner.principal, openDto(other)))).toBe('ERR:404:run_not_found');
      const keyless = await createNode({ nonceKey: undefined });
      try {
        const opened = await keyless.service.open(owner.principal, openDto(owner));
        expect(opened.answerable).toBe(false);
        expect(await rowOf(node.prisma, opened.id)).toMatchObject({ phrase: null });
      } finally {
        await keyless.close();
      }
      await node.settings.upsertWithDetailedLive(other.user.userId, { detailedLive: false });
      const off = await node.service.open(other.principal, openDto(other));
      expect(off.answerable).toBe(false);
      expect(await rowOf(node.prisma, off.id)).toMatchObject({ phrase: null, answerable: false });
    });
  });

  describe('ALY-268.13 open by session_hash (exactly one of run_id / session_hash)', () => {
    const bySession = (owner: Owner, hash: string, over: Record<string, unknown> = {}) => openDto(owner, { run_id: undefined, session_hash: hash, ...over });
    /** The full error as the client sees it: status and body. Every miss must be byte-identical. */
    const failure = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
        return 'OK';
      } catch (error) {
        const e = error as { getStatus: () => number; getResponse: () => unknown };
        return `${e.getStatus()} ${JSON.stringify(e.getResponse())}`;
      }
    };

    it('opens on the caller\'s own open run, binds run, idempotency and audit to the resolved run, and replays to the same request', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const reqHash = hex64();
      const dto = bySession(owner, owner.run.hash, { tu: 'tu-hash', hash: reqHash });
      const first = await node.service.open(owner.principal, dto);
      const again = await node.service.open(owner.principal, dto);
      expect(again.id).toBe(first.id);
      expect(Object.keys(first).sort()).toEqual(['answerable', 'created', 'expiresAt', 'id']);
      expect((await node.repository.findById(owner.user.tenantId, first.id))?.run_id).toBe(owner.run.id);
      expect(await requestCount([owner.run.id])).toBe(1);
      expect((await auditOf(node.prisma, first.id)).map((r) => r.event)).toEqual(['opened']);
      // the same request is reachable by run_id too (idempotency key (run, tu, kind))
      expect((await node.service.open(owner.principal, openDto(owner, { tu: 'tu-hash', hash: reqHash }))).id).toBe(first.id);
      const stored = JSON.stringify(await node.prisma.$queryRaw`SELECT * FROM live_requests WHERE id = ${first.id}`);
      expect(stored).not.toContain(owner.run.hash);
    });

    it('unknown hash, another user\'s session (same tenant, same hash value), another tenant, a closed run and a foreign credential: the same 404 run_not_found body', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const stranger = await seedOwner(node.prisma, tracker);
      // same hash value on a run of another user in ANOTHER tenant, and on a run of another user of the SAME tenant (principal reused with the owner's tenant)
      const shared = hex64();
      await seedRun(node.prisma, { tenantId: stranger.user.tenantId, userId: stranger.user.userId, credentialId: stranger.user.credentialId, receivedAt: new Date(), hash: shared });
      await seedRun(node.prisma, { tenantId: owner.user.tenantId, userId: stranger.user.userId, credentialId: stranger.user.credentialId, receivedAt: new Date(), hash: shared });
      const closed = await seedRun(node.prisma, { tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: owner.user.credentialId, receivedAt: new Date(), endedAt: new Date() });
      const rebound = await seedRun(node.prisma, { tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: stranger.user.credentialId, receivedAt: new Date() });
      const misses = [
        await failure(node.service.open(owner.principal, bySession(owner, hex64()))),
        await failure(node.service.open(owner.principal, bySession(owner, shared))),
        await failure(node.service.open({ ...stranger.principal, tenantId: owner.user.tenantId }, bySession(owner, owner.run.hash))),
        await failure(node.service.open(stranger.principal, bySession(owner, owner.run.hash))),
        await failure(node.service.open(owner.principal, bySession(owner, closed.hash))),
        await failure(node.service.open(owner.principal, bySession(owner, rebound.hash))),
        await failure(node.service.open(owner.principal, openDto(owner, { run_id: randomUUID() }))),
      ];
      expect(misses[0]).toMatch(/^404 /);
      expect(misses[0]).toContain('run_not_found');
      expect(new Set(misses).size).toBe(1);
      // a user of the same tenant opening with the owner's hash learns nothing either, and nothing was written
      expect(await requestCount([owner.run.id, closed.id, rebound.id])).toBe(0);
      // the hash of the owner's open run works for the owner
      await expect(node.service.open(owner.principal, bySession(owner, owner.run.hash))).resolves.toMatchObject({ answerable: true });
    });

    it('several open runs sharing a hash (other agent kinds): the most recently active open one wins, never a closed one', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const hash = hex64();
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const base = { tenantId: owner.user.tenantId, userId: owner.user.userId, credentialId: owner.user.credentialId, hash };
      const older = await seedRun(node.prisma, { ...base, receivedAt: at(30), lastEventAt: at(20), kind: 'codex' });
      const newest = await seedRun(node.prisma, { ...base, receivedAt: at(30), lastEventAt: at(1), kind: 'opencode' });
      await seedRun(node.prisma, { ...base, receivedAt: at(30), lastEventAt: at(0), endedAt: at(0), kind: 'pi' });
      const first = await node.service.open(owner.principal, bySession(owner, hash));
      expect((await node.repository.findById(owner.user.tenantId, first.id))?.run_id).toBe(newest.id);
      // once the newest closes, the older open one is the answer
      await node.prisma.agentRun.update({ where: { id: newest.id }, data: { ended_at: new Date(), end_reason: 'other', state: 'ended' } });
      const second = await node.service.open(owner.principal, bySession(owner, hash, { tu: 'tu-two' }));
      expect((await node.repository.findById(owner.user.tenantId, second.id))?.run_id).toBe(older.id);
    });

    it('both fields or neither is 400 invalid_request and writes nothing; the owner and another user cannot tell a hash exists', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      expect(await outcome(node.service.open(owner.principal, bySession(owner, owner.run.hash, { run_id: owner.run.id })))).toBe('ERR:400:invalid_request');
      expect(await outcome(node.service.open(owner.principal, bySession(owner, undefined as never)))).toBe('ERR:400:invalid_request');
      expect(await requestCount([owner.run.id])).toBe(0);
    });
  });

  const requestCountForRun = (runId: string) => requestCount([runId]);
  const auditCountForRun = (runId: string) => auditCount([runId]);
});
