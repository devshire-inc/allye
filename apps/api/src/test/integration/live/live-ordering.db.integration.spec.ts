import {
  agentRunsApply,
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  createLiveReadService,
  createLiveWorld,
  describeDb,
  seedBindingFixtures,
  seedLiveRun,
  systemClock,
  type AgentRunsSeedTracker,
  type BindingFixtures,
  type LiveWorld,
} from './live-db.harness.js';

/**
 * ALY-262.4 (AC-01, BR-01, D-01, D-14): `specKeys` ordered by agent_run_specs.last_seen_at on the real database,
 * restricted to the specs the reader may read. Only fixed instants are used; no assertion depends on the wall clock.
 */
describeDb('Live specKeys ordering on PostgreSQL (ALY-262.4, CI-only)', () => {
  let world: LiveWorld;
  let tracker: AgentRunsSeedTracker;

  const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const at = (seconds: number): Date => new Date(T0 + seconds * 1000);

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

  const setTouch = (runId: string, specId: string, seen: Date) =>
    world.prisma.agentRunSpec.upsert({
      where: { run_id_spec_id: { run_id: runId, spec_id: specId } },
      create: { run_id: runId, spec_id: specId, first_seen_at: seen, last_seen_at: seen },
      update: { first_seen_at: seen, last_seen_at: seen },
    });

  const keysOf = async (fx: BindingFixtures, runId: string): Promise<string[] | undefined> => {
    const snapshot = await createLiveReadService(world.prisma).read({ tenantId: fx.owner.tenantId, userId: fx.owner.userId });
    return snapshot.runs.find((r) => r.id === runId)?.specKeys;
  };

  it('puts the spec touched last first even though another spec is bound, and hides specs the reader cannot read', async () => {
    const fx = await seedBindingFixtures(world.prisma, tracker, systemClock);
    const run = await seedLiveRun(world.prisma, { user: fx.owner, specId: fx.specA.id });
    await setTouch(run.id, fx.specA.id, at(0));
    await setTouch(run.id, fx.specA2.id, at(10));
    await setTouch(run.id, fx.specB.id, at(20)); // newest of all, in a team the reader is not in

    expect(await keysOf(fx, run.id)).toEqual([fx.specA2.key, fx.specA.key]);
  }, 60_000);

  it('breaks a last-touch tie with the bound spec, then the key', async () => {
    const fx = await seedBindingFixtures(world.prisma, tracker, systemClock);
    const run = await seedLiveRun(world.prisma, { user: fx.owner, specId: fx.specA2.id });
    await setTouch(run.id, fx.specA.id, at(5));
    await setTouch(run.id, fx.specA2.id, at(5));

    expect(await keysOf(fx, run.id)).toEqual([fx.specA2.key, fx.specA.key]);
  }, 60_000);

  it('ignores the bound spec for a tie-free order and falls back to the key for equal touches without a bound spec', async () => {
    const fx = await seedBindingFixtures(world.prisma, tracker, systemClock);
    const run = await seedLiveRun(world.prisma, { user: fx.owner, specId: null });
    await setTouch(run.id, fx.specA2.id, at(7));
    await setTouch(run.id, fx.specA.id, at(7));

    expect(await keysOf(fx, run.id)).toEqual([fx.specA.key, fx.specA2.key].sort());
  }, 60_000);
});
