import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import type { PrismaClient } from '@prisma/client';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { KbSweeperLock } from '../../../../modules/kb/sweepers/sweeper-lock.js';
import { LivePushRepository } from '../../../../modules/live/infrastructure/live-push.repository.js';
import { LiveRequestsRepository, type LiveRequestRow, type NewLiveRequest } from '../../../../modules/live/infrastructure/live-requests.repository.js';
import { retentionDeleteRuns } from '../../../../modules/live/infrastructure/live-requests-retention.js';
import { LiveRequestNonce } from '../../../../modules/live/requests/nonce.js';
import type { LivePresence } from '../../../../modules/live/requests/presence.js';
import { LiveRequestsReadService } from '../../../../modules/live/requests/requests.read.js';
import {
  LiveRequestsService,
  type LiveRequestEventsPort,
  type LiveRequestPrincipal,
  type LiveWaitRuntime,
} from '../../../../modules/live/requests/requests.service.js';
import { LiveRequestsSweeper } from '../../../../modules/live/requests/requests.sweeper.js';
import type { LiveRequestEvent, LiveRequestStateChange } from '../../../../modules/live/requests/requests.types.js';
import { UserSettingsRepository } from '../../../../modules/user-settings/infrastructure/user-settings.repository.js';
import {
  DAY_MS,
  HOUR_MS,
  TestClock,
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  describeDb,
  hex64,
  seedAgentUser,
  seedRun,
  type AgentRunsSeedTracker,
  type AgentUser,
} from '../../agent-runs/agent-runs-db.harness.js';
import { agentRunsApply } from '../../live/live-db.harness.js';

/**
 * Real-database helpers of the Live requests suites (ALY-268.10). They need the disposable CI database
 * (DATABASE_URL = OAUTH_DATABASE_URL, `prisma db push` schema plus the objects agent-runs-apply.cjs re-applies, which now include
 * the live_requests folder: audit trigger, retention function, revokes). `describeDb` skips locally without it and FAILS in CI
 * without it; a skipped run is never evidence. Every secret is a generated throwaway value and nothing here prints one.
 *
 * Nothing in these suites asserts an elapsed wall-clock bound: time is the database clock (rows are backdated or expired with SQL)
 * and the wait loop's injectable runtime counts poll iterations instead of measuring them.
 */
export { describeDb, hex64, DAY_MS, HOUR_MS, TestClock, createAgentRunsSeedTracker, seedAgentUser, seedRun };
export type { AgentRunsSeedTracker, AgentUser, LiveRequestRow, LiveRequestPrincipal };

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs') as { testDatabaseUrl(): string };
export { testDatabaseUrl };

/** A 40 character throwaway nonce key (the real key is >= 32 characters from the operator's environment). */
export const NONCE_KEY = 'k'.repeat(40);

export async function applyDbObjects(): Promise<void> {
  const applied = await agentRunsApply.applyAgentRuns();
  if (!applied.present) throw new Error(`live requests objects could not be applied: ${applied.error ?? 'unknown error'}`);
}

/** Records what the service publishes (the owner stream publisher is a different, separate seam). */
export class RecordingEvents implements LiveRequestEventsPort {
  readonly opened_: Array<{ tenantId: string; userId: string; event: LiveRequestEvent }> = [];
  readonly changed: Array<{ tenantId: string; userId: string; change: LiveRequestStateChange }> = [];
  opened(tenantId: string, userId: string, event: LiveRequestEvent): void {
    this.opened_.push({ tenantId, userId, event });
  }
  stateChanged(tenantId: string, userId: string, change: LiveRequestStateChange): void {
    this.changed.push({ tenantId, userId, change });
  }
}

/** One API replica: its own Prisma pool and its own service instances over the one database. */
export interface RequestsNode {
  moduleRef: TestingModule;
  prisma: PrismaService;
  repository: LiveRequestsRepository;
  push: LivePushRepository;
  settings: UserSettingsRepository;
  nonce: LiveRequestNonce;
  events: RecordingEvents;
  service: LiveRequestsService;
  reader: LiveRequestsReadService;
  sweeper: LiveRequestsSweeper;
  /** The real Detailed Live lookup (user_settings; no row = on). */
  texts: { textsAllowed(userId: string): Promise<boolean> };
  close(): Promise<void>;
}

