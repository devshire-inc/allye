import { randomUUID } from 'node:crypto';
import {
  agentRunsApply,
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  createLiveReadService,
  createLiveWorld,
  describeDb,
  seedAgentUser,
  seedBindingFixtures,
  seedLiveRun,
  seedSubagentRow,
  systemClock,
  type AgentRunsSeedTracker,
  type LiveWorld,
} from './live-db.harness.js';

/**
 * ALY-262.5 (AC-05, AC-08, D-02, D-04) on the real database: the columns of the step activity and the session label
 * are selected, served in the contract shape, gated by Detailed Live, and visible to the owner only. Fixed instants
 * only; no assertion depends on the wall clock.
 */
describeDb('Live serves step activity and the session label on PostgreSQL (ALY-262.5, CI-only)', () => {
  let world: LiveWorld;
  let tracker: AgentRunsSeedTracker;

  const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const at = (seconds: number): Date => new Date(T0 + seconds * 1000);
  const on = { textsAllowed: async (): Promise<boolean> => true };
  const off = { textsAllowed: async (): Promise<boolean> => false };

  beforeAll(async () => {
    const applied = await agentRunsApply.applyAgentRuns();
    if (!applied.present) throw new Error(`agent runs objects could not be applied: ${applied.error ?? 'unknown error'}`);
    world = await createLiveWorld();
  }, 180_000);

  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });

  afterEach(async () => {
    await cleanupAgentRunsSeeds(world.prisma, tracker);
  });

  afterAll(async () => {
    await world?.moduleRef.close();
  });

  const items = [
    { at: at(1).toISOString(), text: 'Read live.service.ts' },
    { at: at(2).toISOString(), text: 'Find files' },
    { at: at(3).toISOString(), text: 'Run the unit tests for login' },
  ];

  async function seed() {
    const fx = await seedBindingFixtures(world.prisma, tracker, systemClock);
    const run = await seedLiveRun(world.prisma, { user: fx.owner });
    await world.prisma.agentRun.update({ where: { id: run.id }, data: { label: 'Auth refactor', label_source: 'explicit', cwd_base: 'allye-api' } });
    const subId = await seedSubagentRow(world.prisma, { tenantId: fx.owner.tenantId, runId: run.id, lastEventAt: at(5) });
    await world.prisma.agentSubagent.update({ where: { id: subId }, data: { activity: { items, verbs: [{ verb: 'Read', n: 1 }] } } });
    return { fx, run, subId };
  }

  it('AC-05, AC-08: the owner reads the activity list oldest to newest (items only) and the label fields, on the snapshot and the single reads', async () => {
    const { fx, run, subId } = await seed();
    const principal = { tenantId: fx.owner.tenantId, userId: fx.owner.userId, interactive: true };
    const service = createLiveReadService(world.prisma, on);

    const out = (await service.read(principal)).runs.find((r) => r.id === run.id);
    expect([out?.label, out?.labelSource, out?.cwdBase]).toEqual(['Auth refactor', 'explicit', 'allye-api']);
    expect(out?.subagents[0].activity).toEqual(items);

    const one = await service.readRun(principal, run.id);
    expect(one).toMatchObject({ label: 'Auth refactor', labelSource: 'explicit', cwdBase: 'allye-api' });
    expect((await service.readSubagent(principal, run.id, subId))?.activity).toEqual(items);
  }, 60_000);

  it('AC-05, AC-08: with Detailed Live off the activity and the label fields are null', async () => {
    const { fx, run } = await seed();
    const out = (await createLiveReadService(world.prisma, off).read({ tenantId: fx.owner.tenantId, userId: fx.owner.userId, interactive: true })).runs.find((r) => r.id === run.id);
    expect([out?.label, out?.labelSource, out?.cwdBase]).toEqual([null, null, null]);
    expect(out?.subagents[0].activity).toBeNull();
  }, 60_000);

  it('AC-05: a read of a run of another tenant returns not found', async () => {
    const { run } = await seed();
    const stranger = await seedAgentUser(world.prisma, tracker, systemClock);
    const service = createLiveReadService(world.prisma, on);
    const principal = { tenantId: stranger.tenantId, userId: stranger.userId, interactive: true };
    expect(await service.readRun(principal, run.id)).toBeNull();
    expect((await service.read(principal)).runs.find((r) => r.id === run.id)).toBeUndefined();
  }, 60_000);

  it('AC-05: a second user of the same tenant receives none of the new fields', async () => {
    const { fx, run, subId } = await seed();
    const service = createLiveReadService(world.prisma, on);
    const principal = { tenantId: fx.owner.tenantId, userId: fx.other.userId, interactive: true };
    expect(fx.other.tenantId).toBe(fx.owner.tenantId);
    expect(await service.readRun(principal, run.id)).toBeNull();
    expect(await service.readSubagent(principal, run.id, subId)).toBeNull();
    const snapshot = await service.read(principal);
    expect(snapshot.runs.find((r) => r.id === run.id)).toBeUndefined();
    const dump = JSON.stringify(snapshot);
    expect(dump).not.toContain('Auth refactor');
    expect(dump).not.toContain('Read live.service.ts');
  }, 60_000);

  describe('ALY-262.10: steps[], counters, verbs, phase and run trail', () => {
    const verbs = [{ verb: 'Read', n: 4 }, { verb: 'Run', n: 1 }];

    async function seedSteps() {
      const fx = await seedBindingFixtures(world.prisma, tracker, systemClock);
      const run = await seedLiveRun(world.prisma, { user: fx.owner });
      await world.prisma.agentRun.update({ where: { id: run.id }, data: { state_flips: 4, activity: { items, verbs: [{ verb: 'Read', n: 3 }] } } });
      const agent = `ag-${run.id.slice(0, 8)}`;
      const first = await seedSubagentRow(world.prisma, { tenantId: fx.owner.tenantId, runId: run.id, clientAgentId: agent, state: 'ended', lastEventAt: at(5), endedAt: at(6) });
      await world.prisma.agentSubagent.update({ where: { id: first }, data: { activity: { items, verbs }, phase: 'stage', outcome: 'pass', outcome_code: 'ready' } });
      const second = randomUUID();
      await world.prisma.agentSubagent.create({
        data: {
          id: second, run_id: run.id, tenant_id: fx.owner.tenantId, client_agent_id: agent, segment: 1, agent_type: 'allye:bridge-pilot', role: 'pilot',
          state: 'running', started_at: at(8), last_event_at: at(8), activity: { items, verbs },
        },
      });
      return { fx, run, first, second };
    }

    it('AC-10, AC-15: the owner reads every segment on steps[], the older ended one without its list, with counts, verbs, phase and codes', async () => {
      const { fx, run, first, second } = await seedSteps();
      const principal = { tenantId: fx.owner.tenantId, userId: fx.owner.userId, interactive: true };
      const page = await createLiveReadService(world.prisma, on).readEventsPage(principal, run.id, {});
      const byId = Object.fromEntries(page.steps.map((step) => [step.id, step]));
      expect(page.steps).toHaveLength(2);
      expect(byId[first]).toMatchObject({ segment: 0, activity: null, activityCount: 5, activityVerbs: verbs, phase: 'stage', outcomeCode: 'ready' });
      expect(byId[second]).toMatchObject({ segment: 1, activity: items, activityCount: 5 });
      expect(byId[first].agentKey).toBe(byId[second].agentKey);
      expect(page.run).toMatchObject({ stateFlips: 4, activity: items });
      const snapRun = (await createLiveReadService(world.prisma, on).read(principal)).runs.find((r) => r.id === run.id);
      expect(page.run.binding).toEqual(snapRun?.binding);
    }, 60_000);

    it('AC-16: run.pr is served on the snapshot, readRun and the events page, with Detailed Live on or off, and null when absent', async () => {
      const { fx, run } = await seedSteps();
      const principal = { tenantId: fx.owner.tenantId, userId: fx.owner.userId, interactive: true };
      for (const settings of [on, off]) {
        const service = createLiveReadService(world.prisma, settings);
        expect((await service.read(principal)).runs.find((r) => r.id === run.id)?.pr).toBeNull();
        expect((await service.readEventsPage(principal, run.id, {})).run.pr).toBeNull();
      }
      await world.prisma.agentRun.update({ where: { id: run.id }, data: { pr_number: 77 } });
      for (const settings of [on, off]) {
        const service = createLiveReadService(world.prisma, settings);
        expect((await service.read(principal)).runs.find((r) => r.id === run.id)?.pr).toBe(77);
        expect((await service.readRun(principal, run.id))?.pr).toBe(77);
        expect((await service.readEventsPage(principal, run.id, {})).run.pr).toBe(77);
      }
    }, 60_000);

    it('AC-10: with Detailed Live off texts are null and counts are zero, stateFlips stays', async () => {
      const { fx, run } = await seedSteps();
      const principal = { tenantId: fx.owner.tenantId, userId: fx.owner.userId, interactive: true };
      const page = await createLiveReadService(world.prisma, off).readEventsPage(principal, run.id, {});
      for (const step of page.steps) expect(step).toMatchObject({ activity: null, activityCount: 0, activityVerbs: [] });
      expect(page.run).toMatchObject({ stateFlips: 4, activity: null });
    }, 60_000);

    it('AC-05, AC-15: another tenant and a second user of the same tenant get not found', async () => {
      const { fx, run } = await seedSteps();
      const service = createLiveReadService(world.prisma, on);
      const stranger = await seedAgentUser(world.prisma, tracker, systemClock);
      await expect(service.readEventsPage({ tenantId: stranger.tenantId, userId: stranger.userId, interactive: true }, run.id, {})).rejects.toMatchObject({ status: 404 });
      await expect(service.readEventsPage({ tenantId: fx.owner.tenantId, userId: fx.other.userId, interactive: true }, run.id, {})).rejects.toMatchObject({ status: 404 });
    }, 60_000);
  });
});
