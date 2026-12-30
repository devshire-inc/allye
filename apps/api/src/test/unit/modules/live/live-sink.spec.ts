import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LiveSink, LIVE_SINK_MAX_QUEUE, LIVE_SINK_JOB_TIMEOUT_MS } from "../../../../modules/live/live-sink.js";
import type { LiveChange } from "../../../../modules/agent-runs/live-change-sink.js";
import { LiveSpecProgressService } from "../../../../modules/live/live-spec-progress.service.js";
import { getRequestNumbers, runWithRequestNumbers } from "../../../../common/logging/request-context.js";
import { LiveReadService } from "../../../../modules/live/live-read.service.js";
import { LiveBus } from "../../../../modules/live/live-bus.js";
import { serializeEnvelope } from "../../../../modules/live/live-envelope.js";

const T = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const R = "33333333-3333-4333-8333-333333333333";
const S = "44444444-4444-4444-8444-444444444444";
const E = "55555555-5555-4555-8555-555555555555";

const RUN = { id: R, endedAt: null, endReason: null, state: "working", binding: null };

function build(over: Record<string, jest.Mock> = {}) {
  const read = {
    readRun: jest.fn(async () => ({ ...RUN })),
    readSubagent: jest.fn(async () => ({ id: S, taskKey: null })),
    readEvent: jest.fn(async () => ({ id: E, runId: R, kind: "bind", taskKey: null })),
    readToolTarget: jest.fn(async () => true),
    ...over,
  };
  const bus = { publish: jest.fn(async (..._args: any[]) => undefined) };
  const sink = new LiveSink(read as any, bus as any);
  return { sink, read, bus };
}
const change = (over: Partial<LiveChange> = {}): LiveChange => ({ kind: "run", tenantId: T, userId: U, runId: R, ...over });

describe("LiveSink (ALY-202.6, D-11)", () => {
  it("publish returns at once without reading or publishing, then the worker publishes live.run.updated to the owner", async () => {
    const { sink, read, bus } = build();
    const out = sink.publish(change());
    expect(out).toBeUndefined();
    expect(read.readRun).not.toHaveBeenCalled();
    await sink.idle();
    expect(read.readRun).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R);
    expect(bus.publish).toHaveBeenCalledWith(T, U, "live.run.updated", expect.objectContaining({ id: R }));
    expect(Object.keys(bus.publish.mock.calls[0][3])).not.toContain("subagents");
  });

  it("kind ended publishes live.run.ended {id, endReason, endedAt} only", async () => {
    const { sink, bus } = build({ readRun: jest.fn(async () => ({ ...RUN, state: "ended", endedAt: "2026-10-23T12:00:00.000Z", endReason: "clear" })) });
    sink.publish(change({ kind: "ended" }));
    await sink.idle();
    expect(bus.publish).toHaveBeenCalledWith(T, U, "live.run.ended", { id: R, endReason: "clear", endedAt: "2026-10-23T12:00:00.000Z" });
  });

  it("kind ended for a run that is not ended is dropped", async () => {
    const { sink, bus } = build();
    sink.publish(change({ kind: "ended" }));
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(1);
  });

  it("kind subagent publishes live.subagent.updated {runId, subagent}", async () => {
    const { sink, read, bus } = build();
    sink.publish(change({ kind: "subagent", subagentId: S }));
    await sink.idle();
    expect(read.readSubagent).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R, S);
    expect(bus.publish).toHaveBeenCalledWith(T, U, "live.subagent.updated", { runId: R, subagent: { id: S, taskKey: null } });
  });

  it("kind event publishes live.event {event}", async () => {
    const { sink, read, bus } = build();
    sink.publish(change({ kind: "event", eventId: E }));
    await sink.idle();
    expect(read.readEvent).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R, E);
    expect(bus.publish).toHaveBeenCalledWith(T, U, "live.event", { event: expect.objectContaining({ id: E }) });
  });

  it("drops and counts a run that is not owned by the user (reads null), publishing nothing", async () => {
    const { sink, bus } = build({ readRun: jest.fn(async () => null) });
    sink.publish(change());
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(1);
  });

  it("ALY-212 AC-04: drops a subagent or event change whose row is missing or not owned (reads null)", async () => {
    const { sink, bus } = build({ readSubagent: jest.fn(async () => null), readEvent: jest.fn(async () => null) });
    sink.publish(change({ kind: "subagent", subagentId: S }));
    sink.publish(change({ kind: "event", eventId: E }));
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(2);
  });

  it("ALY-212 AC-04: the changes of one batch reach the owner's channel in order, one message per change", async () => {
    const subagents = ["s-1", "s-2", "s-3"];
    const events = ["e-1", "e-2"];
    const { sink, bus } = build({
      readSubagent: jest.fn(async (_p: unknown, _r: string, id: string) => ({ id, taskKey: null })),
      readEvent: jest.fn(async (_p: unknown, runId: string, id: string) => ({ id, runId, kind: "state", taskKey: null })),
    });
    sink.publish(change());
    for (const subagentId of subagents) sink.publish(change({ kind: "subagent", subagentId }));
    for (const eventId of events) sink.publish(change({ kind: "event", eventId }));
    await sink.idle();
    expect(bus.publish.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual(
      Array.from({ length: 6 }, (_, i) => [T, U, ["live.run.updated", "live.subagent.updated", "live.subagent.updated", "live.subagent.updated", "live.event", "live.event"][i]]),
    );
    expect(bus.publish.mock.calls.slice(1, 4).map((c) => c[3])).toEqual(subagents.map((id) => ({ runId: R, subagent: { id, taskKey: null } })));
    expect(bus.publish.mock.calls.slice(4).map((c) => c[3])).toEqual(events.map((id) => ({ event: { id, runId: R, kind: "state", taskKey: null } })));
  });

  it("drops a subagent or event change without its id, and an unknown kind", async () => {
    const { sink, bus, read } = build();
    sink.publish(change({ kind: "subagent" }));
    sink.publish(change({ kind: "event" }));
    sink.publish(change({ kind: "weird" as any }));
    sink.publish({ kind: "run", tenantId: T, userId: U } as any);
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(read.readSubagent).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(4);
  });

  it("never throws or rejects when the read fails; later jobs still run", async () => {
    const readRun = jest.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue({ ...RUN });
    const { sink, bus } = build({ readRun });
    expect(() => sink.publish(change())).not.toThrow();
    sink.publish(change());
    await expect(sink.idle()).resolves.toBeUndefined();
    expect(sink.stats().failed).toBe(1);
    expect(bus.publish).toHaveBeenCalledTimes(1);
  });

  it("times a stuck job out and goes on with the next one", async () => {
    jest.useFakeTimers();
    try {
      const readRun = jest.fn().mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValue({ ...RUN });
      const { sink, bus } = build({ readRun });
      sink.publish(change());
      sink.publish(change());
      const done = sink.idle();
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(LIVE_SINK_JOB_TIMEOUT_MS + 10);
      await done;
      expect(sink.stats().timedOut).toBe(1);
      expect(bus.publish).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps a bounded queue: drops the oldest and counts when full", async () => {
    const { sink, read } = build();
    for (let i = 0; i < LIVE_SINK_MAX_QUEUE + 5; i++) sink.publish(change({ runId: `${R.slice(0, -4)}${String(i).padStart(4, "0")}` }));
    expect(sink.stats().queueDropped).toBe(5);
    await sink.idle();
    expect(read.readRun).toHaveBeenCalledTimes(LIVE_SINK_MAX_QUEUE);
    expect((read.readRun.mock.calls[0] as any[])[1]).toMatch(/0005$/);
  });

  it("processes jobs in order", async () => {
    const { sink, bus } = build({ readRun: jest.fn(async (_p: unknown, id: string) => ({ ...RUN, id })) });
    const ids = ["a", "b", "c"].map((x) => x.repeat(8) + R.slice(8));
    ids.forEach((runId) => sink.publish(change({ runId })));
    await sink.idle();
    expect(bus.publish.mock.calls.map((c: any[]) => c[3].id)).toEqual(ids);
  });

  it("does nothing after destroy", async () => {
    const { sink, read } = build();
    sink.onModuleDestroy();
    sink.publish(change());
    await sink.idle();
    expect(read.readRun).not.toHaveBeenCalled();
  });

  it("logs counts only, never ids or payloads", async () => {
    const spy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const { sink } = build({ readRun: jest.fn(async () => null) });
    sink.publish(change());
    await sink.idle();
    const text = spy.mock.calls.map((c) => JSON.stringify(c)).join("");
    spy.mockRestore();
    expect(text).not.toContain(R);
    expect(text).not.toContain(U);
  });
});

