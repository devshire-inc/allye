import {
  computeAttention,
  computeStale,
  selectWindow,
  selectSubagents,
  STALE_AFTER_MS,
  WINDOW_AFTER_END_MS,
  type AttentionInput,
  type WindowRun,
  type WindowSubagent,
} from "../../../../modules/live/live-rules.js";

const NOW = new Date("2026-10-23T12:00:00.000Z");
const minutesAgo = (m: number): Date => new Date(NOW.getTime() - m * 60_000);

describe("computeAttention", () => {
  const base: AttentionInput = {
    role: "bridge",
    state: "idle",
    specBound: true,
    hasBlockedTask: true,
    hasRunningSubagent: false,
  };

  const table: Array<[string, Partial<AttentionInput>, string | null, string | null]> = [
    ["waiting_input", { state: "waiting_input" }, "needs_you", null],
    ["error", { state: "error" }, "error", null],
    ["bridge idle, blocked task, no subagent", {}, "blocked", "frontier_blocked"],
    ["bridge idle, blocked task, running subagent", { hasRunningSubagent: true }, null, null],
    ["bridge idle, no blocked task", { hasBlockedTask: false }, null, null],
    ["bridge idle, no bound spec", { specBound: false }, null, null],
    ["session idle with blocked task", { role: "session" }, null, null],
    ["bridge working with blocked task", { state: "working" }, null, null],
    ["waiting_input wins over blocked", { state: "waiting_input", hasBlockedTask: true }, "needs_you", null],
    ["session waiting_input", { role: "session", state: "waiting_input" }, "needs_you", null],
    ["plain idle", { role: "session", hasBlockedTask: false }, null, null],
  ];

  it.each(table)("%s", (_name, patch, attention, noteCode) => {
    expect(computeAttention({ ...base, ...patch })).toEqual({ attention, noteCode });
  });

  it("ignores gates and outcomes (AC-18)", () => {
    const withGates = {
      ...base,
      gates: [{ token: "shield", result: "fail" }],
      outcomes: ["failure"],
    } as AttentionInput;
    expect(computeAttention(withGates)).toEqual(computeAttention(base));
  });
});

describe("computeStale", () => {
  const table: Array<[string, string, number, boolean]> = [
    ["working, 4m59s", "working", STALE_AFTER_MS - 1000, false],
    ["working, exactly 5m", "working", STALE_AFTER_MS, true],
    ["started, 6m", "started", 6 * 60_000, true],
    ["idle, 20m", "idle", 20 * 60_000, false],
    ["waiting_input, 20m", "waiting_input", 20 * 60_000, false],
    ["error, 20m", "error", 20 * 60_000, false],
    ["ended, 20m", "ended", 20 * 60_000, false],
  ];

  it.each(table)("%s", (_name, state, age, expected) => {
    const lastEventAt = new Date(NOW.getTime() - age);
    expect(computeStale({ state, lastEventAt }, NOW)).toBe(expected);
  });

  it("ignores gates and outcomes (AC-18)", () => {
    const run = { state: "working", lastEventAt: minutesAgo(6), gates: [1] } as unknown as {
      state: string;
      lastEventAt: Date;
    };
    expect(computeStale(run, NOW)).toBe(true);
  });
});

describe("selectWindow", () => {
  const run = (id: string, endedAt: Date | null): WindowRun => ({ id, endedAt });

  it("keeps open runs and runs ended within 15 minutes (AC-05)", () => {
    const runs = [
      run("open", null),
      run("ended14", minutesAgo(14)),
      run("ended16", minutesAgo(16)),
      run("open-old", null),
    ];
    expect(selectWindow(runs, NOW).map((r) => r.id)).toEqual(["open", "ended14", "open-old"]);
  });

  it("includes the exact 15 minute boundary and excludes just past it", () => {
    expect(selectWindow([run("edge", new Date(NOW.getTime() - WINDOW_AFTER_END_MS))], NOW)).toHaveLength(1);
    expect(selectWindow([run("past", new Date(NOW.getTime() - WINDOW_AFTER_END_MS - 1))], NOW)).toHaveLength(0);
  });

  it("ALY-216 AC-12: an idle run ended expired by the sweeper stays visible ended for 15 min after endedAt, and not after", () => {
    // the sweeper ends a 2 h silent idle run at its tick time; GET /api/live reads it through selectWindow
    const sweptAt = minutesAgo(15);
    const expiredIdle = { id: "idle-expired", state: "ended", endReason: "expired", endedAt: sweptAt };
    expect(selectWindow([expiredIdle], NOW)).toEqual([{ id: "idle-expired", state: "ended", endReason: "expired", endedAt: sweptAt }]);
    expect(selectWindow([expiredIdle], new Date(NOW.getTime() - 1))).toHaveLength(1);
    expect(selectWindow([expiredIdle], new Date(NOW.getTime() + 1))).toHaveLength(0);
    expect(selectWindow([{ ...expiredIdle, endedAt: new Date(sweptAt.getTime() - 1) }], NOW)).toHaveLength(0);
  });

  it("is the same with and without gates or outcomes (AC-18)", () => {
    const plain = [run("a", null), run("b", minutesAgo(20))];
    const decorated = plain.map((r) => ({ ...r, gates: [{ token: "x" }], outcome: "failure" })) as WindowRun[];
    expect(selectWindow(decorated, NOW).map((r) => r.id)).toEqual(selectWindow(plain, NOW).map((r) => r.id));
  });
});

describe("selectSubagents", () => {
  const sub = (id: string, state: WindowSubagent["state"], endedMinAgo: number | null): WindowSubagent => ({
    id,
    state,
    endedAt: endedMinAgo === null ? null : minutesAgo(endedMinAgo),
  });

  it("returns running plus the last 3 finished (ended or lost), with uncapped returnedCount", () => {
    const subs = [
      sub("r1", "running", null),
      sub("e1", "ended", 10),
      sub("e2", "ended", 2),
      sub("e3", "ended", 8),
      sub("e4", "ended", 5),
      sub("l1", "lost", 1),
      sub("r2", "running", null),
    ];
    const out = selectSubagents(subs);
    expect(out.subagents.map((s) => s.id)).toEqual(["r1", "r2", "e2", "e4", "l1"].sort((a, b) => order(a) - order(b)));
    expect(out.returnedCount).toBe(5);
  });

  function order(id: string): number {
    return ["r1", "e1", "e2", "e3", "e4", "l1", "r2"].indexOf(id);
  }

  it("handles no ended subagents", () => {
    const out = selectSubagents([sub("r1", "running", null)]);
    expect(out).toEqual({ subagents: [sub("r1", "running", null)], returnedCount: 0 });
  });

  it("does not depend on outcomes (AC-18)", () => {
    const plain = [sub("e1", "ended", 3), sub("e2", "ended", 2)];
    const decorated = plain.map((s) => ({ ...s, outcome: "failure", outcomeCode: "x" })) as WindowSubagent[];
    expect(selectSubagents(decorated).subagents.map((s) => s.id)).toEqual(
      selectSubagents(plain).subagents.map((s) => s.id),
    );
  });
});
