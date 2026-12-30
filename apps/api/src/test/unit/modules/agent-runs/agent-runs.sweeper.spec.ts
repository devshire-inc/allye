import { LoggerService } from "../../../../common/logging/logger.service.js";
import {
  AGENT_HISTORY_KEEP_PER_RUN,
  AGENT_HISTORY_RETENTION_MS,
  AGENT_RUN_RETENTION_MS,
  AGENT_RUN_ACTIVE_SILENCE_MS,
  AGENT_RUN_IDLE_SILENCE_MS,
  AGENT_RUN_QUIET_SILENCE_MS,
  AGENT_RUNS_RETENTION_LOCK,
  AGENT_RUNS_SWEEPER_BATCH,
  AGENT_RUNS_SWEEPER_CRON,
  AGENT_RUNS_SWEEPER_LOCK,
  AGENT_RUNS_SWEEPER_MAX_ITERATIONS,
  AgentRunsSweeper,
} from "../../../../modules/agent-runs/agent-runs.sweeper.js";
import { AgentRunsSweeperRepository, EndedRunRef, RUNS_PER_CALL } from "../../../../modules/agent-runs/infrastructure/agent-runs-sweeper.repository.js";

const NOW = new Date("2026-10-23T12:00:00.000Z");
const minus = (ms: number): Date => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Argument `arg` of call `call` of a mock, as a plain record. */
function callArg(mock: jest.Mock, call = 0, arg = 1): Record<string, unknown> {
  return mock.mock.calls[call][arg] as Record<string, unknown>;
}

const ref = (id: string): EndedRunRef => ({ id, tenantId: `t-${id}`, userId: `u-${id}` });

interface Script {
  revoked?: EndedRunRef[][];
  silent?: EndedRunRef[][];
  lost?: number[];
  runs?: number[];
  oldHistory?: number[];
  surplus?: number[];
  lockHeld?: boolean;
  retentionLockHeld?: boolean;
  retentionThrows?: boolean;
  sinkThrows?: boolean;
}

function build(script: Script = {}) {
  const calls: Array<[string, unknown]> = [];
  const tx = { __tx: true };
  const next = <T>(list: T[] | undefined, fallback: T): T => (list && list.length > 0 ? (list.shift() as T) : fallback);
  const repo = {
    endRunsWithDeadCredential: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["revoked", a]), next(script.revoked, []))),
    endSilentRuns: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["silent", a]), next(script.silent, []))),
    markLostSubagents: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["lost", a]), next(script.lost, 0))),
    deleteExpiredRuns: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["runs", a]), next(script.runs, 0))),
    deleteOldHistory: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["oldHistory", a]), next(script.oldHistory, 0))),
    deleteHistoryBeyondPerRun: jest.fn(async (_tx: unknown, a: unknown) => (calls.push(["surplus", a]), next(script.surplus, 0))),
  };
  const lock = {
    runExclusive: jest.fn(async (name: string, fn: (t: unknown) => Promise<unknown>) => {
      calls.push(["lock", name]);
      if (name === "live:expiry" && script.lockHeld) return null;
      if (name === "live:retention" && script.retentionLockHeld) return null;
      if (name === "live:retention" && script.retentionThrows) throw new RangeError("statement timeout");
      const out = await fn(tx);
      calls.push(["commit", null]);
      return out;
    }),
  };
  const sink = {
    publish: jest.fn(async (c: unknown) => {
      calls.push(["publish", c]);
      if (script.sinkThrows) throw new TypeError("sink down token=secret");
    }),
  };
  const clock = { now: jest.fn(() => NOW) };
  const sweeper = new AgentRunsSweeper(lock as never, repo as never, clock as never, sink as never);
  return { sweeper, repo, lock, sink, clock, calls, tx };
}