describe("ALY-337 BR-06: a worker shared by many requests belongs to none of them", () => {
  const numbers: unknown[] = [];
  const note = async () => void numbers.push(getRequestNumbers());
  beforeEach(() => void (numbers.length = 0));

  it("LiveSink", async () => {
    const { sink } = build({ readRun: jest.fn(note) });
    runWithRequestNumbers({ correlationId: "corr-1", requestId: "req-1" }, () => sink.publish(change()));
    await sink.idle();
    expect(numbers).toEqual([undefined]);
  });

  it("LiveSpecProgressService", async () => {
    const repository = { findOpenRunUserIds: async () => (await note(), []) };
    const service = new LiveSpecProgressService(repository as any, {} as any, {} as any);
    runWithRequestNumbers({ correlationId: "corr-1", requestId: "req-1" }, () =>
      service.onTaskStatusChanged({ tenantId: T, specId: S, taskKey: "ALY-1.1", from: "todo", to: "in_progress" }));
    await service.idle();
    expect(numbers).toEqual([undefined]);
  });
});

describe("BR-07: nothing but run updates is silently lost (correction 1)", () => {
  const resyncs = (bus: { publish: jest.Mock }) => bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.resync");
  const id = (i: number) => `${R.slice(0, -4)}${String(i).padStart(4, "0")}`;

  it("on overflow drops the oldest run job first, without a resync, keeping ended/subagent/event jobs", async () => {
    const { sink, read, bus } = build();
    sink.publish(change({ kind: "ended", runId: id(1) }));
    for (let i = 2; i < LIVE_SINK_MAX_QUEUE + 1; i++) sink.publish(change({ runId: id(i) }));
    sink.publish(change({ runId: id(5000) }));
    expect(sink.stats().queueDropped).toBe(1);
    await sink.idle();
    expect(resyncs(bus)).toHaveLength(0);
    const ids = read.readRun.mock.calls.map((c: any[]) => c[1]);
    expect(ids).toContain(id(1));
    expect(ids).not.toContain(id(2));
  });

  it("publishes live.resync to the owner of a non-run job dropped on overflow, once per burst", async () => {
    const { sink, bus } = build();
    for (let i = 0; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: "event", eventId: E, runId: id(i) }));
    sink.publish(change({ kind: "event", eventId: E, runId: id(7000) }));
    sink.publish(change({ kind: "event", eventId: E, runId: id(7001) }));
    expect(sink.stats().queueDropped).toBe(2);
    expect(resyncs(bus)).toEqual([[T, U, "live.resync", {}]]);
    await sink.idle();
  });

  it("a timed-out non-run job resyncs its owner and a late result publishes nothing", async () => {
    jest.useFakeTimers();
    try {
      let late!: (v: unknown) => void;
      const readSubagent = jest.fn(() => new Promise((resolve) => { late = resolve; }));
      const { sink, bus } = build({ readSubagent });
      sink.publish(change({ kind: "subagent", subagentId: S }));
      const done = sink.idle();
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(LIVE_SINK_JOB_TIMEOUT_MS + 10);
      await done;
      expect(sink.stats().timedOut).toBe(1);
      expect(resyncs(bus)).toEqual([[T, U, "live.resync", {}]]);
      late({ id: S, taskKey: null });
      await jest.advanceTimersByTimeAsync(10);
      expect(bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.subagent.updated")).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a failing non-run job resyncs its owner; a failing bus resync never throws", async () => {
    const { sink, bus } = build({ readEvent: jest.fn().mockRejectedValue(new Error("x")) });
    bus.publish.mockRejectedValue(new Error("bus down"));
    sink.publish(change({ kind: "event", eventId: E }));
    await expect(sink.idle()).resolves.toBeUndefined();
    expect(resyncs(bus)).toHaveLength(1);
  });
});

describe("bodies pushed end to end through the real LiveReadService (AC-15)", () => {
  const NOW = new Date();
  const run = {
    id: R, agent_kind: "claude-code", short_id: "ab12cd34", role: "bridge", bridge_mode: "mission", state: "ended",
    state_since: NOW, started_at: NOW, last_event_at: NOW, ended_at: NOW, end_reason: "clear", current_tool: null, note_code: null,
    spec_id: null, task_id: null, binding_source: null, gates: [], hook_credential: { device_name: "dev" },
  };
  const subRow = {
    id: S, run_id: R, client_agent_id: "c1", agent_type: "allye:bridge-pilot", role: "pilot", task_id: null, state: "running",
    outcome: null, outcome_code: null, started_at: NOW, ended_at: null, last_tool: null, last_event_at: NOW,
    description: "implement the login form validation", summary: null, attempt: null, next_step: null, checks_ok: null, checks_run: null,
    find_critical: null, find_high: null, find_medium: null, find_low: null, find_info: null, gate: null,
  };
  const evRow = { id: E, run_id: R, kind: "state", payload: { state: "working" }, occurred_at: NOW, received_at: NOW };

  async function run4() {
    const repository = {
      findTeamIds: async () => [], findRun: async () => run, findSubagents: async () => [subRow], findEvent: async () => evRow,
      findTaskRefs: async () => [], findRunSpecs: async () => [], findSpecs: async () => [], findSpecTasks: async () => [],
    };
    const access = { readableSpecIds: async () => new Set<string>() };
    const permissions = { grantedActions: async () => new Set<string>() };
    const read = new LiveReadService(repository as any, access as any, permissions as any);
    const bus = { publish: jest.fn(async (..._a: any[]) => undefined) };
    const sink = new LiveSink(read, bus as any);
    sink.publish(change());
    sink.publish(change({ kind: "ended" }));
    sink.publish(change({ kind: "subagent", subagentId: S }));
    sink.publish(change({ kind: "event", eventId: E }));
    await sink.idle();
    return Object.fromEntries(bus.publish.mock.calls.map((c: any[]) => [c[2], c[3]]));
  }

  it("has exactly the D-01 keys for every event type", async () => {
    const out = await run4();
    expect(Object.keys(out["live.run.updated"]).sort()).toEqual(
      ["activity", "agentKind", "attention", "binding", "cwdBase", "deviceName", "endReason", "endedAt", "gates", "id", "label", "labelSource", "lastEventAt", "mode", "noteCode", "pr", "returnedCount", "role", "shortId", "specKeys", "stale", "startedAt", "state", "stateFlips", "stateSince", "tool"],
    );
    expect(Object.keys(out["live.run.ended"]).sort()).toEqual(["endReason", "endedAt", "id"]);
    expect(Object.keys(out["live.subagent.updated"]).sort()).toEqual(["runId", "subagent"]);
    expect(Object.keys(out["live.subagent.updated"].subagent).sort()).toEqual(["activity", "activityCount", "activityVerbs", "agentKey", "attempt", "checks", "desc", "endedAt", "findings", "gate", "id", "next", "outcome", "outcomeCode", "phase", "role", "segment", "startedAt", "state", "summary", "taskKey", "tool", "type"]);
    expect(Object.keys(out["live.event"])).toEqual(["event"]);
    expect(Object.keys(out["live.event"].event).sort()).toEqual(["at", "createdAt", "id", "kind", "runId", "state", "taskKey"]);
  });
});

describe("ALY-262.10: long activity lists are trimmed to the envelope budget (newest suffix, in order)", () => {
  const words = "alpha beta gamma delta ".repeat(7).slice(0, 140).trim();
  const list = Array.from({ length: 50 }, (_, i) => ({ at: `2026-05-10T10:${String(i).padStart(2, "0")}:00Z`, text: `Read ${words}`.slice(0, 140).trim() }));
  const BUDGET = 5500;

  async function push(kind: "run" | "subagent") {
    const read = {
      readRun: jest.fn(async () => ({ id: R, state: "working", activity: list })),
      readSubagent: jest.fn(async () => ({ id: S, activity: list })),
    };
    const bus = { publish: jest.fn(async (..._a: any[]) => undefined) };
    const sink = new LiveSink(read as any, bus as any);
    sink.publish(change(kind === "run" ? { kind: "run" } : { kind: "subagent", subagentId: S }));
    await sink.idle();
    const data = bus.publish.mock.calls[0][3];
    return kind === "run" ? data.activity : data.subagent.activity;
  }

  it.each(["run", "subagent"] as const)("live.%s.updated carries the newest suffix of 50 x 140 characters, ordered, within the budget", async (kind) => {
    const sent = (await push(kind)) as Array<{ at: string; text: string }>;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(50);
    expect(sent).toEqual(list.slice(50 - sent.length));
    expect(Buffer.byteLength(JSON.stringify(sent), "utf8")).toBeLessThanOrEqual(BUDGET);
  });
});

describe("AC-12 / BR-06: the sink never writes sse_events nor the team channel", () => {
  it("through a real LiveBus, only broadcastEphemeral of the owner is called; emitEvent and the repository never are", async () => {
    const events = { broadcastEphemeral: jest.fn(), emitEvent: jest.fn(), subscribe: jest.fn(), repository: { create: jest.fn() } };
    const bus = new LiveBus(
      events as any,
      { query: jest.fn() },
      jest.fn() as any,
      { url: undefined, production: false },
      { list: () => [] },
    );
    const read = { readRun: jest.fn(async () => ({ ...RUN })), readSubagent: jest.fn(async () => ({ id: S })), readEvent: jest.fn(async () => ({ id: E })) };
    const sink = new LiveSink(read as any, bus);
    sink.publish(change());
    sink.publish(change({ kind: "subagent", subagentId: S }));
    sink.publish(change({ kind: "event", eventId: E }));
    await sink.idle();
    expect(events.broadcastEphemeral).toHaveBeenCalledTimes(3);
    for (const call of events.broadcastEphemeral.mock.calls) expect(call.slice(0, 2)).toEqual([T, U]);
    expect(events.emitEvent).not.toHaveBeenCalled();
    expect(events.repository.create).not.toHaveBeenCalled();
    expect(events.subscribe).not.toHaveBeenCalled();
  });

  it("the source never references emitEvent, EventsService or sse_events", () => {
    const text = readFileSync(join(__dirname, "../../../../modules/live/live-sink.ts"), "utf8");
    expect(text).not.toMatch(/emitEvent|EventsService|sse_events|sseEvent/i);
  });
});

describe("ALY-216 D-11: live.tool through the sink", () => {
  const AT = "2026-10-23T12:00:00.000Z";
  const tool = (over: Record<string, unknown> = {}): LiveChange =>
    ({ kind: "tool", tenantId: T, userId: U, runId: R, tool: "Bash", at: AT, ...over }) as LiveChange;
  const resyncs = (bus: { publish: jest.Mock }) => bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.resync");
  const tools = (bus: { publish: jest.Mock }) => bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.tool");
  const id = (i: number) => `${R.slice(0, -4)}${String(i).padStart(4, "0")}`;

  it("AC-01: publishes live.tool with exactly {runId, subagentId: null, tool, activity: null, at} to the job's owner", async () => {
    const { sink, read, bus } = build();
    sink.publish(tool());
    await sink.idle();
    expect(read.readToolTarget).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R, null);
    expect(bus.publish.mock.calls).toEqual([[T, U, "live.tool", { runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT }]]);
    expect(Object.keys(bus.publish.mock.calls[0][3]).sort()).toEqual(["activity", "at", "phrases", "runId", "subagentId", "tool"]);
    expect(read.readRun).not.toHaveBeenCalled();
    expect(read.readSubagent).not.toHaveBeenCalled();
    expect(sink.stats().published).toBe(1);
  });

  it("a subagent tool change checks that subagent in the run and carries its id; an allye: label is accepted", async () => {
    const { sink, read, bus } = build();
    sink.publish(tool({ subagentId: S, tool: "allye:tasks" }));
    await sink.idle();
    expect(read.readToolTarget).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R, S);
    expect(bus.publish).toHaveBeenCalledWith(T, U, "live.tool", { runId: R, subagentId: S, tool: "allye:tasks", activity: null, phrases: [], at: AT });
  });

  it("builds the data only from the validated fields: extra keys of the change never reach the push", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ eventId: E, payload: { secret: "x" } }));
    await sink.idle();
    expect(bus.publish.mock.calls[0][3]).toEqual({ runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT });
  });

  it.each([
    ["missing tool", { tool: undefined }],
    ["non-string tool", { tool: 42 }],
    ["null tool", { tool: null }],
    ["tool not matching the pattern", { tool: "rm -rf /" }],
    ["tool too long", { tool: `A${"b".repeat(32)}` }],
    ["missing at", { at: undefined }],
    ["non-string at", { at: 1761220800000 }],
    ["at with an offset", { at: "2026-10-23T12:00:00+01:00" }],
    ["at that is not a real date", { at: "2026-02-30T12:00:00.000Z" }],
    ["at with hour 24", { at: "2026-10-23T24:00:00.000Z" }],
    ["at that is not ISO", { at: "yesterday" }],
    ["runId that is not a UUID", { runId: "r-1" }],
    ["runId with a UUID inside", { runId: `x${R}` }],
    ["subagentId that is not a UUID", { subagentId: "s-1" }],
    ["non-string subagentId", { subagentId: 7 }],
    ["null subagentId", { subagentId: null }],
    ["non-string tenant", { tenantId: 5 }],
  ])("AC-06: drops a tool change with %s before any read, publishing nothing", async (_n, over) => {
    const { sink, read, bus } = build();
    sink.publish(tool(over));
    await sink.idle();
    expect(read.readToolTarget).not.toHaveBeenCalled();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(1);
    expect(sink.stats().enqueued).toBe(0);
  });

  it("AC-06: drops a tool change whose run is not open, not the user's or tenant's, or whose subagent is not in it", async () => {
    const { sink, bus } = build({ readToolTarget: jest.fn(async () => false) });
    sink.publish(tool());
    sink.publish(tool({ subagentId: S }));
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(2);
  });

  it("AC-07: replaces a queued tool job of the same (run, subagent) in place; other keys stay separate", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ tool: "Read" }));
    sink.publish(change());
    sink.publish(tool({ subagentId: S, tool: "Grep" }));
    sink.publish(tool({ tool: "Edit", at: "2026-10-23T12:00:01.000Z" }));
    await sink.idle();
    expect(bus.publish.mock.calls.map((c: any[]) => [c[2], c[3].tool ?? null, c[3].subagentId ?? null])).toEqual([
      ["live.tool", "Edit", null],
      ["live.run.updated", null, null],
      ["live.tool", "Grep", S],
    ]);
    expect(tools(bus)[0][3].at).toBe("2026-10-23T12:00:01.000Z");
    expect(sink.stats().enqueued).toBe(4);
  });

  it("BR-03, AC-07: a tool change naming another tenant or user never replaces the owner's queued tool job", async () => {
    const { sink, read, bus } = build({
      readToolTarget: jest.fn(async (principal: { tenantId: string; userId: string }) => principal.tenantId === T && principal.userId === U),
    });
    sink.publish(tool());
    sink.publish(tool({ tenantId: "99999999-9999-4999-8999-999999999999", tool: "Read" }));
    sink.publish(tool({ userId: "88888888-8888-4888-8888-888888888888", tool: "Grep" }));
    await sink.idle();
    expect(read.readToolTarget).toHaveBeenCalledTimes(3);
    expect(tools(bus)).toEqual([[T, U, "live.tool", { runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT }]]);
    expect(sink.stats()).toMatchObject({ enqueued: 3, published: 1, dropped: 2 });
  });

  it("AC-07: replacing in place on a full queue evicts nothing", async () => {
    const { sink } = build();
    sink.publish(tool({ tool: "Read" }));
    for (let i = 1; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: "event", eventId: E, runId: id(i) }));
    sink.publish(tool({ tool: "Edit" }));
    expect(sink.stats()).toMatchObject({ queueDropped: 0, toolDropped: 0 });
    await sink.idle();
  });

  it("AC-07: on a full queue of mixed kinds an incoming tool job evicts the oldest run job first, without a resync", async () => {
    const { sink, read, bus } = build();
    sink.publish(change({ kind: "event", eventId: E, runId: id(0) }));
    sink.publish(tool({ runId: id(1) }));
    sink.publish(change({ runId: id(2) }));
    sink.publish(change({ runId: id(3) }));
    for (let i = 4; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: i % 2 ? "subagent" : "ended", subagentId: S, runId: id(i) }));
    sink.publish(tool({ runId: id(9000) }));
    expect(sink.stats()).toMatchObject({ queueDropped: 1, toolDropped: 0 });
    await sink.idle();
    expect(resyncs(bus)).toHaveLength(0);
    const runReads = read.readRun.mock.calls.map((c: any[]) => c[1]);
    expect(runReads).not.toContain(id(2));
    expect(runReads).toContain(id(3));
    expect(tools(bus).map((c: any[]) => c[3].runId)).toEqual([id(1), id(9000)]);
  });

  it("AC-07: with no run job queued, an incoming tool job evicts the oldest tool job, counted in toolDropped, without a resync", async () => {
    const { sink, bus } = build();
    sink.publish(change({ kind: "event", eventId: E, runId: id(0) }));
    sink.publish(tool({ runId: id(1) }));
    sink.publish(tool({ runId: id(2) }));
    for (let i = 3; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: "event", eventId: E, runId: id(i) }));
    sink.publish(tool({ runId: id(9000) }));
    expect(sink.stats()).toMatchObject({ queueDropped: 0, toolDropped: 1 });
    await sink.idle();
    expect(resyncs(bus)).toHaveLength(0);
    expect(tools(bus).map((c: any[]) => c[3].runId)).toEqual([id(2), id(9000)]);
    expect(bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.event")).toHaveLength(LIVE_SINK_MAX_QUEUE - 2);
  });

  it("AC-07: an incoming tool job is itself dropped when only non-tool, non-run jobs are queued: never evicts them, no resync", async () => {
    const { sink, bus } = build();
    for (let i = 0; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: i % 2 ? "event" : "ended", eventId: E, runId: id(i) }));
    sink.publish(tool({ runId: id(9000) }));
    sink.publish(tool({ runId: id(9001), subagentId: S }));
    expect(sink.stats()).toMatchObject({ queueDropped: 0, toolDropped: 2 });
    expect(resyncs(bus)).toHaveLength(0);
    await sink.idle();
    expect(tools(bus)).toHaveLength(0);
    expect(resyncs(bus)).toHaveLength(0);
  });

  it("AC-07: an incoming non-tool job evicts the oldest tool job before today's fallback, without a resync", async () => {
    const { sink, bus } = build();
    sink.publish(change({ kind: "event", eventId: E, runId: id(0) }));
    sink.publish(tool({ runId: id(1) }));
    for (let i = 2; i < LIVE_SINK_MAX_QUEUE; i++) sink.publish(change({ kind: "event", eventId: E, runId: id(i) }));
    sink.publish(change({ kind: "event", eventId: E, runId: id(9000) }));
    expect(sink.stats()).toMatchObject({ queueDropped: 0, toolDropped: 1 });
    sink.publish(change({ kind: "event", eventId: E, runId: id(9001) }));
    expect(sink.stats()).toMatchObject({ queueDropped: 1, toolDropped: 1 });
    expect(resyncs(bus)).toEqual([[T, U, "live.resync", {}]]);
    await sink.idle();
    expect(tools(bus)).toHaveLength(0);
  });

  it("AC-07: a timed-out tool job sends no resync and a late result publishes nothing", async () => {
    jest.useFakeTimers();
    try {
      let late!: (v: boolean) => void;
      const readToolTarget = jest.fn(() => new Promise<boolean>((resolve) => { late = resolve; }));
      const { sink, bus } = build({ readToolTarget });
      sink.publish(tool());
      const done = sink.idle();
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(LIVE_SINK_JOB_TIMEOUT_MS + 10);
      await done;
      expect(sink.stats().timedOut).toBe(1);
      late(true);
      await jest.advanceTimersByTimeAsync(10);
      expect(bus.publish).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("AC-07: a failing tool job sends no resync and later jobs still run", async () => {
    const { sink, bus } = build({ readToolTarget: jest.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue(true) });
    sink.publish(tool());
    sink.publish(tool({ subagentId: S }));
    await sink.idle();
    expect(sink.stats().failed).toBe(1);
    expect(resyncs(bus)).toHaveLength(0);
    expect(tools(bus)).toHaveLength(1);
  });

  it("BR-02: through a real LiveBus a tool push goes only to broadcastEphemeral of the owner", async () => {
    const events = { broadcastEphemeral: jest.fn(), emitEvent: jest.fn(), subscribe: jest.fn(), repository: { create: jest.fn() } };
    const bus = new LiveBus(events as any, { query: jest.fn() }, jest.fn() as any, { url: undefined, production: false }, { list: () => [] });
    const read = { readToolTarget: jest.fn(async () => true) };
    const sink = new LiveSink(read as any, bus);
    sink.publish(tool());
    await sink.idle();
    expect(events.broadcastEphemeral.mock.calls).toEqual([[T, U, "live.tool", { runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT }]]);
    expect(events.emitEvent).not.toHaveBeenCalled();
    expect(events.repository.create).not.toHaveBeenCalled();
  });
});

describe("ALY-216 AC-16, AC-20, NFR-04: the activity phrase in live.tool (second check)", () => {
  const AT = "2026-10-23T12:00:00.000Z";
  const tool = (over: Record<string, unknown> = {}): LiveChange =>
    ({ kind: "tool", tenantId: T, userId: U, runId: R, tool: "Bash", at: AT, ...over }) as LiveChange;

  it("AC-16: a valid phrase is published in the five-field data", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ subagentId: S, activity: "Running the unit tests" }));
    await sink.idle();
    expect(bus.publish.mock.calls).toEqual([[T, U, "live.tool", { runId: R, subagentId: S, tool: "Bash", activity: "Running the unit tests", phrases: [], at: AT }]]);
    expect(Object.keys(bus.publish.mock.calls[0][3]).sort()).toEqual(["activity", "at", "phrases", "runId", "subagentId", "tool"]);
  });

  it.each([
    ["absent", {}],
    ["null", { activity: null }],
  ])("AC-20: activity %s is published as null", async (_n, over) => {
    const { sink, bus } = build();
    sink.publish(tool(over));
    await sink.idle();
    expect(bus.publish.mock.calls[0][3]).toEqual({ runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT });
  });

  it.each([
    ["141 code points", "a".repeat(141)],
    ["an empty string", ""],
    ["a space-only string", "  "],
    ["a line break", "a\nb"],
    ["a C1 control", "a\u0085b"],
    ["DEL", "a\u007Fb"],
    ["a bidi control", "a\u2067b"],
    ["a zero-width character", "a\uFEFFb"],
    ["a soft hyphen (Cf)", "a\u00ADb"],
    ["a tag character (Cf)", "a\u{E0041}b"],
    ["a variation selector", "a\uFE0Fb"],
    ["U+034F", "a\u034Fb"],
    ["a lone surrogate", "a\uDFFFb"],
    ["a number", 3],
    ["an object", { a: 1 }],
  ])("AC-20: a tool change with activity %s publishes nothing and is counted as dropped", async (_n, activity) => {
    const { sink, read, bus } = build();
    sink.publish(tool({ activity }));
    await sink.idle();
    expect(read.readToolTarget).not.toHaveBeenCalled();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(1);
    expect(sink.stats().enqueued).toBe(0);
  });

  it("AC-20: the data is rebuilt from the five fields: extra keys never reach the push, the caller's object is not kept", async () => {
    const { sink, bus } = build();
    const change = tool({ activity: "Editing the config file", eventId: E, payload: { secret: "x" } });
    sink.publish(change);
    (change as unknown as Record<string, unknown>).activity = "a\nmutated";
    await sink.idle();
    expect(bus.publish.mock.calls[0][3]).toEqual({ runId: R, subagentId: null, tool: "Bash", activity: "Editing the config file", phrases: [], at: AT });
  });

  it("BR-10: a newer tool change without a phrase replaces a queued one with a phrase as a whole", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ tool: "Read", activity: "Reading the config file" }));
    sink.publish(tool({ tool: "Edit" }));
    await sink.idle();
    expect(bus.publish.mock.calls).toEqual([[T, U, "live.tool", { runId: R, subagentId: null, tool: "Edit", activity: null, phrases: [], at: AT }]]);
  });

  it("NFR-04: a live.tool envelope with a 139-code-point phrase of 4-byte characters stays under 900 bytes", async () => {
    const { sink, bus } = build();
    const phrase = "\u{20000}\u{20000}\u{20000}\u{20000} ".repeat(28).trimEnd();
    sink.publish(tool({ subagentId: S, tool: `allye:${"a".repeat(40)}`, activity: phrase, at: "2026-10-23T12:00:00.123456789Z" }));
    await sink.idle();
    const data = bus.publish.mock.calls[0][3] as Record<string, unknown>;
    expect(data.activity).toBe(phrase);
    const { payload, oversize } = serializeEnvelope({ v: 1, tenantId: T, userId: U, event: "live.tool", data });
    expect(oversize).toBe(false);
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(900);
  });
});

