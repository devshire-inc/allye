import { randomBytes, randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import type { PrismaClient } from '@prisma/client';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { PermissionsService } from '../../../access/permissions/permissions.service.js';
import { ProjectAccessService } from '../../../modules/projects/shared/project-access.service.js';
import { KbSweeperLock } from '../../../modules/kb/sweepers/sweeper-lock.js';
import { AgentRunBindingService } from '../../../modules/agent-runs/agent-run-binding.service.js';
import type { AgentRunsClock } from '../../../modules/agent-runs/agent-runs-clock.js';
import { AgentRunsService, type AgentRunPrincipal } from '../../../modules/agent-runs/agent-runs.service.js';
import { AgentRunsSweeper } from '../../../modules/agent-runs/agent-runs.sweeper.js';
import type { IngestEventsDto } from '../../../modules/agent-runs/dto/ingest-events.dto.js';
import { IngestValidationPipe } from '../../../modules/agent-runs/dto/ingest-validation.pipe.js';
import { AgentRunBindingRepository } from '../../../modules/agent-runs/infrastructure/agent-run-binding.repository.js';
import { AgentRunsRepository } from '../../../modules/agent-runs/infrastructure/agent-runs.repository.js';
import { AgentRunsSweeperRepository } from '../../../modules/agent-runs/infrastructure/agent-runs-sweeper.repository.js';
import type { LiveChange, LiveChangeSink } from '../../../modules/agent-runs/live-change-sink.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from '../access/hook-credentials-db.harness.js';
import { cleanupProjectsTenant, seedProjectsTenant, type ProjectsDbSeed } from '../modules/projects/projects-db.harness.js';

/**
 * Real-database helpers for the agent runs ingest suites (ALY-201.9). They need the disposable CI database
 * (DATABASE_URL = OAUTH_DATABASE_URL, `prisma db push` schema plus the objects agent-runs-apply.cjs re-applies);
 * `describeDb` skips locally without it and fails in CI without it. Every secret is a generated throwaway value;
 * nothing here prints a token or a session hash.
 */
export { describeDb };

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** A controllable application clock (the ingest and the sweeper read "now" only here). */
export class TestClock implements AgentRunsClock {
  private current: Date;

  constructor(start: Date = new Date(Math.floor(Date.now() / 1000) * 1000)) {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(at: Date): void {
    this.current = new Date(at);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** The LIVE_CHANGE_SINK double: records every change, or fails on demand. */
export class RecordingLiveChangeSink implements LiveChangeSink {
  readonly changes: LiveChange[] = [];
  failWith: Error | null = null;

  publish(change: LiveChange): void {
    if (this.failWith) throw this.failWith;
    this.changes.push(change);
  }
}

export interface AgentRunsWorld {
  moduleRef: TestingModule;
  prisma: PrismaService;
  clock: TestClock;
  sink: RecordingLiveChangeSink;
  repository: AgentRunsRepository;
  binding: AgentRunBindingService;
  service: AgentRunsService;
  sweeperRepository: AgentRunsSweeperRepository;
  sweeper: AgentRunsSweeper;
}

/** The REAL services on a real PrismaService: the clock and the live change sink are the only doubles. */
export async function createAgentRunsWorld(clock: TestClock = new TestClock()): Promise<AgentRunsWorld> {
  const moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
  const prisma = moduleRef.get(PrismaService);
  const sink = new RecordingLiveChangeSink();
  const repository = new AgentRunsRepository(prisma);
  const access = new ProjectAccessService(prisma, new PermissionsService(prisma));
  const binding = new AgentRunBindingService(new AgentRunBindingRepository(prisma), access);
  const service = new AgentRunsService(repository, clock, binding, sink);
  const sweeperRepository = new AgentRunsSweeperRepository();
  const sweeper = new AgentRunsSweeper(new KbSweeperLock(prisma), sweeperRepository, clock, sink);
  return { moduleRef, prisma, clock, sink, repository, binding, service, sweeperRepository, sweeper };
}

/** A second service instance on the same database (no process state is shared with the first). */
export function newServiceInstance(world: AgentRunsWorld): AgentRunsService {
  return new AgentRunsService(new AgentRunsRepository(world.prisma), world.clock, world.binding, world.sink);
}

// ---------------------------------------------------------------------------------------------------------------
// Seeds and cleanup
// ---------------------------------------------------------------------------------------------------------------

export interface AgentRunsSeedTracker {
  hook: HookSeedTracker;
  projectSeeds: ProjectsDbSeed[];
}

export function createAgentRunsSeedTracker(): AgentRunsSeedTracker {
  return { hook: createHookSeedTracker(), projectSeeds: [] };
}

export interface AgentUser {
  userId: string;
  tenantId: string;
  credentialId: string;
  /** Throwaway plaintext token of the credential (only its hash is stored); never log it. */
  token: string;
  principal: AgentRunPrincipal;
}

/** A hook credential (scope agent_runs:write) of the user in the tenant. */
export async function seedCredentialFor(
  prisma: PrismaClient,
  tracker: AgentRunsSeedTracker,
  clock: AgentRunsClock,
  who: { userId: string; tenantId: string },
  options: { expiresAt?: Date; absoluteExpiresAt?: Date } = {},
): Promise<AgentUser> {
  const createdAt = new Date(clock.now().getTime() - DAY_MS);
  const grantId = await seedGrant(prisma, tracker.hook, {
    userId: who.userId,
    tenantId: who.tenantId,
    createdAt,
    expiresAt: new Date(clock.now().getTime() + 30 * DAY_MS),
  });
  const credential = await seedCredentialWithToken(prisma, {
    userId: who.userId,
    tenantId: who.tenantId,
    grantId,
    createdAt,
    expiresAt: options.expiresAt,
    absoluteExpiresAt: options.absoluteExpiresAt,
  });
  return {
    userId: who.userId,
    tenantId: who.tenantId,
    credentialId: credential.id,
    token: credential.token,
    principal: { userId: who.userId, tenantId: who.tenantId, hookCredentialId: credential.id },
  };
}

/** A user with a fresh tenant and credential; pass `userId` for the same user in a second tenant. */
export async function seedAgentUser(
  prisma: PrismaClient,
  tracker: AgentRunsSeedTracker,
  clock: AgentRunsClock,
  options: { userId?: string } = {},
): Promise<AgentUser> {
  const membership = await seedUserTenantMembership(prisma, tracker.hook, { userId: options.userId });
  return seedCredentialFor(prisma, tracker, clock, membership);
}

/** Another valid credential of an existing agent user (a re-paired device). */
export function seedSecondCredential(
  prisma: PrismaClient,
  tracker: AgentRunsSeedTracker,
  clock: AgentRunsClock,
  user: Pick<AgentUser, 'userId' | 'tenantId'>,
): Promise<AgentUser> {
  return seedCredentialFor(prisma, tracker, clock, user);
}

export const hex64 = (): string => randomBytes(32).toString('hex');

export interface SeedRunOptions {
  tenantId: string;
  userId: string;
  credentialId: string;
  state?: string;
  receivedAt: Date;
  lastEventAt?: Date;
  endedAt?: Date | null;
  endReason?: string | null;
  lastSeq?: number;
  hash?: string;
  kind?: string;
  eventWindowStartedAt?: Date;
  eventWindowCount?: number;
  currentTool?: string | null;
}

/** An agent_runs row written directly (the sweeper and cap suites need ages the service cannot produce). */
export async function seedRun(prisma: PrismaClient, options: SeedRunOptions): Promise<{ id: string; hash: string; shortId: string }> {
  const id = randomUUID();
  const hash = options.hash ?? hex64();
  const shortId = hash.slice(0, 4);
  const ended = options.endedAt ?? null;
  await prisma.agentRun.create({
    data: {
      id,
      tenant_id: options.tenantId,
      user_id: options.userId,
      hook_credential_id: options.credentialId,
      agent_kind: options.kind ?? 'claude-code',
      client_session_hash: hash,
      short_id: shortId,
      state: options.state ?? (ended ? 'ended' : 'working'),
      state_since: options.receivedAt,
      started_at: options.receivedAt,
      last_event_at: options.lastEventAt ?? options.receivedAt,
      received_at: options.receivedAt,
      ended_at: ended,
      end_reason: options.endReason ?? (ended ? 'other' : null),
      current_tool: options.currentTool ?? null,
      gates: [],
      last_seq: BigInt(options.lastSeq ?? 0),
      event_window_started_at: options.eventWindowStartedAt ?? options.receivedAt,
      event_window_count: options.eventWindowCount ?? 0,
      created_at: options.receivedAt,
    },
  });
  return { id, hash, shortId };
}

/** History rows of a run; the newest has `newestReceivedAt`, each next one is `stepMs` older. Returns ids newest first. */
export async function seedHistory(
  prisma: PrismaClient,
  options: { tenantId: string; userId: string; runId: string; count: number; newestReceivedAt: Date; stepMs?: number },
): Promise<string[]> {
  const step = options.stepMs ?? 1000;
  const rows = Array.from({ length: options.count }, (_, i) => {
    const at = new Date(options.newestReceivedAt.getTime() - i * step);
    return {
      id: randomUUID(),
      tenant_id: options.tenantId,
      user_id: options.userId,
      run_id: options.runId,
      kind: 'state',
      payload: { state: 'idle' },
      occurred_at: at,
      received_at: at,
    };
  });
  await prisma.agentRunEvent.createMany({ data: rows });
  return rows.map((r) => r.id);
}

export async function seedSubagentRow(
  prisma: PrismaClient,
  options: {
    tenantId: string;
    runId: string;
    clientAgentId?: string;
    state?: string;
    lastEventAt: Date;
    endedAt?: Date | null;
  },
): Promise<string> {
  const id = randomUUID();
  await prisma.agentSubagent.create({
    data: {
      id,
      run_id: options.runId,
      tenant_id: options.tenantId,
      client_agent_id: options.clientAgentId ?? `sub-${randomUUID().slice(0, 8)}`,
      agent_type: 'allye:bridge-pilot',
      role: 'pilot',
      state: options.state ?? 'running',
      started_at: options.lastEventAt,
      ended_at: options.endedAt ?? null,
      last_event_at: options.lastEventAt,
    },
  });
  return id;
}

export interface BindingFixtures {
  seed: ProjectsDbSeed;
  /** Member of team A, can read the team A specs only. */
  owner: AgentUser;
  /** Member of team B, can read the team B spec only. */
  other: AgentUser;
  projectA: string;
  projectB: string;
  specA: { id: string; key: string };
  taskA: { id: string; key: string };
  /** A second readable spec of the same project, with its own task (a task outside specA). */
  specA2: { id: string; key: string };
  taskA2: { id: string; key: string };
  /** A spec of team B's project: unreadable for `owner`. */
  specB: { id: string; key: string };
  taskB: { id: string; key: string };
  missingSpecKey: string;
}

const projectKey = (): string => `Q${randomBytes(3).toString('hex').toUpperCase()}`;

/** A projects tenant with teams A and B, readable and unreadable specs and tasks, and a credential per user. */
export async function seedBindingFixtures(
  prisma: PrismaClient,
  tracker: AgentRunsSeedTracker,
  clock: AgentRunsClock,
): Promise<BindingFixtures> {
  const seed = await seedProjectsTenant(prisma);
  tracker.projectSeeds.push(seed);
  const keyA = projectKey();
  const keyB = projectKey();
  const projectA = await prisma.project.create({
    data: { tenant_id: seed.tenantId, team_id: seed.teamA, name: `Agent A ${keyA}`, key: keyA, created_by: seed.owner },
  });
  const projectB = await prisma.project.create({
    data: { tenant_id: seed.tenantId, team_id: seed.teamB, name: `Agent B ${keyB}`, key: keyB, created_by: seed.otherTeamUser },
  });
  const makeSpec = async (projectId: string, createdBy: string, key: string) => {
    const spec = await prisma.spec.create({
      data: { tenant_id: seed.tenantId, project_id: projectId, key, title: `Spec ${key}`, owner_id: createdBy, created_by: createdBy },
    });
    return { id: spec.id, key };
  };
  const makeTask = async (projectId: string, specId: string, createdBy: string, key: string) => {
    const task = await prisma.task.create({
      data: { tenant_id: seed.tenantId, project_id: projectId, spec_id: specId, key, title: `Task ${key}`, created_by: createdBy },
    });
    return { id: task.id, key };
  };
  const specA = await makeSpec(projectA.id, seed.owner, `${keyA}-1`);
  const taskA = await makeTask(projectA.id, specA.id, seed.owner, `${keyA}-1.1`);
  const specA2 = await makeSpec(projectA.id, seed.owner, `${keyA}-2`);
  const taskA2 = await makeTask(projectA.id, specA2.id, seed.owner, `${keyA}-2.1`);
  const specB = await makeSpec(projectB.id, seed.otherTeamUser, `${keyB}-1`);
  const taskB = await makeTask(projectB.id, specB.id, seed.otherTeamUser, `${keyB}-1.1`);
  const owner = await seedCredentialFor(prisma, tracker, clock, { userId: seed.owner, tenantId: seed.tenantId });
  const other = await seedCredentialFor(prisma, tracker, clock, { userId: seed.otherTeamUser, tenantId: seed.tenantId });
  return {
    seed,
    owner,
    other,
    projectA: projectA.id,
    projectB: projectB.id,
    specA,
    taskA,
    specA2,
    taskA2,
    specB,
    taskB,
    missingSpecKey: `${keyA}-99`,
  };
}

/**
 * Deletes every seeded row: agent rows first (they reference credentials, users and tenants with Restrict), then
 * the hook credentials, pairings and grants, the projects tenants, and the hook-seeded tenants and users.
 */
export async function cleanupAgentRunsSeeds(prisma: PrismaClient, tracker: AgentRunsSeedTracker): Promise<void> {
  const tenantIds = [...tracker.hook.tenantIds, ...tracker.projectSeeds.map((s) => s.tenantId)];
  if (tenantIds.length > 0) {
    await prisma.agentRunEvent.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.agentSubagent.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.agentRun.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.hookCredential.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.hookPairing.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  }
  await prisma.oAuthGrant.deleteMany({ where: { id: { in: [...tracker.hook.grantIds] } } });
  // A hook tenant can hold a membership of a project-seed user (same user, second tenant): drop those tenants
  // before the project users, otherwise tenant_users_user_id_fkey blocks the user delete.
  const hookTenantIds = [...tracker.hook.tenantIds];
  if (hookTenantIds.length > 0) {
    await prisma.auditLog.deleteMany({ where: { tenant_id: { in: hookTenantIds } } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: hookTenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: hookTenantIds } } });
  }
  for (const seed of tracker.projectSeeds) await cleanupProjectsTenant(prisma, seed);
  await cleanupHookSeeds(prisma, tracker.hook);
}

// ---------------------------------------------------------------------------------------------------------------
// Wire bodies
// ---------------------------------------------------------------------------------------------------------------

export type WireEvent = { seq: number; at: string; type: string } & Record<string, unknown>;

/** An event whose `at` is the test clock's now plus `atOffsetMs`. */
export function wireEvent(
  clock: AgentRunsClock,
  seq: number,
  type: string,
  extra: Record<string, unknown> = {},
  atOffsetMs = 0,
): WireEvent {
  return { seq, at: new Date(clock.now().getTime() + atOffsetMs).toISOString(), type, ...extra };
}

export function wireBody(
  hash: string,
  events: WireEvent[],
  options: { kind?: string; client?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return { client: { kind: options.kind ?? 'claude-code', ...(options.client ?? {}) }, session: { hash }, events };
}

const pipe = new IngestValidationPipe();

/** The real route pipe, then the real service: a refused body never reaches storage. */
export function validateBody(body: unknown): IngestEventsDto {
  return pipe.transform(body);
}

export async function ingestBody(service: AgentRunsService, principal: AgentRunPrincipal, body: unknown) {
  return service.ingest(principal, validateBody(body));
}

// ---------------------------------------------------------------------------------------------------------------
// Hostile markers (AC-03)
// ---------------------------------------------------------------------------------------------------------------

export interface HostileBody {
  name: string;
  /** The substring that must never reach storage or a response. */
  marker: string;
  body: Record<string, unknown>;
}

/** A tag unique to one test run (8 hex characters). */
export const newRunTag = (): string => randomUUID().replace(/-/g, '').slice(0, 8);

/** A valid base body: every position of the contract filled with a legal value. */
function baseBody(hash: string): Record<string, unknown> & { events: Array<Record<string, unknown>> } {
  const at = new Date().toISOString();
  return {
    client: { kind: 'claude-code', version: '1.2.3', plugin: 'allye' },
    session: { hash },
    events: [
      { seq: 1, at, type: 'state', state: 'working', code: 'turn_ended' },
      { seq: 2, at, type: 'tool', tool: 'Bash' },
      { seq: 3, at, type: 'sub_start', sub: { id: 'sub_1', type: 'allye:bridge-pilot', task: 'ABC-1.1' } },
      { seq: 4, at, type: 'sub_stop', sub: { id: 'sub_1', type: 'allye:bridge-pilot', outcome: 'pass' } },
      { seq: 5, at, type: 'bind', bind: { source: 'mcp', spec: 'ABC-1', task: 'ABC-1.1', role: 'bridge', mode: 'mission' } },
      { seq: 6, at, type: 'gates', gates: ['SHIELD_CLEAR'] },
    ],
  };
}

/**
 * One body per string position of the contract, each carrying a hostile marker that violates that position's
 * pattern or enumeration (a space or slash in a pattern field, an unknown value in an enum). Each must be refused.
 */
export function hostileBodies(tag: string, hash: string): HostileBody[] {
  const mk = (position: string): string => `HOSTILE_${tag}_${position} x/y`;
  const cases: Array<{ name: string; edit: (b: ReturnType<typeof baseBody>, marker: string) => void }> = [
    { name: 'client.kind', edit: (b, m) => void ((b.client as Record<string, unknown>).kind = m) },
    { name: 'client.version', edit: (b, m) => void ((b.client as Record<string, unknown>).version = m) },
    { name: 'client.plugin', edit: (b, m) => void ((b.client as Record<string, unknown>).plugin = m) },
    { name: 'session.hash', edit: (b, m) => void ((b.session as Record<string, unknown>).hash = m) },
    { name: 'event.type', edit: (b, m) => void (b.events[0].type = m) },
    { name: 'event.at', edit: (b, m) => void (b.events[0].at = m) },
    { name: 'event.state', edit: (b, m) => void (b.events[0].state = m) },
    { name: 'event.code', edit: (b, m) => void (b.events[0].code = m) },
    { name: 'event.tool', edit: (b, m) => void (b.events[1].tool = m) },
    { name: 'sub.id', edit: (b, m) => void ((b.events[2].sub as Record<string, unknown>).id = m) },
    { name: 'sub.type', edit: (b, m) => void ((b.events[2].sub as Record<string, unknown>).type = m) },
    { name: 'sub.task', edit: (b, m) => void ((b.events[2].sub as Record<string, unknown>).task = m) },
    { name: 'sub.outcome', edit: (b, m) => void ((b.events[3].sub as Record<string, unknown>).outcome = m) },
    { name: 'bind.source', edit: (b, m) => void ((b.events[4].bind as Record<string, unknown>).source = m) },
    { name: 'bind.spec', edit: (b, m) => void ((b.events[4].bind as Record<string, unknown>).spec = m) },
    { name: 'bind.task', edit: (b, m) => void ((b.events[4].bind as Record<string, unknown>).task = m) },
    { name: 'bind.role', edit: (b, m) => void ((b.events[4].bind as Record<string, unknown>).role = m) },
    { name: 'bind.mode', edit: (b, m) => void ((b.events[4].bind as Record<string, unknown>).mode = m) },
    { name: 'gates[0]', edit: (b, m) => void (b.events[5].gates = [m]) },
    { name: 'unknown field value', edit: (b, m) => void (b.events[1].extra = m) },
  ];
  const out: HostileBody[] = cases.map((c) => {
    const body = baseBody(hash);
    const marker = mk(c.name.replace(/[^A-Za-z0-9]/g, ''));
    c.edit(body, marker);
    return { name: c.name, marker, body };
  });
  // An unknown field NAME is a marker too.
  const unknownName = `HOSTILE_${tag}_fieldname`;
  const named = baseBody(hash);
  (named as Record<string, unknown>)[unknownName] = 1;
  out.push({ name: 'unknown field name', marker: unknownName, body: named });
  return out;
}

export interface ValidMarkers {
  tool: string;
  subTool: string;
  subId: string;
  subType: string;
  version: string;
  plugin: string;
  specKey: string;
  taskKey: string;
}

/** Pattern-valid hostile values: legal in shape, so the contract accepts them; storage decides where they may land. */
export function validMarkers(tag: string): ValidMarkers {
  const upper = tag.toUpperCase();
  return {
    tool: `Mk${tag}Tool`,
    subTool: `Mk${tag}SubTool`,
    subId: `mksub_${tag}`,
    subType: `mk:type:${tag}`,
    version: `v${tag}`,
    plugin: `p${tag}`,
    specKey: `ZZ${upper}-7`,
    taskKey: `ZY${upper}-7.3`,
  };
}

/** A batch that exercises every string position with the pattern-valid markers. */
export function validMarkerEvents(clock: AgentRunsClock, markers: ValidMarkers): WireEvent[] {
  return [
    wireEvent(clock, 1, 'state', { state: 'working', code: 'turn_ended' }),
    wireEvent(clock, 2, 'tool', { tool: markers.tool }),
    wireEvent(clock, 3, 'sub_start', { sub: { id: markers.subId, type: markers.subType, task: markers.taskKey } }),
    wireEvent(clock, 4, 'sub_tool', { sub: { id: markers.subId, type: markers.subType }, tool: markers.subTool }),
    wireEvent(clock, 5, 'bind', { bind: { source: 'mcp', spec: markers.specKey, task: markers.taskKey, role: 'bridge', mode: 'mission' } }),
    wireEvent(clock, 6, 'gates', { gates: ['SHIELD_CLEAR'] }),
    wireEvent(clock, 7, 'sub_stop', { sub: { id: markers.subId, type: markers.subType, outcome: 'pass' } }),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Dumps
// ---------------------------------------------------------------------------------------------------------------

export type Row = Record<string, unknown>;

export interface TableDump {
  agent_runs: Row[];
  agent_subagents: Row[];
  agent_run_events: Row[];
}

/** Every row of the three tables of the given tenants as to_jsonb, through the application connection. */
export async function dumpTables(prisma: PrismaClient, tenantIds: string[]): Promise<TableDump> {
  const runs = await prisma.$queryRaw<Array<{ row: Row }>>`
    SELECT to_jsonb(t) AS row FROM agent_runs t WHERE t.tenant_id = ANY(${tenantIds}::text[]) ORDER BY t.id`;
  const subs = await prisma.$queryRaw<Array<{ row: Row }>>`
    SELECT to_jsonb(t) AS row FROM agent_subagents t WHERE t.tenant_id = ANY(${tenantIds}::text[]) ORDER BY t.id`;
  const events = await prisma.$queryRaw<Array<{ row: Row }>>`
    SELECT to_jsonb(t) AS row FROM agent_run_events t WHERE t.tenant_id = ANY(${tenantIds}::text[]) ORDER BY t.id`;
  return {
    agent_runs: runs.map((r) => r.row),
    agent_subagents: subs.map((r) => r.row),
    agent_run_events: events.map((r) => r.row),
  };
}

/** The `table.column` positions whose stored value contains `needle`. */
export function locate(dump: TableDump, needle: string): string[] {
  const found = new Set<string>();
  for (const [table, rows] of Object.entries(dump) as Array<[string, Row[]]>) {
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        if (value !== null && JSON.stringify(value).includes(needle)) found.add(`${table}.${column}`);
      }
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Logger spy (AC-16)
// ---------------------------------------------------------------------------------------------------------------

export interface LoggedCall {
  method: string;
  args: unknown[];
}

const LOGGER_METHODS = ['logInfo', 'logError', 'logWarn', 'logDebug', 'logOperationStart', 'logOperationEnd', 'logOperationFailed'] as const;

/** Records every LoggerService call (and swallows it); call `restore()` when done. */
export function spyOnLogger(): { calls: LoggedCall[]; restore: () => void } {
  const calls: LoggedCall[] = [];
  const target = LoggerService as unknown as Record<string, (...args: unknown[]) => void>;
  const spies = LOGGER_METHODS.map((method) =>
    jest.spyOn(target, method).mockImplementation((...args: unknown[]) => {
      calls.push({ method, args });
    }),
  );
  return { calls, restore: () => spies.forEach((s) => s.mockRestore()) };
}
