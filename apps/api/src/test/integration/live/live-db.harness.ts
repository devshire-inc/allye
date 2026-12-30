import { randomBytes, randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import type { PrismaClient } from '@prisma/client';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { PermissionsService } from '../../../access/permissions/permissions.service.js';
import { EventsRepository } from '../../../modules/events/infrastructure/events.repository.js';
import { EventsService } from '../../../modules/events/events.service.js';
import type { SseEvent } from '../../../modules/events/interfaces/sse-event.interface.js';
import { LiveRepository } from '../../../modules/live/infrastructure/live.repository.js';
import { createPgListenerClient, LiveBus, type LiveBusExecutor } from '../../../modules/live/live-bus.js';
import { LiveReadService } from '../../../modules/live/live-read.service.js';
import { LiveSink } from '../../../modules/live/live-sink.js';
import { LiveSpecProgressService } from '../../../modules/live/live-spec-progress.service.js';
import { ProjectEventsPublisher } from '../../../modules/projects/shared/project-events.publisher.js';
import { ProjectAccessService } from '../../../modules/projects/shared/project-access.service.js';
import {
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  describeDb,
  seedBindingFixtures,
  seedCredentialFor,
  seedHistory,
  seedAgentUser,
  seedSubagentRow,
  type AgentRunsSeedTracker,
  type AgentUser,
  type BindingFixtures,
} from '../agent-runs/agent-runs-db.harness.js';

/**
 * Real-database helpers of the Live suites (ALY-202.8). They need the disposable CI database
 * (DATABASE_URL = OAUTH_DATABASE_URL, `prisma db push` schema plus the agent_runs objects that
 * agent-runs-apply.cjs re-applies). `describeDb` skips locally without it and fails in CI without it; a skipped
 * run is never evidence. Everything is a generated throwaway value; the database URL is only handed to the
 * listener factory and is never logged or asserted on.
 */
export { describeDb, cleanupAgentRunsSeeds, createAgentRunsSeedTracker, seedAgentUser, seedBindingFixtures, seedCredentialFor, seedHistory, seedSubagentRow };
export type { AgentRunsSeedTracker, AgentUser, BindingFixtures };

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const agentRunsApply = require('../agent-runs/agent-runs-apply.cjs') as {
  applyAgentRuns(): Promise<{ present: boolean; changed: number; steps: string[]; error?: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs') as { testDatabaseUrl(): string };

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

/** A clock for credential seeding only (the Live services read "now" from the database rows and the system clock). */
export const systemClock = { now: (): Date => new Date(Math.floor(Date.now() / 1000) * 1000) };

export interface LiveWorld {
  moduleRef: TestingModule;
  prisma: PrismaService;
}

export async function createLiveWorld(): Promise<LiveWorld> {
  const moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
  return { moduleRef, prisma: moduleRef.get(PrismaService) };
}

/**
 * One API replica: its own EventsService, LiveBus (real pg_notify through the pooled executor, real LISTEN on a
 * dedicated direct connection built from the CI test database URL), read service, sink, spec progress service and
 * publisher. Two nodes on one database behave like two replicas (no in-process state is shared).
 */
export interface LiveNode {
  events: EventsService;
  bus: LiveBus;
  read: LiveReadService;
  sink: LiveSink;
  progress: LiveSpecProgressService;
  publisher: ProjectEventsPublisher;
  close(): Promise<void>;
}

export function createLiveReadService(prisma: PrismaService, texts?: { textsAllowed(userId: string): Promise<boolean> }): LiveReadService {
  const permissions = new PermissionsService(prisma);
  return new LiveReadService(new LiveRepository(prisma), new ProjectAccessService(prisma, permissions), permissions, texts);
}

export async function createLiveNode(prisma: PrismaService): Promise<LiveNode> {
  const events = new EventsService(new EventsRepository(prisma)); // onModuleInit (cleanup timer) is not called
  const executor: LiveBusExecutor = { query: (text, values) => prisma.$executeRawUnsafe(text, ...values) };
  const bus = new LiveBus(
    events,
    executor,
    createPgListenerClient,
    { url: testDatabaseUrl(), production: false },
    { list: () => events.listUserRecipients() },
  );
  await bus.onModuleInit(); // resolves after connect + LISTEN
  const read = createLiveReadService(prisma);
  const sink = new LiveSink(read, bus);
  const progress = new LiveSpecProgressService(new LiveRepository(prisma), read, bus);
  const publisher = new ProjectEventsPublisher(events, progress);
  return {
    events,
    bus,
    read,
    sink,
    progress,
    publisher,
    close: async () => {
      progress.onModuleDestroy();
      sink.onModuleDestroy();
      await bus.onModuleDestroy();
      events.onModuleDestroy();
    },
  };
}

/** Records what one open stream receives. */
export class StreamRecorder {
  readonly received: SseEvent[] = [];
  private readonly stop: () => void;

  constructor(subscribe: (callback: (event: SseEvent) => void) => { unsubscribe: () => void }) {
    this.stop = subscribe((event) => this.received.push(event)).unsubscribe;
  }

  names(): string[] {
    return this.received.map((e) => e.event_type);
  }

  of(name: string): SseEvent[] {
    return this.received.filter((e) => e.event_type === name);
  }

  close(): void {
    this.stop();
  }
}

export const userStream = (events: EventsService, tenantId: string, userId: string): StreamRecorder =>
  new StreamRecorder((cb) => events.subscribeUser(tenantId, userId, cb, () => undefined));

export const teamStream = (events: EventsService, tenantId: string, teamId: string): StreamRecorder =>
  new StreamRecorder((cb) => events.subscribe(tenantId, teamId, cb));

/** Polls until `check` is true; throws (with the label) after `timeoutMs`. */
export async function waitFor(label: string, check: () => boolean, timeoutMs = 8000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export const hex64 = (): string => randomBytes(32).toString('hex');

export interface SeedLiveRunOptions {
  user: Pick<AgentUser, 'userId' | 'tenantId' | 'credentialId'>;
  state?: string;
  role?: 'bridge' | 'session';
  specId?: string | null;
  taskId?: string | null;
  endedAt?: Date | null;
  receivedAt?: Date;
}

/** An agent_runs row with a binding, written directly (the Live suites read it, they do not test ingest). */
export async function seedLiveRun(prisma: PrismaClient, options: SeedLiveRunOptions): Promise<{ id: string; shortId: string }> {
  const id = randomUUID();
  const hash = hex64();
  const at = options.receivedAt ?? systemClock.now();
  const ended = options.endedAt ?? null;
  await prisma.agentRun.create({
    data: {
      id,
      tenant_id: options.user.tenantId,
      user_id: options.user.userId,
      hook_credential_id: options.user.credentialId,
      agent_kind: 'claude-code',
      client_session_hash: hash,
      short_id: hash.slice(0, 4),
      role: options.role ?? 'session',
      state: options.state ?? (ended ? 'ended' : 'working'),
      state_since: at,
      started_at: at,
      last_event_at: at,
      received_at: at,
      ended_at: ended,
      end_reason: ended ? 'other' : null,
      spec_id: options.specId ?? null,
      task_id: options.taskId ?? null,
      binding_source: options.specId ? 'skill' : null,
      gates: [],
      last_seq: BigInt(0),
      event_window_started_at: at,
      event_window_count: 0,
      created_at: at,
    },
  });
  return { id, shortId: hash.slice(0, 4) };
}

export interface SeedTaskOptions {
  tenantId: string;
  projectId: string;
  specId: string;
  createdBy: string;
  key: string;
  status?: 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled';
  position?: number;
  prUrl?: string | null;
  dependsOn?: string[];
}

/** A task with optional dependencies (task ids) and linked pull request. */
export async function seedLiveTask(prisma: PrismaClient, options: SeedTaskOptions): Promise<{ id: string; key: string }> {
  const task = await prisma.task.create({
    data: {
      tenant_id: options.tenantId,
      project_id: options.projectId,
      spec_id: options.specId,
      key: options.key,
      title: `Task ${options.key}`,
      status: options.status ?? 'todo',
      position: options.position ?? 0,
      pr_url: options.prUrl ?? null,
      created_by: options.createdBy,
    },
  });
  for (const dependsOn of options.dependsOn ?? []) {
    await prisma.taskDependency.create({ data: { task_id: task.id, depends_on_task_id: dependsOn } });
  }
  return { id: task.id, key: options.key };
}

/** Rows of sse_events of a tenant (the only table the ephemeral live events must never touch). */
export const countSseEvents = (prisma: PrismaClient, tenantId: string): Promise<number> =>
  prisma.sseEvent.count({ where: { tenant_id: tenantId } });
