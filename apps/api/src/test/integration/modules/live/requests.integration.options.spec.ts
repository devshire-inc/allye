import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import {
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
  seedOwner,
  testDatabaseUrl,
  type AgentRunsSeedTracker,
  type Owner,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-289.4 on real PostgreSQL: the database half of AC-17 (the audit columns written by an accepted decision, and the CHECKs that
 * refuse a wrong shape) and the live_requests.options CHECK (AC-21). Direct SQL runs inside a transaction that is always rolled
 * back, so the append-only audit table is never left with a stray row. Skipped locally without OAUTH_DATABASE_URL, failed in CI
 * without it; a skipped run is never evidence.
 */
describeDb('ALY-289.4 live request options: audit columns and CHECKs on PostgreSQL (CI-only)', () => {
  let node: RequestsNode;
  let tracker: AgentRunsSeedTracker;
  let client: Client;

  beforeAll(async () => {
    await applyDbObjects();
    node = await createNode();
    client = new Client({ connectionString: testDatabaseUrl() });
    await client.connect();
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupLiveSeeds(node.prisma, tracker);
  });
  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await node?.close();
  });

  const OFFERED = ['allow_once', 'allow_session', 'allow_always', 'deny'];

  type Cols = { event?: string; option_id?: string | null; option_scope?: string | null; auth_time?: number | null };

  /** One audit INSERT inside a rolled-back transaction: resolves with the SQLSTATE and constraint, or the inserted row. */
  async function tryAudit(owner: Owner, requestId: string, cols: Cols): Promise<{ code?: string; constraint?: string; row?: Record<string, unknown> }> {
    const c = { event: 'answered', option_id: null, option_scope: null, auth_time: null, ...cols };
    await client.query('BEGIN');
    try {
      const result = await client.query(
        `INSERT INTO live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, tool, risk, input_hash, decision_summary, option_id, option_scope, auth_time)
         VALUES ($1, $2, $3, $4, 1, $5, 'user', 'Bash', 'normal', $6, 'allow', $7, $8, $9) RETURNING option_id, option_scope, auth_time, decision_summary`,
        [randomUUID(), owner.user.tenantId, requestId, owner.run.id, c.event, hex64(), c.option_id, c.option_scope, c.auth_time],
      );
      return { row: result.rows[0] };
    } catch (error) {
      const e = error as { code?: string; constraint?: string };
      return { code: e.code, constraint: e.constraint };
    } finally {
      await client.query('ROLLBACK');
    }
  }

  const seeded = async () => {
    const owner = await seedOwner(node.prisma, tracker);
    const request = await insertRequest(node, owner, { options: OFFERED });
    return { owner, request };
  };

  describe('AC-17 an accepted decision writes the audit columns', () => {
    it.each([
      ['allow_once', 'once', 'allow'],
      ['allow_session', 'session', 'allow'],
      ['allow_always', 'persistent', 'allow'],
      ['deny', 'once', 'deny'],
    ])('option %s: the answered row holds option_id, option_scope %s, the request risk, auth_time > 0 and summary %s with no text', async (option, scope, summary) => {
      const owner = await seedOwner(node.prisma, tracker);
      const req = await insertRequest(node, owner, { options: OFFERED, risk: 'high' });
      const authTime = freshAuthTime();
      const caller = { ...owner.caller, authTime };
      expect(await outcome(node.service.decide(caller, req.id, decisionBody(node, req, { option }) as never, 'My Phone'))).toBe(`OK:{"id":"${req.id}","state":"answered"}`);
      const audit = await auditOf(node.prisma, req.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ event: 'answered', option_id: option, option_scope: scope, risk: 'high', decision_summary: summary });
      expect(audit[0].auth_time).toBe(authTime);
      expect(audit[0].auth_time).toBeGreaterThan(0);
      const text = await node.prisma.$queryRaw<Array<{ dump: string }>>`SELECT row_to_json(a)::text AS dump FROM live_request_audit a WHERE request_id = ${req.id}`;
      expect(text[0].dump).not.toContain('Yes');
      expect(text[0].dump).not.toContain('No');
    });

    it('every other event and a question answer leave option_id, option_scope and auth_time null', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const req = await insertRequest(node, owner, { options: OFFERED });
      await node.service.decide(owner.caller, req.id, decisionBody(node, req, { option: 'allow_session' }) as never, null);
      await node.service.ack(owner.principal, req.id);
      const cancelled = await insertRequest(node, owner, { options: OFFERED });
      await node.service.cancel(owner.principal, cancelled.id);
      const expired = await insertRequest(node, owner, { options: OFFERED });
      await node.prisma.$executeRaw`UPDATE live_requests SET expires_at = timezone('utc', now()) - interval '5 seconds' WHERE id = ${expired.id}`;
      await node.service.wait(owner.principal, expired.id);
      const question = await insertRequest(node, owner, { kind: 'question', tool: 'AskUserQuestion', phrase: null, questions: [{ question: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }] });
      await node.service.decide(owner.caller, question.id, decisionBody(node, question, { answers: [{ q: 0, picks: [0] }] }) as never, null);

      const all = [...(await auditOf(node.prisma, req.id)), ...(await auditOf(node.prisma, cancelled.id)), ...(await auditOf(node.prisma, expired.id))];
      expect(all.map((r) => r.event).sort()).toEqual(['answered', 'delivered', 'expired', 'terminal']);
      for (const row of all.filter((r) => r.event !== 'answered')) {
        expect(row).toMatchObject({ option_id: null, option_scope: null, auth_time: null });
      }
      const [qa] = (await auditOf(node.prisma, question.id)).filter((r) => r.event === 'answered');
      expect(qa).toMatchObject({ option_id: null, option_scope: null });
    });
  });

  describe('AC-17 / AC-21 the audit CHECKs refuse a wrong shape', () => {
    it('accepts an answered row with allow_once / once and auth_time > 0', async () => {
      const { owner, request } = await seeded();
      const result = await tryAudit(owner, request.id, { option_id: 'allow_once', option_scope: 'once', auth_time: 1 });
      expect(result.code).toBeUndefined();
      expect(result.row).toMatchObject({ option_id: 'allow_once', option_scope: 'once' });
      expect(Number(result.row?.auth_time)).toBe(1);
    });

    it('accepts an answered row with no option and no auth_time (a legacy-style row)', async () => {
      const { owner, request } = await seeded();
      expect((await tryAudit(owner, request.id, {})).code).toBeUndefined();
    });

    it.each([
      ['a bad (id, scope) pair', { option_id: 'allow_once', option_scope: 'persistent' }, 'live_request_audit_option_pair_check'],
      ['a bad pair the other way (allow_always / once)', { option_id: 'allow_always', option_scope: 'once' }, 'live_request_audit_option_pair_check'],
      ['an option_id outside the closed list', { option_id: 'allow_everything', option_scope: 'once' }, 'live_request_audit_option_id_check'],
      ['an option_scope outside the closed list (the pair check reports first)', { option_id: 'deny', option_scope: 'forever' }, 'live_request_audit_option_pair_check'],
      ['a half pair (id without scope)', { option_id: 'deny', option_scope: null }, 'live_request_audit_option_pair_check'],
      ['a half pair (scope without id)', { option_id: null, option_scope: 'once' }, 'live_request_audit_option_pair_check'],
      ['a half pair on an answered event (id with scope NULL, NULL-safe)', { event: 'answered', option_id: 'allow_always', option_scope: null }, 'live_request_audit_option_pair_check'],
      ['a half pair on an answered event (scope with id NULL, NULL-safe)', { event: 'answered', option_id: null, option_scope: 'persistent' }, 'live_request_audit_option_pair_check'],
      ['auth_time on an opened event', { event: 'opened', auth_time: 100 }, 'live_request_audit_auth_time_check'],
      ['auth_time on a delivered event', { event: 'delivered', auth_time: 100 }, 'live_request_audit_auth_time_check'],
      ['option_id with no scope on a non-answered event', { event: 'expired', option_id: 'deny', option_scope: null }, 'live_request_audit_option_event_check'],
      ['option_scope with no id on a non-answered event', { event: 'expired', option_id: null, option_scope: 'once' }, 'live_request_audit_option_event_check'],
      ['auth_time = 0', { auth_time: 0 }, 'live_request_audit_auth_time_check'],
      ['a negative auth_time', { auth_time: -5 }, 'live_request_audit_auth_time_check'],
      ['option_id on an opened event', { event: 'opened', option_id: 'allow_once', option_scope: 'once' }, 'live_request_audit_option_event_check'],
      ['option_id on a delivered event', { event: 'delivered', option_id: 'deny', option_scope: 'once' }, 'live_request_audit_option_event_check'],
      ['auth_time on a terminal event', { event: 'terminal', auth_time: 100 }, 'live_request_audit_auth_time_check'],
    ] as Array<[string, Cols, string]>)('refuses %s with 23514 %s', async (_name, cols, constraint) => {
      const { owner, request } = await seeded();
      expect(await tryAudit(owner, request.id, cols)).toEqual({ code: '23514', constraint });
    });
  });

  describe('AC-21 live_requests.options', () => {
    const updateOptions = async (id: string, literal: string): Promise<{ code?: string; constraint?: string; saved?: unknown }> => {
      await client.query('BEGIN');
      try {
        const result = await client.query(`UPDATE live_requests SET options = $1::jsonb WHERE id = $2 RETURNING options`, [literal, id]);
        return { saved: result.rows[0]?.options };
      } catch (error) {
        const e = error as { code?: string; constraint?: string };
        return { code: e.code, constraint: e.constraint };
      } finally {
        await client.query('ROLLBACK');
      }
    };

    it('refuses an object, a string and a number, and accepts an array and null', async () => {
      const { request } = await seeded();
      for (const bad of ["'{}'", '\'"x"\'', '7']) {
        expect(await updateOptions(request.id, bad.replace(/^'|'$/g, ''))).toEqual({ code: '23514', constraint: 'live_requests_options_check' });
      }
      expect(await updateOptions(request.id, '[]')).toEqual({ saved: [] });
      expect(await updateOptions(request.id, '["allow_once","deny"]')).toEqual({ saved: ['allow_once', 'deny'] });
      const nulled = await client.query(`SELECT options, options_partial FROM live_requests WHERE id = $1`, [request.id]);
      expect(nulled.rows[0].options).toEqual(OFFERED);
      expect(nulled.rows[0].options_partial).toBe(false);
    });

    it('a request opened without options stores null and options_partial false (the default)', async () => {
      const owner = await seedOwner(node.prisma, tracker);
      const legacy = await insertRequest(node, owner);
      const rows = await client.query(`SELECT options, options_partial FROM live_requests WHERE id = $1`, [legacy.id]);
      expect(rows.rows[0]).toEqual({ options: null, options_partial: false });
    });
  });
});