describe("ALY-257 AC-07, D-23, D-26: activity and texts through the sink", () => {
  const AT = "2026-10-23T12:00:00.000Z";
  const tool = (over: Record<string, unknown> = {}): LiveChange =>
    ({ kind: "tool", tenantId: T, userId: U, runId: R, tool: "Bash", at: AT, ...over }) as LiveChange;
  const sinkWith = (textsAllowed?: jest.Mock) => {
    const read = { readToolTarget: jest.fn(async () => true), readSubagent: jest.fn(async () => ({ id: S })) };
    const bus = { publish: jest.fn(async (..._a: any[]) => undefined) };
    const sink = new LiveSink(read as any, bus as any, textsAllowed ? { textsAllowed } : undefined);
    return { sink, read, bus };
  };

  it("publishes the activity scrubbed while the owner's Detailed Live is on", async () => {
    const textsAllowed = jest.fn().mockResolvedValue(true);
    const { sink, bus } = sinkWith(textsAllowed);
    sink.publish(tool({ activity: "Reading   the   config file" }));
    await sink.idle();
    expect(textsAllowed).toHaveBeenCalledWith(U);
    expect(bus.publish.mock.calls[0][3].activity).toBe("Reading the config file");
  });

  it("publishes a null activity when the owner turned Detailed Live off, or the lookup fails (fail closed)", async () => {
    for (const textsAllowed of [jest.fn().mockResolvedValue(false), jest.fn().mockRejectedValue(new Error("db down"))]) {
      const { sink, bus } = sinkWith(textsAllowed);
      sink.publish(tool({ activity: "Reading the config file" }));
      await sink.idle();
      expect(bus.publish.mock.calls[0][3]).toEqual({ runId: R, subagentId: null, tool: "Bash", activity: null, phrases: [], at: AT });
    }
  }, 30_000);

  it("publishes null when scrubbing leaves nothing usable, and never asks the setting for a push without a phrase", async () => {
    const textsAllowed = jest.fn().mockResolvedValue(true);
    const { sink, bus } = sinkWith(textsAllowed);
    sink.publish(tool({ activity: "ok", subagentId: S }));
    sink.publish(tool({}));
    await sink.idle();
    expect(bus.publish.mock.calls.map((c: any[]) => c[3].activity)).toEqual([null, null]);
    expect(textsAllowed).toHaveBeenCalledTimes(1);
  });

  it("reads subagents and events as the owner's interactive view (texts still gated by the setting inside the read model)", async () => {
    const { sink, read } = sinkWith();
    sink.publish(change({ kind: "subagent", subagentId: S }));
    await sink.idle();
    expect(read.readSubagent).toHaveBeenCalledWith({ tenantId: T, userId: U, interactive: true }, R, S);
  });
});

