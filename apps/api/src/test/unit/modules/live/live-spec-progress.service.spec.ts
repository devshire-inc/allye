import { LoggerService } from "../../../../common/logging/logger.service.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LiveSpecProgressService,
  LIVE_SPEC_PROGRESS_DENY_TTL_MS,
  LIVE_SPEC_PROGRESS_MAX_QUEUE,
  LIVE_SPEC_PROGRESS_MAX_RECIPIENTS,
  LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT,
} from "../../../../modules/live/live-spec-progress.service.js";

const T = "11111111-1111-4111-8111-111111111111";
const SPEC = "44444444-4444-4444-8444-444444444444";
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rid = (n: number) => `99999999-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SPEC_ROW = { id: SPEC, key: "ALY-7", tenant_id: T };
const note = { tenantId: T, specId: SPEC, taskKey: "ALY-7.3", from: "todo", to: "in_progress" };

function build(opts: { runs?: Array<{ id: string; user_id: string }>; readable?: (userId: string) => boolean; hiddenRun?: boolean; events?: boolean } = {}) {
  const runs = opts.runs ?? [];
  const repository = {
    findSpecs: jest.fn(async () => [SPEC_ROW]),
    findOpenRunUserIds: jest.fn(async (_t: string, _s: string, take: number) => [...new Set(runs.map((r) => r.user_id))].sort().slice(0, take)),
    findOpenRunIdsOfUser: jest.fn(async (_t: string, _s: string, user: string, take: number) =>
      runs.filter((r) => r.user_id === user).map((r) => r.id).sort().slice(0, take)),
    insertTaskRows: jest.fn(async (..._args: unknown[]) => undefined),
    updateTaskRow: jest.fn(async (..._args: unknown[]) => 1),
  };
  const read = {
    canReadSpec: jest.fn(async (p: { userId: string }) => (opts.readable ? opts.readable(p.userId) : true)),
    // null by default: the task row is unreadable, so the legacy cases see no live.event (the ALY-257.6 block opts in)
    readEvent: jest.fn(async (_p: unknown, runId: string, eventId: string): Promise<any> =>
      opts.events ? { id: eventId, runId, kind: "task" } : null),
    readRun: jest.fn(async (_p: unknown, runId: string) => ({ id: runId, binding: opts.hiddenRun ? { hidden: true } : { spec: { key: "ALY-7" } } })),
  };
  const calls: Array<[string, string, string, any]> = [];
  const bus = { publish: jest.fn(async (t: string, u: string, e: string, d: any) => void calls.push([t, u, e, d])) };
  const svc = new LiveSpecProgressService(repository as any, read as any, bus as any);
  return { svc, repository, read, bus, calls };
}

describe("LiveSpecProgressService (ALY-202.7, BR-09, AC-11)", () => {
  beforeEach(() => {
    for (const level of ["logDebug", "logWarn", "logError"] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("returns at once, then sends spec.progress followed by run.updated for each bound run, in order", async () => {
    const { svc, calls, bus } = build({ runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(1) }] });
    expect(svc.onTaskStatusChanged(note)).toBeUndefined();
    expect(bus.publish).not.toHaveBeenCalled();
    await svc.idle();
    expect(calls.map((c) => [c[1], c[2]])).toEqual([[uid(1), "live.spec.progress"], [uid(1), "live.run.updated"], [uid(1), "live.run.updated"]]);
    expect(calls[0][3]).toEqual({ specKey: "ALY-7", taskKey: "ALY-7.3", from: "todo", to: "in_progress" });
    expect(calls[1][3].id).toBe(rid(1));
    expect(calls.every((c) => c[0] === T)).toBe(true);
  });

  it("sends only to users with an open run bound to the spec who may read it (another team included), nobody else", async () => {
    const { svc, calls, repository } = build({
      runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(2) }, { id: rid(3), user_id: uid(3) }],
      readable: (u) => u !== uid(2),
    });
    await Promise.resolve(svc.onTaskStatusChanged(note));
    await svc.idle();
    expect(repository.findOpenRunUserIds).toHaveBeenCalledWith(T, SPEC, expect.any(Number));
    expect([...new Set(calls.map((c) => c[1]))]).toEqual([uid(1), uid(3)]);
  });

  it("recipients come from the open-run lookup only: no runs, no sends", async () => {
    const { svc, bus } = build({ runs: [] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it("re-checks readability freshly at every emit: a user who lost access inside 30 s receives nothing (no positive cache)", async () => {
    let allowed = true;
    const { svc, calls, read } = build({ runs: [{ id: rid(1), user_id: uid(1) }], readable: () => allowed });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(calls.length).toBe(2);
    allowed = false; // access lost 1 s later, well inside the 30 s window
    svc.onTaskStatusChanged({ ...note, to: "done", from: "in_progress" });
    await svc.idle();
    expect(read.canReadSpec).toHaveBeenCalledTimes(2);
    expect(calls.length).toBe(2);
  });

  it("caches only the negative result, for at most 30 s, so a denied user costs no repeated authorization reads", async () => {
    let now = 1_000_000;
    const spy = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { svc, read } = build({ runs: [{ id: rid(1), user_id: uid(1) }], readable: () => false });
      svc.onTaskStatusChanged(note);
      await svc.idle();
      svc.onTaskStatusChanged(note);
      await svc.idle();
      expect(read.canReadSpec).toHaveBeenCalledTimes(1);
      now += LIVE_SPEC_PROGRESS_DENY_TTL_MS + 1;
      svc.onTaskStatusChanged(note);
      await svc.idle();
      expect(read.canReadSpec).toHaveBeenCalledTimes(2);
      expect(LIVE_SPEC_PROGRESS_DENY_TTL_MS).toBeLessThanOrEqual(30_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("skips run.updated of a run whose binding became hidden (re-checked through readRun) but keeps order for the rest", async () => {
    const { svc, calls } = build({ runs: [{ id: rid(1), user_id: uid(1) }], hiddenRun: true });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(calls.map((c) => c[2])).toEqual(["live.spec.progress"]);
  });

  it("caps recipients and runs per recipient", async () => {
    const runs = Array.from({ length: LIVE_SPEC_PROGRESS_MAX_RECIPIENTS + 5 }, (_, i) => ({ id: rid(i), user_id: uid(i) }));
    const many = build({ runs });
    many.svc.onTaskStatusChanged(note);
    await many.svc.idle();
    expect(new Set(many.calls.filter((c) => c[2] === "live.spec.progress").map((c) => c[1])).size).toBe(LIVE_SPEC_PROGRESS_MAX_RECIPIENTS);

    const perUser = Array.from({ length: LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT + 4 }, (_, i) => ({ id: rid(i), user_id: uid(1) }));
    const one = build({ runs: perUser });
    one.svc.onTaskStatusChanged(note);
    await one.svc.idle();
    expect(one.calls.filter((c) => c[2] === "live.run.updated").length).toBe(LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT);
  });

  it("one failing recipient does not stop the others and nothing throws or rejects", async () => {
    const { svc, calls, read } = build({ runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(2) }] });
    read.canReadSpec.mockImplementationOnce(async () => {
      throw new Error("db down");
    });
    expect(() => svc.onTaskStatusChanged(note)).not.toThrow();
    await svc.idle();
    expect(calls.map((c) => c[1])).toContain(uid(2));
    expect(calls.map((c) => c[1])).not.toContain(uid(1));
    expect(svc.stats().failed).toBe(1);
  });

  it("malformed notifications are dropped and a repository failure is swallowed", async () => {
    const { svc, repository, bus } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged({ ...note, specId: "" });
    svc.onTaskStatusChanged(null as any);
    repository.findSpecs.mockRejectedValueOnce(new Error("x"));
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(svc.stats().dropped).toBe(2);
    expect(svc.stats().failed).toBe(1);
  });

  it("delivers only through LiveBus: its three collaborators are the repository, the read service and the bus (no events service)", async () => {
    const { svc, bus, calls } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(bus.publish).toHaveBeenCalledTimes(2);
    expect(calls.every(([tenant, user]) => tenant === T && user === uid(1))).toBe(true);
    const src = readFileSync(join(__dirname, "../../../../modules/live/live-spec-progress.service.ts"), "utf8");
    expect(src).not.toMatch(/EventsService|emitEvent|broadcastEphemeral|sseEvent/);
  });

  it("each recipient gets exactly [spec.progress, run.updated...] once, in order, and cross-user order is stable", async () => {
    const runs = [
      { id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(1) },
      { id: rid(3), user_id: uid(2) },
      { id: rid(4), user_id: uid(3) }, { id: rid(5), user_id: uid(3) },
    ];
    const a = build({ runs });
    a.svc.onTaskStatusChanged(note);
    await a.svc.idle();
    const b = build({ runs: [...runs].reverse() });
    b.svc.onTaskStatusChanged(note);
    await b.svc.idle();
    const shape = (c: Array<[string, string, string, any]>) => c.map((x) => `${x[1]}:${x[2]}:${x[2] === "live.run.updated" ? x[3].id : ""}`);
    expect(shape(a.calls)).toEqual(shape(b.calls));
    for (const u of [uid(1), uid(2), uid(3)]) {
      const mine = a.calls.filter((c) => c[1] === u).map((c) => c[2]);
      expect(mine[0]).toBe("live.spec.progress");
      expect(mine.filter((e) => e === "live.spec.progress")).toHaveLength(1);
      expect(mine.slice(1).every((e) => e === "live.run.updated")).toBe(true);
    }
    expect(a.calls.filter((c) => c[1] === uid(1)).slice(1).map((c) => c[3].id)).toEqual([rid(1), rid(2)]);
  });

  it("logs counts only: no user id, run id, spec key or task key in any logger call", async () => {
    const warn = jest.spyOn(LoggerService, "logWarn");
    const debug = jest.spyOn(LoggerService, "logDebug");
    const error = jest.spyOn(LoggerService, "logError");
    const { svc, read } = build({ runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(2) }] });
    read.canReadSpec.mockImplementationOnce(async () => {
      throw new Error("x");
    });
    svc.onTaskStatusChanged(note);
    svc.onTaskStatusChanged(null as any);
    await svc.idle();
    const dump = JSON.stringify([warn.mock.calls, debug.mock.calls, error.mock.calls]);
    expect(warn.mock.calls.length + debug.mock.calls.length).toBeGreaterThan(0);
    for (const secret of [uid(1), uid(2), rid(1), rid(2), T, SPEC, "ALY-7", "ALY-7.3"]) expect(dump).not.toContain(secret);
  });

  it("checks open runs first and returns before reading the spec or authorizing when there are none", async () => {
    const { svc, repository, read } = build({ runs: [] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(repository.findOpenRunUserIds).toHaveBeenCalledTimes(1);
    expect(repository.findSpecs).not.toHaveBeenCalled();
    expect(read.canReadSpec).not.toHaveBeenCalled();
  });

  it("jobs of the same spec share one recipient and authorization pass; every from/to is delivered in order, unmerged", async () => {
    const { svc, repository, read, calls } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    svc.onTaskStatusChanged({ ...note, from: "in_progress", to: "in_review" });
    svc.onTaskStatusChanged({ ...note, from: "in_review", to: "done" });
    await svc.idle();
    expect(repository.findOpenRunUserIds).toHaveBeenCalledTimes(1);
    expect(read.canReadSpec).toHaveBeenCalledTimes(1);
    const progress = calls.filter((c) => c[2] === "live.spec.progress").map((c) => [c[3].from, c[3].to]);
    expect(progress).toEqual([["todo", "in_progress"], ["in_progress", "in_review"], ["in_review", "done"]]);
    expect(calls.map((c) => c[2]).slice(0, 3)).toEqual(Array(3).fill("live.spec.progress"));
  });

  it("jobs of different specs are not shared", async () => {
    const { svc, repository } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    svc.onTaskStatusChanged({ ...note, specId: "77777777-0000-4000-8000-000000000001" });
    await svc.idle();
    expect(repository.findOpenRunUserIds).toHaveBeenCalledTimes(2);
  });

  it("recipient truncation is chosen by distinct user (one heavy user cannot starve others), counted, and the extra users get a resync", async () => {
    const heavy = Array.from({ length: 500 }, (_, i) => ({ id: rid(1000 + i), user_id: uid(0) }));
    const users = Array.from({ length: LIVE_SPEC_PROGRESS_MAX_RECIPIENTS + 3 }, (_, i) => ({ id: rid(i), user_id: uid(i + 1) }));
    const { svc, calls } = build({ runs: [...heavy, ...users] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    const progressTo = new Set(calls.filter((c) => c[2] === "live.spec.progress").map((c) => c[1]));
    expect(progressTo.size).toBe(LIVE_SPEC_PROGRESS_MAX_RECIPIENTS);
    expect(progressTo.has(uid(0))).toBe(true);
    expect(progressTo.has(uid(1))).toBe(true);
    expect(svc.stats().recipientsTruncated).toBe(1);
    const resynced = calls.filter((c) => c[2] === "live.resync").map((c) => c[1]);
    // distinct users: uid(0) plus uid(1..103) = 104, cap 100, so uid(100..103) are the truncated ones
    // (the heavy user also exceeds the per-recipient run cap, so it is resynced last)
    expect(resynced).toEqual([100, 101, 102, 103, 0].map(uid));
    expect(calls.find((c) => c[2] === "live.resync")![3]).toEqual({});
  });

  it("run truncation per recipient is counted and that recipient gets a resync", async () => {
    const perUser = Array.from({ length: LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT + 4 }, (_, i) => ({ id: rid(i), user_id: uid(1) }));
    const { svc, calls } = build({ runs: perUser });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(svc.stats().runsTruncated).toBe(1);
    expect(calls.filter((c) => c[2] === "live.resync").map((c) => c[1])).toEqual([uid(1)]);
    expect(calls[calls.length - 1][2]).toBe("live.resync");
  });

  it("queue overflow is counted and the users with open runs on the dropped spec get a resync; the rest still runs", async () => {
    const OTHER = "77777777-0000-4000-8000-000000000001";
    const { svc, calls, repository } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    // first notification is for the spec that will be dropped; fill the queue past the limit synchronously
    svc.onTaskStatusChanged({ ...note, specId: OTHER });
    for (let i = 0; i < LIVE_SPEC_PROGRESS_MAX_QUEUE; i++) svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(svc.stats().queueDropped).toBe(1);
    expect(repository.findOpenRunUserIds).toHaveBeenCalledWith(T, OTHER, expect.any(Number));
    expect(calls.filter((c) => c[2] === "live.resync").map((c) => c[1])).toContain(uid(1));
    expect(calls.filter((c) => c[2] === "live.spec.progress").length).toBe(LIVE_SPEC_PROGRESS_MAX_QUEUE);
  });

  it("resync is deduplicated per user per second and never throws when the bus fails", async () => {
    const perUser = Array.from({ length: LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT + 4 }, (_, i) => ({ id: rid(i), user_id: uid(1) }));
    const { svc, bus } = build({ runs: perUser });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(bus.publish.mock.calls.filter((c) => c[2] === "live.resync")).toHaveLength(1);
    bus.publish.mockImplementation(async (_t: string, _u: string, e: string) => {
      if (e === "live.resync") throw new Error("down");
    });
    expect(() => svc.onTaskStatusChanged(note)).not.toThrow();
    await svc.idle();
  });

  it("onModuleDestroy stops the worker and drops what is queued", async () => {
    const { svc, bus } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    svc.onModuleDestroy();
    await svc.idle();
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(bus.publish).not.toHaveBeenCalled();
  });
});


describe("LiveSpecProgressService task rows (ALY-257.6, AC-09, AC-20, BR-05, D-07, D-31)", () => {
  beforeEach(() => {
    for (const level of ["logDebug", "logWarn", "logError"] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const rowsOf = (m: jest.Mock) => m.mock.calls.flatMap((c) => c[3] as Array<{ id: string; payload: Record<string, string> }>);

  it("writes one task row {task, from, to} per open run of the spec set, then pushes progress, one live.event per row, run.updated", async () => {
    const { svc, repository, calls } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(repository.insertTaskRows).toHaveBeenCalledTimes(2);
    expect(repository.insertTaskRows.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([[T, uid(1), rid(1)], [T, uid(1), rid(2)]]);
    expect(rowsOf(repository.insertTaskRows).map((r) => r.payload)).toEqual([
      { task: "ALY-7.3", from: "todo", to: "in_progress" },
      { task: "ALY-7.3", from: "todo", to: "in_progress" },
    ]);
    expect(calls.map((c) => c[2])).toEqual(["live.spec.progress", "live.event", "live.event", "live.run.updated", "live.run.updated"]);
    const ids = rowsOf(repository.insertTaskRows).map((r) => r.id);
    expect(calls.filter((c) => c[2] === "live.event").map((c) => c[3].event.id)).toEqual(ids);
  });

  it("re-checks readability per recipient at publish: an unreadable owner gets no push (the row is still recorded, BR-05)", async () => {
    const { svc, repository, calls } = build({ events: true, readable: (u) => u === uid(1), runs: [{ id: rid(1), user_id: uid(1) }, { id: rid(2), user_id: uid(2) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(repository.insertTaskRows).toHaveBeenCalledTimes(2);
    expect([...new Set(calls.map((c) => c[1]))]).toEqual([uid(1)]);
  });

  it("a failed row write is logged with counts only and the pushes still go out", async () => {
    const warn = jest.spyOn(LoggerService, "logWarn");
    const { svc, repository, calls } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    repository.insertTaskRows.mockRejectedValueOnce(new Error("secret text ALY-7.3"));
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(calls.map((c) => c[2])).toEqual(["live.spec.progress", "live.run.updated"]);
    expect(svc.stats().rowFailures).toBe(1);
    const dump = JSON.stringify(warn.mock.calls);
    expect(dump).toContain("rowFailures");
    for (const secret of ["secret text", "ALY-7", rid(1), uid(1), T]) expect(dump).not.toContain(secret);
  });

  it("repeated moves of one task in one pass collapse to a single row (first from, last to); progress stays unmerged", async () => {
    const { svc, repository, calls } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    svc.onTaskStatusChanged({ ...note, from: "in_progress", to: "in_review" });
    svc.onTaskStatusChanged({ ...note, from: "in_review", to: "done" });
    await svc.idle();
    expect(rowsOf(repository.insertTaskRows).map((r) => r.payload)).toEqual([{ task: "ALY-7.3", from: "todo", to: "done" }]);
    expect(calls.filter((c) => c[2] === "live.spec.progress")).toHaveLength(3);
    expect(calls.filter((c) => c[2] === "live.event")).toHaveLength(1);
  });

  it("repeated moves of one task inside the window update the same row; after the window a new row is written (fake clock)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    jest.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    const { svc, repository, calls } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    const firstId = rowsOf(repository.insertTaskRows)[0].id;
    jest.setSystemTime(new Date("2026-10-28T12:00:00.500Z"));
    svc.onTaskStatusChanged({ ...note, from: "in_progress", to: "done" });
    await svc.idle();
    expect(repository.insertTaskRows).toHaveBeenCalledTimes(1);
    expect(repository.updateTaskRow).toHaveBeenCalledWith(T, uid(1), rid(1), firstId, { task: "ALY-7.3", from: "todo", to: "done" }, new Date("2026-10-28T12:00:00.500Z"));
    expect(calls.filter((c) => c[2] === "live.event").map((c) => c[3].event.id)).toEqual([firstId, firstId]);
    jest.setSystemTime(new Date("2026-10-28T12:00:05Z"));
    svc.onTaskStatusChanged({ ...note, from: "done", to: "in_progress" });
    await svc.idle();
    expect(repository.insertTaskRows).toHaveBeenCalledTimes(2);
  });

  it("hands the repository the injected clock for every write (stamps never come from the future)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    jest.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    const { svc, repository } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(repository.insertTaskRows.mock.calls[0][4]).toEqual(new Date("2026-10-28T12:00:00Z"));
  });

  it("a coalesced row trimmed meanwhile (update touches 0 rows) is inserted again", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    jest.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    const { svc, repository } = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    repository.updateTaskRow.mockResolvedValueOnce(0);
    svc.onTaskStatusChanged({ ...note, from: "in_progress", to: "done" });
    await svc.idle();
    expect(repository.insertTaskRows).toHaveBeenCalledTimes(2);
    expect(rowsOf(repository.insertTaskRows).pop()?.payload).toEqual({ task: "ALY-7.3", from: "todo", to: "done" });
  });

  it("a bulk move of 50 tasks writes 50 rows in one call per run; beyond the per-pass cap rows stop and the user gets a resync", async () => {
    const bulk = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    for (let i = 0; i < 50; i++) bulk.svc.onTaskStatusChanged({ ...note, taskKey: `ALY-7.${i + 1}` });
    await bulk.svc.idle();
    expect(bulk.repository.insertTaskRows).toHaveBeenCalledTimes(1);
    expect(rowsOf(bulk.repository.insertTaskRows)).toHaveLength(50);
    expect(bulk.calls.filter((c) => c[2] === "live.event")).toHaveLength(50);
    expect(bulk.calls.some((c) => c[2] === "live.resync")).toBe(false);

    const flood = build({ events: true, runs: [{ id: rid(1), user_id: uid(1) }] });
    for (let i = 0; i < 80; i++) flood.svc.onTaskStatusChanged({ ...note, taskKey: `ALY-7.${i + 1}` });
    await flood.svc.idle();
    expect(rowsOf(flood.repository.insertTaskRows)).toHaveLength(50);
    expect(flood.calls.filter((c) => c[2] === "live.event")).toHaveLength(50);
    expect(flood.calls.some((c) => c[2] === "live.resync")).toBe(true);
  });

  it("an unreadable row (readEvent null) is not pushed", async () => {
    const { svc, calls } = build({ runs: [{ id: rid(1), user_id: uid(1) }] });
    svc.onTaskStatusChanged(note);
    await svc.idle();
    expect(calls.map((c) => c[2])).toEqual(["live.spec.progress", "live.run.updated"]);
  });
});
