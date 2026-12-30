import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TaskStatus } from '@prisma/client';
import {
  MINUTE_MS,
  agentRunsApply,
  cleanupAgentRunsSeeds,
  countSseEvents,
  createAgentRunsSeedTracker,
  createLiveNode,
  createLiveReadService,
  createLiveWorld,
  describeDb,
  seedAgentUser,
  seedBindingFixtures,
  seedCredentialFor,
  seedHistory,
  seedLiveRun,
  seedLiveTask,
  seedSubagentRow,
  systemClock,
  teamStream,
  userStream,
  waitFor,
  type AgentRunsSeedTracker,
  type AgentUser,
  type BindingFixtures,
  type LiveNode,
  type LiveWorld,
  type StreamRecorder,
} from './live-db.harness.js';
import { LiveRepository } from '../../../modules/live/infrastructure/live.repository.js';
import { AgentRunsRepository } from '../../../modules/agent-runs/infrastructure/agent-runs.repository.js';
import { UserSettingsRepository } from '../../../modules/user-settings/infrastructure/user-settings.repository.js';
import { ProjectEventsPublisher } from '../../../modules/projects/shared/project-events.publisher.js';
import {
  TestClock,
  createAgentRunsWorld,
  hex64,
  ingestBody,
  wireBody,
  wireEvent,
  type AgentRunsWorld,
} from '../agent-runs/agent-runs-db.harness.js';

/** ALY-262 D-10: the two writes the service flush makes for a touched spec, in the same order. */
async function touchBoth(
  repository: AgentRunsRepository,
  tx: Parameters<AgentRunsRepository['touchRunSpecs']>[0],
  owner: { tenantId: string; userId: string },
  runId: string,
  specIds: string[],
  at: Date,
): Promise<void> {
  await repository.touchRunSpecs(tx, owner.tenantId, owner.userId, runId, specIds, at);
  await repository.bumpSupersededRunSpecs(tx, owner.tenantId, owner.userId, runId, specIds, at);
}

/**
 * ALY-202.8: Live isolation, two-replica delivery, spec progress and "no sse_events rows" on real PostgreSQL.
 * The first block needs no database and runs everywhere. The describeDb block is CI-only: skipped locally without
 * OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence. Real Prisma, the REAL LiveReadService,
 * EventsService, LiveBus (real pg_notify on the fixed channel, real LISTEN on a direct connection built from the CI
 * test database URL), LiveSink, LiveSpecProgressService and ProjectEventsPublisher; no doubles. Two nodes on one
 * database stand for two API replicas. Negative checks are deterministic: a sentinel is published AFTER the event
 * under test (NOTIFY order is preserved per channel), and once the sentinel arrived anything that would have been
 * delivered has been. All ids and values are generated throwaway values.
 */

describe('live real-database suite wiring (no database)', () => {
  it('lives under integration/live next to its harness and exports what the describeDb block uses', () => {
    expect(path.basename(__dirname)).toBe('live');
    expect(path.basename(path.dirname(__dirname))).toBe('integration');
    expect(fs.existsSync(path.join(__dirname, 'live-db.harness.ts'))).toBe(true);
    expect(typeof describeDb).toBe('function');
    expect(typeof createLiveNode).toBe('function');
    expect(typeof agentRunsApply.applyAgentRuns).toBe('function');
  });
});