describe("ALY-262.7 AC-09, D-05: live.tool names the segment row, the agent key and the segment", () => {
  const AT = "2026-10-23T12:00:00.000Z";
  const tool = (over: Record<string, unknown> = {}): LiveChange =>
    ({ kind: "tool", tenantId: T, userId: U, runId: R, subagentId: S, tool: "Read", at: AT, ...over }) as LiveChange;
  const sent = (bus: { publish: jest.Mock }) => bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.tool").map((c: any[]) => c[3]);

  it("publishes agentKey and segment next to the row id; an old change without them keeps the old body", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ agentKey: "agent_1-a", segment: 1 }));
    await sink.idle();
    expect(sent(bus)).toEqual([{ runId: R, subagentId: S, agentKey: "agent_1-a", segment: 1, tool: "Read", activity: null, phrases: [], at: AT }]);
    const old = build();
    old.sink.publish(tool());
    await old.sink.idle();
    expect(Object.keys(sent(old.bus)[0]).sort()).toEqual(["activity", "at", "phrases", "runId", "subagentId", "tool"]);
  });

  it.each([
    ["an agent key outside the closed alphabet", { agentKey: "bad key!", segment: 1 }],
    ["a non-string agent key", { agentKey: 5, segment: 1 }],
    ["a segment above 7", { agentKey: "a1", segment: 8 }],
    ["a negative segment", { agentKey: "a1", segment: -1 }],
    ["a fractional segment", { agentKey: "a1", segment: 1.5 }],
  ])("drops a tool change with %s", async (_n, extra) => {
    const { sink, bus } = build();
    sink.publish(tool(extra));
    await sink.idle();
    expect(sent(bus)).toEqual([]);
  });
});

