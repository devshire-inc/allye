import {
  AGENT_RUN_ACTIVE_SILENCE_MS,
  AGENT_RUN_IDLE_SILENCE_MS,
  AGENT_RUN_QUIET_SILENCE_MS,
} from "../../../../../modules/agent-runs/agent-runs.sweeper.js";
import { AgentRunsSweeperRepository } from "../../../../../modules/agent-runs/infrastructure/agent-runs-sweeper.repository.js";

const NOW = new Date("2026-10-23T12:00:00.000Z");
const minus = (ms: number): Date => new Date(NOW.getTime() - ms);

type StateFilter = string | { in: string[] };
interface Branch {
  state: StateFilter;
  received_at: { lte: Date };
}
interface SilentWhere {
  ended_at: null;
  OR: Branch[];
}

const matchesState = (filter: StateFilter, state: string): boolean =>
  typeof filter === "string" ? filter === state : filter.in.includes(state);

/** The branches of the generated `where` that apply to one state. */
function branchesFor(where: SilentWhere, state: string): Branch[] {
  return where.OR.filter((b) => matchesState(b.state, state));
}

/** Evaluates the generated `where` on an open row the way the database would (`lte` is inclusive). */
function wouldEnd(where: SilentWhere, row: { state: string; receivedAt: Date }): boolean {
  return branchesFor(where, row.state).some((b) => row.receivedAt.getTime() <= b.received_at.lte.getTime());
}

async function generatedWhere(): Promise<SilentWhere> {
  const findMany = jest.fn(async () => []);
  const tx = { agentRun: { findMany, updateMany: jest.fn() } };
  await new AgentRunsSweeperRepository().endSilentRuns(tx as never, {
    now: NOW,
    workingCutoff: minus(AGENT_RUN_ACTIVE_SILENCE_MS),
    quietCutoff: minus(AGENT_RUN_QUIET_SILENCE_MS),
    idleCutoff: minus(AGENT_RUN_IDLE_SILENCE_MS),
    limit: 200,
  });
  expect(findMany).toHaveBeenCalledTimes(1);
  return (findMany.mock.calls[0] as unknown as [{ where: SilentWhere }])[0].where;
}

describe("AgentRunsSweeperRepository.endSilentRuns (ALY-216.3, AC-11, BR-05, D-10)", () => {
  it("matches open runs only", async () => {
    const where = await generatedWhere();
    expect(where.ended_at).toBeNull();
  });

  it.each([
    ["idle", AGENT_RUN_IDLE_SILENCE_MS],
    ["waiting_input", AGENT_RUN_QUIET_SILENCE_MS],
    ["error", AGENT_RUN_QUIET_SILENCE_MS],
    ["working", AGENT_RUN_ACTIVE_SILENCE_MS],
    ["started", AGENT_RUN_ACTIVE_SILENCE_MS],
  ])("state %s has exactly one branch, on received_at <= now - its silence", async (state, silenceMs) => {
    const where = await generatedWhere();
    const branches = branchesFor(where, state);
    expect(branches).toHaveLength(1);
    expect(branches[0].received_at).toEqual({ lte: minus(silenceMs) });
  });

  it("idle ends at 2 h and stays open at 2 h - 1 ms (and long before 12 h)", async () => {
    const where = await generatedWhere();
    expect(wouldEnd(where, { state: "idle", receivedAt: minus(2 * 3_600_000) })).toBe(true);
    expect(wouldEnd(where, { state: "idle", receivedAt: minus(2 * 3_600_000 - 1) })).toBe(false);
  });

  it("waiting_input and error stay open past 2 h and until 12 h - 1 ms, end at 12 h", async () => {
    const where = await generatedWhere();
    for (const state of ["waiting_input", "error"]) {
      expect({ state, at2h: wouldEnd(where, { state, receivedAt: minus(2 * 3_600_000) }) }).toEqual({ state, at2h: false });
      expect({ state, under12h: wouldEnd(where, { state, receivedAt: minus(12 * 3_600_000 - 1) }) }).toEqual({ state, under12h: false });
      expect({ state, at12h: wouldEnd(where, { state, receivedAt: minus(12 * 3_600_000) }) }).toEqual({ state, at12h: true });
    }
  });

  it("working and started keep 30 min", async () => {
    const where = await generatedWhere();
    for (const state of ["working", "started"]) {
      expect({ state, under: wouldEnd(where, { state, receivedAt: minus(30 * 60_000 - 1) }) }).toEqual({ state, under: false });
      expect({ state, at: wouldEnd(where, { state, receivedAt: minus(30 * 60_000) }) }).toEqual({ state, at: true });
    }
  });

  it("no other state (ended) is matched", async () => {
    const where = await generatedWhere();
    expect(branchesFor(where, "ended")).toHaveLength(0);
  });
});
