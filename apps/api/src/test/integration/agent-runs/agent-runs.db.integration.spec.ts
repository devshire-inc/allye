import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { Client } from 'pg';
import { AgentRunsService, MAX_HISTORY_ROWS_PER_RUN } from '../../../modules/agent-runs/agent-runs.service.js';
import { AgentRunsRepository } from '../../../modules/agent-runs/infrastructure/agent-runs.repository.js';
import { UserSettingsService } from '../../../modules/user-settings/user-settings.service.js';
import { UserSettingsRepository } from '../../../modules/user-settings/infrastructure/user-settings.repository.js';
import { AgentRunError } from '../../../modules/agent-runs/agent-runs-errors.js';
import {
  AGENT_RUNS_SWEEPER_LOCK,
  AGENT_RUN_ACTIVE_SILENCE_MS,
  AGENT_RUN_IDLE_SILENCE_MS,
  AGENT_RUN_QUIET_SILENCE_MS,
  AGENT_RUN_RETENTION_MS,
  AGENT_HISTORY_RETENTION_MS,
} from '../../../modules/agent-runs/agent-runs.sweeper.js';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TestClock,
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  createAgentRunsWorld,
  describeDb,
  dumpTables,
  hex64,
  hostileBodies,
  ingestBody,
  locate,
  newRunTag,
  newServiceInstance,
  seedAgentUser,
  seedBindingFixtures,
  seedCredentialFor,
  seedHistory,
  seedRun,
  seedSecondCredential,
  seedSubagentRow,
  spyOnLogger,
  validMarkerEvents,
  validMarkers,
  validateBody,
  wireBody,
  wireEvent,
  type AgentRunsSeedTracker,
  type AgentRunsWorld,
  type AgentUser,
} from './agent-runs-db.harness.js';

/**
 * ALY-201.9: isolation, privacy, logging, caps, sweeper and schema proofs of the agent runs ingest on real PostgreSQL.
 * The first block needs no database and runs everywhere. The describeDb block is CI-only: skipped locally without
 * OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence. The REAL AgentRunsService,
 * AgentRunsRepository, binding service and sweeper run on a real PrismaService; the clock and the live change sink
 * are the only doubles. The CI database is built by `prisma db push`, which creates no CHECK, RLS or revoke:
 * agent-runs-apply.cjs re-applies them from the migration's own 00_schema.sql. Tokens, hashes and markers are
 * generated throwaway values and are never printed.
 */

interface AgentRunsApplyModule {
  applyAgentRuns(): Promise<{ present: boolean; changed: number; steps: string[]; error?: string }>;
  verifyAgentRuns(): Promise<string | null>;
  migrationFiles(): { schema: string; verify: string; down: string; readme: string };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const helper = require('./agent-runs-apply.cjs') as AgentRunsApplyModule;

describe('agent runs real-database suite wiring (no database)', () => {
  it('lives under integration/agent-runs and exports the harness the describeDb block uses', () => {
    expect(path.basename(__dirname)).toBe('agent-runs');
    expect(path.basename(path.dirname(__dirname))).toBe('integration');
    expect(fs.existsSync(path.join(__dirname, 'agent-runs-db.harness.ts'))).toBe(true);
    expect(typeof describeDb).toBe('function');
    expect(typeof createAgentRunsWorld).toBe('function');
    expect(typeof helper.applyAgentRuns).toBe('function');
    expect(typeof helper.verifyAgentRuns).toBe('function');
  });

  it('AC-03 (no database): every hostile marker that violates a pattern or enumeration is refused by the real pipe, and never echoed', () => {
    const tag = newRunTag();
    const bodies = hostileBodies(tag, hex64());
    expect(bodies.length).toBeGreaterThan(15);
    for (const hostile of bodies) {
      let error: unknown;
      try {
        validateBody(hostile.body);
      } catch (e) {
        error = e;
      }
      expect({ position: hostile.name, refused: error instanceof BadRequestException }).toEqual({ position: hostile.name, refused: true });
      expect(JSON.stringify((error as BadRequestException).getResponse())).not.toContain(`HOSTILE_${tag}`);
    }
  });

  it('AC-03 (no database): the pattern-valid markers pass the pipe, so only storage decides where they may land', () => {
    const tag = newRunTag();
    const clock = new TestClock();
    const dto = validateBody(wireBody(hex64(), validMarkerEvents(clock, validMarkers(tag))));
    expect(dto.events).toHaveLength(7);
  });
});

describeDb('agent runs ingest on PostgreSQL (ALY-201.9, CI-only)', () => {
  let world: AgentRunsWorld;
  let tracker: AgentRunsSeedTracker;
  let logger: ReturnType<typeof spyOnLogger>;

  const prismaOf = () => world.prisma;
  const clockOf = () => world.clock;

  beforeAll(async () => {
    const applied = await helper.applyAgentRuns();
    if (!applied.present) throw new Error(`agent runs objects could not be applied: ${applied.error ?? 'unknown error'}`);
    world = await createAgentRunsWorld();
  }, 180_000);

  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
    world.clock.set(new Date(Math.floor(Date.now() / 1000) * 1000));
    world.sink.changes.length = 0;
    world.sink.failWith = null;
    logger = spyOnLogger();
  });

  afterEach(async () => {
    logger.restore();
    await cleanupAgentRunsSeeds(world.prisma, tracker);
  });

  afterAll(async () => {
    await world?.moduleRef.close();
  });

  const runOf = (user: AgentUser, hash: string) =>
    prismaOf().agentRun.findFirstOrThrow({ where: { tenant_id: user.tenantId, user_id: user.userId, client_session_hash: hash } });
  const historyOf = (runId: string) => prismaOf().agentRunEvent.findMany({ where: { run_id: runId }, orderBy: [{ received_at: 'asc' }, { id: 'asc' }] });
  const reload = (id: string) => prismaOf().agentRun.findUniqueOrThrow({ where: { id } });
  const ago = (ms: number): Date => new Date(clockOf().now().getTime() - ms);