describe("ALY-262.5 AC-05, D-02: every accepted phrase rides the live.tool push, in order", () => {
  const AT = "2026-10-23T12:00:00.000Z";
  const at = (n: number) => `2026-10-23T12:00:${String(n).padStart(2, "0")}.000Z`;
  const tool = (over: Record<string, unknown> = {}): LiveChange =>
    ({ kind: "tool", tenantId: T, userId: U, runId: R, subagentId: S, tool: "Read", at: AT, ...over }) as LiveChange;
  const phrases = (n: number) => Array.from({ length: n }, (_v, i) => ({ at: at(i), text: `Read file number ${i} now` }));
  const sent = (bus: { publish: jest.Mock }) => bus.publish.mock.calls.filter((c: any[]) => c[2] === "live.tool").map((c: any[]) => c[3]);

  it("publishes activity (the latest) and phrases (all, in order) in one event", async () => {
    const { sink, bus } = build();
    const list = [{ at: at(1), text: "Read live.service.ts" }, { at: at(2), text: "Find files" }, { at: at(3), text: "Run the unit tests now" }];
    sink.publish(tool({ activity: "Run the unit tests now", phrases: list }));
    await sink.idle();
    expect(sent(bus)).toEqual([{ runId: R, subagentId: S, tool: "Read", activity: "Run the unit tests now", phrases: list, at: AT }]);
  });

  it("keeps a valid stored 2-word template phrase that the shared text scrub would drop", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ activity: "Find files", phrases: [{ at: at(1), text: "Find files" }, { at: at(2), text: "Read a file" }] }));
    await sink.idle();
    const [data] = sent(bus);
    expect(data.activity).toBe("Find files");
    expect(data.phrases.map((p: any) => p.text)).toEqual(["Find files", "Read a file"]);
  });

  it("sends phrases [] and activity null when Detailed Live is off (the gate is asked once)", async () => {
    const texts = { textsAllowed: jest.fn().mockResolvedValue(false) };
    const read = { readToolTarget: jest.fn(async () => true) };
    const bus = { publish: jest.fn(async (..._a: any[]) => undefined) };
    const sink = new LiveSink(read as any, bus as any, texts as any);
    sink.publish(tool({ activity: "Read a file", phrases: phrases(3) }));
    await sink.idle();
    expect(sent(bus)).toEqual([{ runId: R, subagentId: S, tool: "Read", activity: null, phrases: [], at: AT }]);
    expect(texts.textsAllowed).toHaveBeenCalledWith(U);
  });

  it("fails closed when the setting lookup throws", async () => {
    const texts = { textsAllowed: jest.fn().mockRejectedValue(new Error("db")) };
    const bus = { publish: jest.fn(async (..._a: any[]) => undefined) };
    const sink = new LiveSink({ readToolTarget: jest.fn(async () => true) } as any, bus as any, texts as any);
    sink.publish(tool({ phrases: phrases(2) }));
    await sink.idle();
    expect(sent(bus)[0].phrases).toEqual([]);
  });

  it("drops a phrase the scrub rejects but keeps the rest in order", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ phrases: [{ at: at(1), text: "Read a file" }, { at: at(2), text: "Read https://secret.example.com/x now" }, { at: at(3), text: "Edit a file" }] }));
    await sink.idle();
    expect(sent(bus)[0].phrases.map((p: any) => p.text)).toEqual(["Read a file", "Edit a file"]);
  });

  it.each([
    ["not an array", "x"],
    ["more than 50", phrases(51)],
    ["an item with a bad time", [{ at: "yesterday", text: "Read a file" }]],
    ["an item without text", [{ at: AT }]],
    ["a null item", [null]],
    ["a text over 140 code points", [{ at: AT, text: "a".repeat(141) }]],
  ])("a tool change whose phrases are %s is dropped as invalid", async (_n, bad) => {
    const { sink, bus } = build();
    sink.publish(tool({ phrases: bad }));
    await sink.idle();
    expect(bus.publish).not.toHaveBeenCalled();
    expect(sink.stats().dropped).toBe(1);
  });

  it("keeps the newest phrases that fit the envelope, in order, so the push never becomes a live.resync", async () => {
    const { sink, bus } = build();
    const long = (i: number) => ({ at: at(i), text: `Read ${"\u{20000}".repeat(30)} number ${i} please` });
    const list = Array.from({ length: 50 }, (_v, i) => long(i));
    sink.publish(tool({ phrases: list }));
    await sink.idle();
    const data = bus.publish.mock.calls[0][3] as { phrases: Array<{ at: string; text: string }> };
    expect(data.phrases.length).toBeGreaterThan(0);
    expect(data.phrases.length).toBeLessThan(50);
    expect(data.phrases[data.phrases.length - 1]).toEqual(list[49]);
    const ats = data.phrases.map((p) => p.at);
    expect([...ats].sort()).toEqual(ats);
    const { oversize } = serializeEnvelope({ v: 1, tenantId: T, userId: U, event: "live.tool", data });
    expect(oversize).toBe(false);
  });

  it("a newer queued tool job of the same subagent replaces the label but keeps the older phrases, bounded to 50", async () => {
    const { sink, bus } = build();
    sink.publish(tool({ tool: "Read", phrases: phrases(40).slice(0, 40) }));
    sink.publish(tool({ tool: "Edit", phrases: phrases(30).map((p) => ({ ...p, text: `${p.text} again` })) }));
    await sink.idle();
    const [data] = sent(bus);
    expect(data.tool).toBe("Edit");
    expect(data.phrases).toHaveLength(50);
    expect(data.phrases[49].text).toBe("Read file number 29 now again");
    expect(data.phrases[0].text).toBe("Read file number 20 now");
  });

  it("the main session (no phrases) publishes phrases []", async () => {
    const { sink, bus } = build();
    sink.publish({ kind: "tool", tenantId: T, userId: U, runId: R, tool: "Bash", at: AT } as LiveChange);
    await sink.idle();
    expect(sent(bus)[0].phrases).toEqual([]);
  });
});