export interface NodeOptions {
  nonceKey?: string | undefined;
  presence?: LivePresence;
}

export async function createNode(options: NodeOptions = {}): Promise<RequestsNode> {
  const moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
  const prisma = moduleRef.get(PrismaService);
  const repository = new LiveRequestsRepository(prisma);
  const settings = new UserSettingsRepository(prisma);
  const key = 'nonceKey' in options ? options.nonceKey : NONCE_KEY;
  const nonce = new LiveRequestNonce({ get: () => key } as never);
  const events = new RecordingEvents();
  const presence: LivePresence = options.presence ?? { ownerSeenWithin: () => true };
  const texts = { textsAllowed: async (userId: string) => (await settings.findDetailedLive(userId)) ?? true };
  const push = new LivePushRepository(prisma);
  const service = new LiveRequestsService(repository, presence, texts, events, nonce, push);
  const reader = new LiveRequestsReadService(repository, texts, nonce);
  const sweeper = new LiveRequestsSweeper(new KbSweeperLock(prisma), repository, service, texts, push);
  return {
    moduleRef,
    prisma,
    repository,
    push,
    settings,
    nonce,
    events,
    service,
    reader,
    sweeper,
    texts,
    close: () => moduleRef.close(),
  };
}

export interface Owner {
  user: AgentUser;
  run: { id: string; hash: string };
  /** The interactive session of the owner (the decision caller). */
  caller: { userId: string; tenantId: string; principal: 'jwt'; authTime: number };
  /** The plugin's hook credential principal (open, wait, ack, cancel). */
  principal: LiveRequestPrincipal;
}

const clock = new TestClock();

/** A user with a tenant, a hook credential and one open run (last_seq 1). */
export async function seedOwner(prisma: PrismaClient, tracker: AgentRunsSeedTracker, existing?: { userId?: string }): Promise<Owner> {
  const user = await seedAgentUser(prisma, tracker, clock, existing);
  return ownerWithRun(prisma, user);
}

export async function ownerWithRun(prisma: PrismaClient, user: AgentUser): Promise<Owner> {
  const run = await seedRun(prisma, { tenantId: user.tenantId, userId: user.userId, credentialId: user.credentialId, receivedAt: clock.now(), lastSeq: 1 });
  return { user, run, caller: { userId: user.userId, tenantId: user.tenantId, principal: 'jwt', authTime: freshAuthTime() }, principal: user.principal };
}

/** ALY-289.6: the auth_time (seconds) of a sign-in that just happened, so an allow reaches the conditional update. */
export const freshAuthTime = (): number => Math.floor(Date.now() / 1000);

let counter = 0;
const unique = (): string => `${Date.now().toString(36)}${(counter++).toString(36)}`;

/** A pending, answerable request written through the repository (the database clock stamps it). */
export function insertRequest(node: Pick<RequestsNode, 'repository'>, owner: Owner, over: Partial<NewLiveRequest> = {}): Promise<LiveRequestRow> {
  return node.repository.createRequest({
    id: randomUUID(),
    tenantId: owner.user.tenantId,
    runId: owner.run.id,
    userId: owner.user.userId,
    credentialId: owner.user.credentialId,
    kind: 'permission',
    tu: `tu${unique()}`,
    h: null,
    hash: hex64(),
    risk: 'normal',
    tool: 'Bash',
    phrase: 'run ls',
    questions: null,
    answerable: true,
    ttlSeconds: 600,
    ...over,
  });
}

/** The decision body a first-party session would send: the request's own hash and nonce. */
export function decisionBody(node: Pick<RequestsNode, 'nonce'>, row: LiveRequestRow, decision: Record<string, unknown>, nonce?: string) {
  return { hash: row.hash, nonce: nonce ?? (node.nonce.issue(row) as string), decision };
}