  // -------------------------------------------------------------------------------------------------------------
  // AC-01
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-01 happy path', () => {
    it('creates the run for the credential user and tenant, applies the events in seq order and answers the 202 shape', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const hash = hex64();
      const clock = clockOf();
      // sent out of order on purpose: the service sorts by seq
      const events = [
        wireEvent(clock, 3, 'state', { state: 'idle', code: 'turn_ended' }),
        wireEvent(clock, 1, 'state', { state: 'working' }),
        wireEvent(clock, 2, 'tool', { tool: 'Bash' }),
      ];

      const result = await ingestBody(world.service, user.principal, wireBody(hash, events));

      expect(result).toMatchObject({ accepted: 3, ignored: 0, dropped: 0, bound: false });
      expect(result.shortId?.length).toBeGreaterThanOrEqual(4);
      expect(hash.startsWith(result.shortId ?? '?')).toBe(true);
      const row = await runOf(user, hash);
      expect(row).toMatchObject({
        tenant_id: user.tenantId,
        user_id: user.userId,
        hook_credential_id: user.credentialId,
        agent_kind: 'claude-code',
        client_session_hash: hash,
        state: 'idle',
        note_code: 'turn_ended',
        current_tool: 'Bash',
        ended_at: null,
        end_reason: null,
        spec_id: null,
        task_id: null,
        project_id: null,
        team_id: null,
        binding_source: null,
        gates: [],
      });
      expect(Number(row.last_seq)).toBe(3);
      expect(await prismaOf().agentRun.count({ where: { client_session_hash: hash } })).toBe(1);
      // history is in seq order: working (from started), then idle with the note code; the tool event writes none
      const history = await historyOf(row.id);
      expect(history.map((h) => [h.kind, h.payload])).toEqual([
        ['state', { state: 'working', from: 'started' }],
        ['state', { state: 'idle', from: 'working', code: 'turn_ended' }],
      ]);
      expect(history.every((h) => h.tenant_id === user.tenantId && h.user_id === user.userId)).toBe(true);
      // one run change for the one changed run, then one event change per history row in order (ALY-212), ids only,
      // then the one tool change of the labelled tool event, after the run's own changes (ALY-216 AC-01, BR-01)
      const ids = { tenantId: user.tenantId, userId: user.userId, runId: row.id };
      expect(world.sink.changes).toEqual([
        { kind: 'run', ...ids },
        ...history.map((h) => ({ kind: 'event', ...ids, eventId: h.id })),
        { kind: 'tool', ...ids, tool: 'Bash', at: events[2].at },
      ]);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-03
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-03 privacy dump', () => {
    it('refuses violating markers before storage and stores a pattern-valid marker only in its allowlisted column', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const tag = newRunTag();
      const hash = hex64();

      // 1) every violating marker is refused by the real route pipe and nothing is ever stored for it
      for (const hostile of hostileBodies(tag, hash)) {
        await expect(ingestBody(world.service, user.principal, hostile.body)).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(await prismaOf().agentRun.count({ where: { tenant_id: user.tenantId } })).toBe(0);

      // 2) the pattern-valid markers are accepted
      const markers = validMarkers(tag);
      const result = await ingestBody(world.service, user.principal, wireBody(hash, validMarkerEvents(clockOf(), markers), { client: { version: markers.version, plugin: markers.plugin } }));
      expect(result).toMatchObject({ accepted: 7, ignored: 0, dropped: 0, bound: false });

      // 3) dump all rows of the three tables for the tenant
      const dump = await dumpTables(prismaOf(), [user.tenantId]);
      expect(dump.agent_runs).toHaveLength(1);
      expect(dump.agent_subagents).toHaveLength(1);
      expect(dump.agent_run_events.length).toBeGreaterThan(0);
      const everything = JSON.stringify(dump);

      // violating markers: absent everywhere
      expect(everything).not.toContain(`HOSTILE_${tag}`);
      // values the contract accepts but the model never stores (no column for them): absent everywhere
      expect(locate(dump, markers.version)).toEqual([]);
      expect(locate(dump, markers.plugin)).toEqual([]);
      expect(locate(dump, markers.specKey)).toEqual([]);
      expect(locate(dump, markers.taskKey)).toEqual([]);
      // pattern-valid markers: only as sent, only where the model allows them
      expect(locate(dump, markers.tool)).toEqual(['agent_runs.current_tool']);
      expect(locate(dump, markers.subTool)).toEqual(['agent_subagents.last_tool']);
      expect(locate(dump, markers.subId)).toEqual(['agent_run_events.payload', 'agent_subagents.client_agent_id']);
      expect(locate(dump, markers.subType)).toEqual(['agent_run_events.payload', 'agent_subagents.agent_type']);
      expect(locate(dump, hash)).toEqual(['agent_runs.client_session_hash']);
      // stored exactly as sent
      expect(dump.agent_runs[0]).toMatchObject({ current_tool: markers.tool, client_session_hash: hash });
      expect(dump.agent_subagents[0]).toMatchObject({
        client_agent_id: markers.subId,
        agent_type: markers.subType,
        last_tool: markers.subTool,
        task_id: null,
      });
      // history payload keys stay inside the allowlist
      const allowed = new Set(['state', 'from', 'code', 'reopened', 'sub', 'type', 'role', 'outcome', 'gates', 'count', 'source', 'mode']);
      for (const event of dump.agent_run_events) {
        for (const key of Object.keys(event.payload as Record<string, unknown>)) expect(allowed.has(key)).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-13
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-13 isolation', () => {
    it('keeps separate runs for two users and for one user in two tenants that report the same session hash', async () => {
      const clock = clockOf();
      const a = await seedAgentUser(prismaOf(), tracker, clock);
      const b = await seedAgentUser(prismaOf(), tracker, clock);
      const a2 = await seedAgentUser(prismaOf(), tracker, clock, { userId: a.userId });
      expect(a2.userId).toBe(a.userId);
      expect(a2.tenantId).not.toBe(a.tenantId);
      const hash = hex64();

      const batchA = wireBody(hash, [
        wireEvent(clock, 1, 'state', { state: 'working' }),
        wireEvent(clock, 2, 'tool', { tool: 'ToolA' }),
        wireEvent(clock, 3, 'state', { state: 'idle' }),
      ]);
      const batchB = wireBody(hash, [wireEvent(clock, 1, 'state', { state: 'error', code: 'cli_error_unknown' })]);
      const batchA2 = wireBody(hash, [
        wireEvent(clock, 1, 'state', { state: 'working' }),
        wireEvent(clock, 2, 'state', { state: 'waiting_input', code: 'asked_question' }),
      ]);
      expect(await ingestBody(world.service, a.principal, batchA)).toMatchObject({ accepted: 3, ignored: 0 });
      expect(await ingestBody(world.service, b.principal, batchB)).toMatchObject({ accepted: 1, ignored: 0 });
      expect(await ingestBody(world.service, a2.principal, batchA2)).toMatchObject({ accepted: 2, ignored: 0 });

      // direct SQL: three runs, one per (tenant, user), each with its own credential, seq and state
      const rows = await prismaOf().$queryRaw<
        Array<{ tenant_id: string; user_id: string; hook_credential_id: string; last_seq: bigint; state: string; current_tool: string | null }>
      >`SELECT tenant_id, user_id, hook_credential_id, last_seq, state, current_tool FROM agent_runs WHERE client_session_hash = ${hash} ORDER BY last_seq`;
      expect(rows.map((r) => [r.tenant_id, r.user_id, r.hook_credential_id, Number(r.last_seq), r.state, r.current_tool])).toEqual(
        [
          [b.tenantId, b.userId, b.credentialId, 1, 'error', null],
          [a2.tenantId, a2.userId, a2.credentialId, 2, 'waiting_input', null],
          [a.tenantId, a.userId, a.credentialId, 3, 'idle', 'ToolA'],
        ],
      );
      const crossed = await prismaOf().$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM agent_run_events e JOIN agent_runs r ON r.id = e.run_id
        WHERE r.client_session_hash = ${hash} AND (e.tenant_id <> r.tenant_id OR e.user_id <> r.user_id)`;
      expect(Number(crossed[0].n)).toBe(0);

      const snapshot = async () => JSON.stringify(await dumpTables(prismaOf(), [a.tenantId, a2.tenantId]));
      const aBefore = await snapshot();

      // a replayed batch of B moves only B: seq 1 is old, 2 and 3 apply, A and A2 are untouched
      const replayB = wireBody(hash, [
        wireEvent(clock, 1, 'state', { state: 'working' }),
        wireEvent(clock, 2, 'tool', { tool: 'ToolB' }),
        wireEvent(clock, 3, 'state', { state: 'working' }),
      ]);
      expect(await ingestBody(world.service, b.principal, replayB)).toMatchObject({ accepted: 2, ignored: 1 });
      expect(await snapshot()).toBe(aBefore);
      expect(Number((await runOf(b, hash)).last_seq)).toBe(3);

      // A's old batch replayed: everything is ignored and B's seq is not touched
      expect(await ingestBody(world.service, a.principal, batchA)).toMatchObject({ accepted: 0, ignored: 3 });
      expect(Number((await runOf(a, hash)).last_seq)).toBe(3);
      expect(Number((await runOf(a2, hash)).last_seq)).toBe(2);
      expect(Number((await runOf(b, hash)).last_seq)).toBe(3);
      expect(await prismaOf().agentRun.count({ where: { client_session_hash: hash } })).toBe(3);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-16
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-16 logging', () => {
    it('writes only counts, ids and codes for every outcome of the ingest and the sweeper', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const tag = newRunTag();
      const markers = { ...validMarkers(tag), specKey: fx.specA.key, taskKey: fx.taskA.key };
      const hash1 = hex64();
      const hash2 = hex64();
      const sinkMessage = `SINKMSG_${tag}`;
      logger.calls.length = 0;

      // accepted, with a binding that resolves and one that does not (ids only come back)
      const accepted = await ingestBody(world.service, fx.owner.principal, wireBody(hash1, validMarkerEvents(clock, markers), { client: { version: markers.version, plugin: markers.plugin } }));
      expect(accepted).toMatchObject({ accepted: 7, bound: true });
      // ignored: the same batch again
      expect(await ingestBody(world.service, fx.owner.principal, wireBody(hash1, validMarkerEvents(clock, markers)))).toMatchObject({ accepted: 0, ignored: 7 });
      // dropped: an event older than 24 h
      expect(await ingestBody(world.service, fx.owner.principal, wireBody(hash1, [wireEvent(clock, 8, 'tool', { tool: 'Bash' }, -(DAY_MS + HOUR_MS))]))).toMatchObject({ accepted: 0, dropped: 1 });
      // cap hit: the hourly event window
      await prismaOf().agentRun.update({ where: { id: (await runOf(fx.owner, hash1)).id }, data: { event_window_count: 1999 } });
      const windowBatch = [9, 10, 11, 12, 13].map((seq) => wireEvent(clock, seq, 'tool', { tool: 'Bash' }));
      expect(await ingestBody(world.service, fx.owner.principal, wireBody(hash1, windowBatch))).toMatchObject({ accepted: 1, dropped: 4 });
      // cap hit: the 64 subagent cap
      const subStarts = (from: number, count: number) =>
        Array.from({ length: count }, (_, i) => wireEvent(clock, from + i, 'sub_start', { sub: { id: `s${from + i}`, type: 'allye:bridge-pilot' } }));
      await ingestBody(world.service, fx.owner.principal, wireBody(hash2, subStarts(1, 50)));
      await ingestBody(world.service, fx.owner.principal, wireBody(hash2, subStarts(51, 50)));
      expect(await ingestBody(world.service, fx.owner.principal, wireBody(hash2, subStarts(101, 30)))).toMatchObject({ accepted: 28, dropped: 2 });
      // 422: the open run cap with nothing eligible
      for (let i = 0; i < 20; i++) {
        await seedRun(prismaOf(), { tenantId: fx.other.tenantId, userId: fx.other.userId, credentialId: fx.other.credentialId, state: 'working', receivedAt: ago(MINUTE_MS) });
      }
      const refused = await ingestBody(world.service, fx.other.principal, wireBody(hex64(), [wireEvent(clock, 1, 'state', { state: 'working' })])).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(AgentRunError);
      expect((refused as AgentRunError).code).toBe('AGENT_RUN_LIMIT');
      // a failing live sink (on the hash2 run: the hash1 hourly window is full by now): only the error class is logged, never its message
      world.sink.failWith = new Error(sinkMessage);
      expect(await ingestBody(world.service, fx.owner.principal, wireBody(hash2, [wireEvent(clock, 131, 'state', { state: 'idle' })]))).toMatchObject({ accepted: 1 });
      // the sweeper: a silent run ends and its publish fails
      await seedRun(prismaOf(), { tenantId: fx.owner.tenantId, userId: fx.owner.userId, credentialId: fx.owner.credentialId, state: 'working', receivedAt: ago(AGENT_RUN_ACTIVE_SILENCE_MS + MINUTE_MS) });
      await world.sweeper.tick();

      const messages = new Set(logger.calls.map((c) => String(c.args[0])));
      for (const expected of [
        'agent_runs.ingest',
        'agent_runs.cap_hit',
        'agent_runs.open_run_limit',
        'agent_runs.live_change_failed',
        'agent runs sweeper run',
        'agent runs sweeper publish failed',
      ]) {
        expect(messages).toContain(expected);
      }

      // nothing sensitive anywhere in what was logged
      const logged = JSON.stringify(logger.calls);
      const forbidden = [
        fx.owner.token,
        fx.other.token,
        hash1,
        hash2,
        hash1.slice(0, 16),
        sinkMessage,
        ...Object.values(markers),
        fx.specA.key,
        fx.taskA.key,
        fx.specB.key,
        'Authorization',
        'Bearer',
      ];
      for (const value of forbidden) expect(logged).not.toContain(value);

      // and the shape is counts, ids and codes only
      const allowedMessages = new Set([...messages].filter((m) => m.startsWith('agent_runs.') || m.startsWith('agent runs sweeper')));
      expect(allowedMessages.size).toBe(messages.size);
      const dataKeys = new Set([
        'event', 'accepted', 'ignored', 'dropped', 'runId', 'droppedByEventCap', 'droppedBySubagentCap', 'droppedByOpenRunCap',
        'openRuns', 'kind', 'errorType', 'lockHeld', 'endedExpired', 'endedRevoked', 'lostSubagents', 'deletedRuns', 'deletedHistory',
      ]);
      const codeOrId = /^(agent_runs\.[a-z_]+|run|ended|subagent|event|[A-Z][A-Za-z]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
      for (const call of logger.calls) {
        const context = (call.args[1] ?? {}) as Record<string, unknown>;
        expect(Object.keys(context).every((k) => ['service', 'method', 'user', 'data'].includes(k))).toBe(true);
        const user = context.user as Record<string, unknown> | undefined;
        if (user) expect(Object.keys(user).sort()).toEqual(['id', 'tenantId']);
        const data = (context.data ?? {}) as Record<string, unknown>;
        for (const [key, value] of Object.entries(data)) {
          expect({ key, allowed: dataKeys.has(key) }).toEqual({ key, allowed: true });
          if (typeof value === 'string') expect({ key, ok: codeOrId.test(value) }).toEqual({ key, ok: true });
          else expect(['number', 'boolean', 'object']).toContain(typeof value); // object only for null
          if (typeof value === 'object') expect(value).toBeNull();
        }
      }
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-25
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-25 database role and repository scope', () => {
    it('the API connection bypasses row level security: rows are readable with tenant_id and user_id predicates', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const hash = hex64();
      await ingestBody(world.service, user.principal, wireBody(hash, [wireEvent(clockOf(), 1, 'state', { state: 'working' })]));

      for (const table of ['agent_runs', 'agent_subagents', 'agent_run_events']) {
        const [info] = await prismaOf().$queryRaw<
          Array<{ who: string; superuser: boolean; bypass: boolean; owner: boolean; forced: boolean; rls: boolean }>
        >`SELECT current_user::text AS who, r.rolsuper AS superuser, r.rolbypassrls AS bypass, (c.relowner = r.oid) AS owner,
                 c.relforcerowsecurity AS forced, c.relrowsecurity AS rls
          FROM pg_roles r, pg_class c
          WHERE r.rolname = current_user AND c.oid = to_regclass(${`public.${table}`})`;
        // RLS is on (no policy), and this role is not subject to it: superuser, BYPASSRLS, or the owner without FORCE
        expect({ table, rls: info.rls }).toEqual({ table, rls: true });
        expect({ table, bypasses: info.superuser || info.bypass || (info.owner && !info.forced) }).toEqual({ table, bypasses: true });
      }
      const scoped = await prismaOf().$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM agent_runs WHERE tenant_id = ${user.tenantId} AND user_id = ${user.userId} AND client_session_hash = ${hash}`;
      expect(Number(scoped[0].n)).toBe(1);
      const history = await prismaOf().$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM agent_run_events WHERE tenant_id = ${user.tenantId} AND user_id = ${user.userId}`;
      expect(Number(history[0].n)).toBeGreaterThan(0);
    });

    it('every repository method refuses to read or change another user or tenant', async () => {
      const clock = clockOf();
      const a = await seedAgentUser(prismaOf(), tracker, clock);
      const b = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      const run = await seedRun(prismaOf(), { tenantId: a.tenantId, userId: a.userId, credentialId: a.credentialId, state: 'idle', receivedAt: ago(HOUR_MS), hash, lastSeq: 7 });
      const subId = await seedSubagentRow(prismaOf(), { tenantId: a.tenantId, runId: run.id, lastEventAt: ago(HOUR_MS) });
      const historyIds = await seedHistory(prismaOf(), { tenantId: a.tenantId, userId: a.userId, runId: run.id, count: 3, newestReceivedAt: ago(HOUR_MS) });
      const snapshot = async () => JSON.stringify(await dumpTables(prismaOf(), [a.tenantId, b.tenantId]));
      const before = await snapshot();
      const repo = world.repository;

      // the other user's ids, the owner's tenant with the other user, and the owner's user with the other tenant
      const foreign = [
        { tenantId: b.tenantId, userId: b.userId },
        { tenantId: a.tenantId, userId: b.userId },
        { tenantId: b.tenantId, userId: a.userId },
      ];
      for (const who of foreign) {
        const t = (fn: Parameters<typeof repo.withTransaction>[2]) => repo.withTransaction(who.tenantId, who.userId, fn);
        // reads
        expect(await t((tx) => repo.lockRun(tx, who.tenantId, who.userId, 'claude-code', hash))).toBeNull();
        expect(await t((tx) => repo.findOpenShortIds(tx, who.tenantId, who.userId))).toEqual([]);
        expect(await t((tx) => repo.listSubagents(tx, who.tenantId, who.userId, run.id))).toEqual([]);
        expect(await t((tx) => repo.supersedeOldestEligible(tx, who.tenantId, who.userId, clock.now()))).toBeNull();
        // changes
        await t((tx) =>
          repo.updateProgress(tx, who.tenantId, who.userId, run.id, { state: 'ended', endedAt: clock.now(), endReason: 'other', lastSeq: 999, currentTool: 'Hijack' }),
        );
        await t((tx) => repo.updateSubagent(tx, who.tenantId, who.userId, run.id, subId, { state: 'lost', lastTool: 'Hijack' }));
        await t((tx) => repo.trimHistory(tx, who.tenantId, who.userId, run.id, 0));
        await t((tx) => repo.lockUserRunCreation(tx, who.tenantId, who.userId));
        // inserts into the child tables prove ownership first and throw
        await expect(
          t((tx) =>
            repo.insertSubagents(tx, who.tenantId, who.userId, run.id, [
              { id: randomUUID(), clientAgentId: 'intruder', segment: 0, agentType: 'allye:bridge-pilot', role: 'pilot', state: 'running', startedAt: clock.now(), outcome: null, endedAt: null, lastTool: null, lastEventAt: clock.now(), taskId: null },
            ]),
          ),
        ).rejects.toThrow('agent run not owned');
        await expect(
          t((tx) => repo.insertHistory(tx, who.tenantId, who.userId, run.id, clock.now(), [{ id: randomUUID(), kind: 'state', payload: { state: 'working' }, occurredAt: clock.now() }])),
        ).rejects.toThrow('agent run not owned');
      }

      // nothing of the owner changed, and the foreign scopes have no rows of their own
      expect(await snapshot()).toBe(before);
      const row = await reload(run.id);
      expect(row).toMatchObject({ state: 'idle', ended_at: null, current_tool: null });
      expect(Number(row.last_seq)).toBe(7);
      expect(await prismaOf().agentRunEvent.count({ where: { run_id: run.id, id: { in: historyIds } } })).toBe(3);
      expect(await prismaOf().agentRun.count({ where: { tenant_id: b.tenantId } })).toBe(0);

      // positive control: the owner's own scope sees the run
      expect(await repo.withTransaction(a.tenantId, a.userId, (tx) => repo.lockRun(tx, a.tenantId, a.userId, 'claude-code', hash))).toMatchObject({ id: run.id, lastSeq: 7 });
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // Sweeper (AC-11, AC-12)
  // -------------------------------------------------------------------------------------------------------------
  describe('sweeper (AC-11, AC-12)', () => {
    it('ends silent runs on the exact boundaries: 30 min for working and started, 2 h for idle, 12 h for waiting_input and error', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const T = clockOf().now();
      const mk = (state: string, silenceMs: number) =>
        seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state, receivedAt: ago(silenceMs) });
      const expected: Array<[string, Awaited<ReturnType<typeof mk>>, boolean]> = [];
      const add = async (label: string, state: string, silenceMs: number, ends: boolean) => expected.push([label, await mk(state, silenceMs), ends]);
      await add('working 30 min', 'working', AGENT_RUN_ACTIVE_SILENCE_MS, true);
      await add('started 30 min', 'started', AGENT_RUN_ACTIVE_SILENCE_MS, true);
      await add('working 30 min - 1 ms', 'working', AGENT_RUN_ACTIVE_SILENCE_MS - 1, false);
      await add('started 30 min - 1 ms', 'started', AGENT_RUN_ACTIVE_SILENCE_MS - 1, false);
      await add('working 13 h', 'working', 13 * HOUR_MS, true);
      await add('idle 2 h', 'idle', AGENT_RUN_IDLE_SILENCE_MS, true);
      await add('idle 2 h - 1 ms', 'idle', AGENT_RUN_IDLE_SILENCE_MS - 1, false);
      await add('waiting_input 12 h', 'waiting_input', AGENT_RUN_QUIET_SILENCE_MS, true);
      await add('error 12 h', 'error', AGENT_RUN_QUIET_SILENCE_MS, true);
      await add('waiting_input 12 h - 1 ms', 'waiting_input', AGENT_RUN_QUIET_SILENCE_MS - 1, false);
      await add('error 12 h - 1 ms', 'error', AGENT_RUN_QUIET_SILENCE_MS - 1, false);
      await add('waiting_input 2 h', 'waiting_input', AGENT_RUN_IDLE_SILENCE_MS, false);
      await add('idle 31 min', 'idle', 31 * MINUTE_MS, false);

      const summary = await world.sweeper.runOnce();

      expect(summary.lockHeld).toBe(false);
      expect(summary.endedExpired).toBeGreaterThanOrEqual(expected.filter(([, , ends]) => ends).length);
      for (const [label, seeded, ends] of expected) {
        const row = await reload(seeded.id);
        if (ends) {
          expect({ label, state: row.state, reason: row.end_reason, endedAt: row.ended_at?.getTime(), since: row.state_since.getTime() }).toEqual({
            label,
            state: 'ended',
            reason: 'expired',
            endedAt: T.getTime(),
            since: T.getTime(),
          });
        } else {
          expect({ label, endedAt: row.ended_at }).toEqual({ label, endedAt: null });
        }
      }
      const endedIds = new Set(world.sink.changes.filter((c) => c.kind === 'ended').map((c) => c.runId));
      for (const [label, seeded, ends] of expected) expect({ label, published: endedIds.has(seeded.id) }).toEqual({ label, published: ends });
    });

    it('ends the runs of a revoked or expired credential as revoked, on the exact boundary', async () => {
      const clock = clockOf();
      const T = clock.now();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const revoked = await seedSecondCredential(prismaOf(), tracker, clock, user);
      await prismaOf().hookCredential.update({ where: { id: revoked.credentialId }, data: { revoked_at: ago(MINUTE_MS), revoke_reason: 'user' } });
      const slidingExpired = await seedCredentialFor(prismaOf(), tracker, clock, user, { expiresAt: new Date(T.getTime()) });
      const slidingValid = await seedCredentialFor(prismaOf(), tracker, clock, user, { expiresAt: new Date(T.getTime() + 1) });
      const absoluteExpired = await seedCredentialFor(prismaOf(), tracker, clock, user, {
        expiresAt: new Date(T.getTime() - 2 * DAY_MS),
        absoluteExpiresAt: new Date(T.getTime()),
      });
      const mk = (credentialId: string, extra: { endedAt?: Date } = {}) =>
        seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId, state: 'working', receivedAt: ago(MINUTE_MS), ...extra });
      const live = await mk(user.credentialId);
      const onRevoked = await mk(revoked.credentialId);
      const onSliding = await mk(slidingExpired.credentialId);
      const onSlidingValid = await mk(slidingValid.credentialId);
      const onAbsolute = await mk(absoluteExpired.credentialId);
      const alreadyEnded = await mk(revoked.credentialId, { endedAt: ago(HOUR_MS) });

      const summary = await world.sweeper.runOnce();

      expect(summary.endedRevoked).toBeGreaterThanOrEqual(3);
      for (const dead of [onRevoked, onSliding, onAbsolute]) {
        const row = await reload(dead.id);
        expect({ state: row.state, reason: row.end_reason, endedAt: row.ended_at?.getTime() }).toEqual({ state: 'ended', reason: 'revoked', endedAt: T.getTime() });
      }
      for (const alive of [live, onSlidingValid]) expect((await reload(alive.id)).ended_at).toBeNull();
      expect(await reload(alreadyEnded.id)).toMatchObject({ end_reason: 'other' });
    });

    it('a run expired by silence and reopened by a new credential stays open, while a run still on the dead credential ends revoked', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const second = await seedSecondCredential(prismaOf(), tracker, clock, user);
      const silent = await seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state: 'working', receivedAt: ago(AGENT_RUN_ACTIVE_SILENCE_MS + MINUTE_MS), lastSeq: 5 });
      await world.sweeper.runOnce();
      expect(await reload(silent.id)).toMatchObject({ state: 'ended', end_reason: 'expired' });

      // the first credential dies; a run that stays on it would now end revoked
      await prismaOf().hookCredential.update({ where: { id: user.credentialId }, data: { revoked_at: clock.now(), revoke_reason: 'user' } });
      const stranded = await seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state: 'working', receivedAt: clock.now() });

      // a later batch with the NEW credential reopens the expired run and takes it over (BR-09)
      clock.advance(MINUTE_MS);
      const result = await ingestBody(world.service, second.principal, wireBody(silent.hash, [wireEvent(clock, 6, 'tool', { tool: 'Bash' })]));
      expect(result).toMatchObject({ accepted: 1, ignored: 0, dropped: 0 });
      const reopened = await reload(silent.id);
      expect(reopened).toMatchObject({ ended_at: null, end_reason: null, state: 'working', hook_credential_id: second.credentialId });

      const summary = await world.sweeper.runOnce();

      expect(summary.endedRevoked).toBeGreaterThanOrEqual(1);
      expect((await reload(silent.id)).ended_at).toBeNull();
      expect(await reload(stranded.id)).toMatchObject({ state: 'ended', end_reason: 'revoked' });
    });

    it('marks running subagents lost at 30 min of silence or when their run ended, and leaves the others alone', async () => {
      const clock = clockOf();
      const T = clock.now();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const open = await seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state: 'working', receivedAt: ago(MINUTE_MS) });
      const ended = await seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, endedAt: ago(HOUR_MS), receivedAt: ago(HOUR_MS) });
      const sub = (runId: string, lastEventAt: Date, state = 'running') => seedSubagentRow(prismaOf(), { tenantId: user.tenantId, runId, lastEventAt, state });
      const silent = await sub(open.id, ago(30 * MINUTE_MS));
      const justInside = await sub(open.id, ago(30 * MINUTE_MS - 1));
      const ofEndedRun = await sub(ended.id, ago(MINUTE_MS));
      const finished = await sub(open.id, ago(2 * HOUR_MS), 'ended');

      const summary = await world.sweeper.runOnce();

      expect(summary.lostSubagents).toBeGreaterThanOrEqual(2);
      for (const lost of [silent, ofEndedRun]) {
        const row = await prismaOf().agentSubagent.findUniqueOrThrow({ where: { id: lost } });
        expect({ state: row.state, endedAt: row.ended_at?.getTime(), outcome: row.outcome }).toEqual({ state: 'lost', endedAt: T.getTime(), outcome: null });
      }
      expect((await prismaOf().agentSubagent.findUniqueOrThrow({ where: { id: justInside } })).state).toBe('running');
      expect((await prismaOf().agentSubagent.findUniqueOrThrow({ where: { id: finished } })).state).toBe('ended');
    });

    it('two concurrent runOnce calls: only one processes (advisory lock), and a held lock skips the tick', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const stale = await Promise.all(
        [0, 1, 2].map(() =>
          seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state: 'working', receivedAt: ago(AGENT_RUN_ACTIVE_SILENCE_MS + MINUTE_MS) }),
        ),
      );
      const key = `kb:sweeper:${AGENT_RUNS_SWEEPER_LOCK}`;

      // needs at least 2 pooled connections (CI uses connection_limit=4)
      // another instance holds the lock for the whole call: this one does nothing
      let held: Awaited<ReturnType<typeof world.sweeper.runOnce>> | undefined;
      await prismaOf().$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT (pg_advisory_xact_lock(hashtextextended(${key}::text, 0)))::text AS locked`;
          held = await world.sweeper.runOnce();
        },
        { timeout: 60_000 },
      );
      expect(held).toMatchObject({ lockHeld: true, endedExpired: 0, endedRevoked: 0, lostSubagents: 0, deletedRuns: 0, deletedHistory: 0 });
      for (const run of stale) expect((await reload(run.id)).ended_at).toBeNull();

      // two at once: the rows end exactly once, by exactly one of the calls
      const results = await Promise.all([world.sweeper.runOnce(), world.sweeper.runOnce()]);
      expect(results.filter((r) => r.endedExpired > 0)).toHaveLength(1);
      expect(results.reduce((sum, r) => sum + r.endedExpired, 0)).toBeGreaterThanOrEqual(3);
      for (const run of stale) {
        expect(await reload(run.id)).toMatchObject({ state: 'ended', end_reason: 'expired' });
        expect(world.sink.changes.filter((c) => c.kind === 'ended' && c.runId === run.id)).toHaveLength(1);
      }
    });

    it('retention (AC-12, D-09): ended runs 30 days after ended_at are deleted with subagents, texts and history; 29 days and open runs stay', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const base = { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId };
      expect(AGENT_RUN_RETENTION_MS).toBe(30 * DAY_MS);
      const old = await seedRun(prismaOf(), { ...base, endedAt: ago(AGENT_RUN_RETENTION_MS), receivedAt: ago(AGENT_RUN_RETENTION_MS) });
      const thirtyOneDays = await seedRun(prismaOf(), { ...base, endedAt: ago(31 * DAY_MS), receivedAt: ago(31 * DAY_MS) });
      const justInside = await seedRun(prismaOf(), { ...base, endedAt: ago(AGENT_RUN_RETENTION_MS - 1), receivedAt: ago(AGENT_RUN_RETENTION_MS - 1) });
      const twentyNineDays = await seedRun(prismaOf(), { ...base, endedAt: ago(29 * DAY_MS), receivedAt: ago(29 * DAY_MS) });
      const open = await seedRun(prismaOf(), { ...base, state: 'working', receivedAt: ago(MINUTE_MS) });
      const children = async (run: { id: string }) => {
        const subId = await seedSubagentRow(prismaOf(), { tenantId: user.tenantId, runId: run.id, state: 'ended', lastEventAt: ago(40 * DAY_MS), endedAt: ago(40 * DAY_MS) });
        await prismaOf().agentSubagent.update({ where: { id: subId }, data: { description: 'crew step text', summary: 'crew step summary' } });
        await seedHistory(prismaOf(), { ...base, runId: run.id, count: 2, newestReceivedAt: ago(HOUR_MS) });
      };
      for (const run of [old, thirtyOneDays, justInside, twentyNineDays, open]) await children(run);

      const summary = await world.sweeper.runOnce();

      expect(summary.deletedRuns).toBeGreaterThanOrEqual(2);
      for (const gone of [old, thirtyOneDays]) {
        expect(await prismaOf().agentRun.findUnique({ where: { id: gone.id } })).toBeNull();
        expect(await prismaOf().agentSubagent.count({ where: { run_id: gone.id } })).toBe(0);
        expect(await prismaOf().agentRunEvent.count({ where: { run_id: gone.id } })).toBe(0);
      }
      for (const kept of [justInside, twentyNineDays, open]) {
        expect({ run: await prismaOf().agentRun.count({ where: { id: kept.id } }) }).toEqual({ run: 1 });
        expect(await prismaOf().agentSubagent.count({ where: { run_id: kept.id, description: 'crew step text' } })).toBe(1);
        expect(await prismaOf().agentRunEvent.count({ where: { run_id: kept.id } })).toBe(2);
      }
    });

    it('retention (AC-12, D-09): history 30 days old goes (29 stays), an open run is never swept, and 1000 per run caps ended runs counting non-task rows only', async () => {
      const clock = clockOf();
      const heavy = await seedAgentUser(prismaOf(), tracker, clock);
      const light = await seedAgentUser(prismaOf(), tracker, clock);
      expect(AGENT_HISTORY_RETENTION_MS).toBe(30 * DAY_MS);
      const endedRun = (u: AgentUser) =>
        seedRun(prismaOf(), { tenantId: u.tenantId, userId: u.userId, credentialId: u.credentialId, endedAt: ago(HOUR_MS), receivedAt: ago(HOUR_MS) });
      const openRun = (u: AgentUser) =>
        seedRun(prismaOf(), { tenantId: u.tenantId, userId: u.userId, credentialId: u.credentialId, state: 'working', receivedAt: ago(MINUTE_MS) });
      const heavyRun = await endedRun(heavy);
      const heavyOpen = await openRun(heavy);
      const lightRun = await endedRun(light);
      const lightOpen = await openRun(light);
      // 1001 state rows on an ended run: exactly one surplus, the oldest; a task flood on the same run is neither counted nor deleted
      const heavyIds = await seedHistory(prismaOf(), { tenantId: heavy.tenantId, userId: heavy.userId, runId: heavyRun.id, count: 1001, newestReceivedAt: ago(HOUR_MS), stepMs: 1000 });
      const taskRows = Array.from({ length: 300 }, (_, i) => ({
        id: randomUUID(), tenant_id: heavy.tenantId, user_id: heavy.userId, run_id: heavyRun.id, kind: 'task',
        payload: { to: 'done' }, occurred_at: ago(2 * HOUR_MS + i), received_at: ago(2 * HOUR_MS + i),
      }));
      await prismaOf().agentRunEvent.createMany({ data: taskRows });
      // an OPEN run with 1001 rows stays whole, whatever its size
      const openIds = await seedHistory(prismaOf(), { tenantId: heavy.tenantId, userId: heavy.userId, runId: heavyOpen.id, count: 1001, newestReceivedAt: ago(HOUR_MS), stepMs: 1000 });
      const lightIds = await seedHistory(prismaOf(), { tenantId: light.tenantId, userId: light.userId, runId: lightRun.id, count: 5, newestReceivedAt: ago(HOUR_MS), stepMs: 1000 });
      // the 30 day boundary on an ended run, and the same age on an open run (kept)
      const stale = await seedHistory(prismaOf(), { tenantId: light.tenantId, userId: light.userId, runId: lightRun.id, count: 1, newestReceivedAt: ago(AGENT_HISTORY_RETENTION_MS) });
      const veryStale = await seedHistory(prismaOf(), { tenantId: light.tenantId, userId: light.userId, runId: lightRun.id, count: 1, newestReceivedAt: ago(31 * DAY_MS) });
      const fresh = await seedHistory(prismaOf(), { tenantId: light.tenantId, userId: light.userId, runId: lightRun.id, count: 1, newestReceivedAt: ago(29 * DAY_MS) });
      const openOld = await seedHistory(prismaOf(), { tenantId: light.tenantId, userId: light.userId, runId: lightOpen.id, count: 1, newestReceivedAt: ago(40 * DAY_MS) });

      const summary = await world.sweeper.runOnce();

      expect(summary.deletedHistory).toBeGreaterThanOrEqual(3);
      const surviving = async (ids: string[]) => new Set((await prismaOf().agentRunEvent.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
      const heavyLeft = await surviving(heavyIds);
      expect(heavyLeft.size).toBe(1000);
      expect(heavyLeft.has(heavyIds[1000])).toBe(false); // the oldest surplus row
      for (const id of heavyIds.slice(0, 1000)) expect(heavyLeft.has(id)).toBe(true);
      expect((await surviving(taskRows.map((r) => r.id))).size).toBe(300);
      expect((await surviving(openIds)).size).toBe(1001);
      const lightLeft = await surviving([...lightIds, ...stale, ...veryStale, ...fresh, ...openOld]);
      expect([...lightIds, ...fresh, ...openOld].every((id) => lightLeft.has(id))).toBe(true);
      expect(lightLeft.has(stale[0])).toBe(false);
      expect(lightLeft.has(veryStale[0])).toBe(false);
      // nothing else deleted: every run is intact
      expect(await prismaOf().agentRun.count({ where: { id: { in: [heavyRun.id, heavyOpen.id, lightRun.id, lightOpen.id] } } })).toBe(4);
    });

    it('AC-21: deleting a user\'s runs or a tenant\'s runs removes subagent texts, agent_run_specs and events (same statements as the tenant purge step)', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const seedFull = async (who: AgentUser) => {
        const run = await seedRun(prismaOf(), { tenantId: who.tenantId, userId: who.userId, credentialId: who.credentialId, state: 'working', receivedAt: ago(MINUTE_MS) });
        const subId = await seedSubagentRow(prismaOf(), { tenantId: who.tenantId, runId: run.id, lastEventAt: ago(MINUTE_MS) });
        await prismaOf().agentSubagent.update({ where: { id: subId }, data: { description: 'text d', summary: 'text s', gate: 'SHIELD_CLEAR', checks_ok: 1, checks_run: 2 } });
        await seedHistory(prismaOf(), { tenantId: who.tenantId, userId: who.userId, runId: run.id, count: 2, newestReceivedAt: ago(MINUTE_MS) });
        await prismaOf().agentRunSpec.create({ data: { run_id: run.id, spec_id: fx.specA.id, first_seen_at: ago(MINUTE_MS), last_seen_at: ago(MINUTE_MS) } });
        return run.id;
      };
      const counts = async (runId: string) => ({
        run: await prismaOf().agentRun.count({ where: { id: runId } }),
        subs: await prismaOf().agentSubagent.count({ where: { run_id: runId } }),
        specs: await prismaOf().agentRunSpec.count({ where: { run_id: runId } }),
        events: await prismaOf().agentRunEvent.count({ where: { run_id: runId } }),
      });
      const full = { run: 1, subs: 1, specs: 1, events: 2 };
      const gone = { run: 0, subs: 0, specs: 0, events: 0 };
      const ownerRun = await seedFull(fx.owner);
      const otherRun = await seedFull(fx.other);
      expect(await counts(ownerRun)).toEqual(full);

      // one user's runs (the account deletion removes them with the user's tenant content)
      await prismaOf().agentRun.deleteMany({ where: { tenant_id: fx.seed.tenantId, user_id: fx.owner.userId } });
      expect(await counts(ownerRun)).toEqual(gone);
      expect(await counts(otherRun)).toEqual(full);

      // the whole tenant (TenantPurgeService step "AgentRun")
      await prismaOf().agentRun.deleteMany({ where: { tenant_id: { in: [fx.seed.tenantId] } } });
      expect(await counts(otherRun)).toEqual(gone);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // Caps and persistence (AC-09, AC-23)
  // -------------------------------------------------------------------------------------------------------------
  describe('caps and persistence (AC-09, AC-23)', () => {
    async function seedOpenRuns(user: AgentUser, plan: Array<{ state: string; lastEventAgoMs: number }>) {
      const runs: Array<{ id: string; hash: string; state: string }> = [];
      for (const p of plan) {
        const run = await seedRun(prismaOf(), {
          tenantId: user.tenantId,
          userId: user.userId,
          credentialId: user.credentialId,
          state: p.state,
          receivedAt: ago(p.lastEventAgoMs),
          lastEventAt: ago(p.lastEventAgoMs),
        });
        runs.push({ id: run.id, hash: run.hash, state: p.state });
      }
      return runs;
    }

    it('the 21st open run supersedes the oldest eligible one (idle, waiting_input, error) and the rest stay', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const plan = Array.from({ length: 20 }, (_, i) => ({ state: 'working', lastEventAgoMs: (10 + i) * HOUR_MS }));
      plan[3] = { state: 'idle', lastEventAgoMs: 5 * HOUR_MS };
      plan[7] = { state: 'waiting_input', lastEventAgoMs: 4 * HOUR_MS };
      plan[9] = { state: 'error', lastEventAgoMs: 6 * HOUR_MS }; // the oldest ELIGIBLE (working runs are older but never eligible)
      const seeded = await seedOpenRuns(user, plan);

      const hash = hex64();
      const result = await ingestBody(world.service, user.principal, wireBody(hash, [wireEvent(clock, 1, 'state', { state: 'working' })]));

      expect(result).toMatchObject({ accepted: 1 });
      expect(hash.startsWith(result.shortId ?? '?')).toBe(true);
      const victim = await reload(seeded[9].id);
      expect(victim).toMatchObject({ state: 'ended', end_reason: 'superseded' });
      expect(victim.ended_at?.getTime()).toBe(clock.now().getTime());
      expect((await historyOf(victim.id)).map((h) => h.payload)).toEqual([{ state: 'ended', from: 'error', code: 'superseded' }]);
      for (const run of seeded.filter((_, i) => i !== 9)) expect((await reload(run.id)).ended_at).toBeNull();
      expect(await prismaOf().agentRun.count({ where: { tenant_id: user.tenantId, user_id: user.userId, ended_at: null } })).toBe(20);
      expect(await prismaOf().agentRun.count({ where: { tenant_id: user.tenantId, user_id: user.userId, client_session_hash: hash } })).toBe(1);
      expect(world.sink.changes.filter((c) => c.kind === 'ended' && c.runId === seeded[9].id)).toHaveLength(1);
    });

    it('with nothing eligible the 21st run is refused with AGENT_RUN_LIMIT (422) and nothing changes', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const seeded = await seedOpenRuns(user, Array.from({ length: 20 }, (_, i) => ({ state: i % 2 ? 'working' : 'started', lastEventAgoMs: (i + 1) * HOUR_MS })));
      const before = JSON.stringify(await dumpTables(prismaOf(), [user.tenantId]));
      const hash = hex64();

      const error = await ingestBody(world.service, user.principal, wireBody(hash, [wireEvent(clock, 1, 'state', { state: 'working' })])).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AgentRunError);
      expect((error as AgentRunError).code).toBe('AGENT_RUN_LIMIT');
      expect((error as AgentRunError).getStatus()).toBe(422);
      expect(JSON.stringify(await dumpTables(prismaOf(), [user.tenantId]))).toBe(before);
      expect(await prismaOf().agentRun.count({ where: { tenant_id: user.tenantId, client_session_hash: hash } })).toBe(0);
      expect(seeded).toHaveLength(20);
    });

    it('caps a run at 128 step rows: the 129th distinct id is dropped, known ids keep working', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      const starts = (from: number, count: number) =>
        Array.from({ length: count }, (_, i) =>
          wireEvent(clock, from + i, 'sub_start', { sub: { id: `sa${String(from + i).padStart(3, '0')}`, type: 'allye:bridge-pilot' } }),
        );

      expect(await ingestBody(world.service, user.principal, wireBody(hash, starts(1, 50)))).toMatchObject({ accepted: 50, dropped: 0 });
      expect(await ingestBody(world.service, user.principal, wireBody(hash, starts(51, 50)))).toMatchObject({ accepted: 50, dropped: 0 });
      // ALY-262.7 (AC-09): 128 step rows per run
      expect(await ingestBody(world.service, user.principal, wireBody(hash, starts(101, 30)))).toMatchObject({ accepted: 28, dropped: 2 });
      const run = await runOf(user, hash);
      expect(await prismaOf().agentSubagent.count({ where: { run_id: run.id } })).toBe(128);
      expect((await prismaOf().agentSubagent.findFirstOrThrow({ where: { run_id: run.id } })).role).toBe('pilot');
      // a known id still takes its events at the cap
      const again = wireBody(hash, [
        wireEvent(clock, 131, 'sub_tool', { sub: { id: 'sa001', type: 'allye:bridge-pilot' }, tool: 'Read' }),
        wireEvent(clock, 132, 'sub_stop', { sub: { id: 'sa001', type: 'allye:bridge-pilot', outcome: 'pass' } }),
      ]);
      expect(await ingestBody(world.service, user.principal, again)).toMatchObject({ accepted: 2, dropped: 0 });
      expect(await prismaOf().agentSubagent.findFirstOrThrow({ where: { run_id: run.id, client_agent_id: 'sa001' } })).toMatchObject({
        state: 'ended',
        outcome: 'pass',
        last_tool: 'Read',
      });
      expect(await prismaOf().agentSubagent.count({ where: { run_id: run.id } })).toBe(128);
    });

    it('trims the history of a run to its newest MAX_HISTORY_ROWS_PER_RUN (1000) rows with the batch that wrote them', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const seeded = await seedRun(prismaOf(), { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, state: 'working', receivedAt: ago(HOUR_MS) });
      const old = await seedHistory(prismaOf(), { tenantId: user.tenantId, userId: user.userId, runId: seeded.id, count: MAX_HISTORY_ROWS_PER_RUN - 5, newestReceivedAt: ago(HOUR_MS) });
      // 50 state changes: idle, working, idle, ... each one writes a history row
      const events = Array.from({ length: 50 }, (_, i) => wireEvent(clock, i + 1, 'state', { state: i % 2 === 0 ? 'idle' : 'working' }));

      expect(await ingestBody(world.service, user.principal, wireBody(seeded.hash, events))).toMatchObject({ accepted: 50 });

      const rows = await historyOf(seeded.id);
      expect(rows).toHaveLength(MAX_HISTORY_ROWS_PER_RUN);
      const ids = new Set(rows.map((r) => r.id));
      expect(rows.filter((r) => r.received_at.getTime() >= clock.now().getTime())).toHaveLength(50); // the new rows all stay
      for (const id of old.slice(0, MAX_HISTORY_ROWS_PER_RUN - 50)) expect(ids.has(id)).toBe(true); // the newest 950 old rows stay
      for (const id of old.slice(MAX_HISTORY_ROWS_PER_RUN - 50)) expect(ids.has(id)).toBe(false); // the oldest 45 are trimmed
    });

    it('keeps the 2,000-event hourly window in the database: it survives a new service instance and resets after one hour', async () => {
      const clock = clockOf();
      const T0 = clock.now();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      const tools = (from: number, count: number) => Array.from({ length: count }, (_, i) => wireEvent(clock, from + i, 'tool', { tool: 'Bash' }));
      expect(await ingestBody(world.service, user.principal, wireBody(hash, tools(1, 50)))).toMatchObject({ accepted: 50, dropped: 0 });
      const run = await runOf(user, hash);
      expect(run.event_window_count).toBe(50);
      expect(run.event_window_started_at.getTime()).toBe(T0.getTime());
      // 10 events short of the cap (the setup is a direct write; the cap itself is enforced by the services below)
      await prismaOf().agentRun.update({ where: { id: run.id }, data: { event_window_count: 1990 } });

      const first = newServiceInstance(world);
      expect(await ingestBody(first, user.principal, wireBody(hash, tools(51, 10)))).toMatchObject({ accepted: 10, dropped: 0 });
      expect((await reload(run.id)).event_window_count).toBe(2000);

      // a brand new instance (no process state) still sees the full window
      const second = newServiceInstance(world);
      expect(await ingestBody(second, user.principal, wireBody(hash, tools(61, 5)))).toMatchObject({ accepted: 0, dropped: 5 });
      expect((await reload(run.id)).event_window_count).toBe(2000);

      // one ms before the hour is over: still full; exactly one hour later: the window restarts
      clock.set(new Date(T0.getTime() + HOUR_MS - 1));
      expect(await ingestBody(newServiceInstance(world), user.principal, wireBody(hash, tools(66, 3)))).toMatchObject({ accepted: 0, dropped: 3 });
      clock.set(new Date(T0.getTime() + HOUR_MS));
      expect(await ingestBody(newServiceInstance(world), user.principal, wireBody(hash, tools(69, 3)))).toMatchObject({ accepted: 3, dropped: 0 });
      const after = await reload(run.id);
      expect(after.event_window_count).toBe(3);
      expect(after.event_window_started_at.getTime()).toBe(T0.getTime() + HOUR_MS);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // Binding (AC-06, AC-22)
  // -------------------------------------------------------------------------------------------------------------
  describe('binding persistence (AC-06, AC-22)', () => {
    // readability is team-scoped only while the membership flag is on (its default); pin it for these cases
    const bindEvents = (clock: TestClock, bind: Record<string, unknown>) => [
      wireEvent(clock, 1, 'state', { state: 'working' }),
      wireEvent(clock, 2, 'bind', { bind: { source: 'mcp', role: 'bridge', mode: 'mission', ...bind } }),
    ];

    it('stores the binding with the project and team of a readable spec, as ids only', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const hash = hex64();

      const result = await ingestBody(world.service, fx.owner.principal, wireBody(hash, bindEvents(clock, { spec: fx.specA.key })));

      expect(result).toMatchObject({ accepted: 2, bound: true });
      const row = await runOf(fx.owner, hash);
      expect(row).toMatchObject({
        spec_id: fx.specA.id,
        task_id: null,
        project_id: fx.projectA,
        team_id: fx.seed.teamA,
        binding_source: 'mcp',
      });
      expect((await historyOf(row.id)).map((h) => [h.kind, h.payload])).toEqual([
        ['state', { state: 'working', from: 'started' }],
        ['bind', { source: 'mcp', role: 'bridge', mode: 'mission' }],
      ]);
      const dump = await dumpTables(prismaOf(), [fx.seed.tenantId]);
      for (const key of [fx.specA.key, fx.taskA.key]) expect(locate(dump, key)).toEqual([]);

      // the same key, another user: team B members cannot read team A's spec
      const otherHash = hex64();
      expect(await ingestBody(world.service, fx.other.principal, wireBody(otherHash, bindEvents(clock, { spec: fx.specA.key })))).toMatchObject({ bound: false });
      expect(await runOf(fx.other, otherHash)).toMatchObject({ spec_id: null, project_id: null, team_id: null });
      // and their own team's spec binds with team B
      const ownHash = hex64();
      expect(await ingestBody(world.service, fx.other.principal, wireBody(ownHash, bindEvents(clock, { spec: fx.specB.key })))).toMatchObject({ bound: true });
      expect(await runOf(fx.other, ownHash)).toMatchObject({ spec_id: fx.specB.id, project_id: fx.projectB, team_id: fx.seed.teamB });
    });

    it('answers a missing key and an unreadable key identically, with the same row effect', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const hashMissing = hex64();
      const hashUnreadable = hex64();

      const missing = await ingestBody(world.service, fx.owner.principal, wireBody(hashMissing, bindEvents(clock, { spec: fx.missingSpecKey, task: `${fx.missingSpecKey}.1` })));
      const unreadable = await ingestBody(world.service, fx.owner.principal, wireBody(hashUnreadable, bindEvents(clock, { spec: fx.specB.key, task: fx.taskB.key })));

      expect({ ...missing, shortId: null }).toEqual({ ...unreadable, shortId: null });
      expect(missing).toMatchObject({ accepted: 2, ignored: 0, dropped: 0, bound: false });
      const normalized = async (hash: string) => {
        const row = await runOf(fx.owner, hash);
        const history = await historyOf(row.id);
        return {
          binding: [row.spec_id, row.task_id, row.project_id, row.team_id, row.binding_source],
          state: row.state,
          lastSeq: Number(row.last_seq),
          gates: row.gates,
          history: history.map((h) => [h.kind, h.payload]),
        };
      };
      const a = await normalized(hashMissing);
      const b = await normalized(hashUnreadable);
      expect(a).toEqual(b);
      expect(a.binding).toEqual([null, null, null, null, null]);
      expect(a.history).toEqual([['state', { state: 'working', from: 'started' }]]); // no bind row for an unresolved key
      const dump = await dumpTables(prismaOf(), [fx.seed.tenantId]);
      for (const key of [fx.missingSpecKey, fx.specB.key, fx.taskB.key]) expect(locate(dump, key)).toEqual([]);
    });

    it('ignores a task that is not in the given spec, and resolves a task given alone to its spec', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const outsideHash = hex64();
      const aloneHash = hex64();

      expect(await ingestBody(world.service, fx.owner.principal, wireBody(outsideHash, bindEvents(clock, { spec: fx.specA.key, task: fx.taskA2.key })))).toMatchObject({ bound: true });
      expect(await runOf(fx.owner, outsideHash)).toMatchObject({ spec_id: fx.specA.id, task_id: null, project_id: fx.projectA });

      expect(await ingestBody(world.service, fx.owner.principal, wireBody(aloneHash, bindEvents(clock, { task: fx.taskA.key })))).toMatchObject({ bound: true });
      expect(await runOf(fx.owner, aloneHash)).toMatchObject({ spec_id: fx.specA.id, task_id: fx.taskA.id, project_id: fx.projectA, team_id: fx.seed.teamA });
    });

    it('stores a subagent task id only for a readable task, and never the key', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const hash = hex64();
      const start = (seq: number, id: string, task: string) => wireEvent(clock, seq, 'sub_start', { sub: { id, type: 'allye:bridge-pilot', task } });

      const result = await ingestBody(
        world.service,
        fx.owner.principal,
        wireBody(hash, [start(1, 'readable', fx.taskA.key), start(2, 'unreadable', fx.taskB.key), start(3, 'missing', `${fx.missingSpecKey}.9`)]),
      );

      expect(result).toMatchObject({ accepted: 3, bound: false });
      const run = await runOf(fx.owner, hash);
      const subs = await prismaOf().agentSubagent.findMany({ where: { run_id: run.id } });
      const taskOf = (id: string) => subs.find((s) => s.client_agent_id === id)?.task_id;
      expect(taskOf('readable')).toBe(fx.taskA.id);
      expect(taskOf('unreadable')).toBeNull();
      expect(taskOf('missing')).toBeNull();
      const dump = await dumpTables(prismaOf(), [fx.seed.tenantId]);
      for (const key of [fx.taskA.key, fx.taskB.key]) expect(locate(dump, key)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-257.3: crew-step fields, task key, outcome_code, first sub_stop wins (CI-only, never run locally)
  // -------------------------------------------------------------------------------------------------------------
  describe('crew-step fields (ALY-257.3: AC-01, AC-02, AC-03, AC-18)', () => {
    const DESC = 'Review the migration plan carefully';
    const SUMMARY = 'All checks passed and nothing else to report';
    const subsOf = (runId: string) => prismaOf().agentSubagent.findMany({ where: { run_id: runId }, orderBy: { client_agent_id: 'asc' } });

    it('AC-01, AC-02: stores desc on sub_start and the summary, chips, next, attempt and gate once on sub_stop; history has none', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      const shield = { id: 'sh1', type: 'allye:bridge-shield' };

      await ingestBody(world.service, user.principal, wireBody(hash, [wireEvent(clock, 1, 'sub_start', { sub: { ...shield, desc: DESC } })]));
      await ingestBody(
        world.service,
        user.principal,
        wireBody(hash, [
          wireEvent(clock, 2, 'sub_stop', {
            sub: { ...shield, outcome: 'pass', summary: SUMMARY, attempt: 2, next: 'watcher', checks: { ok: 3, run: 4 }, findings: { critical: 0, high: 1, medium: 2, low: 3, info: 4 }, gate: 'SHIELD_CLEAR' },
          }),
        ]),
      );

      const run = await runOf(user, hash);
      const [row] = await subsOf(run.id);
      expect(row).toMatchObject({
        state: 'ended', outcome: 'pass', description: DESC, summary: SUMMARY, attempt: 2, next_step: 'watcher',
        checks_ok: 3, checks_run: 4, find_critical: 0, find_high: 1, find_medium: 2, find_low: 3, find_info: 4, gate: 'SHIELD_CLEAR',
      });
      const dump = await dumpTables(prismaOf(), [user.tenantId]);
      expect(locate(dump, DESC)).toEqual(['agent_subagents.description']);
      const history = JSON.stringify((await historyOf(run.id)).map((h) => h.payload));
      for (const leak of ['Review the migration', 'All checks', 'checks', 'findings', 'SHIELD_CLEAR', 'watcher']) expect(history).not.toContain(leak);
    });

    it('AC-02: out-of-range attempt and a mismatched gate are dropped while the stop is still applied', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      await ingestBody(
        world.service,
        user.principal,
        wireBody(hash, [wireEvent(clock, 1, 'sub_stop', { sub: { id: 'p1', type: 'allye:bridge-pilot', outcome: 'fail', attempt: 7, gate: 'WATCHER_APPROVED', summary: 'x'.repeat(300) + ' words go on' } })]),
      );
      const [row] = await subsOf((await runOf(user, hash)).id);
      expect(row).toMatchObject({ state: 'ended', outcome: 'fail', attempt: null, gate: null });
      expect([...(row.summary ?? '')].length).toBeLessThanOrEqual(140);
    });

    it('AC-03: resolves the task on sub_start, sub_tool and sub_stop, the first task wins over a sub_stop task, outcome_code only in the vocabulary', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const hash = hex64();
      const t = (id: string) => ({ id, type: 'allye:bridge-pilot' });

      await ingestBody(
        world.service,
        fx.owner.principal,
        wireBody(hash, [
          wireEvent(clock, 1, 'sub_start', { sub: { ...t('s1'), task: fx.taskA.key } }),
          wireEvent(clock, 2, 'sub_start', { sub: t('s2') }),
          wireEvent(clock, 3, 'sub_tool', { tool: 'Read', sub: { ...t('s2'), task: fx.taskA.key } }),
          wireEvent(clock, 4, 'sub_start', { sub: t('s3') }),
          wireEvent(clock, 5, 'sub_stop', { sub: { ...t('s3'), task: fx.taskA.key }, code: 'returned' }),
          wireEvent(clock, 6, 'sub_stop', { sub: { ...t('s1'), task: fx.taskA2.key, outcome: 'pass' }, code: 'returned' }),
          wireEvent(clock, 7, 'sub_start', { sub: { ...t('s4'), task: fx.taskB.key } }),
          wireEvent(clock, 8, 'sub_stop', { sub: t('s4') , code: 'cli_error_rate_limit' }),
        ]),
      );
      const subs = await subsOf((await runOf(fx.owner, hash)).id);
      const by = (id: string) => subs.find((s) => s.client_agent_id === id);
      // ALY-262.9 (AC-14): the first accepted task wins; a sub_stop task never overrides the start task
      expect(by('s1')).toMatchObject({ task_id: fx.taskA.id, outcome_code: 'returned' });
      expect(by('s2')?.task_id).toBe(fx.taskA.id);
      expect(by('s3')).toMatchObject({ task_id: fx.taskA.id, outcome_code: 'returned' });
      expect(by('s4')).toMatchObject({ task_id: null, outcome_code: 'cli_error_rate_limit' });
      const dump = await dumpTables(prismaOf(), [fx.seed.tenantId]);
      for (const key of [fx.taskA.key, fx.taskA2.key, fx.taskB.key]) expect(locate(dump, key)).toEqual([]);
    });

    it('AC-18: an orphan sub_stop creates a stopped step, a second stop and a later sub_start change nothing, and a replay yields identical rows', async () => {
      const clock = clockOf();
      const user = await seedAgentUser(prismaOf(), tracker, clock);
      const hash = hex64();
      const sub = { id: 'o1', type: 'allye:bridge-pilot' };
      const first = [
        wireEvent(clock, 1, 'sub_stop', { sub: { ...sub, outcome: 'pass', summary: SUMMARY, attempt: 1 }, code: 'returned' }),
        wireEvent(clock, 2, 'sub_stop', { sub: { ...sub, outcome: 'fail', summary: 'A different later summary line', attempt: 2 }, code: 'advisory' }),
        wireEvent(clock, 3, 'sub_start', { sub: { ...sub, desc: DESC } }),
      ];

      await ingestBody(world.service, user.principal, wireBody(hash, first));
      const run = await runOf(user, hash);
      const snapshot = async () => ({
        subs: (await subsOf(run.id)).map((r) => ({ ...r, last_event_at: null })),
        history: (await historyOf(run.id)).map((h) => [h.kind, h.payload]),
        specs: await prismaOf().agentRunSpec.count({ where: { run_id: run.id } }),
      });
      const before = await snapshot();
      expect(before.subs).toHaveLength(1);
      expect(before.subs[0]).toMatchObject({ state: 'ended', outcome: 'pass', outcome_code: 'returned', summary: SUMMARY, attempt: 1, description: null });
      expect(before.history.filter(([kind]) => kind === 'sub_stop')).toHaveLength(1);
      expect(before.history.filter(([kind]) => kind === 'sub_start')).toHaveLength(1);
      expect(before.specs).toBe(0);

      // replayed batch (same seqs) and a later stop in a new batch: identical rows
      await ingestBody(world.service, user.principal, wireBody(hash, first));
      await ingestBody(world.service, user.principal, wireBody(hash, [wireEvent(clock, 4, 'sub_stop', { sub: { ...sub, outcome: 'blocked', summary: 'Yet another summary line here' } })]));
      const after = await snapshot();
      expect(after.history).toEqual(before.history);
      expect(after.subs).toEqual(before.subs);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-257.4: Detailed Live enforcement (AC-06, AC-17), CI-only, never run locally
  // -------------------------------------------------------------------------------------------------------------
  describe('Detailed Live (ALY-257.4: AC-06, AC-17)', () => {
    const DESC = 'Review the migration plan carefully';
    const SUMMARY = 'All checks passed and nothing else to report';
    const pilot = (id: string) => ({ id, type: 'allye:bridge-pilot' });
    const subsOf = (userId: string) =>
      prismaOf().agentSubagent.findMany({ where: { run: { user_id: userId } }, orderBy: { client_agent_id: 'asc' } });
    let settings: UserSettingsService;
    let service: AgentRunsService;
    beforeAll(() => {
      settings = new UserSettingsService(new UserSettingsRepository(prismaOf()));
      service = new AgentRunsService(new AgentRunsRepository(prismaOf()), clockOf(), world.binding, world.sink, settings);
    });
    const ingestTexts = (user: AgentUser, hash: string, seq: number, id: string) =>
      ingestBody(
        service,
        user.principal,
        wireBody(hash, [
          wireEvent(clockOf(), seq, 'sub_start', { sub: { ...pilot(id), desc: DESC } }),
          wireEvent(clockOf(), seq + 1, 'sub_stop', { sub: { ...pilot(id), outcome: 'pass', summary: SUMMARY, attempt: 1 } }),
        ]),
      );

    it('AC-06: a user with no settings row reads detailedLive true and ingest stores the texts', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      expect((await settings.getOrCreate(user.userId)).detailed_live).toBe(true);
      await prismaOf().userSettings.deleteMany({ where: { user_id: user.userId } });
      await ingestTexts(user, hex64(), 1, 'a1');
      const [row] = await subsOf(user.userId);
      expect(row).toMatchObject({ description: DESC, summary: SUMMARY, attempt: 1 });
    });

    it('AC-06, AC-17: the PATCH off clears stored texts of all the user runs (structured fields stay), ingest drops new ones, and turning on never resurrects', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const other = await seedAgentUser(prismaOf(), tracker, clockOf());
      await ingestTexts(user, hex64(), 1, 'a1');
      await ingestTexts(user, hex64(), 1, 'a2');
      await ingestTexts(other, hex64(), 1, 'b1');

      const off = await settings.update(user.userId, { detailedLive: false } as never);
      expect(off.detailed_live).toBe(false);
      for (const row of await subsOf(user.userId)) {
        expect(row).toMatchObject({ description: null, summary: null, state: 'ended', attempt: 1 });
      }
      expect((await subsOf(other.userId))[0]).toMatchObject({ description: DESC, summary: SUMMARY });

      await ingestTexts(user, hex64(), 1, 'a3');
      expect((await subsOf(user.userId)).every((r) => r.description === null && r.summary === null)).toBe(true);

      const on = await settings.update(user.userId, { detailedLive: true } as never);
      expect(on.detailed_live).toBe(true);
      expect((await subsOf(user.userId)).every((r) => r.description === null && r.summary === null)).toBe(true);
      await ingestTexts(user, hex64(), 1, 'a4');
      expect((await subsOf(user.userId)).filter((r) => r.description !== null)).toHaveLength(1);
    });

    it('AC-17: an ingest racing the PATCH off never leaves a text stored once the PATCH has committed', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      await settings.getOrCreate(user.userId);
      for (let i = 0; i < 8; i++) {
        await settings.update(user.userId, { detailedLive: true } as never);
        const hash = hex64();
        const results = await Promise.allSettled([
          ingestTexts(user, hash, 1, `r${i}`),
          settings.update(user.userId, { detailedLive: false } as never),
        ]);
        expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
        const stored = (await subsOf(user.userId)).filter((r) => r.description !== null || r.summary !== null);
        expect(stored).toEqual([]);
      }
    });

    it('a port that fails does not fail the ingest and stores no text', async () => {
      const user = await seedAgentUser(prismaOf(), tracker, clockOf());
      const broken = new AgentRunsService(new AgentRunsRepository(prismaOf()), clockOf(), world.binding, world.sink, {
        textsAllowed: () => Promise.reject(new Error('lookup failed')),
      });
      await ingestBody(
        broken,
        user.principal,
        wireBody(hex64(), [wireEvent(clockOf(), 1, 'sub_start', { sub: { ...pilot('f1'), desc: DESC } })]),
      );
      const [row] = await subsOf(user.userId);
      expect(row.description).toBeNull();
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-15
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-15 migration objects', () => {
    it('applies idempotently and verify.sql passes', async () => {
      const first = await helper.applyAgentRuns();
      expect(first.present).toBe(true);
      const second = await helper.applyAgentRuns();
      expect(second).toMatchObject({ present: true, changed: 0 });
      expect(await helper.verifyAgentRuns()).toBeNull();
    });

    /** Applies `mutations` in a transaction that is always rolled back, then runs verify.sql and expects it to raise. */
    async function expectVerifyRaises(mutations: string[], message: RegExp): Promise<void> {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
      const client = new Client({ connectionString: testDatabaseUrl() });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '10s'");
        for (const sql of mutations) await client.query(sql);
        const verify = fs.readFileSync(helper.migrationFiles().verify, 'utf8');
        await expect(client.query(verify)).rejects.toThrow(message);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end().catch(() => undefined);
      }
    }

    it('verify.sql raises when a CHECK is dropped', async () => {
      await expectVerifyRaises(['ALTER TABLE public."agent_runs" DROP CONSTRAINT "agent_runs_state_check"'], /agent_runs verify: missing or not validated CHECK/);
      await expectVerifyRaises(
        ['ALTER TABLE public."agent_run_events" DROP CONSTRAINT "agent_run_events_payload_check"'],
        /agent_runs verify: missing or not validated CHECK/,
      );
    });

    it('verify.sql raises when a CHECK is weakened', async () => {
      await expectVerifyRaises(
        [
          'ALTER TABLE public."agent_runs" DROP CONSTRAINT "agent_runs_state_check"',
          `ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_state_check" CHECK ("state" IN ('started'))`,
        ],
        /agent_runs verify: CHECK constraints emptied or weakened/,
      );
    });

    it('verify.sql raises when row level security is disabled', async () => {
      await expectVerifyRaises(['ALTER TABLE public."agent_run_events" DISABLE ROW LEVEL SECURITY'], /agent_runs verify/);
    });

    it('verify.sql raises when a policy exists', async () => {
      await expectVerifyRaises(['CREATE POLICY "agent_runs_probe" ON public."agent_runs" USING (true)'], /must have no policy/);
    });

    it('verify.sql raises when anon is granted on a table', async () => {
      await expectVerifyRaises(
        [
          `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$`,
          'GRANT SELECT ON TABLE public."agent_runs" TO anon',
        ],
        /PostgREST roles still hold privileges/,
      );
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-14 (database half)
  // -------------------------------------------------------------------------------------------------------------
  describe('AC-14 no SSE rows', () => {
    it('a 50-event batch writes zero rows to sse_events', async () => {
      const clock = clockOf();
      const fx = await seedBindingFixtures(prismaOf(), tracker, clock);
      const tenantRows = () => prismaOf().sseEvent.count({ where: { tenant_id: fx.seed.tenantId } });
      const before = await tenantRows();
      const events = Array.from({ length: 50 }, (_, i) => wireEvent(clock, i + 1, i % 2 === 0 ? 'state' : 'tool', i % 2 === 0 ? { state: 'working' } : { tool: 'Bash' }));

      const result = await ingestBody(world.service, fx.owner.principal, wireBody(hex64(), events));

      expect(result).toMatchObject({ accepted: 50, dropped: 0 });
      expect(await tenantRows()).toBe(before);
      expect(before).toBe(0);
      // the live layer got its changes through the port instead: one run change, then its history rows (ALY-212),
      // then one tool change for the last labelled tool event, seq 50 (ALY-216 AC-01, AC-03)
      const kinds = world.sink.changes.map((c) => c.kind);
      expect(kinds.filter((k) => k === 'run')).toHaveLength(1);
      expect(kinds[0]).toBe('run');
      expect(kinds.slice(1, -1).every((k) => k === 'event')).toBe(true);
      expect(world.sink.changes.slice(-1)).toEqual([expect.objectContaining({ kind: 'tool', tool: 'Bash', at: events[49].at })]);
    });
  });
});