describe("LiveSink ALY-268 AC-02: tu and end ride on the pushes", () => {
  const AT1 = "2026-10-23T12:00:01.000Z";
  const AT2 = "2026-10-23T12:00:09.000Z";

  it("a run update keeps tu, end and ok of the activity items the read model served", async () => {
    const activity = [{ at: AT1, text: "Run the unit tests", tu: "toolu_A", end: AT2, ok: true }, { at: AT1, text: "Edit the service file", tu: "toolu_B" }];
    const { sink, bus } = build({ readRun: jest.fn(async () => ({ ...RUN, activity })) });
    sink.publish(change());
    await sink.idle();
    expect(bus.publish.mock.calls[0][3].activity).toEqual(activity);
  });

  it("a subagent update keeps them too", async () => {
    const activity = [{ at: AT1, text: "Read the ingest service", tu: "toolu_A", end: AT2, ok: null }];
    const { sink, bus } = build({ readSubagent: jest.fn(async () => ({ id: S, taskKey: null, activity })) });
    sink.publish(change({ kind: "subagent", subagentId: S }));
    await sink.idle();
    expect(bus.publish.mock.calls[0][3].subagent.activity).toEqual(activity);
  });

  it("a tool change pushes the tu of each phrase; a malformed tu drops the change", async () => {
    const { sink, bus } = build();
    sink.publish(change({ kind: "tool", tool: "Bash", at: AT1, phrases: [{ at: AT1, text: "Run the unit tests", tu: "toolu_A" }, { at: AT2, text: "Edit the service file" }] }));
    await sink.idle();
    expect(bus.publish.mock.calls[0][3].phrases).toEqual([{ at: AT1, text: "Run the unit tests", tu: "toolu_A" }, { at: AT2, text: "Edit the service file" }]);
    const bad = build();
    bad.sink.publish(change({ kind: "tool", tool: "Bash", at: AT1, phrases: [{ at: AT1, text: "Run the unit tests", tu: "bad id" }] }));
    await bad.sink.idle();
    expect(bad.bus.publish).not.toHaveBeenCalled();
  });
});