describeDb('Live read model and push on PostgreSQL (ALY-202.8, CI-only)', () => {
  let world: LiveWorld;
  let nodeA: LiveNode;
  let nodeB: LiveNode;
  let tracker: AgentRunsSeedTracker;
  let streams: StreamRecorder[];

  const prismaOf = () => world.prisma;
  const track = <T extends StreamRecorder>(stream: T): T => {
    streams.push(stream);
    return stream;
  };
  const userCtx = (fx: BindingFixtures, userId: string, teamId: string) => ({
    tenantId: fx.seed.tenantId,
    userId,
    teamId,
    teamIds: [teamId],
    source: 'web' as const,
  });
  const credentialOf = (fx: BindingFixtures, userId: string): Promise<AgentUser> =>
    seedCredentialFor(prismaOf(), tracker, systemClock, { userId, tenantId: fx.seed.tenantId });

  beforeAll(async () => {
    const applied = await agentRunsApply.applyAgentRuns();
    if (!applied.present) throw new Error(`agent runs objects could not be applied: ${applied.error ?? 'unknown error'}`);
    world = await createLiveWorld();
    nodeA = await createLiveNode(world.prisma);
    nodeB = await createLiveNode(world.prisma);
    // warm-up: pool connection, LISTEN sessions and the NOTIFY path are hot before any timed assertion
    await world.prisma.$queryRaw`SELECT 1`;
    const warmTenant = randomUUID();
    const warmUser = randomUUID();
    for (const [from, to] of [
      [nodeA, nodeB],
      [nodeB, nodeA],
    ] as const) {
      const warm = userStream(to.events, warmTenant, warmUser);
      await from.bus.publish(warmTenant, warmUser, 'live.resync', {});
      await waitFor('warm-up notification', () => warm.of('live.resync').length >= 1, 30_000);
      warm.close();
    }
  }, 180_000);

  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
    streams = [];
  });

  afterEach(async () => {
    for (const stream of streams) stream.close();
    await nodeA.progress.idle();
    await nodeB.progress.idle();
    await nodeA.sink.idle();
    await cleanupAgentRunsSeeds(world.prisma, tracker);
  });

  afterAll(async () => {
    await nodeA?.close();
    await nodeB?.close();
    await world?.moduleRef.close();
  });

  // -------------------------------------------------------------------------------------------------------------
  // AC-01
  // -------------------------------------------------------------------------------------------------------------

  it('AC-01: a user reads only their own runs, never another user of the same team and tenant, nor another tenant', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const reviewer = await credentialOf(fx, fx.seed.reviewer); // same team A and tenant as the owner
    const sameUserOtherTenant = await seedAgentUser(prismaOf(), tracker, systemClock, { userId: fx.owner.userId });
    const stranger = await seedAgentUser(prismaOf(), tracker, systemClock);

    const ownerRun = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const reviewerRun = await seedLiveRun(prismaOf(), { user: reviewer, specId: fx.specA.id });
    const otherTenantRun = await seedLiveRun(prismaOf(), { user: sameUserOtherTenant });
    const strangerRun = await seedLiveRun(prismaOf(), { user: stranger });
    const reviewerSubagentId = await seedSubagentRow(prismaOf(), { tenantId: reviewer.tenantId, runId: reviewerRun.id, lastEventAt: new Date() });
    const [reviewerEventId] = await seedHistory(prismaOf(), {
      tenantId: reviewer.tenantId,
      userId: reviewer.userId,
      runId: reviewerRun.id,
      count: 1,
      newestReceivedAt: new Date(),
    });

    const read = createLiveReadService(prismaOf());
    const ownerView = await read.read({ tenantId: fx.owner.tenantId, userId: fx.owner.userId });
    expect(ownerView.runs.map((r) => r.id)).toEqual([ownerRun.id]);
    expect(ownerView.runs.flatMap((r) => r.subagents.map((sub) => sub.id))).not.toContain(reviewerSubagentId);
    expect(ownerView.events.map((e) => e.id)).not.toContain(reviewerEventId);
    expect(ownerView.events.every((e) => e.runId === ownerRun.id)).toBe(true);

    const reviewerView = await read.read({ tenantId: reviewer.tenantId, userId: reviewer.userId });
    expect(reviewerView.runs.map((r) => r.id)).toEqual([reviewerRun.id]);
    expect(reviewerView.runs[0].subagents.map((sub) => sub.id)).toEqual([reviewerSubagentId]);
    expect(reviewerView.events.map((e) => e.id)).toEqual([reviewerEventId]);

    // the same user id in a second tenant sees only that tenant's run, and the first tenant never leaks into it
    const otherTenantView = await read.read({ tenantId: sameUserOtherTenant.tenantId, userId: sameUserOtherTenant.userId });
    expect(otherTenantView.runs.map((r) => r.id)).toEqual([otherTenantRun.id]);
    const strangerView = await read.read({ tenantId: stranger.tenantId, userId: stranger.userId });
    expect(strangerView.runs.map((r) => r.id)).toEqual([strangerRun.id]);
    // a principal asking with a tenant that is not theirs gets nothing at all
    const wrongTenant = await read.read({ tenantId: stranger.tenantId, userId: fx.owner.userId });
    expect(wrongTenant.runs).toEqual([]);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // AC-03
  // -------------------------------------------------------------------------------------------------------------

  it('AC-03: tasks carry status, blocked (cancelled counts as resolved), dependsOn keys with statuses and prLinked', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const base = { tenantId: fx.seed.tenantId, projectId: fx.projectA, createdBy: fx.seed.owner };
    const p = fx.specA.key; // task keys: <spec key>.<n>

    // fx.taskA (todo, specA) and fx.taskA2 (todo, specA2, same project) already exist
    await prismaOf().task.update({ where: { id: fx.taskA2.id }, data: { status: 'in_progress' } });
    const cancelled = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.2`, status: 'cancelled', position: 1 });
    const doneInOtherSpec = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA2.id, key: `${fx.specA2.key}.2`, status: 'done', position: 1 });
    const blockedLocal = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.3`, position: 2, dependsOn: [fx.taskA.id] });
    const blockedCross = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.4`, position: 3, dependsOn: [fx.taskA2.id] });
    const onlyCancelled = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.5`, position: 4, dependsOn: [cancelled.id] });
    const mixed = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.6`, position: 5, dependsOn: [cancelled.id, fx.taskA.id] });
    const crossDone = await seedLiveTask(prismaOf(), { ...base, specId: fx.specA.id, key: `${p}.7`, position: 6, dependsOn: [doneInOtherSpec.id] });

    await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const read = createLiveReadService(prismaOf());
    const principal = { tenantId: fx.owner.tenantId, userId: fx.owner.userId };

    const before = (await read.read(principal)).specs.find((s) => s.key === fx.specA.key);
    expect(before).toBeDefined();
    expect(before?.prLinked).toBe(false);

    await prismaOf().task.update({ where: { id: crossDone.id }, data: { pr_url: `https://example.invalid/pull/${randomUUID().slice(0, 6)}` } });
    const spec = (await read.read(principal)).specs.find((s) => s.key === fx.specA.key);
    expect(spec?.prLinked).toBe(true);

    const task = (key: string) => spec?.tasks.find((t) => t.key === key);
    const deps = (key: string) => [...(task(key)?.dependsOn ?? [])].sort((a, b) => a.key.localeCompare(b.key));
    expect(spec?.tasks).toHaveLength(7);
    expect(task(fx.taskA.key)).toMatchObject({ status: 'todo', blocked: false, dependsOn: [] });
    expect(task(cancelled.key)).toMatchObject({ status: 'cancelled', blocked: false });
    expect(task(blockedLocal.key)).toMatchObject({ status: 'todo', blocked: true });
    expect(deps(blockedLocal.key)).toEqual([{ key: fx.taskA.key, status: 'todo' }]);
    // cross-spec dependency in the same project, still in progress: blocks
    expect(task(blockedCross.key)?.blocked).toBe(true);
    expect(deps(blockedCross.key)).toEqual([{ key: fx.taskA2.key, status: 'in_progress' }]);
    // a cancelled dependency counts as resolved
    expect(task(onlyCancelled.key)?.blocked).toBe(false);
    expect(deps(onlyCancelled.key)).toEqual([{ key: cancelled.key, status: 'cancelled' }]);
    // cancelled resolved, but a todo dependency still blocks
    expect(task(mixed.key)?.blocked).toBe(true);
    expect(deps(mixed.key)).toEqual([...[{ key: cancelled.key, status: 'cancelled' }, { key: fx.taskA.key, status: 'todo' }]].sort((a, b) => a.key.localeCompare(b.key)));
    // a done dependency of another spec is resolved
    expect(task(crossDone.key)?.blocked).toBe(false);
    expect(deps(crossDone.key)).toEqual([{ key: doneInOtherSpec.key, status: 'done' }]);

    // prLinked is per bound spec: the other spec has no linked pull request
    await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA2.id });
    const both = await read.read(principal);
    expect(both.specs.find((s) => s.key === fx.specA2.key)?.prLinked).toBe(false);
    expect(both.specs.find((s) => s.key === fx.specA.key)?.prLinked).toBe(true);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // AC-09 and AC-07
  // -------------------------------------------------------------------------------------------------------------

  it('AC-09: a change published through replica A reaches a stream on replica B exactly once, within 2 seconds', async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const onA = track(userStream(nodeA.events, tenantId, userId));
    const onB = track(userStream(nodeB.events, tenantId, userId));
    const marker = randomUUID();

    await nodeA.bus.publish(tenantId, userId, 'live.run.ended', { id: marker, endReason: 'other', endedAt: new Date().toISOString() });
    // AC-09 bound: the wait deadline is the 2 s limit (no separate elapsed-time assertion, ALY-54 architecture rule)
    await waitFor('delivery on replica B', () => onB.of('live.run.ended').length >= 1, 2000);

    // sentinel published after: when it arrived everywhere, a duplicate of the first notification would have too
    await nodeA.bus.publish(tenantId, userId, 'live.resync', {});
    await waitFor('sentinel on both replicas', () => onB.of('live.resync').length >= 1 && onA.of('live.resync').length >= 1, 8000);

    for (const stream of [onA, onB]) {
      const ended = stream.of('live.run.ended');
      expect(ended).toHaveLength(1);
      expect(ended[0].payload).toMatchObject({ id: marker });
      expect(ended[0].tenant_id).toBe(tenantId);
    }
  }, 30_000);

  it('AC-07: a change for user X reaches only X, never user Y of the same team and tenant; the team channel still carries task events', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, teamA } = fx.seed;
    const x = fx.seed.owner;
    const y = fx.seed.reviewer; // same team A and tenant
    const xOnA = track(userStream(nodeA.events, tenantId, x));
    const xOnB = track(userStream(nodeB.events, tenantId, x));
    const yOnA = track(userStream(nodeA.events, tenantId, y));
    const yOnB = track(userStream(nodeB.events, tenantId, y));
    const teamOnA = track(teamStream(nodeA.events, tenantId, teamA));
    const teamOnB = track(teamStream(nodeB.events, tenantId, teamA));

    const marker = randomUUID();
    await nodeA.bus.publish(tenantId, x, 'live.event', { event: { id: marker } });
    await waitFor('X receives the change', () => xOnA.of('live.event').length >= 1 && xOnB.of('live.event').length >= 1, 8000);
    // sentinel for Y, published after the change for X
    await nodeA.bus.publish(tenantId, y, 'live.resync', {});
    await waitFor('sentinel for Y', () => yOnA.of('live.resync').length >= 1 && yOnB.of('live.resync').length >= 1, 8000);

    expect(xOnA.names()).toEqual(['live.event']);
    expect(xOnB.names()).toEqual(['live.event']);
    expect(yOnA.names()).toEqual(['live.resync']);
    expect(yOnB.names()).toEqual(['live.resync']);
    // never on the team channel
    expect(teamOnA.received).toEqual([]);
    expect(teamOnB.received).toEqual([]);

    // team events keep flowing as before (same replica broadcast, row in sse_events)
    const plain = new ProjectEventsPublisher(nodeA.events);
    plain.publish(userCtx(fx, x, teamA), teamA, 'task.status_changed', {
      id: fx.taskA.id,
      key: fx.taskA.key,
      project_id: fx.projectA,
      spec_id: fx.specA.id,
      from: 'todo',
      to: 'in_progress',
    });
    await waitFor('team event on the team channel', () => teamOnA.of('task.status_changed').length >= 1, 8000);
    expect(teamOnA.of('task.status_changed')[0].payload).toMatchObject({ key: fx.taskA.key, from: 'todo', to: 'in_progress' });
    // and it did not leak into the user channels
    expect(xOnA.names()).toEqual(['live.event']);
    expect(yOnA.names()).toEqual(['live.resync']);
  }, 30_000);

  // -------------------------------------------------------------------------------------------------------------
  // ALY-216 AC-08: live.tool is owner-only and ephemeral
  // -------------------------------------------------------------------------------------------------------------

  it('ALY-216 AC-08: live.tool reaches only the run owner, never a teammate nor the team channel, and writes no row', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, teamA } = fx.seed;
    const x = fx.owner;
    const y = await credentialOf(fx, fx.seed.reviewer); // same team A and tenant
    const xRun = await seedLiveRun(prismaOf(), { user: x, specId: fx.specA.id });
    const xEnded = await seedLiveRun(prismaOf(), { user: x, endedAt: new Date(Date.now() - MINUTE_MS) });
    const yRun = await seedLiveRun(prismaOf(), { user: y, specId: fx.specA.id });
    const xSub = await seedSubagentRow(prismaOf(), { tenantId, runId: xRun.id, lastEventAt: new Date() });
    const ySub = await seedSubagentRow(prismaOf(), { tenantId, runId: yRun.id, lastEventAt: new Date() });

    const xOnA = track(userStream(nodeA.events, tenantId, x.userId));
    const xOnB = track(userStream(nodeB.events, tenantId, x.userId));
    const yOnA = track(userStream(nodeA.events, tenantId, y.userId));
    const yOnB = track(userStream(nodeB.events, tenantId, y.userId));
    const teamOnA = track(teamStream(nodeA.events, tenantId, teamA));
    const teamOnB = track(teamStream(nodeB.events, tenantId, teamA));

    const read = createLiveReadService(prismaOf());
    const viewBefore = await read.read({ tenantId, userId: x.userId });
    const sseBefore = await countSseEvents(prismaOf(), tenantId);
    const historyBefore = await prismaOf().agentRunEvent.count({ where: { tenant_id: tenantId } });
    const droppedBefore = nodeA.sink.stats().dropped;

    const at = new Date().toISOString();
    const tool = (over: Record<string, unknown>) =>
      nodeA.sink.publish({ kind: 'tool', tenantId, userId: x.userId, runId: xRun.id, tool: 'Bash', at, ...over } as never);
    // published, in this order: the main session, then a subagent of the run
    tool({});
    tool({ subagentId: xSub, tool: 'Read' });
    // never published: X's id on Y's run, a subagent of another run, an ended run, another tenant
    tool({ runId: yRun.id });
    tool({ subagentId: ySub });
    tool({ runId: xEnded.id });
    tool({ tenantId: randomUUID() });
    await nodeA.sink.idle();
    await waitFor('X receives both live.tool', () => xOnA.of('live.tool').length >= 2 && xOnB.of('live.tool').length >= 2, 8000);
    // sentinel for Y, published after: when it arrived, a leaked live.tool would have too
    await nodeA.bus.publish(tenantId, y.userId, 'live.resync', {});
    await waitFor('sentinel for Y', () => yOnA.of('live.resync').length >= 1 && yOnB.of('live.resync').length >= 1, 8000);

    for (const stream of [xOnA, xOnB]) {
      expect(stream.names()).toEqual(['live.tool', 'live.tool']);
      expect(stream.of('live.tool').map((e) => e.payload)).toEqual([
        { runId: xRun.id, subagentId: null, tool: 'Bash', activity: null, phrases: [], at },
        { runId: xRun.id, subagentId: xSub, tool: 'Read', activity: null, phrases: [], at },
      ]);
    }
    expect(yOnA.names()).toEqual(['live.resync']);
    expect(yOnB.names()).toEqual(['live.resync']);
    expect(teamOnA.received).toEqual([]);
    expect(teamOnB.received).toEqual([]);
    expect(nodeA.sink.stats().dropped - droppedBefore).toBe(4);

    expect(await countSseEvents(prismaOf(), tenantId)).toBe(sseBefore);
    expect(await prismaOf().agentRunEvent.count({ where: { tenant_id: tenantId } })).toBe(historyBefore);
    const viewAfter = await read.read({ tenantId, userId: x.userId });
    expect({ ...viewAfter, serverTime: null }).toEqual({ ...viewBefore, serverTime: null });
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // AC-11
  // -------------------------------------------------------------------------------------------------------------

  async function statusChange(fx: BindingFixtures, from: string, to: string): Promise<void> {
    await prismaOf().task.update({ where: { id: fx.taskA.id }, data: { status: to as TaskStatus } });
    const before = await countSseEvents(prismaOf(), fx.seed.tenantId);
    let rows = before;
    const poll = setInterval(() => void countSseEvents(prismaOf(), fx.seed.tenantId).then((n) => (rows = n)).catch(() => undefined), 25);
    try {
      // through the real publisher, as the transition path does; the notifier is the real spec progress service
      nodeA.publisher.publish(userCtx(fx, fx.seed.owner, fx.seed.teamA), fx.seed.teamA, 'task.status_changed', {
        id: fx.taskA.id,
        key: fx.taskA.key,
        project_id: fx.projectA,
        spec_id: fx.specA.id,
        from,
        to,
      });
      // the notifier runs on a queue: wait for it to take the job (setImmediate) and to drain
      await new Promise((resolve) => setImmediate(resolve));
      await nodeA.progress.idle();
      // the team event row is written fire-and-forget: wait for it so cleanup never races the insert
      await waitFor('team event row', () => rows > before, 8000).catch(() => undefined);
    } finally {
      clearInterval(poll);
    }
  }

  it('AC-11: live.spec.progress then live.run.updated reach each user with an open bound run who may read the spec, in any team, and nobody else', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId } = fx.seed;
    const owner = fx.owner; // team A member: reads specA
    const manager = await credentialOf(fx, fx.seed.manager); // team B, projects:manage: reads specA from another team
    const outsider = fx.other; // team B member without manage: cannot read specA
    const reviewer = await credentialOf(fx, fx.seed.reviewer); // team A member with NO run bound to specA
    const stranger = await seedAgentUser(prismaOf(), tracker, systemClock); // another tenant

    const ownerRun = await seedLiveRun(prismaOf(), { user: owner, specId: fx.specA.id, taskId: fx.taskA.id });
    const managerRun = await seedLiveRun(prismaOf(), { user: manager, specId: fx.specA.id });
    await seedLiveRun(prismaOf(), { user: manager, specId: fx.specA.id, endedAt: new Date(Date.now() - MINUTE_MS) }); // ended: not re-emitted
    await seedLiveRun(prismaOf(), { user: outsider, specId: fx.specA.id });
    await seedLiveRun(prismaOf(), { user: reviewer, specId: fx.specA2.id }); // bound elsewhere
    await seedLiveRun(prismaOf(), { user: stranger, specId: fx.specA.id }); // other tenant, same spec id: a real candidate to filter

    const sOwner = track(userStream(nodeB.events, tenantId, owner.userId));
    const sManager = track(userStream(nodeB.events, tenantId, manager.userId));
    const sOutsider = track(userStream(nodeB.events, tenantId, outsider.userId));
    const sReviewer = track(userStream(nodeB.events, tenantId, reviewer.userId));
    const sStranger = track(userStream(nodeB.events, stranger.tenantId, stranger.userId));

    await statusChange(fx, 'todo', 'in_progress');
    const expectDelivered = (stream: StreamRecorder, runId: string) => {
      // ALY-257.6 (D-07): the task row of the move sits between the progress push and the run snapshot
      expect(stream.names()).toEqual(['live.spec.progress', 'live.event', 'live.run.updated']);
      expect(stream.received[0].payload).toEqual({ specKey: fx.specA.key, taskKey: fx.taskA.key, from: 'todo', to: 'in_progress' });
      expect(stream.received[1].payload).toMatchObject({ event: { runId, kind: 'task', taskKey: fx.taskA.key, from: 'todo', to: 'in_progress' } });
      expect(stream.received[2].payload).toMatchObject({ id: runId, binding: { spec: { key: fx.specA.key } } });
    };
    await waitFor('owner and manager delivered', () => sOwner.received.length >= 3 && sManager.received.length >= 3, 8000);

    // sentinels for everybody else, published after the progress notifications
    for (const who of [outsider, reviewer]) await nodeA.bus.publish(tenantId, who.userId, 'live.resync', {});
    await nodeA.bus.publish(stranger.tenantId, stranger.userId, 'live.resync', {});
    await waitFor(
      'sentinels',
      () => sOutsider.received.length >= 1 && sReviewer.received.length >= 1 && sStranger.received.length >= 1,
      8000,
    );

    expectDelivered(sOwner, ownerRun.id);
    expectDelivered(sManager, managerRun.id); // a user of another team; only the OPEN run is re-emitted
    expect(sOutsider.names()).toEqual(['live.resync']); // cannot read the spec
    expect(sReviewer.names()).toEqual(['live.resync']); // no open run bound to the spec
    expect(sStranger.names()).toEqual(['live.resync']); // another tenant
  }, 60_000);

  it('AC-11: a user who lost access right before the emit receives nothing, even inside the cache window', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, teamA } = fx.seed;
    const owner = fx.owner;
    const reviewer = await credentialOf(fx, fx.seed.reviewer); // team A member
    await seedLiveRun(prismaOf(), { user: owner, specId: fx.specA.id });
    await seedLiveRun(prismaOf(), { user: reviewer, specId: fx.specA.id });
    const sOwner = track(userStream(nodeB.events, tenantId, owner.userId));
    const sReviewer = track(userStream(nodeB.events, tenantId, reviewer.userId));

    // while a member, the reviewer is served (this also warms any readability state)
    await statusChange(fx, 'todo', 'in_progress');
    await waitFor('both delivered', () => sOwner.received.length >= 3 && sReviewer.received.length >= 3, 8000);
    // ALY-257.6 (D-07): the task row of the move sits between the progress push and the run snapshot
    expect(sReviewer.names()).toEqual(['live.spec.progress', 'live.event', 'live.run.updated']);

    // membership removed right before the next emit
    await prismaOf().teamMember.deleteMany({ where: { user_id: reviewer.userId, team_id: teamA } });
    await statusChange(fx, 'in_progress', 'in_review');
    await waitFor('owner gets the second change', () => sOwner.of('live.spec.progress').length >= 2, 8000);
    await nodeA.bus.publish(tenantId, reviewer.userId, 'live.resync', {});
    await waitFor('sentinel for the reviewer', () => sReviewer.of('live.resync').length >= 1, 8000);

    expect(sOwner.of('live.spec.progress').map((e) => e.payload.to)).toEqual(['in_progress', 'in_review']);
    expect(sReviewer.names()).toEqual(['live.spec.progress', 'live.event', 'live.run.updated', 'live.resync']);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // AC-12
  // -------------------------------------------------------------------------------------------------------------

  it('AC-12: delivering live.* events writes no sse_events row', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId } = fx.seed;
    const owner = fx.owner;
    const run = await seedLiveRun(prismaOf(), { user: owner, specId: fx.specA.id });
    const ended = await seedLiveRun(prismaOf(), { user: owner, endedAt: new Date(Date.now() - MINUTE_MS) });
    const subagentId = await seedSubagentRow(prismaOf(), { tenantId, runId: run.id, lastEventAt: new Date() });
    const [eventId] = await seedHistory(prismaOf(), { tenantId, userId: owner.userId, runId: run.id, count: 1, newestReceivedAt: new Date() });
    const stream = track(userStream(nodeB.events, tenantId, owner.userId));

    const rowsBefore = await countSseEvents(prismaOf(), tenantId);

    const change = { tenantId, userId: owner.userId };
    nodeA.sink.publish({ ...change, kind: 'run', runId: run.id });
    nodeA.sink.publish({ ...change, kind: 'subagent', runId: run.id, subagentId });
    nodeA.sink.publish({ ...change, kind: 'event', runId: run.id, eventId });
    nodeA.sink.publish({ ...change, kind: 'ended', runId: ended.id });
    await nodeA.sink.idle();
    nodeA.progress.onTaskStatusChanged({ tenantId, specId: fx.specA.id, taskKey: fx.taskA.key, from: 'todo', to: 'in_progress' });
    await nodeA.progress.idle();

    const expected = ['live.run.updated', 'live.subagent.updated', 'live.event', 'live.run.ended', 'live.spec.progress'];
    await waitFor('every live.* event delivered', () => expected.every((name) => stream.of(name).length >= 1), 8000);
    expect(new Set(stream.names())).toEqual(new Set([...expected]));

    expect(await countSseEvents(prismaOf(), tenantId)).toBe(rowsBefore);
    expect(await prismaOf().sseEvent.count({ where: { tenant_id: tenantId, event_type: { startsWith: 'live.' } } })).toBe(0);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // ALY-257.5: session specs, texts for the owner's interactive session only
  // -------------------------------------------------------------------------------------------------------------

  it('ALY-257 AC-15: the specs the migration backfilled from open runs are listed in specKeys', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    await prismaOf().agentRunSpec.deleteMany({ where: { run_id: run.id } });
    // the backfill statement of the migration itself, run for this run only
    const sql = fs.readFileSync(path.join(__dirname, '../../../../db/migrations/202610281200_live_timeline/00_schema.sql'), 'utf8');
    const backfill = /INSERT INTO public\."agent_run_specs"[\s\S]*?ON CONFLICT \("run_id", "spec_id"\) DO NOTHING;/.exec(sql)?.[0];
    expect(backfill).toBeDefined();
    await prismaOf().$executeRawUnsafe(backfill as string);
    const out = (await createLiveReadService(prismaOf()).read({ tenantId: fx.owner.tenantId, userId: fx.owner.userId })).runs.find((r) => r.id === run.id);
    expect(out?.specKeys).toEqual([fx.specA.key]);
  }, 60_000);

  it('ALY-257 AC-08, D-24, ALY-262 D-10: the spec touched last is listed first, and the newest touch of the run moves at most once per 60 s', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const repository = new AgentRunsRepository(prismaOf());
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000);
    const touch = (at: Date) =>
      repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) =>
        touchBoth(repository, tx, fx.owner, run.id, [fx.specA2.id], at),
      );
    const seenAt = async () => (await prismaOf().agentRunSpec.findUniqueOrThrow({ where: { run_id_spec_id: { run_id: run.id, spec_id: fx.specA2.id } } })).last_seen_at.getTime();

    await touch(t0);
    await touch(new Date(t0.getTime() + 30_000));
    expect(await seenAt()).toBe(t0.getTime());
    await touch(new Date(t0.getTime() + 61_000));
    expect(await seenAt()).toBe(t0.getTime() + 61_000);

    const out = (await createLiveReadService(prismaOf()).read({ tenantId: fx.owner.tenantId, userId: fx.owner.userId })).runs.find((r) => r.id === run.id);
    expect(out?.specKeys).toEqual([fx.specA2.key, fx.specA.key]); // ALY-262.4: newest touch first (specA2 was touched last)
  }, 60_000);

  it('ALY-262 AC-02, D-10: the throttle is per (run, spec) and a spec that is not the newest touch of the run moves at once (A, B, A)', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const repository = new AgentRunsRepository(prismaOf());
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000);
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const touch = (specId: string, when: Date) =>
      repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) => touchBoth(repository, tx, fx.owner, run.id, [specId], when));
    const seen = async (specId: string) =>
      (await prismaOf().agentRunSpec.findUniqueOrThrow({ where: { run_id_spec_id: { run_id: run.id, spec_id: specId } } })).last_seen_at.getTime();

    await touch(fx.specA.id, t0);
    await touch(fx.specA2.id, at(5));
    // A is older than the newest touch (B) of the run: written at 10 s, well inside its own 60 s window
    await touch(fx.specA.id, at(10));
    expect(await seen(fx.specA.id)).toBe(at(10).getTime());
    expect(await seen(fx.specA2.id)).toBe(at(5).getTime());
    // A is now the newest touch: a repeat inside the window is throttled
    await touch(fx.specA.id, at(20));
    expect(await seen(fx.specA.id)).toBe(at(10).getTime());
    // per (run, spec): B's own throttle is independent of A's
    await touch(fx.specA2.id, at(30));
    expect(await seen(fx.specA2.id)).toBe(at(30).getTime());
  }, 60_000);

  it('ALY-257 AC-09, BR-05, D-07: a committed move writes a task row to every open run whose spec SET holds the spec, pushed once each, and the rows survive a refetch', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId } = fx.seed;
    const bound = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const viaSet = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA2.id }); // bound elsewhere, works on specA too
    await prismaOf().agentRunSpec.upsert({
      where: { run_id_spec_id: { run_id: viaSet.id, spec_id: fx.specA.id } },
      create: { run_id: viaSet.id, spec_id: fx.specA.id, first_seen_at: new Date(), last_seen_at: new Date() },
      update: {},
    });
    const elsewhere = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA2.id }); // never touched specA
    const ended = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id, endedAt: new Date(Date.now() - MINUTE_MS) });
    const stream = track(userStream(nodeB.events, tenantId, fx.owner.userId));

    await statusChange(fx, 'todo', 'in_progress');
    await waitFor('both runs pushed', () => stream.of('live.event').length >= 2, 8000);

    const rows = await prismaOf().agentRunEvent.findMany({ where: { tenant_id: tenantId, kind: 'task' } });
    expect(rows.map((r) => r.run_id).sort()).toEqual([bound.id, viaSet.id].sort());
    for (const row of rows) expect(row.payload).toEqual({ task: fx.taskA.key, from: 'todo', to: 'in_progress' });
    expect(rows.some((r) => r.run_id === elsewhere.id || r.run_id === ended.id)).toBe(false);

    const pushed = stream.of('live.event').map((e) => (e.payload as { event: { id: string } }).event.id).sort();
    expect(pushed).toEqual(rows.map((r) => r.id).sort());

    // refetch: the same ids, kind task, from/to, in the snapshot of the owner
    const snapshot = await createLiveReadService(prismaOf()).read({ tenantId, userId: fx.owner.userId });
    const taskEvents = snapshot.events.filter((e) => e.kind === 'task');
    expect(taskEvents.map((e) => e.id).sort()).toEqual(pushed);
    expect(taskEvents[0]).toMatchObject({ taskKey: fx.taskA.key, from: 'todo', to: 'in_progress' });
  }, 60_000);

  it('ALY-257 AC-20, D-07: task rows keep a sub-cap of 200 per run with their own trim, and state rows are never evicted by them', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, userId } = fx.owner;
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const stateIds = [randomUUID(), randomUUID()];
    const t0 = Date.now() - 10 * MINUTE_MS;
    await prismaOf().agentRunEvent.createMany({
      data: stateIds.map((id, i) => ({ id, tenant_id: tenantId, user_id: userId, run_id: run.id, kind: 'state', payload: { state: 'working' }, occurred_at: new Date(t0 + i), received_at: new Date(t0 + i) })),
    });
    const repo = new LiveRepository(prismaOf());
    const batch = (n: number) => Array.from({ length: n }, () => ({ id: randomUUID(), payload: { task: fx.taskA.key, from: 'todo', to: 'done' } }));
    await repo.insertTaskRows(tenantId, userId, run.id, batch(150), new Date());
    await repo.insertTaskRows(tenantId, userId, run.id, batch(150), new Date(Date.now() + 1000));
    const count = (kind: string) => prismaOf().agentRunEvent.count({ where: { run_id: run.id, kind } });
    expect(await count('task')).toBe(200);
    expect(await count('state')).toBe(2);

    // the run-level trim (cap 0 here) counts and deletes non-task rows only
    const agentRuns = new AgentRunsRepository(prismaOf());
    await agentRuns.withTransaction(tenantId, userId, (tx) => agentRuns.trimHistory(tx, tenantId, userId, run.id, 0));
    expect(await count('state')).toBe(0);
    expect(await count('task')).toBe(200);

    // an ended run or another user's run writes nothing
    const ended = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id, endedAt: new Date(Date.now() - MINUTE_MS) });
    await repo.insertTaskRows(tenantId, userId, ended.id, batch(1), new Date());
    expect(await prismaOf().agentRunEvent.count({ where: { run_id: ended.id } })).toBe(0);
    await repo.insertTaskRows(tenantId, randomUUID(), run.id, batch(1), new Date());
    expect(await count('task')).toBe(200);
  }, 60_000);

  it('ALY-257 C6: task row stamps are strictly increasing per run across passes and updates, never future-dated, ordered by (received_at, id)', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, userId } = fx.owner;
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const repo = new LiveRepository(prismaOf());
    const mk = () => ({ id: randomUUID(), payload: { task: fx.taskA.key, from: 'todo', to: 'in_progress' } });
    const before = Date.now();
    const pass1 = [mk(), mk(), mk()];
    await repo.insertTaskRows(tenantId, userId, run.id, pass1, new Date());
    const pass2 = [mk(), mk()];
    await repo.insertTaskRows(tenantId, userId, run.id, pass2, new Date()); // same ms or later: must still sort after pass 1
    const stamps = async () =>
      (await prismaOf().agentRunEvent.findMany({ where: { run_id: run.id, kind: 'task' }, orderBy: [{ received_at: 'asc' }, { id: 'asc' }] })).map((r) => [r.id, r.received_at.getTime()] as const);
    const afterInserts = await stamps();
    expect(afterInserts.map(([id]) => id)).toEqual([...pass1, ...pass2].map((r) => r.id));
    for (let i = 1; i < afterInserts.length; i++) expect(afterInserts[i][1]).toBeGreaterThan(afterInserts[i - 1][1]);
    expect(afterInserts[0][1]).toBeGreaterThanOrEqual(before - 1000);

    // M2: a coalescing update moves the row to the end of the order, so a cursor that passed it sees the new `to`
    const target = pass1[0];
    const touched = await repo.updateTaskRow(tenantId, userId, run.id, target.id, { task: fx.taskA.key, from: 'todo', to: 'done' }, new Date());
    expect(touched).toBe(1);
    const afterUpdate = await stamps();
    expect(afterUpdate[afterUpdate.length - 1][0]).toBe(target.id);
    expect(afterUpdate[afterUpdate.length - 1][1]).toBeGreaterThan(afterInserts[afterInserts.length - 1][1]);
    const row = await prismaOf().agentRunEvent.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.payload).toEqual({ task: fx.taskA.key, from: 'todo', to: 'done' });
    // an update of a trimmed/missing row touches nothing
    expect(await repo.updateTaskRow(tenantId, userId, run.id, randomUUID(), { task: fx.taskA.key, from: 'a', to: 'b' }, new Date())).toBe(0);
  }, 60_000);

  it('ALY-257 AC-16: texts reach only the owner interactive session and only while Detailed Live is on; chips stay', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const subagentId = await seedSubagentRow(prismaOf(), { tenantId: fx.owner.tenantId, runId: run.id, lastEventAt: new Date() });
    await prismaOf().agentSubagent.update({
      where: { id: subagentId },
      data: { description: 'implement the login form validation', summary: 'all checks pass and the form validates', checks_ok: 3, checks_run: 4 },
    });
    let allowed = true;
    const read = createLiveReadService(prismaOf(), { textsAllowed: async () => allowed });
    const owner = { tenantId: fx.owner.tenantId, userId: fx.owner.userId };
    const sub = async (interactive: boolean) =>
      (await read.read({ ...owner, interactive })).runs.find((r) => r.id === run.id)?.subagents.find((s) => s.id === subagentId);

    expect(await sub(true)).toMatchObject({ desc: 'implement the login form validation', checks: { ok: 3, run: 4 } });
    expect(await sub(false)).toMatchObject({ desc: null, summary: null, checks: { ok: 3, run: 4 } });
    allowed = false;
    expect(await sub(true)).toMatchObject({ desc: null, summary: null, checks: { ok: 3, run: 4 } });
    // another user of the same team never sees the run at all
    const reviewer = await credentialOf(fx, fx.seed.reviewer);
    const other = await read.read({ tenantId: reviewer.tenantId, userId: reviewer.userId, interactive: true });
    expect(other.runs.find((r) => r.id === run.id)).toBeUndefined();
  }, 60_000);

  it('ALY-257 AC-10, D-08: the events page keys on (received_at, id) on real rows: no skip or repeat across a delete and three equal timestamps', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, userId } = fx.owner;
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const same = new Date(Date.now() - 10 * MINUTE_MS);
    const ids: string[] = ['a', 'b', 'c'].map(() => randomUUID() as string).sort();
    const older = await seedHistory(prismaOf(), { tenantId, userId, runId: run.id, count: 4, newestReceivedAt: new Date(same.getTime() - 1000) });
    await prismaOf().agentRunEvent.createMany({
      data: ids.map((id) => ({ id, tenant_id: tenantId, user_id: userId, run_id: run.id, kind: 'state', payload: { state: 'working' }, occurred_at: same, received_at: same })),
    });
    const read = createLiveReadService(prismaOf());
    const principal = { tenantId, userId, interactive: true };
    const seen: string[] = [];
    let before: string | undefined;
    let first = true;
    for (;;) {
      const page = await read.readEventsPage(principal, run.id, { before, limit: 2 });
      seen.push(...page.events.map((e) => e.id));
      if (first && page.nextBefore !== null) {
        // delete the row the cursor names: the next page must continue exactly after it
        const named = page.events[page.events.length - 1].id;
        await prismaOf().agentRunEvent.delete({ where: { id: named } });
        first = false;
      }
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    expect(seen).toEqual([...ids].reverse().concat(older));
    // unknown, foreign and expired runs are one 404; a bad cursor on a foreign run is still that 404
    const outsider = await seedAgentUser(prismaOf(), tracker, systemClock);
    const errors: unknown[] = [];
    for (const call of [
      () => read.readEventsPage(principal, randomUUID(), {}),
      () => read.readEventsPage({ tenantId: outsider.tenantId, userId: outsider.userId, interactive: true }, run.id, { before: '!!bad!!' }),
    ]) {
      errors.push(await call().then(() => null, (e: { getStatus(): number; getResponse(): unknown }) => [e.getStatus(), e.getResponse()]));
    }
    expect(errors[0]).toEqual(errors[1]);
    expect(errors[0]).toEqual([404, { code: 'RUN_NOT_FOUND', message: 'Run not found' }]);
  }, 60_000);

  it('ALY-257 AC-10, C6: task rows written by two passes page in creation order with no skip across the pass boundary', async () => {
    const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
    const { tenantId, userId } = fx.owner;
    const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
    const repo = new LiveRepository(prismaOf());
    const mk = () => ({ id: randomUUID(), payload: { task: fx.taskA.key, from: 'todo', to: 'in_progress' } });
    const pass1 = [mk(), mk(), mk()];
    const pass2 = [mk(), mk()];
    await repo.insertTaskRows(tenantId, userId, run.id, pass1, new Date());
    const read = createLiveReadService(prismaOf());
    const principal = { tenantId, userId, interactive: true };
    const firstPage = await read.readEventsPage(principal, run.id, { limit: 2 });
    await repo.insertTaskRows(tenantId, userId, run.id, pass2, new Date());
    const rest = await read.readEventsPage(principal, run.id, { before: firstPage.nextBefore as string, limit: 100 });
    expect(rest.events.map((e) => e.id)).toEqual(pass1.slice(0, 1).map((r) => r.id));
    const all = await read.readEventsPage(principal, run.id, { limit: 100 });
    expect(all.events.map((e) => e.id)).toEqual([...pass1, ...pass2].map((r) => r.id).reverse());
    expect(all.nextBefore).toBeNull();
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------
  // ALY-262.2: per-subagent activity history (AC-03, AC-04, AC-10, D-06, D-11)
  // -------------------------------------------------------------------------------------------------------------

  describe('ALY-262.2 activity history on the step row', () => {
    const T0 = Date.parse('2026-10-29T12:00:00.000Z');
    const phrase = (n: number, text: string, verb = 'Read') => ({ at: new Date(T0 + n * 1000).toISOString(), text, verb });
    type Stored = { items: Array<{ at: string; text: string }>; verbs: Array<{ verb: string; n: number }> };

    async function seedStep() {
      const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
      const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
      const stepId = await seedSubagentRow(prismaOf(), { tenantId: fx.owner.tenantId, runId: run.id, lastEventAt: new Date(T0) });
      const repository = new AgentRunsRepository(prismaOf());
      const append = (phrases: ReturnType<typeof phrase>[], owner = fx.owner) =>
        repository.withTransaction(owner.tenantId, owner.userId, (tx) =>
          repository.appendSubagentActivity(tx, owner.tenantId, owner.userId, run.id, stepId, phrases),
        );
      const stored = async (): Promise<Stored | null> =>
        ((await prismaOf().agentSubagent.findUniqueOrThrow({ where: { id: stepId } })).activity as Stored | null);
      return { fx, run, stepId, repository, append, stored };
    }

    it('AC-03, AC-10: appends in order, collapses a consecutive duplicate (also against the last stored one) and counts verbs in first-occurrence order', async () => {
      const { append, stored } = await seedStep();
      await append([phrase(1, 'Read the service'), phrase(2, 'Read the service'), phrase(3, 'Edit the service', 'Edit'), phrase(4, 'Read the spec')]);
      await append([phrase(5, 'Read the spec'), phrase(6, 'Edit the service', 'Edit'), phrase(7, 'Reading again', 'Other')]);
      const activity = await stored();
      expect(activity?.items.map((i) => i.text)).toEqual(['Read the service', 'Edit the service', 'Read the spec', 'Edit the service', 'Reading again']);
      expect(activity?.items[0].at).toBe(phrase(1, '').at);
      expect(activity?.verbs).toEqual([
        { verb: 'Read', n: 2 },
        { verb: 'Edit', n: 2 },
        { verb: 'Other', n: 1 },
      ]);
    }, 60_000);

    it('AC-03: a batch of more than 50 phrases keeps the newest 50 while the verb counts cover every accepted phrase', async () => {
      const { append, stored } = await seedStep();
      await append(Array.from({ length: 70 }, (_, i) => phrase(i + 1, `Read file number ${i + 1}`)));
      let activity = await stored();
      expect(activity?.items).toHaveLength(50);
      expect(activity?.items[0].text).toBe('Read file number 21');
      expect(activity?.items[49].text).toBe('Read file number 70');
      expect(activity?.verbs).toEqual([{ verb: 'Read', n: 70 }]);
      await append([phrase(100, 'Edit the last file', 'Edit')]);
      activity = await stored();
      expect(activity?.items).toHaveLength(50);
      expect(activity?.items[0].text).toBe('Read file number 22');
      expect(activity?.items[49].text).toBe('Edit the last file');
      expect(activity?.verbs).toEqual([
        { verb: 'Read', n: 70 },
        { verb: 'Edit', n: 1 },
      ]);
    }, 60_000);

    it('AC-10: a verb count is capped at 1e6', async () => {
      const { append, stored, stepId } = await seedStep();
      await prismaOf().agentSubagent.update({
        where: { id: stepId },
        data: { activity: { items: [{ at: phrase(0, '').at, text: 'Read the start' }], verbs: [{ verb: 'Read', n: 999_999 }] } },
      });
      await append([phrase(1, 'Read file one'), phrase(2, 'Read file two'), phrase(3, 'Read file three')]);
      expect((await stored())?.verbs).toEqual([{ verb: 'Read', n: 1_000_000 }]);
    }, 60_000);

    it('D-11: two batches flushed at once under the run lock lose nothing (the run row lock serializes them)', async () => {
      const { fx, run, stepId, repository, stored } = await seedStep();
      const runRow = await prismaOf().agentRun.findUniqueOrThrow({ where: { id: run.id } });
      const flush = (texts: string[]) =>
        repository.withTransaction(fx.owner.tenantId, fx.owner.userId, async (tx) => {
          await repository.lockRun(tx, fx.owner.tenantId, fx.owner.userId, runRow.agent_kind, runRow.client_session_hash);
          await repository.appendSubagentActivity(tx, fx.owner.tenantId, fx.owner.userId, run.id, stepId, texts.map((t, i) => phrase(i + 1, t)));
        });
      await Promise.all([
        flush(['Read alpha file', 'Read beta file', 'Read gamma file']),
        flush(['Edit delta file', 'Edit epsilon file', 'Edit zeta file']),
      ]);
      const activity = await stored();
      expect(activity?.items).toHaveLength(6);
      expect(new Set(activity?.items.map((i) => i.text)).size).toBe(6);
      expect(activity?.verbs.reduce((sum, v) => sum + v.n, 0)).toBe(6);
    }, 60_000);

    it('scope: a write with another user of the same tenant touches nothing', async () => {
      const { fx, append, stored } = await seedStep();
      await append([phrase(1, 'Read the service')], fx.other);
      expect(await stored()).toBeNull();
    }, 60_000);

    it('AC-04: the Detailed Live off transaction nulls step and run texts of the user only, keeps state_flips and pr_number', async () => {
      const mine = await seedStep();
      const theirs = await seedStep();
      for (const seeded of [mine, theirs]) {
        await seeded.append([phrase(1, 'Read the service')]);
        await prismaOf().agentRun.update({
          where: { id: seeded.run.id },
          data: {
            activity: { items: [{ at: phrase(1, '').at, text: 'Read a thing' }], verbs: [{ verb: 'Read', n: 1 }] },
            label: 'A label',
            label_source: 'explicit',
            cwd_base: 'allye-api',
            state_flips: 4,
            pr_number: 12,
          },
        });
        await prismaOf().agentSubagent.update({ where: { id: seeded.stepId }, data: { description: 'A description', summary: 'A summary', phase: 'stage' } });
      }
      await new UserSettingsRepository(prismaOf()).upsertWithDetailedLive(mine.fx.owner.userId, { detailedLive: false });

      const stepOf = (id: string) => prismaOf().agentSubagent.findUniqueOrThrow({ where: { id } });
      const runOf = (id: string) => prismaOf().agentRun.findUniqueOrThrow({ where: { id } });
      const myStep = await stepOf(mine.stepId);
      expect([myStep.activity, myStep.description, myStep.summary]).toEqual([null, null, null]);
      expect(myStep.phase).toBe('stage');
      const myRun = await runOf(mine.run.id);
      expect([myRun.activity, myRun.label, myRun.label_source, myRun.cwd_base]).toEqual([null, null, null, null]);
      expect([myRun.state_flips, myRun.pr_number]).toEqual([4, 12]);

      const otherStep = await stepOf(theirs.stepId);
      expect(otherStep.activity).not.toBeNull();
      expect(otherStep.description).toBe('A description');
      const otherRun = await runOf(theirs.run.id);
      expect([otherRun.label, otherRun.label_source, otherRun.cwd_base]).toEqual(['A label', 'explicit', 'allye-api']);
      expect(otherRun.activity).not.toBeNull();
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-262.3: description fill-in on sub_stop (AC-06) and the session label (AC-07)
  // -------------------------------------------------------------------------------------------------------------

  describe('ALY-262.3 description fill-in and session label', () => {
    async function seed() {
      const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
      const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
      const stepId = await seedSubagentRow(prismaOf(), { tenantId: fx.owner.tenantId, runId: run.id, lastEventAt: new Date() });
      const repository = new AgentRunsRepository(prismaOf());
      return { fx, run, stepId, repository };
    }
    const descOf = async (id: string) => (await prismaOf().agentSubagent.findUniqueOrThrow({ where: { id } })).description;

    it('AC-06: fills a step that has no description, never overwrites one, and a second fill is a no-op', async () => {
      const { fx, run, stepId, repository } = await seed();
      const fill = (text: string, owner = fx.owner, runId = run.id) =>
        repository.withTransaction(owner.tenantId, owner.userId, (tx) =>
          repository.fillSubagentDescription(tx, owner.tenantId, owner.userId, runId, stepId, text),
        );
      await prismaOf().agentSubagent.update({ where: { id: stepId }, data: { description: null } });
      await fill('Review the migration plan carefully');
      expect(await descOf(stepId)).toBe('Review the migration plan carefully');
      await fill('Something else entirely different');
      expect(await descOf(stepId)).toBe('Review the migration plan carefully');
    }, 60_000);

    it('AC-06: a description set by sub_start is never overwritten by a stop', async () => {
      const { fx, run, stepId, repository } = await seed();
      await prismaOf().agentSubagent.update({ where: { id: stepId }, data: { description: 'Set at the start of the step' } });
      await repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) =>
        repository.fillSubagentDescription(tx, fx.owner.tenantId, fx.owner.userId, run.id, stepId, 'Late description text'),
      );
      expect(await descOf(stepId)).toBe('Set at the start of the step');
    }, 60_000);

    it('AC-06: a step of another run, another user of the tenant or another tenant is never filled (foreign id is a no-op)', async () => {
      const mine = await seed();
      const theirs = await seed();
      await prismaOf().agentSubagent.update({ where: { id: mine.stepId }, data: { description: null } });
      const attempt = (owner: { tenantId: string; userId: string }, runId: string) =>
        mine.repository.withTransaction(owner.tenantId, owner.userId, (tx) =>
          mine.repository.fillSubagentDescription(tx, owner.tenantId, owner.userId, runId, mine.stepId, 'Injected by someone else'),
        );
      await attempt(theirs.fx.owner, mine.run.id); // another tenant, right run id
      await attempt(mine.fx.other, mine.run.id); // same tenant, another user
      await attempt(mine.fx.owner, theirs.run.id); // owner, but the step is not in that run
      expect(await descOf(mine.stepId)).toBeNull();
    }, 90_000);

    it('AC-07: the label keeps the better source (explicit beats ai), same source replaces, and cwd_base follows', async () => {
      const { fx, run, repository } = await seed();
      const set = (text: string, source: 'explicit' | 'ai', cwdBase: string | null = null) =>
        repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) =>
          repository.setRunLabel(tx, fx.owner.tenantId, fx.owner.userId, run.id, { text, source, cwdBase }),
        );
      const row = () => prismaOf().agentRun.findUniqueOrThrow({ where: { id: run.id } });
      await prismaOf().agentRun.update({ where: { id: run.id }, data: { label: null, label_source: null, cwd_base: null } });
      await set('First ai label', 'ai', 'allye-api');
      expect(await row()).toMatchObject({ label: 'First ai label', label_source: 'ai', cwd_base: 'allye-api' });
      await set('Second ai label', 'ai');
      expect(await row()).toMatchObject({ label: 'Second ai label', label_source: 'ai', cwd_base: 'allye-api' });
      await set('Explicit name here', 'explicit', 'allye-app');
      expect(await row()).toMatchObject({ label: 'Explicit name here', label_source: 'explicit', cwd_base: 'allye-app' });
      await set('Late ai label x', 'ai', 'other-dir');
      expect(await row()).toMatchObject({ label: 'Explicit name here', label_source: 'explicit', cwd_base: 'allye-app' });
      await set('Renamed explicit', 'explicit');
      expect(await row()).toMatchObject({ label: 'Renamed explicit', label_source: 'explicit' });
    }, 60_000);

    it('AC-07: a label write for another user of the same tenant or another tenant changes nothing', async () => {
      const mine = await seed();
      const theirs = await seed();
      await prismaOf().agentRun.update({ where: { id: mine.run.id }, data: { label: null, label_source: null, cwd_base: null } });
      for (const owner of [mine.fx.other, theirs.fx.owner]) {
        await mine.repository.withTransaction(owner.tenantId, owner.userId, (tx) =>
          mine.repository.setRunLabel(tx, owner.tenantId, owner.userId, mine.run.id, { text: 'Injected label', source: 'explicit', cwdBase: 'x' }),
        );
      }
      const row = await prismaOf().agentRun.findUniqueOrThrow({ where: { id: mine.run.id } });
      expect([row.label, row.label_source, row.cwd_base]).toEqual([null, null, null]);
    }, 90_000);
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-262.7: step segments, caps and the unique triple on real rows (the REAL ingest service, repository and read model)
  // -------------------------------------------------------------------------------------------------------------
  describe('ALY-262.7 resumed step segments (AC-09, D-05, D-16)', () => {
    const FIXED = new Date('2026-10-29T12:00:00.000Z');
    const pilot = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'allye:bridge-pilot', ...extra });
    let segWorld: AgentRunsWorld;

    beforeAll(async () => {
      segWorld = await createAgentRunsWorld(new TestClock(FIXED));
    }, 120_000);
    afterAll(async () => {
      await segWorld?.moduleRef.close();
    });

    async function seedRun() {
      const user = await seedAgentUser(prismaOf(), tracker, segWorld.clock);
      const hash = hex64();
      let seq = 0;
      const send = (events: Array<[string, Record<string, unknown>?, Record<string, unknown>?]>) =>
        ingestBody(
          segWorld.service,
          user.principal,
          wireBody(
            hash,
            events.map(([type, sub, extra]) => wireEvent(segWorld.clock, ++seq, type, { ...(sub ? { sub } : {}), ...(extra ?? {}) })),
          ),
        );
      const rows = () =>
        prismaOf().agentSubagent.findMany({ where: { run: { user_id: user.userId } }, orderBy: [{ client_agent_id: 'asc' }, { segment: 'asc' }] });
      return { user, send, rows };
    }
    type Items = { items: Array<{ text: string }>; verbs: Array<{ verb: string; n: number }> };

    it('the unique key is the triple: a duplicate (run, client id, segment) is skipped by ON CONFLICT, the same client id with another segment is a new row', async () => {
      const { user, send, rows } = await seedRun();
      await send([['sub_start', pilot('a1')]]);
      const [first] = await rows();
      const repository = segWorld.repository;
      const base = {
        clientAgentId: 'a1', agentType: 'allye:bridge-pilot', role: 'pilot', state: 'running', startedAt: FIXED, outcome: null, endedAt: null,
        lastTool: null, lastEventAt: FIXED, taskId: null,
      };
      await repository.withTransaction(user.tenantId, user.userId, async (tx) => {
        await repository.insertSubagents(tx, user.tenantId, user.userId, first.run_id, [
          { ...base, id: randomUUID(), segment: 0 },
          { ...base, id: randomUUID(), segment: 1 },
        ]);
      });
      expect((await rows()).map((r) => [r.client_agent_id, r.segment])).toEqual([['a1', 0], ['a1', 1]]);
      expect((await rows())[0].id).toBe(first.id);
      await expect(
        prismaOf().agentSubagent.create({ data: { id: randomUUID(), run_id: first.run_id, tenant_id: user.tenantId, client_agent_id: 'a1', segment: 1, agent_type: 'x', state: 'running', started_at: FIXED, last_event_at: FIXED } }),
      ).rejects.toMatchObject({ code: 'P2002' });
      // the old (run, client id) key is gone: only the triple remains unique
      const indexes = await prismaOf().$queryRaw<Array<{ indexname: string }>>`SELECT indexname FROM pg_indexes WHERE tablename = 'agent_subagents' AND indexdef LIKE '%UNIQUE%'`;
      expect(indexes.map((i) => i.indexname)).not.toContain('agent_subagents_run_id_client_agent_id_key');
      expect(indexes.map((i) => i.indexname)).toContain('agent_subagents_run_id_client_agent_id_segment_key');
    }, 120_000);

    it('a resumed sub_tool opens segment 1 with its own start, trail and outcome; segment 0 keeps its result and trail', async () => {
      const { user, send, rows } = await seedRun();
      await send([
        ['sub_start', pilot('a1')],
        ['sub_tool', pilot('a1'), { tool: 'Read', activity: 'Reading the ingest service' }],
        ['sub_stop', pilot('a1', { outcome: 'pass', summary: 'First round finished cleanly' })],
      ]);
      segWorld.clock.advance(5 * MINUTE_MS);
      await send([
        ['sub_tool', pilot('a1', { resumed: true }), { tool: 'Edit', activity: 'Editing the ingest service' }],
        ['sub_tool', pilot('a1'), { tool: 'Edit', activity: 'Editing the service tests' }],
        ['sub_stop', pilot('a1', { outcome: 'fail', summary: 'Second round found a problem' })],
      ]);
      const [seg0, seg1] = await rows();
      expect([seg0.segment, seg0.state, seg0.outcome, seg0.summary]).toEqual([0, 'ended', 'pass', 'First round finished cleanly']);
      expect([seg1.segment, seg1.state, seg1.outcome, seg1.summary]).toEqual([1, 'ended', 'fail', 'Second round found a problem']);
      expect((seg0.activity as Items).items.map((i) => i.text)).toEqual(['Reading the ingest service']);
      expect((seg1.activity as Items).items.map((i) => i.text)).toEqual(['Editing the ingest service', 'Editing the service tests']);
      expect((seg1.activity as Items).verbs).toEqual([{ verb: 'Other', n: 2 }]);
      expect(seg1.started_at.getTime()).toBeGreaterThan(seg0.started_at.getTime());
      expect(seg1.ended_at?.getTime()).toBeGreaterThanOrEqual(seg1.started_at.getTime());
      // the read model serves both segments with a stable row id, the agent key and the segment
      const snap = await nodeA.read.read({ tenantId: user.tenantId, userId: user.userId });
      expect(snap.runs[0].subagents.map((x) => [x.id, x.agentKey, x.segment]).sort()).toEqual(
        [[seg0.id, 'a1', 0], [seg1.id, 'a1', 1]].sort(),
      );
      expect(snap.runs[0].returnedCount).toBe(2);
    }, 120_000);

    it('without the flag a late phrase and a late stop land on the ended segment and open nothing', async () => {
      const { send, rows } = await seedRun();
      await send([
        ['sub_start', pilot('a1')],
        ['sub_stop', pilot('a1', { outcome: 'pass', summary: 'First round finished cleanly' })],
      ]);
      await send([
        ['sub_tool', pilot('a1'), { tool: 'Read', activity: 'Reading the late file' }],
        ['sub_stop', pilot('a1', { outcome: 'fail', summary: 'A second answer without the flag' })],
      ]);
      const all = await rows();
      expect(all).toHaveLength(1);
      expect([all[0].segment, all[0].outcome, all[0].summary]).toEqual([0, 'pass', 'First round finished cleanly']);
      expect((all[0].activity as Items).items.map((i) => i.text)).toEqual(['Reading the late file']);
    }, 120_000);

    it('at most 8 segments per agent id: the 9th resumed event is dropped without error', async () => {
      const { send, rows } = await seedRun();
      await send([['sub_start', pilot('a1')], ['sub_stop', pilot('a1', { outcome: 'pass' })]]);
      for (let round = 1; round <= 7; round++) {
        await send([['sub_tool', pilot('a1', { resumed: true }), { tool: 'Read' }], ['sub_stop', pilot('a1', { outcome: 'pass' })]]);
      }
      expect((await rows()).map((r) => r.segment)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      const res = await send([['sub_tool', pilot('a1', { resumed: true }), { tool: 'Read' }]]);
      expect(res).toMatchObject({ accepted: 0, dropped: 1 });
      expect(await rows()).toHaveLength(8);
    }, 180_000);

    it('128 rows per run with 16 reserved for new agent ids: a resumed segment stops at 112 rows, a new id still opens up to 128', async () => {
      const { user, send, rows } = await seedRun();
      await send([['sub_start', pilot('a1')], ['sub_stop', pilot('a1', { outcome: 'pass' })]]);
      const run = (await rows())[0].run_id;
      await prismaOf().agentSubagent.createMany({
        data: Array.from({ length: 110 }, (_v, i) => ({
          id: randomUUID(), run_id: run, tenant_id: user.tenantId, client_agent_id: `fill-${i}`, agent_type: 'allye:bridge-pilot', role: 'pilot',
          state: 'ended', outcome: 'pass', started_at: FIXED, ended_at: FIXED, last_event_at: FIXED,
        })),
      });
      // 111 rows: the resumed segment still opens (111 < 112) and takes the run to 112
      expect(await send([['sub_tool', pilot('a1', { resumed: true }), { tool: 'Read' }], ['sub_stop', pilot('a1', { outcome: 'pass' })]])).toMatchObject({ accepted: 2 });
      expect(await rows()).toHaveLength(112);
      // 112 rows: the next resumed segment is dropped ...
      expect(await send([['sub_tool', pilot('a1', { resumed: true }), { tool: 'Read' }]])).toMatchObject({ accepted: 0, dropped: 1 });
      expect(await rows()).toHaveLength(112);
      // ... while new agent ids use the reserved rows up to 128
      for (let i = 0; i < 16; i++) {
        expect(await send([['sub_start', pilot(`new-${i}`)]])).toMatchObject({ accepted: 1 });
      }
      expect(await rows()).toHaveLength(128);
      expect(await send([['sub_start', pilot('one-too-many')]])).toMatchObject({ accepted: 0, dropped: 1 });
      expect(await rows()).toHaveLength(128);
    }, 300_000);

    it('the same resumed batch sent twice at once opens exactly one segment 1 (the run lock serializes, the replay is ignored)', async () => {
      const { user, send, rows } = await seedRun();
      await send([['sub_start', pilot('a1')], ['sub_stop', pilot('a1', { outcome: 'pass' })]]);
      const hash = (await prismaOf().agentRun.findFirstOrThrow({ where: { user_id: user.userId } })).client_session_hash;
      const body = () => wireBody(hash, [wireEvent(segWorld.clock, 3, 'sub_tool', { tool: 'Read', activity: 'Reading alpha file now', sub: pilot('a1', { resumed: true }) })]);
      const results = await Promise.all([ingestBody(segWorld.service, user.principal, body()), ingestBody(segWorld.service, user.principal, body())]);
      expect(results.map((r) => r.accepted).sort()).toEqual([0, 1]);
      const all = await rows();
      expect(all.map((r) => r.segment)).toEqual([0, 1]);
      expect((all[1].activity as Items).items).toHaveLength(1);
    }, 120_000);
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-262.8: run-level trail (AC-11, D-06) and stateFlips (AC-13, D-18)
  // -------------------------------------------------------------------------------------------------------------
  describe('ALY-262.8 run trail and stateFlips', () => {
    const T0 = Date.parse('2026-10-29T12:00:00.000Z');
    const phrase = (ms: number, text: string, verb = 'Read') => ({ at: new Date(T0 + ms).toISOString(), text, verb });
    type Stored = { items: Array<{ at: string; text: string }>; verbs: Array<{ verb: string; n: number }> };

    async function seedRunTrail() {
      const fx = await seedBindingFixtures(prismaOf(), tracker, systemClock);
      const run = await seedLiveRun(prismaOf(), { user: fx.owner, specId: fx.specA.id });
      const repository = new AgentRunsRepository(prismaOf());
      const append = (phrases: ReturnType<typeof phrase>[], owner = fx.owner) =>
        repository.withTransaction(owner.tenantId, owner.userId, (tx) => repository.appendRunActivity(tx, owner.tenantId, owner.userId, run.id, phrases));
      const stored = async (): Promise<Stored | null> => (await prismaOf().agentRun.findUniqueOrThrow({ where: { id: run.id } })).activity as Stored | null;
      return { fx, run, repository, append, stored };
    }

    it('AC-11, D-06: appends in order, collapses a consecutive duplicate (also against the last stored) and counts verbs in first-occurrence order', async () => {
      const { append, stored } = await seedRunTrail();
      await append([phrase(1000, 'Read the service'), phrase(3000, 'Read the service'), phrase(5000, 'Edit the service', 'Edit'), phrase(7000, 'Read the spec')]);
      await append([phrase(9000, 'Read the spec'), phrase(11000, 'Edit the service', 'Edit'), phrase(13000, 'Reading again', 'Other')]);
      const activity = await stored();
      expect(activity?.items.map((i) => i.text)).toEqual(['Read the service', 'Edit the service', 'Read the spec', 'Edit the service', 'Reading again']);
      expect(activity?.verbs).toEqual([
        { verb: 'Read', n: 2 },
        { verb: 'Edit', n: 2 },
        { verb: 'Other', n: 1 },
      ]);
    }, 60_000);

    it('AC-11: at most one phrase per second by the events own at, against the last stored item: <1s dropped, exactly 1s kept, in order inside a batch', async () => {
      const { append, stored } = await seedRunTrail();
      await append([phrase(0, 'Read one file'), phrase(999, 'Read two file'), phrase(1000, 'Read three file'), phrase(1500, 'Read four file'), phrase(2000, 'Read five file')]);
      expect((await stored())?.items.map((i) => i.text)).toEqual(['Read one file', 'Read three file', 'Read five file']);
      // across batches: the reference is the last stored item
      await append([phrase(2400, 'Read six file'), phrase(3000, 'Read seven file')]);
      expect((await stored())?.items.map((i) => i.text)).toEqual(['Read one file', 'Read three file', 'Read five file', 'Read seven file']);
      expect((await stored())?.verbs).toEqual([{ verb: 'Read', n: 4 }]);
    }, 60_000);

    it('AC-11: a dropped phrase does not move the duplicate reference (A, B too soon, A again is still a duplicate of the stored A)', async () => {
      const { append, stored } = await seedRunTrail();
      await append([phrase(0, 'Read alpha file'), phrase(200, 'Edit beta file', 'Edit'), phrase(2000, 'Read alpha file')]);
      expect((await stored())?.items.map((i) => i.text)).toEqual(['Read alpha file']);
    }, 60_000);

    it('AC-11: a batch of more than 50 phrases keeps the newest 50 while verb counts cover every kept phrase', async () => {
      const { append, stored } = await seedRunTrail();
      await append(Array.from({ length: 70 }, (_, i) => phrase((i + 1) * 1000, `Read file number ${i + 1}`)));
      const activity = await stored();
      expect(activity?.items).toHaveLength(50);
      expect(activity?.items[0].text).toBe('Read file number 21');
      expect(activity?.items[49].text).toBe('Read file number 70');
      expect(activity?.verbs).toEqual([{ verb: 'Read', n: 70 }]);
    }, 60_000);

    it('D-06: a verb count is capped at 1e6', async () => {
      const { append, stored, run } = await seedRunTrail();
      await prismaOf().agentRun.update({
        where: { id: run.id },
        data: { activity: { items: [{ at: phrase(0, '').at, text: 'Read the start' }], verbs: [{ verb: 'Read', n: 999_999 }] } },
      });
      await append([phrase(2000, 'Read file one'), phrase(4000, 'Read file two'), phrase(6000, 'Read file three')]);
      expect((await stored())?.verbs).toEqual([{ verb: 'Read', n: 1_000_000 }]);
    }, 60_000);

    it('AC-11: two batches flushed at once serialize under the run lock: the result is exactly one of the two sequential orders, never a lost update', async () => {
      const { fx, run, repository, stored } = await seedRunTrail();
      const runRow = await prismaOf().agentRun.findUniqueOrThrow({ where: { id: run.id } });
      const flush = (base: number, texts: string[]) =>
        repository.withTransaction(fx.owner.tenantId, fx.owner.userId, async (tx) => {
          await repository.lockRun(tx, fx.owner.tenantId, fx.owner.userId, runRow.agent_kind, runRow.client_session_hash);
          await repository.appendRunActivity(tx, fx.owner.tenantId, fx.owner.userId, run.id, texts.map((t, i) => phrase(base + (i + 1) * 2000, t)));
        });
      const early = ['Read alpha file', 'Read beta file', 'Read gamma file'];
      const late = ['Edit delta file', 'Edit epsilon file', 'Edit zeta file'];
      await Promise.all([flush(0, early), flush(100_000, late)]);
      // The one-per-second rule compares the event's own `at` with the last stored item, so a batch whose events are all
      // OLDER than what the other batch already stored is dropped whole. Early then late keeps all six; late then early
      // keeps only the late three. Anything else (a mix, or only the early three) would be a lost update.
      const texts = (await stored())?.items.map((i) => i.text);
      expect([[...early, ...late], late]).toContainEqual(texts);
      const activity = await stored();
      expect(activity?.verbs.reduce((sum, v) => sum + v.n, 0)).toBe(activity?.items.length);
    }, 60_000);

    it('scope: a write with another user of the same tenant touches nothing', async () => {
      const { fx, append, stored } = await seedRunTrail();
      await append([phrase(1000, 'Read the service')], fx.other);
      expect(await stored()).toBeNull();
    }, 60_000);

    it('AC-13, D-18: stateFlips is incremented in the same update as the state, and the Detailed Live off transaction keeps it', async () => {
      const { fx, run, repository, append } = await seedRunTrail();
      await append([phrase(1000, 'Read the service')]);
      await repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) =>
        repository.updateProgress(tx, fx.owner.tenantId, fx.owner.userId, run.id, { state: 'idle', stateFlips: 2 }),
      );
      await repository.withTransaction(fx.owner.tenantId, fx.owner.userId, (tx) =>
        repository.updateProgress(tx, fx.owner.tenantId, fx.owner.userId, run.id, { state: 'working', stateFlips: 1 }),
      );
      await new UserSettingsRepository(prismaOf()).upsertWithDetailedLive(fx.owner.userId, { detailedLive: false });
      const row = await prismaOf().agentRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([row.state, row.state_flips, row.activity]).toEqual(['working', 3, null]);
    }, 60_000);

    describe('through the ingest service', () => {
      const FIXED = new Date('2026-10-29T12:00:00.000Z');
      let flipWorld: AgentRunsWorld;
      beforeAll(async () => {
        flipWorld = await createAgentRunsWorld(new TestClock(FIXED));
      }, 120_000);
      afterAll(async () => {
        await flipWorld?.moduleRef.close();
      });

      async function seedSession() {
        const user = await seedAgentUser(prismaOf(), tracker, flipWorld.clock);
        const hash = hex64();
        let seq = 0;
        const send = (events: Array<[string, Record<string, unknown>?, number?]>) =>
          ingestBody(flipWorld.service, user.principal, wireBody(hash, events.map(([type, extra, off]) => wireEvent(flipWorld.clock, ++seq, type, extra ?? {}, off ?? 0))));
        const row = () => prismaOf().agentRun.findFirstOrThrow({ where: { user_id: user.userId } });
        return { user, send, row };
      }

      it('AC-11: main-session tool phrases are stored under Detailed Live, at most one per second by event time', async () => {
        const { send, row } = await seedSession();
        await send([
          ['tool', { tool: 'Read', activity: 'Reading alpha file now' }, 0],
          ['tool', { tool: 'Read', activity: 'Reading beta file now' }, 500],
          ['tool', { tool: 'Edit', activity: 'Editing gamma file now' }, 1000],
        ]);
        const activity = (await row()).activity as Stored;
        expect(activity.items.map((i) => i.text)).toEqual(['Reading alpha file now', 'Editing gamma file now']);
      }, 120_000);

      it('AC-13: idle -> working -> idle counts 2, a duplicate working counts nothing, working -> waiting_input -> working is not a flip', async () => {
        const { send, row } = await seedSession();
        await send([['state', { state: 'idle' }]]);
        const base = (await row()).state_flips;
        await send([['state', { state: 'working' }], ['state', { state: 'working' }], ['state', { state: 'idle' }]]);
        expect((await row()).state_flips).toBe(base + 2);
        await send([['state', { state: 'waiting_input' }], ['state', { state: 'working' }]]);
        expect((await row()).state_flips).toBe(base + 2);
      }, 120_000);

      // ALY-262.11 AC-16, D-19: pr rides on the gates event and is stored with the gates set.
      it('AC-16: pr is stored in the same write as the gates, the latest valid wins, an invalid one is dropped while the gates apply', async () => {
        const { send, row } = await seedSession();
        await send([['gates', { gates: ['CI_PENDING'], pr: 41 }], ['gates', { gates: ['CI_PENDING', 'SHIELD_CLEAR'], pr: 42 }]]);
        expect(await row()).toMatchObject({ pr_number: 42, gates: ['CI_PENDING', 'SHIELD_CLEAR'] });
        for (const bad of [0, 10_000_000, 1.5, '3', -1, true, { a: 1 }, null]) {
          await send([['gates', { gates: ['WATCHER_APPROVED'], pr: bad }]]);
          expect(await row()).toMatchObject({ pr_number: 42, gates: ['WATCHER_APPROVED'] });
        }
        await send([['gates', { gates: [] }]]);
        expect((await row()).pr_number).toBe(42);
        await send([['gates', { gates: [], pr: 9_999_999 }]]);
        expect((await row()).pr_number).toBe(9_999_999);
      }, 120_000);

      it('AC-16: pr never reaches the history payload, and the Detailed Live off transaction keeps pr_number', async () => {
        const { user, send, row } = await seedSession();
        await send([['gates', { gates: ['CI_PENDING'], pr: 4242 }]]);
        const history = await prismaOf().agentRunEvent.findMany({ where: { run_id: (await row()).id } });
        expect(JSON.stringify(history.map((h) => h.payload))).not.toContain('4242');
        await new UserSettingsRepository(prismaOf()).upsertWithDetailedLive(user.userId, { detailedLive: false });
        expect((await row()).pr_number).toBe(4242);
      }, 120_000);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // ALY-262.9: stop phase, ready / approved codes (AC-12) and the step task key (AC-14, BR-04)
  // -------------------------------------------------------------------------------------------------------------

  describe('ALY-262.9 stop phase, codes and the step task key', () => {
    const FIXED = new Date('2026-10-29T12:00:00.000Z');
    const pilot = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'allye:bridge-pilot', ...extra });
    let stopWorld: AgentRunsWorld;

    beforeAll(async () => {
      stopWorld = await createAgentRunsWorld(new TestClock(FIXED));
    }, 120_000);
    afterAll(async () => {
      await stopWorld?.moduleRef.close();
    });

    async function seedRun() {
      const fx = await seedBindingFixtures(prismaOf(), tracker, stopWorld.clock);
      const hash = hex64();
      let seq = 0;
      const send = (events: Array<[string, Record<string, unknown>?, Record<string, unknown>?]>) =>
        ingestBody(
          stopWorld.service,
          fx.owner.principal,
          wireBody(
            hash,
            events.map(([type, sub, extra]) => wireEvent(stopWorld.clock, ++seq, type, { ...(sub ? { sub } : {}), ...(extra ?? {}) })),
          ),
        );
      const row = async (clientAgentId: string) =>
        prismaOf().agentSubagent.findFirstOrThrow({ where: { run: { user_id: fx.owner.userId }, client_agent_id: clientAgentId }, orderBy: { segment: 'desc' } });
      return { fx, send, row };
    }

    it('AC-12: phase stage / publish and the ready / approved codes are stored on the segment', async () => {
      const { send, row } = await seedRun();
      await send([
        ['sub_start', pilot('a1')],
        ['sub_stop', pilot('a1', { outcome: 'pass', phase: 'stage' }), { code: 'ready' }],
        ['sub_start', pilot('a2')],
        ['sub_stop', pilot('a2', { outcome: 'pass', phase: 'publish' }), { code: 'approved' }],
      ]);
      expect([(await row('a1')).phase, (await row('a1')).outcome_code]).toEqual(['stage', 'ready']);
      expect([(await row('a2')).phase, (await row('a2')).outcome_code]).toEqual(['publish', 'approved']);
    }, 120_000);

    it('AC-12: an unknown phase is dropped (nothing stored, the stop still lands); an unknown code is refused by the strict body', async () => {
      const { send, row } = await seedRun();
      await send([['sub_start', pilot('a1')], ['sub_stop', pilot('a1', { outcome: 'pass', phase: 'deploy' })]]);
      const stopped = await row('a1');
      expect([stopped.phase, stopped.state, stopped.outcome]).toEqual([null, 'ended', 'pass']);
      await expect(send([['sub_stop', pilot('a1', { outcome: 'pass' }), { code: 'shipped' }]])).rejects.toBeDefined();
    }, 120_000);

    it('AC-14: the first accepted task key wins (start, then tool and stop with another key keep it)', async () => {
      const { fx, send, row } = await seedRun();
      await send([['sub_start', pilot('a1', { task: fx.taskA.key })]]);
      await send([['sub_tool', pilot('a1', { task: fx.taskA2.key }), { tool: 'Read' }], ['sub_stop', pilot('a1', { outcome: 'pass', task: fx.taskA2.key })]]);
      expect((await row('a1')).task_id).toBe(fx.taskA.id);
    }, 120_000);

    it('AC-14: a sub_tool or sub_stop sets the task when the step has none; a later key does not replace it', async () => {
      const { fx, send, row } = await seedRun();
      await send([['sub_start', pilot('a1')], ['sub_start', pilot('a2')]]);
      expect((await row('a1')).task_id).toBeNull();
      await send([['sub_tool', pilot('a1', { task: fx.taskA.key }), { tool: 'Read' }], ['sub_stop', pilot('a2', { outcome: 'pass', task: fx.taskA2.key })]]);
      expect((await row('a1')).task_id).toBe(fx.taskA.id);
      expect((await row('a2')).task_id).toBe(fx.taskA2.id);
      await send([['sub_stop', pilot('a1', { outcome: 'pass', task: fx.taskA2.key })]]);
      expect((await row('a1')).task_id).toBe(fx.taskA.id);
    }, 120_000);

    it('BR-04: a task key the run owner cannot read, or that does not exist, stores null and is never echoed', async () => {
      const { fx, send, row } = await seedRun();
      await send([
        ['sub_start', pilot('a1', { task: fx.taskB.key })],
        ['sub_start', pilot('a2', { task: 'ZZZ-9.9' })],
        ['sub_stop', pilot('a1', { outcome: 'pass', task: fx.taskB.key })],
      ]);
      expect((await row('a1')).task_id).toBeNull();
      expect((await row('a2')).task_id).toBeNull();
      const dump = JSON.stringify([
        await prismaOf().agentSubagent.findMany({ where: { run: { user_id: fx.owner.userId } } }),
        await prismaOf().agentRun.findMany({ where: { user_id: fx.owner.userId } }),
        await prismaOf().agentRunEvent.findMany({ where: { run: { user_id: fx.owner.userId } } }),
      ], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(dump).not.toContain(fx.taskB.key);
      expect(dump).not.toContain(fx.taskB.id);
    }, 120_000);
  });
});