/** What a failed or successful service call came to, as a comparable string (`ERR:<status>:<code>[:by=..]` or `OK:<json>`). */
export async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    return `OK:${JSON.stringify(await promise)}`;
  } catch (error) {
    const e = error as { getStatus?: () => number; getResponse?: () => { code?: string; by?: string }; message?: string };
    if (typeof e.getStatus !== 'function') return `THROWN:${String(e.message).slice(0, 300)}`;
    const body = e.getResponse?.() ?? {};
    return `ERR:${e.getStatus()}:${body.code ?? '?'}${body.by ? `:by=${body.by}` : ''}`;
  }
}

export const tally = (values: string[]): Record<string, number> =>
  values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});

type AuditSummary = {
  seq: number;
  event: string;
  actor_kind: string;
  client_kind: string | null;
  device: string | null;
  decision_summary: string | null;
  option_id: string | null;
  option_scope: string | null;
  risk: string | null;
  auth_time: number | null;
};

export function auditOf(prisma: PrismaClient, requestId: string): Promise<AuditSummary[]> {
  return prisma.$queryRaw<AuditSummary[]>`SELECT seq, event, actor_kind, client_kind, device, decision_summary, option_id, option_scope, risk, auth_time::int AS auth_time FROM live_request_audit WHERE request_id = ${requestId} ORDER BY seq`;
}

export async function rowOf(prisma: PrismaClient, id: string) {
  const rows = await prisma.$queryRaw<
    Array<{ state: string; decision: Record<string, unknown> | null; nonce_failures: number; phrase: string | null; questions: unknown; answerable: boolean; resolved_at: Date | null }>
  >`SELECT state, decision, nonce_failures, phrase, questions, answerable, resolved_at FROM live_requests WHERE id = ${id}`;
  return rows[0];
}

/** Moves a request's `expires_at` by the DATABASE clock (`seconds` < 0 is in the past), never a JS date. */
export async function setExpiry(prisma: PrismaClient, id: string, seconds: number): Promise<void> {
  await prisma.$executeRaw`UPDATE live_requests SET expires_at = timezone('utc', now()) + make_interval(secs => ${seconds}) WHERE id = ${id}`;
}

/** Moves a request's `created_at` into the past by the database clock. */
export async function backdateCreated(prisma: PrismaClient, id: string, seconds: number): Promise<void> {
  await prisma.$executeRaw`UPDATE live_requests SET created_at = timezone('utc', now()) - make_interval(secs => ${seconds}) WHERE id = ${id}`;
}

/** A wait runtime with no real waiting: `sleep` runs the hook then advances a fake clock by the requested time. */
export class FakeWaitRuntime implements LiveWaitRuntime {
  private at = 0;
  readonly sleeps: number[] = [];
  onSleep: (call: number) => Promise<void> | void = () => undefined;
  now(): number {
    return this.at;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    await this.onSleep(this.sleeps.length);
    this.at += ms;
  }
}

/**
 * Deletes every seeded row. live_request_audit has no foreign key and refuses a plain DELETE, so the runs' audit rows and
 * requests leave through the retention function first (the same path production uses), then the usual seed cleanup.
 */
export async function cleanupLiveSeeds(prisma: PrismaClient, tracker: AgentRunsSeedTracker): Promise<void> {
  const tenantIds = [...tracker.hook.tenantIds, ...tracker.projectSeeds.map((s) => s.tenantId)];
  const userIds = [...tracker.hook.userIds];
  if (tenantIds.length > 0) {
    const runs = await prisma.agentRun.findMany({ where: { tenant_id: { in: tenantIds } }, select: { id: true } });
    await retentionDeleteRuns(prisma, runs.map((r) => r.id));
  }
  if (userIds.length > 0) {
    await prisma.livePushSubscription.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.userSettings.deleteMany({ where: { user_id: { in: userIds } } });
  }
  await cleanupAgentRunsSeeds(prisma, tracker);
}
