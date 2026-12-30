import {
  agentRunsApply,
  cleanupAgentRunsSeeds,
  createAgentRunsSeedTracker,
  createLiveWorld,
  describeDb,
  seedAgentUser,
  type AgentRunsSeedTracker,
  type LiveWorld,
} from './live-db.harness.js';
import { TestClock, createAgentRunsWorld, hex64, ingestBody, wireBody, wireEvent, type AgentRunsWorld } from '../agent-runs/agent-runs-db.harness.js';

/**
 * ALY-268.2 AC-01, AC-02 on real PostgreSQL: the REAL ingest pipe, service and repository (the raw activity CTEs run for
 * real). Skipped locally without OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence. The clock
 * is injected (no wall-clock assertion): an end 90 s before the item arrives is within the 120 s tombstone window, one
 * 150 s earlier is not.
 */
describeDb('ALY-268.2 command ends and tool_use ids on PostgreSQL (CI-only)', () => {
  const T0 = new Date('2026-10-29T12:00:00.000Z');
  let world: LiveWorld;
  let w: AgentRunsWorld;
  let tracker: AgentRunsSeedTracker;
  type Item = { at: string; text: string; tu?: string; end?: string; ok?: boolean | null };
  type Stored = { items: Item[]; verbs: unknown[]; tombstones?: Array<{ tu: string }> };

  beforeAll(async () => {
    const applied = await agentRunsApply.applyAgentRuns();
    if (!applied.present) throw new Error(`agent runs objects could not be applied: ${applied.error ?? 'unknown error'}`);
    world = await createLiveWorld();
    w = await createAgentRunsWorld(new TestClock(T0));
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupAgentRunsSeeds(world.prisma, tracker);
  });
  afterAll(async () => {
    await w?.moduleRef.close();
    await world?.moduleRef.close();
  });

  const pilot = { id: 'a1', type: 'allye:bridge-pilot' };
  async function seed() {
    const user = await seedAgentUser(world.prisma, tracker, w.clock);
    const hash = hex64();
    let seq = 0;
    const at = (s: number) => new Date(T0.getTime() + s * 1000).toISOString();
    const ev = (type: string, s: number, extra: Record<string, unknown> = {}) => ({ seq: ++seq, at: at(s), type, ...extra });
    const send = (events: Array<Record<string, unknown>>) => ingestBody(w.service, user.principal, wireBody(hash, events as never));
    const run = async () => world.prisma.agentRun.findFirstOrThrow({ where: { user_id: user.userId } });
    const runItems = async () => ((await run()).activity as Stored | null) ?? { items: [], verbs: [] };
    const stepItems = async () => {
      const row = await world.prisma.agentSubagent.findFirstOrThrow({ where: { run_id: (await run()).id } });
      return row.activity as Stored;
    };
    return { user, ev, send, at, runItems, stepItems };
  }
  const tool = (tu: string | undefined, text: string) => ({ tool: 'Bash', activity: text, ...(tu !== undefined && { tu }) });

  it('AC-01: tu is stored on the item of its phrase; an old payload stores items exactly as before (no tu key)', async () => {
    const { ev, send, runItems } = await seed();
    await send([ev('tool', 1, tool('toolu_A', 'Run the unit tests')), ev('tool', 3, tool(undefined, 'Edit the service file'))]);
    const { items } = await runItems();
    // the newer phrase of the same agent closed the first (ok null); the second has no tu and no end key at all
    expect(items[0]).toMatchObject({ text: 'Run the unit tests', tu: 'toolu_A', ok: null });
    expect(Object.keys(items[1])).toEqual(['at', 'text']);
  }, 60_000);

  it('AC-02: a cmd_end sets end and ok on the matching item; a repeated end is ignored', async () => {
    const { ev, send, runItems, at } = await seed();
    await send([ev('tool', 1, tool('toolu_A', 'Run the unit tests'))]);
    await send([ev('cmd_end', 5, { tu: 'toolu_A', ok: true })]);
    await send([ev('cmd_end', 8, { tu: 'toolu_A', ok: false })]);
    const { items, tombstones } = await runItems();
    expect(items[0]).toMatchObject({ tu: 'toolu_A', end: at(5), ok: true });
    expect(tombstones).toBeUndefined();
  }, 60_000);

  it('AC-02: an end before its item keeps a tombstone inside the activity, which the item takes when it arrives (and is then gone)', async () => {
    const { ev, send, runItems, at } = await seed();
    await send([ev('state', 0, { state: 'working' }), ev('cmd_end', 2, { tu: 'toolu_B', ok: null })]);
    expect((await runItems()).tombstones).toEqual([expect.objectContaining({ tu: 'toolu_B' })]);
    await send([ev('tool', 1, tool('toolu_B', 'Search the code base'))]);
    const stored = await runItems();
    expect(stored.items[0]).toMatchObject({ tu: 'toolu_B', end: at(2), ok: null });
    expect(stored.tombstones).toBeUndefined();
  }, 60_000);

  it('AC-02: a tombstone older than 120 s (injected clock) is not applied and is dropped', async () => {
    const { ev, send, runItems } = await seed();
    await send([ev('cmd_end', 2, { tu: 'toolu_C', ok: true })]);
    w.clock.advance(121_000);
    try {
      await send([ev('tool', 130, tool('toolu_C', 'Run the unit tests'))]);
    } finally {
      w.clock.set(T0);
    }
    const stored = await runItems();
    expect(stored.items[0].end).toBeUndefined();
    expect(stored.tombstones).toBeUndefined();
  }, 60_000);

  it('AC-02: a newer phrase of the same agent closes the previous open item with ok null; Stop closes the rest', async () => {
    const { ev, send, runItems, at } = await seed();
    await send([ev('tool', 1, tool('toolu_A', 'Run the unit tests')), ev('tool', 3, tool('toolu_B', 'Edit the service file'))]);
    let items = (await runItems()).items;
    expect(items[0]).toMatchObject({ tu: 'toolu_A', end: at(3), ok: null });
    expect(items[1].end).toBeUndefined();
    await send([ev('state', 9, { state: 'idle' })]);
    items = (await runItems()).items;
    expect(items[1]).toMatchObject({ tu: 'toolu_B', end: at(9), ok: null });
  }, 60_000);

  it('AC-02: an end then a Stop in one batch keeps the real end and ok; an item with no tu is never touched', async () => {
    const { ev, send, runItems, at } = await seed();
    await send([ev('tool', 1, tool(undefined, 'Edit the service file')), ev('tool', 3, tool('toolu_A', 'Run the unit tests'))]);
    await send([ev('cmd_end', 5, { tu: 'toolu_A', ok: true }), ev('state', 6, { state: 'idle' })]);
    const items = (await runItems()).items;
    expect(items[1]).toMatchObject({ tu: 'toolu_A', end: at(5), ok: true });
    expect(items[0]).toEqual({ at: expect.any(String), text: 'Edit the service file' });
  }, 60_000);

  it('AC-02: a step: tu and end on its item, SubagentStop closes the open ones, and a Stop closes the stored items of every step', async () => {
    const { ev, send, stepItems, at } = await seed();
    await send([
      ev('sub_tool', 1, { sub: pilot, tool: 'Read', activity: 'Read the ingest service', tu: 'toolu_S1' }),
      ev('cmd_end', 2, { sub: pilot, tu: 'toolu_S1', ok: true }),
      ev('sub_tool', 3, { sub: pilot, tool: 'Read', activity: 'Search the code base', tu: 'toolu_S2' }),
    ]);
    let items = (await stepItems()).items;
    expect(items[0]).toMatchObject({ tu: 'toolu_S1', end: at(2), ok: true });
    expect(items[1].end).toBeUndefined();
    await send([ev('state', 7, { state: 'idle' })]);
    items = (await stepItems()).items;
    expect(items[1]).toMatchObject({ tu: 'toolu_S2', end: at(7), ok: null });
    await send([ev('sub_tool', 8, { sub: pilot, tool: 'Read', activity: 'Edit the service file', tu: 'toolu_S3' }), ev('sub_stop', 9, { sub: { ...pilot, outcome: 'pass' } })]);
    items = (await stepItems()).items;
    expect(items[2]).toMatchObject({ tu: 'toolu_S3', end: at(9), ok: null });
  }, 60_000);

  it('AC-02 (M1): a pending command survives a flip to waiting_input and takes the real end and ok', async () => {
    const { ev, send, runItems, at } = await seed();
    await send([ev('state', 0, { state: 'working' }), ev('tool', 1, tool('toolu_P', 'Run the unit tests'))]);
    await send([ev('state', 2, { state: 'waiting_input', code: 'permission_prompt' })]);
    expect((await runItems()).items[0].end).toBeUndefined();
    await send([ev('cmd_end', 4, { tu: 'toolu_P', ok: true })]);
    expect((await runItems()).items[0]).toMatchObject({ tu: 'toolu_P', end: at(4), ok: true });
  }, 60_000);
});
