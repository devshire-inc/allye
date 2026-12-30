import { LiveRepository } from "../../../../modules/live/infrastructure/live.repository.js";
import { MAX_TASK_ROWS_PER_RUN } from "../../../../modules/agent-runs/agent-run-state-machine.js";

const NOW = new Date("2026-10-28T12:00:00.000Z");
const rows = [
  { id: "e-1", payload: { task: "ALY-7.3", from: "todo", to: "done" } },
  { id: "e-2", payload: { task: "ALY-7.4", from: "todo", to: "done" } },
];

function setup(runFound = true, newest: Date | null = null) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(runFound ? [{ id: "r-1" }] : []),
    agentRunEvent: {
      findFirst: jest.fn().mockResolvedValue(newest ? { received_at: newest } : null),
      createMany: jest.fn().mockResolvedValue({ count: 2 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  const prisma = {
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    agentRun: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
  };
  return { tx, prisma, repository: new LiveRepository(prisma as never) };
}

describe("LiveRepository task rows and spec set (ALY-257.6, AC-09, AC-20, D-07, D-12)", () => {
  it("proves the run is open and owned, inserts kind task rows with server-ordered received_at, then trims to the sub-cap", async () => {
    const { tx, repository } = setup();
    await repository.insertTaskRows("t-1", "u-1", "r-1", rows, NOW);
    const lock = tx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(lock.strings.join("?")).toMatch(/tenant_id = \?\s+AND user_id = \?\s+AND id = \?[\s\S]*ended_at IS NULL[\s\S]*FOR UPDATE/);
    expect(lock.values).toEqual(["t-1", "u-1", "r-1"]);
    expect(tx.agentRunEvent.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ id: "e-1", kind: "task", tenant_id: "t-1", user_id: "u-1", run_id: "r-1", received_at: NOW }),
      expect.objectContaining({ id: "e-2", kind: "task", received_at: new Date(NOW.getTime() + 1) }),
    ]);
    const sql = tx.$executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect((text.match(/kind = 'task'/g) ?? []).length).toBe(2);
    expect(sql.values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", MAX_TASK_ROWS_PER_RUN]));
    expect(MAX_TASK_ROWS_PER_RUN).toBe(200);
    expect(tx.agentRunEvent.createMany.mock.invocationCallOrder[0]).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
  });

  it("writes nothing for an ended, missing or foreign run, and nothing for an empty batch", async () => {
    const closed = setup(false);
    await closed.repository.insertTaskRows("t-1", "u-1", "r-1", rows, NOW);
    expect(closed.tx.agentRunEvent.createMany).not.toHaveBeenCalled();
    await expect(closed.repository.updateTaskRow("t-1", "u-1", "r-1", "e-1", rows[0].payload, NOW)).resolves.toBe(0);
    expect(closed.tx.agentRunEvent.updateMany).not.toHaveBeenCalled();
    expect(closed.tx.$executeRaw).not.toHaveBeenCalled();
    const empty = setup();
    await empty.repository.insertTaskRows("t-1", "u-1", "r-1", [], NOW);
    expect(empty.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("stamps the real clock when the run is quiet, and strictly after the run's newest event otherwise (monotonic per run)", async () => {
    const quiet = setup(true, new Date(NOW.getTime() - 5000));
    await quiet.repository.insertTaskRows("t-1", "u-1", "r-1", rows, NOW);
    expect(quiet.tx.agentRunEvent.createMany.mock.calls[0][0].data.map((d: any) => d.received_at.getTime())).toEqual([NOW.getTime(), NOW.getTime() + 1]);

    // pass 2 right after pass 1: its newest row is NOW + 1, so the next pass starts at NOW + 2 (strictly increasing across passes)
    const busy = setup(true, new Date(NOW.getTime() + 1));
    await busy.repository.insertTaskRows("t-1", "u-1", "r-1", rows, NOW);
    expect(busy.tx.agentRunEvent.createMany.mock.calls[0][0].data.map((d: any) => d.received_at.getTime())).toEqual([NOW.getTime() + 2, NOW.getTime() + 3]);
    const scope = busy.tx.agentRunEvent.findFirst.mock.calls[0][0];
    expect(scope.where).toEqual({ tenant_id: "t-1", user_id: "u-1", run_id: "r-1" });
    expect(scope.orderBy).toEqual({ received_at: "desc" });

    // the stamp never exceeds the newest row of the run + 1 ms or the injected clock: nothing is future-dated by the batch index alone
    const stamps = quiet.tx.agentRunEvent.createMany.mock.calls[0][0].data.map((d: any) => d.received_at.getTime());
    expect(Math.min(...stamps)).toBe(NOW.getTime());
  });

  it("updates only a task row of the caller's run, bumps received_at past the run's newest event, and reports the rows touched", async () => {
    const { tx, repository } = setup(true, new Date(NOW.getTime() + 7));
    const payload = { task: "ALY-7.3", from: "todo", to: "done" };
    await expect(repository.updateTaskRow("t-1", "u-1", "r-1", "e-1", payload, NOW)).resolves.toBe(1);
    expect(tx.agentRunEvent.updateMany).toHaveBeenCalledWith({
      where: { id: "e-1", tenant_id: "t-1", user_id: "u-1", run_id: "r-1", kind: "task" },
      data: { payload, received_at: new Date(NOW.getTime() + 8) },
    });
    const quiet = setup(true, null);
    await quiet.repository.updateTaskRow("t-1", "u-1", "r-1", "e-1", payload, NOW);
    expect(quiet.tx.agentRunEvent.updateMany.mock.calls[0][0].data.received_at).toEqual(NOW);
  });

  it("matches open runs by spec set: the bound spec or an agent_run_specs row", async () => {
    const { prisma, repository } = setup();
    await repository.findOpenRunUserIds("t-1", "s-1", 10);
    await repository.findOpenRunIdsOfUser("t-1", "s-1", "u-1", 10);
    const set = { OR: [{ spec_id: "s-1" }, { run_specs: { some: { spec_id: "s-1" } } }] };
    expect(prisma.agentRun.groupBy.mock.calls[0][0].where).toMatchObject({ tenant_id: "t-1", ended_at: null, ...set });
    expect(prisma.agentRun.findMany.mock.calls[0][0].where).toMatchObject({ tenant_id: "t-1", user_id: "u-1", ended_at: null, ...set });
  });
});