describe("AgentRunsSweeper (ALY-201.7)", () => {
  let info: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("runs under the live:expiry lock (D-13) and cron every minute", async () => {
    const w = build();
    await w.sweeper.runOnce();
    expect(w.lock.runExclusive.mock.calls[0]?.[0]).toBe("live:expiry");
    expect(AGENT_RUNS_SWEEPER_LOCK).toBe("live:expiry");
    expect(AGENT_RUNS_SWEEPER_CRON).toBe("* * * * *");
  });

  it("AC-11: passes only server-time cutoffs from the injected clock (30 min working, 2 h idle, 12 h quiet; a client `at` never enters)", async () => {
    const w = build();
    await w.sweeper.runOnce();
    expect(w.repo.endSilentRuns).toHaveBeenCalledTimes(1);
    expect(callArg(w.repo.endSilentRuns as unknown as jest.Mock, 0, 0)).toBe(w.tx);
    expect(callArg(w.repo.endSilentRuns as unknown as jest.Mock, 0, 1)).toEqual({
      now: NOW,
      workingCutoff: new Date("2026-10-23T11:30:00.000Z"),
      quietCutoff: new Date("2026-10-23T00:00:00.000Z"),
      idleCutoff: new Date("2026-10-23T10:00:00.000Z"),
      limit: AGENT_RUNS_SWEEPER_BATCH,
    });
    expect(w.clock.now).toHaveBeenCalledTimes(1);
  });

  it("ALY-216 AC-11/D-10: silence constants are 30 min (working/started), 2 h (idle) and 12 h (waiting_input/error), hard-coded", () => {
    expect(AGENT_RUN_ACTIVE_SILENCE_MS).toBe(30 * MIN);
    expect(AGENT_RUN_IDLE_SILENCE_MS).toBe(2 * HOUR);
    expect(AGENT_RUN_QUIET_SILENCE_MS).toBe(12 * HOUR);
  });

  it("ALY-216 AC-11: idle runs the silence step ends are pushed as live.run.ended (kind ended) after the commit", async () => {
    const w = build({ silent: [[ref("idle1")]] });
    const summary = await w.sweeper.runOnce();
    expect(summary.endedExpired).toBe(1);
    const names = w.calls.map((c) => c[0]);
    expect(names.indexOf("commit")).toBeLessThan(names.indexOf("publish"));
    expect(w.sink.publish.mock.calls.map((c) => c[0])).toEqual([{ kind: "ended", tenantId: "t-idle1", userId: "u-idle1", runId: "idle1" }]);
  });

  it("AC-11: revoked or expired credentials are ended in the same tick, before the silence step", async () => {
    const w = build({ revoked: [[ref("a")]], silent: [[ref("b")]] });
    const summary = await w.sweeper.runOnce();
    expect(callArg(w.repo.endRunsWithDeadCredential as unknown as jest.Mock, 0, 1)).toEqual({ now: NOW, limit: AGENT_RUNS_SWEEPER_BATCH });
    expect(w.calls.map((c) => c[0]).slice(0, 4)).toEqual(["lock", "revoked", "silent", "lost"]);
    expect(summary).toEqual({ lockHeld: false, endedExpired: 1, endedRevoked: 1, lostSubagents: 0, deletedRuns: 0, deletedHistory: 0 });
  });

  it("AC-11: subagents lost use a 30 minute cutoff and run after runs ended", async () => {
    const w = build({ lost: [3] });
    const summary = await w.sweeper.runOnce();
    expect(callArg(w.repo.markLostSubagents as unknown as jest.Mock, 0, 1)).toEqual({
      now: NOW,
      silenceCutoff: new Date("2026-10-23T11:30:00.000Z"),
      limit: AGENT_RUNS_SWEEPER_BATCH,
    });
    expect(summary.lostSubagents).toBe(3);
  });

  it("AC-11: the instance that does not get the lock does nothing and publishes nothing", async () => {
    const w = build({ lockHeld: true });
    const summary = await w.sweeper.runOnce();
    expect(summary).toEqual({ lockHeld: true, endedExpired: 0, endedRevoked: 0, lostSubagents: 0, deletedRuns: 0, deletedHistory: 0 });
    for (const m of Object.values(w.repo)) expect(m).not.toHaveBeenCalled();
    expect(w.sink.publish).not.toHaveBeenCalled();
  });

  it("AC-12/D-09: retention cutoffs are exact: runs and history 30 days, 1000 per run, no per-user cap, and nothing else", async () => {
    const w = build({ runs: [2], oldHistory: [5], surplus: [4] });
    const summary = await w.sweeper.runOnce();
    expect(callArg(w.repo.deleteExpiredRuns as unknown as jest.Mock, 0, 1)).toEqual({ endedCutoff: minus(30 * DAY), limit: AGENT_RUNS_SWEEPER_BATCH });
    expect((callArg(w.repo.deleteExpiredRuns as unknown as jest.Mock, 0, 1).endedCutoff as Date).toISOString()).toBe("2026-09-23T12:00:00.000Z");
    expect(callArg(w.repo.deleteOldHistory as unknown as jest.Mock, 0, 1)).toEqual({ cutoff: new Date("2026-09-23T12:00:00.000Z"), limit: AGENT_RUNS_SWEEPER_BATCH });
    expect(callArg(w.repo.deleteHistoryBeyondPerRun as unknown as jest.Mock, 0, 1)).toEqual({ keep: 1000, limit: AGENT_RUNS_SWEEPER_BATCH });
    expect(AGENT_HISTORY_KEEP_PER_RUN).toBe(1000);
    expect(AGENT_RUN_RETENTION_MS).toBe(30 * DAY);
    expect(AGENT_HISTORY_RETENTION_MS).toBe(30 * DAY);
    expect(summary.deletedRuns).toBe(2);
    expect(summary.deletedHistory).toBe(9);
    // the only operations of a tick are the six declared ones
    expect(Object.keys(w.repo).sort()).toEqual(
      ["deleteExpiredRuns", "deleteHistoryBeyondPerRun", "deleteOldHistory", "endRunsWithDeadCredential", "endSilentRuns", "markLostSubagents"],
    );
  });

  it("AC-12: with the injected clock, 29 days is inside the cutoffs and 31 days is outside", async () => {
    const w = build();
    await w.sweeper.runOnce();
    const runCutoff = callArg(w.repo.deleteExpiredRuns as unknown as jest.Mock, 0, 1).endedCutoff as Date;
    const histCutoff = callArg(w.repo.deleteOldHistory as unknown as jest.Mock, 0, 1).cutoff as Date;
    for (const cutoff of [runCutoff, histCutoff]) {
      expect(minus(29 * DAY).getTime() <= cutoff.getTime()).toBe(false); // kept
      expect(minus(31 * DAY).getTime() <= cutoff.getTime()).toBe(true); // swept
    }
  });

  it("retention is a SEPARATE exclusive transaction (live:retention) after expiry is committed and published", async () => {
    const w = build({ silent: [[ref("a")]], runs: [1] });
    await w.sweeper.runOnce();
    expect(w.calls.map((c) => c[0])).toEqual([
      "lock", "revoked", "silent", "lost", "commit", "publish", "lock", "runs", "oldHistory", "surplus", "commit",
    ]);
    expect(w.lock.runExclusive.mock.calls.map((c) => c[0])).toEqual(["live:expiry", "live:retention"]);
    expect(AGENT_RUNS_RETENTION_LOCK).toBe("live:retention");
  });

  it("a retention failure keeps the expiry result and its publishes, and logs the error type only", async () => {
    const w = build({ silent: [[ref("a")]], lost: [2], retentionThrows: true });
    const summary = await w.sweeper.runOnce();
    expect(summary).toEqual({ lockHeld: false, endedExpired: 1, endedRevoked: 0, lostSubagents: 2, deletedRuns: 0, deletedHistory: 0 });
    expect(w.sink.publish).toHaveBeenCalledTimes(1);
    expect((error.mock.calls[0][1] as { data: unknown }).data).toEqual({ errorType: "RangeError" });
  });

  it("when only the retention lock is held, expiry still ran and retention does nothing", async () => {
    const w = build({ silent: [[ref("a")]], retentionLockHeld: true });
    const summary = await w.sweeper.runOnce();
    expect(summary.endedExpired).toBe(1);
    expect(w.repo.deleteExpiredRuns).not.toHaveBeenCalled();
    expect(w.repo.deleteOldHistory).not.toHaveBeenCalled();
    expect(w.repo.deleteHistoryBeyondPerRun).not.toHaveBeenCalled();
  });

  it("when the expiry lock is held the whole tick is skipped, retention included", async () => {
    const w = build({ lockHeld: true });
    await w.sweeper.runOnce();
    expect(w.lock.runExclusive).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: a second tick over a drained store changes nothing and publishes nothing more", async () => {
    const w = build({ silent: [[ref("a")]] });
    const first = await w.sweeper.runOnce();
    const second = await w.sweeper.runOnce();
    expect(first.endedExpired).toBe(1);
    expect(second).toEqual({ lockHeld: false, endedExpired: 0, endedRevoked: 0, lostSubagents: 0, deletedRuns: 0, deletedHistory: 0 });
    expect(w.sink.publish).toHaveBeenCalledTimes(1);
  });

  it("batching is bounded: full batches repeat up to the iteration cap, a short batch stops the loop", async () => {
    const full = Array.from({ length: AGENT_RUNS_SWEEPER_BATCH }, (_, i) => ref(`r${i}`));
    const endless = build({ silent: Array.from({ length: 50 }, () => full), runs: Array(50).fill(AGENT_RUNS_SWEEPER_BATCH) });
    const summary = await endless.sweeper.runOnce();
    expect(endless.repo.endSilentRuns).toHaveBeenCalledTimes(AGENT_RUNS_SWEEPER_MAX_ITERATIONS);
    expect(endless.repo.deleteExpiredRuns).toHaveBeenCalledTimes(AGENT_RUNS_SWEEPER_MAX_ITERATIONS);
    expect(summary.endedExpired).toBe(AGENT_RUNS_SWEEPER_BATCH * AGENT_RUNS_SWEEPER_MAX_ITERATIONS);
    const short = build({ silent: [full, [ref("x")]] });
    await short.sweeper.runOnce();
    expect(short.repo.endSilentRuns).toHaveBeenCalledTimes(2);
    expect(AGENT_RUNS_SWEEPER_BATCH).toBe(200);
    expect(AGENT_RUNS_SWEEPER_MAX_ITERATIONS).toBe(10);
  });

  it("publishes ended changes (ids only) after the commit; a throwing sink does not fail the tick and logs the error type only", async () => {
    const w = build({ revoked: [[ref("a")]], silent: [[ref("b"), ref("c")]], sinkThrows: true });
    const summary = await w.sweeper.runOnce();
    const names = w.calls.map((c) => c[0]);
    expect(names.indexOf("commit")).toBeLessThan(names.indexOf("publish"));
    expect(w.sink.publish.mock.calls.map((c) => c[0])).toEqual([
      { kind: "ended", tenantId: "t-a", userId: "u-a", runId: "a" },
      { kind: "ended", tenantId: "t-b", userId: "u-b", runId: "b" },
      { kind: "ended", tenantId: "t-c", userId: "u-c", runId: "c" },
    ]);
    expect(summary.endedRevoked + summary.endedExpired).toBe(3);
    expect(error).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret");
    expect((error.mock.calls[0][1] as { data: unknown }).data).toEqual({ errorType: "TypeError" });
  });

  it("tick logs counts only and never throws out of the timer", async () => {
    const w = build({ silent: [[ref("zzz")]], lost: [2] });
    await w.sweeper.tick();
    expect(info).toHaveBeenCalledTimes(1);
    expect((info.mock.calls[0][1] as { data: unknown }).data).toEqual({ lockHeld: false, endedExpired: 1, endedRevoked: 0, lostSubagents: 2, deletedRuns: 0, deletedHistory: 0 });
    expect(JSON.stringify(info.mock.calls)).not.toContain("zzz");

    const broken = build();
    broken.lock.runExclusive.mockRejectedValueOnce(new RangeError("db down"));
    await expect(broken.sweeper.tick()).resolves.toBeUndefined();
    expect((error.mock.calls[error.mock.calls.length - 1][1] as { data: unknown }).data).toEqual({ errorType: "RangeError" });

    const quiet = build();
    info.mockClear();
    await quiet.sweeper.tick();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("AgentRunsSweeperRepository (query shape, fake transaction)", () => {
  function fakeTx(rows: Record<string, unknown[]> = {}) {
    const mk = (key: string) => ({
      findMany: jest.fn(async () => rows[key] ?? []),
      groupBy: jest.fn(async () => rows.groups ?? []),
      updateMany: jest.fn(async () => ({ count: (rows[key] ?? []).length })),
      deleteMany: jest.fn(async () => ({ count: (rows[key] ?? []).length })),
    });
    return { agentRun: mk("run"), agentSubagent: mk("sub"), agentRunEvent: mk("event"), $executeRaw: jest.fn(async () => 3), $queryRaw: jest.fn(async (..._args: unknown[]) => [{ deleted: 0 }]) };
  }
  const repo = new AgentRunsSweeperRepository();

  it("BR-06/D-07, ALY-216 D-10: silent runs match state-dependent received_at cutoffs (inclusive) on open runs only", async () => {
    const tx = fakeTx({ run: [{ id: "r1", tenant_id: "t1", user_id: "u1" }] });
    const working = minus(30 * MIN);
    const quiet = minus(12 * HOUR);
    const idle = minus(2 * HOUR);
    const out = await repo.endSilentRuns(tx as never, { now: NOW, workingCutoff: working, quietCutoff: quiet, idleCutoff: idle, limit: 200 });
    expect(out).toEqual([{ id: "r1", tenantId: "t1", userId: "u1" }]);
    const where = {
      ended_at: null,
      OR: [
        { state: { in: ["working", "started"] }, received_at: { lte: working } },
        { state: "idle", received_at: { lte: idle } },
        { state: { in: ["waiting_input", "error"] }, received_at: { lte: quiet } },
      ],
    };
    expect(tx.agentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, take: 200 }));
    expect(tx.agentRun.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["r1"] }, ...where },
      data: { state: "ended", state_since: NOW, ended_at: NOW, end_reason: "expired" },
    });
  });

  describe("ALY-216 AC-13: a run the client ended with end_process_gone is not counted in endedExpired", () => {
    type Row = { id: string; tenant_id: string; user_id: string; state: string; ended_at: Date | null; end_reason: string | null; received_at: Date };
    /** In-memory agentRun honouring the filters the silence step uses (ended_at, id.in, state, end_reason). */
    function memoryTx(rows: Row[], beforeUpdate: () => void = () => undefined) {
      const matches = (row: Row, where: Record<string, unknown>): boolean =>
        Object.entries(where).every(([key, cond]) => {
          if (key === "OR") return true; // the cutoffs are pinned by the query-shape test above
          if (key === "id") return (cond as { in: string[] }).in.includes(row.id);
          const value = row[key as keyof Row];
          if (cond === null) return value === null;
          if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
          return value === cond;
        });
      return {
        agentRun: {
          findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => matches(r, where))),
          updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
            beforeUpdate();
            const hit = rows.filter((r) => matches(r, where));
            for (const r of hit) Object.assign(r, data);
            return { count: hit.length };
          }),
        },
      };
    }
    const row = (id: string, over: Partial<Row> = {}): Row => ({
      id,
      tenant_id: `t-${id}`,
      user_id: `u-${id}`,
      state: "idle",
      ended_at: null,
      end_reason: null,
      received_at: minus(3 * HOUR),
      ...over,
    });
    const args = { now: NOW, workingCutoff: minus(30 * MIN), quietCutoff: minus(12 * HOUR), idleCutoff: minus(2 * HOUR), limit: 200 };

    it("an already client-ended run (end_reason expired) is never selected nor returned", async () => {
      const gone = row("gone", { state: "ended", ended_at: minus(5 * MIN), end_reason: "expired" });
      const tx = memoryTx([row("open"), gone]);
      expect(await repo.endSilentRuns(tx as never, args)).toEqual([{ id: "open", tenantId: "t-open", userId: "u-open" }]);
      expect(gone.ended_at).toEqual(minus(5 * MIN));
    });

    it("a run the client ends with end_process_gone between the read and the update is skipped and not counted", async () => {
      const racing = row("racing");
      const tx = memoryTx([racing], () => Object.assign(racing, { state: "ended", ended_at: minus(1), end_reason: "expired" }));
      expect(await repo.endSilentRuns(tx as never, args)).toEqual([]);
    });
  });

  it("BR-09/D-09: dead credential ends open runs as revoked", async () => {
    const tx = fakeTx({ run: [{ id: "r1", tenant_id: "t1", user_id: "u1" }] });
    await repo.endRunsWithDeadCredential(tx as never, { now: NOW, limit: 200 });
    expect(tx.agentRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ended_at: null,
          hook_credential: {
            is: { OR: [{ revoked_at: { not: null } }, { expires_at: { lte: NOW } }, { absolute_expires_at: { lte: NOW } }] },
          },
        },
      }),
    );
    expect(callArg(tx.agentRun.updateMany as unknown as jest.Mock, 0, 0).data).toEqual({ state: "ended", state_since: NOW, ended_at: NOW, end_reason: "revoked" });
  });

  it("BR-11: lost subagents keep their outcome and get ended_at", async () => {
    const tx = fakeTx({ sub: [{ id: "s1" }] });
    const cutoff = minus(30 * MIN);
    await expect(repo.markLostSubagents(tx as never, { now: NOW, silenceCutoff: cutoff, limit: 200 })).resolves.toBe(1);
    expect(callArg(tx.agentSubagent.updateMany as unknown as jest.Mock, 0, 0).data).toEqual({ state: "lost", ended_at: NOW });
    expect(callArg(tx.agentSubagent.updateMany as unknown as jest.Mock, 0, 0).where).toEqual({
      id: { in: ["s1"] },
      state: "running",
      OR: [{ last_event_at: { lte: cutoff } }, { run: { is: { state: "ended" } } }],
    });
  });

  it("BR-08: retention deletes only ended runs past the cutoff and history past the cutoff; nothing when no rows", async () => {
    const tx = fakeTx({ run: [{ id: "r1" }], event: [{ id: "e1" }] });
    const cutoff = minus(30 * DAY);
    await repo.deleteExpiredRuns(tx as never, { endedCutoff: cutoff, limit: 200 });
    // ALY-268 AC-16: the runs' Live requests and audit rows go first, through the retention function, before the runs
    const retention = tx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(retention.strings.join("?")).toMatch(/live_requests_retention_delete_run/);
    expect(retention.values).toEqual([["r1"]]);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan((tx.agentRun.deleteMany as unknown as jest.Mock).mock.invocationCallOrder[0]);
    expect(callArg(tx.agentRun.deleteMany as unknown as jest.Mock, 0, 0).where).toEqual({ id: { in: ["r1"] }, state: "ended", ended_at: { not: null, lte: cutoff } });
    await repo.deleteOldHistory(tx as never, { cutoff: minus(30 * DAY), limit: 200 });
    // D-09: an open run is never swept, so only rows of ended runs match (in the read and in the repeated delete filter)
    const ended = { run: { is: { ended_at: { not: null } } } };
    expect(callArg(tx.agentRunEvent.findMany as unknown as jest.Mock, 0, 0).where).toEqual({ received_at: { lte: minus(30 * DAY) }, ...ended });
    expect(callArg(tx.agentRunEvent.deleteMany as unknown as jest.Mock, 0, 0).where).toEqual({ id: { in: ["e1"] }, received_at: { lte: minus(30 * DAY) }, ...ended });
    const empty = fakeTx();
    await expect(repo.deleteExpiredRuns(empty as never, { endedCutoff: cutoff, limit: 200 })).resolves.toBe(0);
    expect(empty.agentRun.deleteMany).not.toHaveBeenCalled();
    expect(empty.$queryRaw).not.toHaveBeenCalled();
  });

  it("only rows the update really ended are returned (skipped rows are neither counted nor published)", async () => {
    const tx = fakeTx({ run: [{ id: "r1", tenant_id: "t1", user_id: "u1" }, { id: "r2", tenant_id: "t2", user_id: "u2" }] });
    // the re-read after the update finds only r1 ended
    tx.agentRun.findMany.mockResolvedValueOnce([{ id: "r1", tenant_id: "t1", user_id: "u1" }, { id: "r2", tenant_id: "t2", user_id: "u2" }]);
    tx.agentRun.findMany.mockResolvedValueOnce([{ id: "r1", tenant_id: "t1", user_id: "u1" }]);
    const out = await repo.endSilentRuns(tx as never, { now: NOW, workingCutoff: minus(30 * MIN), quietCutoff: minus(12 * HOUR), idleCutoff: minus(2 * HOUR), limit: 200 });
    expect(out).toEqual([{ id: "r1", tenantId: "t1", userId: "u1" }]);
    expect(callArg(tx.agentRun.findMany as unknown as jest.Mock, 1, 0)).toEqual({
      where: { id: { in: ["r1", "r2"] }, state: "ended", ended_at: NOW, end_reason: "expired" },
      select: { id: true, tenant_id: true, user_id: true },
    });
  });

  it("BR-09: the dead-credential selection reads the run's CURRENT credential through the relation (a reopened run is not re-ended)", async () => {
    const tx = fakeTx();
    await repo.endRunsWithDeadCredential(tx as never, { now: NOW, limit: 200 });
    const where = callArg(tx.agentRun.findMany as unknown as jest.Mock, 0, 0).where as Record<string, unknown>;
    expect(Object.keys(where.hook_credential as object)).toEqual(["is"]);
    expect(where.ended_at).toBeNull();
  });

  it("D-09: history beyond 1000 looks only at ENDED runs over the limit counting non-task rows, one ranked DELETE each, bounded by the limit", async () => {
    const tx = fakeTx({ groups: [{ run_id: "r1" }, { run_id: "r2" }] });
    // the database honors LIMIT: run 1 has 150 surplus rows, run 2 has plenty
    tx.$executeRaw.mockImplementation((async (q: { values: unknown[] }) => Math.min(q.values[2] as number, q.values[0] === "r1" ? 150 : 999)) as never);
    await expect(repo.deleteHistoryBeyondPerRun(tx as never, { keep: 1000, limit: 200 })).resolves.toBe(200);
    expect(tx.agentRunEvent.groupBy).toHaveBeenCalledWith({
      by: ["run_id"],
      where: { kind: { not: "task" }, run: { is: { ended_at: { not: null } } } },
      having: { id: { _count: { gt: 1000 } } },
      orderBy: { run_id: "asc" },
      take: RUNS_PER_CALL,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const first = callArg(tx.$executeRaw as unknown as jest.Mock, 0, 0) as { values: unknown[]; strings: string[] };
    expect(first.values).toEqual(["r1", 1000, 200]);
    const second = callArg(tx.$executeRaw as unknown as jest.Mock, 1, 0) as { values: unknown[]; strings: string[] };
    expect(second.values).toEqual(["r2", 1000, 50]);
    const sql = first.strings.join("?");
    expect(sql).toMatch(/DELETE FROM "agent_run_events" WHERE "id" IN \([\s\S]*row_number\(\)[\s\S]*ORDER BY ranked."received_at" ASC[\s\S]*LIMIT/);
    // task rows are neither ranked nor deleted (they have their own sub-cap), and an open run is never touched
    expect(sql).toContain(`"kind" <> 'task'`);
    expect(sql).toMatch(/"ended_at" IS NOT NULL/);
    const none = fakeTx();
    await expect(repo.deleteHistoryBeyondPerRun(none as never, { keep: 1000, limit: 200 })).resolves.toBe(0);
    expect(none.$executeRaw).not.toHaveBeenCalled();
  });

});
