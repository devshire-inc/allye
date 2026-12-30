import { AGENT_ACTIVITY_VERBS } from "../../../../modules/agent-runs/agent-run-vocabulary.js";
import { LiveReadService, type LiveSnapshot } from "../../../../modules/live/live-read.service.js";
import { LiveRepository } from "../../../../modules/live/infrastructure/live.repository.js";
import type {
  LiveEventRow,
  LiveRunRow,
  LiveRunSpecRow,
  LiveSpecRow,
  LiveSpecTaskRow,
  LiveSubagentRow,
  LiveTaskRefRow,
} from "../../../../modules/live/infrastructure/live.repository.js";
import type { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import type { ProjectAccessService } from "../../../../modules/projects/shared/project-access.service.js";

const TENANT = "t-1";
const USER = "u-1";
const NOW = new Date("2026-10-23T12:00:00.000Z");
const minutesAgo = (m: number): Date => new Date(NOW.getTime() - m * 60_000);

interface World {
  runs: LiveRunRow[];
  subagents: LiveSubagentRow[];
  events: LiveEventRow[];
  taskRefs: LiveTaskRefRow[];
  specs: LiveSpecRow[];
  specTasks: LiveSpecTaskRow[];
  runSpecs: LiveRunSpecRow[];
  teamIds: string[];
  readable: Set<string>;
  /** projects:manage held by the caller. */
  manage: boolean;
}

function run(over: Partial<LiveRunRow> = {}): LiveRunRow {
  return {
    id: "r-1",
    agent_kind: "claude-code",
    short_id: "ab12cd34",
    role: "session",
    bridge_mode: null,
    state: "working",
    state_since: minutesAgo(2),
    started_at: minutesAgo(30),
    last_event_at: minutesAgo(1),
    ended_at: null,
    end_reason: null,
    current_tool: "Bash",
    note_code: null,
    spec_id: null,
    task_id: null,
    binding_source: null,
    gates: [],
    label: null,
    label_source: null,
    cwd_base: null,
    hook_credential: { device_name: "Bento's laptop" },
    state_flips: 0,
    pr_number: null,
    activity: null,
    ...over,
  };
}
function sub(over: Partial<LiveSubagentRow> = {}): LiveSubagentRow {
  return {
    id: "s-1",
    run_id: "r-1",
    client_agent_id: "c-1",
    segment: 0,
    agent_type: "allye:bridge-pilot",
    role: "pilot",
    task_id: null,
    state: "running",
    outcome: null,
    outcome_code: null,
    started_at: minutesAgo(10),
    ended_at: null,
    last_tool: null,
    last_event_at: minutesAgo(1),
    description: null,
    summary: null,
    attempt: null,
    next_step: null,
    checks_ok: null,
    checks_run: null,
    find_critical: null,
    find_high: null,
    find_medium: null,
    find_low: null,
    find_info: null,
    gate: null,
    activity: null,
    phase: null,
    ...over,
  };
}
function spec(over: Partial<LiveSpecRow> = {}): LiveSpecRow {
  return {
    id: "sp-1",
    tenant_id: TENANT,
    deleted_at: null,
    key: "ALY-7",
    title: "Spec seven",
    project: { key: "ALY", team_id: "team-1", deleted_at: null, team: { deleted_at: null } },
    epic: { key: "ALY-3", title: "Epic three" },
    apps: [{ app: { name: "api" } }],
    ...over,
  };
}
function stask(over: Partial<LiveSpecTaskRow> = {}): LiveSpecTaskRow {
  return { id: "tk-1", spec_id: "sp-1", key: "ALY-7.1", title: "One", status: "todo", position: 0, pr_url: null, refs: [], depends_on: [], ...over };
}

function world(over: Partial<World> = {}): World {
  return { runs: [], subagents: [], events: [], taskRefs: [], specs: [], specTasks: [], runSpecs: [], teamIds: ["team-1"], readable: new Set(), manage: false, ...over };
}

/** Fake repository + permission port that count every call, so the query counter needs no database. */
function build(w: World, texts?: { textsAllowed: jest.Mock }) {
  const calls: Record<string, unknown[][]> = {};
  const track =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      (calls[name] ??= []).push(args);
      return fn(...args);
    };
  const repository = {
    findTeamIds: track("findTeamIds", async () => w.teamIds),
    findRuns: track("findRuns", async () => w.runs),
    findRun: track("findRun", async (t: string, u: string, id: string) => (t === TENANT && u === USER ? w.runs.find((r) => r.id === id) ?? null : null)),
    findEvent: track("findEvent", async (_t: string, _u: string, runId: string, id: string) => w.events.find((e) => e.id === id && e.run_id === runId) ?? null),
    findSubagents: track("findSubagents", async (_t: string, ids: string[]) => w.subagents.filter((s) => ids.includes(s.run_id))),
    findEventsPage: track(
      "findEventsPage",
      async (t: string, u: string, runId: string, before: { receivedAt: Date; id: string } | null, take: number) =>
        t === TENANT && u === USER
          ? w.events
              .filter((e) => e.run_id === runId)
              .filter((e) => before === null || e.received_at < before.receivedAt || (e.received_at.getTime() === before.receivedAt.getTime() && e.id < before.id))
              .sort((a, b) => b.received_at.getTime() - a.received_at.getTime() || (a.id < b.id ? 1 : -1))
              .slice(0, take)
          : [],
    ),
    findRecentEvents: track("findRecentEvents", async (_t: string, _u: string, ids: string[]) => w.events.filter((e) => ids.includes(e.run_id)).slice(0, 50)),
    findTaskRefs: track("findTaskRefs", async (_t: string, ids: string[]) => w.taskRefs.filter((t) => ids.includes(t.id))),
    findSpecs: track("findSpecs", async (_t: string, ids: string[]) => w.specs.filter((s) => ids.includes(s.id))),
    findRunSpecs: track("findRunSpecs", async (_t: string, ids: string[]) => w.runSpecs.filter((r) => ids.includes(r.run_id))),
    findSpecTasks: track("findSpecTasks", async (_t: string, ids: string[]) => w.specTasks.filter((t) => ids.includes(t.spec_id))),
  };
  /** `readable` is what ProjectAccessService answers. */
  const access = {
    readableSpecIds: track("readableSpecIds", async (_ctx: unknown, rows: { id: string }[]) => new Set(rows.filter((r) => w.readable.has(r.id)).map((r) => r.id))),
  };
  const permissions = {
    grantedActions: track("grantedActions", async () => new Set(w.manage ? ["manage"] : [])),
  };
  const service = new LiveReadService(
    repository as unknown as LiveRepository,
    access as unknown as ProjectAccessService,
    permissions as unknown as PermissionsService,
    texts,
  );
  const total = () => Object.values(calls).reduce((n, list) => n + list.length, 0);
  return { service, calls, total };
}

const read = (service: LiveReadService): Promise<LiveSnapshot> => service.read({ tenantId: TENANT, userId: USER }, NOW);

describe("LiveReadService (ALY-202.2)", () => {
  describe("own runs only (BR-01, AC-01)", () => {
    it("asks every principal-scoped read with the principal's tenant and user, nothing else", async () => {
      const { service, calls } = build(world({ runs: [run()] }));
      await read(service);
      expect(calls.findRuns[0].slice(0, 2)).toEqual([TENANT, USER]);
      expect(calls.findRecentEvents[0].slice(0, 2)).toEqual([TENANT, USER]);
      expect(calls.findTeamIds[0]).toEqual([TENANT, USER]);
      expect(calls.findSubagents[0][0]).toBe(TENANT);
      expect(calls.findSpecs[0][0]).toBe(TENANT);
    });
  });

  describe("window (BR-05, AC-05)", () => {
    it("returns the run ended 14 minutes ago and not the one ended 16 minutes ago", async () => {
      const w = world({
        runs: [
          run({ id: "r-new", state: "ended", ended_at: minutesAgo(14), end_reason: "clear" }),
          run({ id: "r-old", state: "ended", ended_at: minutesAgo(16), end_reason: "clear" }),
          run({ id: "r-open" }),
        ],
      });
      const { service } = build(w);
      const ids = (await read(service)).runs.map((r) => r.id).sort();
      expect(ids).toEqual(["r-new", "r-open"]);
    });

    it("returns running subagents and the last 3 ended, with returnedCount of all ended ones", async () => {
      const ended = (n: number) => sub({ id: `e-${n}`, client_agent_id: `ce-${n}`, state: "ended", outcome: "pass", ended_at: minutesAgo(n) });
      const w = world({
        runs: [run()],
        subagents: [sub({ id: "run-1", client_agent_id: "cr-1" }), ended(9), ended(8), ended(7), ended(6), ended(5)],
      });
      const { service } = build(w);
      const out = (await read(service)).runs[0];
      expect(out.returnedCount).toBe(5);
      expect(out.subagents.map((s) => s.id).sort()).toEqual(["e-5", "e-6", "e-7", "run-1"]);
    });

    it("sorts a lost subagent with no endedAt by its last event instead of dropping it first", async () => {
      const ended = (n: number) => sub({ id: `e-${n}`, client_agent_id: `ce-${n}`, state: "ended", ended_at: minutesAgo(n) });
      const lost = sub({ id: "lost-1", client_agent_id: "cl", state: "lost", ended_at: null, last_event_at: minutesAgo(1) });
      const w = world({ runs: [run()], subagents: [ended(9), ended(8), ended(7), lost] });
      const out = (await read(build(w).service)).runs[0];
      expect(out.returnedCount).toBe(4);
      expect(out.subagents.map((s) => s.id).sort()).toEqual(["e-7", "e-8", "lost-1"]);
      expect(out.subagents.find((s) => s.id === "lost-1")).toMatchObject({ state: "lost", endedAt: null });
    });
  });

  describe("columns and normalization", () => {
    it("takes role and mode from the run columns, defaulting a null role to session", async () => {
      const w = world({ runs: [run({ id: "a", role: "bridge", bridge_mode: "mission" }), run({ id: "b", role: null, bridge_mode: null })] });
      const byId = new Map((await read(build(w).service)).runs.map((r) => [r.id, r]));
      expect(byId.get("a")).toMatchObject({ role: "bridge", mode: "mission" });
      expect(byId.get("b")).toMatchObject({ role: "session", mode: null });
    });

    it("normalizes deviceName (AC-16) and passes a null shortId through", async () => {
      const w = world({ runs: [run({ short_id: null, hook_credential: { device_name: "  Mac‮​\u0007  \n book  " } })] });
      const out = (await read(build(w).service)).runs[0];
      expect(out.deviceName).toBe("Mac book");
      expect(out.shortId).toBeNull();
    });

    it("marks a working run with no event for 5 minutes as stale and leaves its state alone", async () => {
      const w = world({ runs: [run({ last_event_at: minutesAgo(6) })] });
      expect((await read(build(w).service)).runs[0]).toMatchObject({ stale: true, state: "working" });
    });
  });

  describe("attention (BR-03, D-07)", () => {
    const bridgeIdle = run({ role: "bridge", bridge_mode: "mission", state: "idle", spec_id: "sp-1", binding_source: "skill" });
    const blockedSpec = (): Partial<World> => ({
      specs: [spec()],
      readable: new Set(["sp-1"]),
      specTasks: [
        stask({ id: "tk-1", key: "ALY-7.1", status: "in_progress" }),
        stask({ id: "tk-2", key: "ALY-7.2", position: 1, depends_on: [{ depends_on: { key: "ALY-7.1", status: "in_progress" } }] }),
      ],
    });

    it("blocks a readable bridge idle on a blocked task with no running subagent", async () => {
      const out = (await read(build(world({ runs: [bridgeIdle], ...blockedSpec() })).service)).runs[0];
      expect(out).toMatchObject({ attention: "blocked", noteCode: "frontier_blocked" });
    });

    it("does not block while a subagent is running", async () => {
      const w = world({ runs: [bridgeIdle], subagents: [sub()], ...blockedSpec() });
      expect((await read(build(w).service)).runs[0].attention).toBeNull();
    });

    it("never leaks blocked for a hidden binding (specBound=false)", async () => {
      const w = world({ runs: [bridgeIdle], ...blockedSpec(), readable: new Set() });
      expect((await read(build(w).service)).runs[0]).toMatchObject({ attention: null, noteCode: null, binding: { hidden: true } });
    });

    it("reports needs_you and error from the state alone", async () => {
      const w = world({ runs: [run({ id: "w", state: "waiting_input" }), run({ id: "e", state: "error" })] });
      const byId = new Map((await read(build(w).service)).runs.map((r) => [r.id, r.attention]));
      expect(byId.get("w")).toBe("needs_you");
      expect(byId.get("e")).toBe("error");
    });

    it("computes the same attention, stale and window with and without gates and outcomes (BR-14, AC-18)", async () => {
      const plain = world({ runs: [bridgeIdle], subagents: [sub({ state: "ended", ended_at: minutesAgo(3) })], ...blockedSpec() });
      const gated = world({
        runs: [{ ...bridgeIdle, gates: ["SHIELD_CLEAR", "WATCHER_APPROVED", "MISSION_COMPLETE", "CI_PENDING"] }],
        subagents: [sub({ state: "ended", ended_at: minutesAgo(3), outcome: "fail", outcome_code: "x" })],
        ...blockedSpec(),
      });
      const a = (await read(build(plain).service)).runs[0];
      const b = (await read(build(gated).service)).runs[0];
      expect([b.attention, b.stale, b.noteCode]).toEqual([a.attention, a.stale, a.noteCode]);
      expect(b.gates).toEqual(["SHIELD_CLEAR", "WATCHER_APPROVED", "MISSION_COMPLETE", "CI_PENDING"]);
    });
  });

  describe("binding and hidden binding (BR-02, AC-02)", () => {
    const visibleRun = run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" });
    const refs: LiveTaskRefRow[] = [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }];

    it("returns the binding, the spec entry and task keys for a readable spec", async () => {
      const w = world({
        runs: [visibleRun],
        subagents: [sub({ task_id: "tk-1" })],
        taskRefs: refs,
        specs: [spec()],
        specTasks: [stask()],
        readable: new Set(["sp-1"]),
      });
      const snap = await read(build(w).service);
      expect(snap.runs[0].binding).toEqual({ epic: { key: "ALY-3", title: "Epic three" }, spec: { key: "ALY-7", title: "Spec seven" }, taskKey: "ALY-7.1", source: "skill" });
      expect(snap.runs[0].subagents[0].taskKey).toBe("ALY-7.1");
      expect(snap.specs.map((s) => s.key)).toEqual(["ALY-7"]);
    });

    const eventsFor = (taskSub = "c-1"): LiveEventRow[] => [
      { id: "ev-1", run_id: "r-1", kind: "sub_start", payload: { sub: taskSub, type: "allye:bridge-pilot", role: "pilot" }, occurred_at: minutesAgo(5), received_at: minutesAgo(5) },
      { id: "ev-2", run_id: "r-1", kind: "bind", payload: { source: "skill" }, occurred_at: minutesAgo(6), received_at: minutesAgo(6) },
      { id: "ev-3", run_id: "r-1", kind: "state", payload: { state: "working", from: "idle" }, occurred_at: minutesAgo(4), received_at: minutesAgo(4) },
    ];

    const hiddenCases: [string, Partial<World>, Partial<LiveRunRow>][] = [
      ["a team the user left", { specs: [spec()], readable: new Set() }, {}],
      ["a soft-deleted spec", { specs: [spec({ deleted_at: minutesAgo(1) })], readable: new Set() }, {}],
      ["a spec deleted for good (spec_id cleared)", { specs: [], readable: new Set() }, { spec_id: null, task_id: null }],
    ];

    it.each(hiddenCases)("hides %s with an identical body shape and null task keys", async (_label, over, runOver) => {
      const w = world({
        runs: [{ ...visibleRun, ...runOver }],
        subagents: [sub({ task_id: "tk-1" })],
        events: eventsFor(),
        taskRefs: refs,
        specTasks: [stask()],
        ...over,
      });
      const snap = await read(build(w).service);
      expect(snap.runs[0].binding).toEqual({ hidden: true });
      expect(snap.specs).toEqual([]);
      expect(snap.runs[0].subagents.every((s) => s.taskKey === null)).toBe(true);
      expect(snap.events.length).toBe(3);
      expect(snap.events.every((e) => e.taskKey === null)).toBe(true);
      expect(shape(snap)).toEqual(HIDDEN_SHAPE);
    });

    it("hides the task key of a subagent whose own task sits in an unreadable spec", async () => {
      const w = world({
        runs: [visibleRun],
        subagents: [sub({ task_id: "tk-x" })],
        taskRefs: [...refs, { id: "tk-x", key: "OTH-1.1", spec_id: "sp-other" }],
        specs: [spec(), spec({ id: "sp-other", key: "OTH-1", project: { key: "OTH", team_id: "team-9", deleted_at: null, team: { deleted_at: null } } })],
        specTasks: [stask()],
        readable: new Set(["sp-1"]),
      });
      const snap = await read(build(w).service);
      expect(snap.runs[0].subagents[0].taskKey).toBeNull();
      expect(snap.runs[0].binding).toMatchObject({ taskKey: "ALY-7.1" });
    });

    it("returns binding null for a run that never bound", async () => {
      expect((await read(build(world({ runs: [run()] })).service)).runs[0].binding).toBeNull();
    });

    it("resolves history task keys through the subagent of the same run", async () => {
      const w = world({
        runs: [visibleRun],
        subagents: [sub({ task_id: "tk-1" })],
        events: eventsFor("c-1"),
        taskRefs: refs,
        specs: [spec()],
        specTasks: [stask()],
        readable: new Set(["sp-1"]),
      });
      const byId = new Map((await read(build(w).service)).events.map((e) => [e.id, e]));
      expect(byId.get("ev-1")).toMatchObject({ kind: "sub_start", subType: "allye:bridge-pilot", taskKey: "ALY-7.1" });
      expect(byId.get("ev-2")).toMatchObject({ kind: "bind", taskKey: "ALY-7.1" });
    });
  });

  describe("spec tasks (BR-10, AC-03)", () => {
    it("returns status, blocked (cancelled resolved), dependsOn with statuses and prLinked", async () => {
      const w = world({
        runs: [run({ spec_id: "sp-1", binding_source: "mcp" })],
        specs: [spec()],
        readable: new Set(["sp-1"]),
        specTasks: [
          stask({ id: "a", key: "ALY-7.1", status: "done", pr_url: "https://example.test/pr/1" }),
          stask({ id: "b", key: "ALY-7.2", position: 1, depends_on: [{ depends_on: { key: "ALY-7.1", status: "done" } }, { depends_on: { key: "ALY-7.9", status: "cancelled" } }] }),
          stask({ id: "c", key: "ALY-7.3", position: 2, depends_on: [{ depends_on: { key: "ALY-8.1", status: "in_progress" } }] }),
        ],
      });
      const entry = (await read(build(w).service)).specs[0];
      expect(entry.prLinked).toBe(true);
      expect(entry.tasks.map((t) => [t.key, t.status, t.blocked])).toEqual([
        ["ALY-7.1", "done", false],
        ["ALY-7.2", "todo", false],
        ["ALY-7.3", "todo", true],
      ]);
      expect(entry.tasks[1].dependsOn).toEqual([
        { key: "ALY-7.1", status: "done" },
        { key: "ALY-7.9", status: "cancelled" },
      ]);
      expect(entry.apps).toEqual(["api"]);
    });

    it("is not prLinked without a pull request", async () => {
      const w = world({ runs: [run({ spec_id: "sp-1", binding_source: "mcp" })], specs: [spec()], readable: new Set(["sp-1"]), specTasks: [stask()] });
      expect((await read(build(w).service)).specs[0].prLinked).toBe(false);
    });
  });

  describe("BR-02 holds on its own (the helper is not trusted with teams)", () => {
    // The fake helper answers every spec as readable.
    const leftTeam = (over: Partial<World> = {}) =>
      world({
        runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })],
        subagents: [sub({ task_id: "tk-1" })],
        taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
        specs: [spec({ project: { key: "ALY", team_id: "team-left", deleted_at: null, team: { deleted_at: null } } })],
        specTasks: [stask()],
        readable: new Set(["sp-1"]),
        teamIds: ["team-1"],
        ...over,
      });

    it("hides a spec of a team the caller left even though the helper calls it readable", async () => {
      const snap = await read(build(leftTeam()).service);
      expect(snap.runs[0].binding).toEqual({ hidden: true });
      expect(snap.specs).toEqual([]);
      expect(snap.runs[0].subagents[0].taskKey).toBeNull();
    });

    it("still reads it with projects:manage", async () => {
      const snap = await read(build(leftTeam({ manage: true })).service);
      expect(snap.runs[0].binding).toMatchObject({ spec: { key: "ALY-7" } });
      expect(snap.specs).toHaveLength(1);
    });

    it("still reads a spec of a team the caller belongs to without manage", async () => {
      const snap = await read(build(leftTeam({ specs: [spec()] })).service);
      expect(snap.runs[0].binding).toMatchObject({ spec: { key: "ALY-7" } });
    });

    it("hides everything for a caller with no team and no manage", async () => {
      const snap = await read(build(leftTeam({ teamIds: [], specs: [spec()] })).service);
      expect(snap.runs[0].binding).toEqual({ hidden: true });
    });

    it("asks the manage permission once whatever the data", async () => {
      const a = build(leftTeam());
      await read(a.service);
      const b = build(world());
      await read(b.service);
      expect(a.calls.grantedActions).toHaveLength(1);
      expect(b.calls.grantedActions).toHaveLength(1);
    });
  });

  describe("returned text is validated like ingest (charset rules)", () => {
    it("returns invalid tool, subagent type, last tool and outcome code as null", async () => {
      const w = world({
        runs: [run({ current_tool: "bad tool!\n" })],
        subagents: [
          sub({ agent_type: "bad type with spaces", last_tool: "x".repeat(40), outcome_code: "Has-Caps", state: "ended", ended_at: minutesAgo(1) }),
        ],
      });
      const out = (await read(build(w).service)).runs[0];
      expect(out.tool).toBeNull();
      expect(out.subagents[0]).toMatchObject({ type: null, tool: null, outcomeCode: null });
    });

    it("keeps valid values, including an allye: tool and a snake_case outcome code", async () => {
      const w = world({
        runs: [run({ current_tool: "allye:tasks" })],
        subagents: [sub({ last_tool: "Bash", outcome_code: "tests_failed", state: "ended", ended_at: minutesAgo(1) })],
      });
      const out = (await read(build(w).service)).runs[0];
      expect(out.tool).toBe("allye:tasks");
      expect(out.subagents[0]).toMatchObject({ type: "allye:bridge-pilot", tool: "Bash", outcomeCode: "tests_failed" });
    });

    it("omits an invalid event subType by the same rule", async () => {
      const w = world({
        runs: [run()],
        events: [{ id: "e1", run_id: "r-1", kind: "sub_start", payload: { sub: "c-1", type: "not valid" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) }],
      });
      expect((await read(build(w).service)).events[0]).not.toHaveProperty("subType");
    });
  });

  describe("closed vocabularies and caps", () => {
    const ev = (over: Partial<LiveEventRow>): LiveEventRow => ({ id: "e", run_id: "r-1", kind: "state", payload: {}, occurred_at: minutesAgo(1), received_at: minutesAgo(1), ...over });

    it("drops an event of an unknown kind", async () => {
      const w = world({ runs: [run()], events: [ev({ id: "ok", payload: { state: "idle" } }), ev({ id: "bad", kind: "tool", payload: { tool: "Bash" } })] });
      expect((await read(build(w).service)).events.map((e) => e.id)).toEqual(["ok"]);
    });

    it("filters invalid gate tokens out of a gate event and omits gate when none is valid", async () => {
      const w = world({
        runs: [run()],
        events: [
          ev({ id: "g1", kind: "gates", payload: { gates: "SHIELD_CLEAR,EVIL,CI_PENDING" } }),
          ev({ id: "g2", kind: "gates", payload: { gates: "EVIL" } }),
        ],
      });
      const byId = new Map((await read(build(w).service)).events.map((e) => [e.id, e]));
      expect(byId.get("g1")?.gate).toBe("SHIELD_CLEAR,CI_PENDING");
      expect(byId.get("g2")).not.toHaveProperty("gate");
    });

    it("omits an unknown sub_stop outcome", async () => {
      const w = world({ runs: [run()], events: [ev({ id: "s", kind: "sub_stop", payload: { sub: "c-1", type: "allye:bridge-pilot", outcome: "great" } })] });
      expect((await read(build(w).service)).events[0]).not.toHaveProperty("outcome");
    });

    it("filters unknown gates out of the run's gates", async () => {
      const w = world({ runs: [run({ gates: ["CI_PENDING", "EVIL", 7] })] });
      expect((await read(build(w).service)).runs[0].gates).toEqual(["CI_PENDING"]);
    });

    it("caps events at 50 even if the repository returned more", async () => {
      const many = Array.from({ length: 80 }, (_, i) => ev({ id: `e-${i}`, payload: { state: "idle" } }));
      const w = world({ runs: [run()], events: many });
      const { service } = build(w);
      // the fake repository slices too; bypass it to prove the in-service cap
      (service as unknown as { repository: { findRecentEvents: () => Promise<LiveEventRow[]> } }).repository.findRecentEvents = async () => many;
      expect((await read(service)).events).toHaveLength(50);
    });

    it("maps an unknown role value to session and an unknown mode to null", async () => {
      const w = world({ runs: [run({ role: "admiral", bridge_mode: "warp" })] });
      expect((await read(build(w).service)).runs[0]).toMatchObject({ role: "session", mode: null });
    });
  });

  describe("constant query count (AC-14)", () => {
    function manyRuns(runs: number, tasks: number): World {
      const rs = Array.from({ length: runs }, (_, i) =>
        run({ id: `r-${i}`, spec_id: "sp-1", task_id: "tk-0", binding_source: "skill", role: "bridge", state: "idle" }),
      );
      return world({
        runs: rs,
        subagents: rs.map((r, i) => sub({ id: `s-${i}`, run_id: r.id, client_agent_id: `c-${i}`, task_id: `tk-${i % tasks}` })),
        events: rs.map((r, i) => ({ id: `ev-${i}`, run_id: r.id, kind: "state", payload: { state: "idle" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) })),
        taskRefs: Array.from({ length: tasks }, (_, i) => ({ id: `tk-${i}`, key: `ALY-7.${i}`, spec_id: "sp-1" })),
        specs: [spec()],
        readable: new Set(["sp-1"]),
        specTasks: Array.from({ length: tasks }, (_, i) =>
          stask({ id: `tk-${i}`, key: `ALY-7.${i}`, position: i, depends_on: i > 0 ? [{ depends_on: { key: `ALY-7.${i - 1}`, status: "todo" } }] : [] }),
        ),
      });
    }
    async function count(runs: number, tasks: number): Promise<number> {
      const { service, total } = build(manyRuns(runs, tasks));
      await read(service);
      return total();
    }

    it("runs the same number of queries for 5 and 20 runs", async () => {
      expect(await count(20, 10)).toBe(await count(5, 10));
    });

    it("runs the same number of queries for 10 and 100 tasks", async () => {
      expect(await count(5, 100)).toBe(await count(5, 10));
    });

    it("issues the same reads for no runs at all (permission read included)", async () => {
      expect(await count(0, 1)).toBe(await count(5, 10));
    });
  });

  describe("key sets (AC-15, D-01)", () => {
    it("serializes exactly the fields of D-01 for runs, subagents, specs, tasks and every event kind", async () => {
      const w = world({
        runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill", role: "bridge", bridge_mode: "mission", gates: ["CI_PENDING"] })],
        subagents: [sub({ task_id: "tk-1", outcome: "pass" })],
        taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
        specs: [spec()],
        specTasks: [stask({ depends_on: [{ depends_on: { key: "ALY-7.0", status: "done" } }] })],
        readable: new Set(["sp-1"]),
        events: [
          { id: "e1", run_id: "r-1", kind: "state", payload: { state: "working" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "e2", run_id: "r-1", kind: "sub_start", payload: { sub: "c-1", type: "allye:bridge-pilot" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "e3", run_id: "r-1", kind: "sub_stop", payload: { sub: "c-1", type: "allye:bridge-pilot", outcome: "pass" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "e4", run_id: "r-1", kind: "gates", payload: { gates: "CI_PENDING", count: 1 }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "e5", run_id: "r-1", kind: "bind", payload: { source: "skill", role: "bridge", mode: "mission" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
        ],
      });
      const snap = await read(build(w).service);
      const keys = (o: object) => Object.keys(o).sort();
      expect(keys(snap)).toEqual(["events", "runs", "serverTime", "specs"]);
      expect(keys(snap.runs[0])).toEqual(
        ["activity", "agentKind", "attention", "binding", "cwdBase", "label", "labelSource", "deviceName", "endReason", "endedAt", "gates", "id", "lastEventAt", "mode", "noteCode", "pr", "returnedCount", "role", "shortId", "specKeys", "stale", "startedAt", "state", "stateFlips", "stateSince", "subagents", "tool"].sort(),
      );
      expect(keys(snap.runs[0].binding as object)).toEqual(["epic", "source", "spec", "taskKey"]);
      expect(keys(snap.runs[0].subagents[0])).toEqual(["activity", "activityCount", "activityVerbs", "agentKey", "attempt", "checks", "desc", "endedAt", "findings", "gate", "id", "next", "outcome", "outcomeCode", "phase", "role", "segment", "startedAt", "state", "summary", "taskKey", "tool", "type"]);
      expect(keys(snap.specs[0])).toEqual(["apps", "epic", "key", "prLinked", "projectKey", "tasks", "title"]);
      expect(keys(snap.specs[0].tasks[0])).toEqual(["blocked", "dependsOn", "key", "position", "refs", "status", "title"]);
      expect(keys(snap.specs[0].tasks[0].dependsOn[0])).toEqual(["key", "status"]);
      const byKind = new Map(snap.events.map((e) => [e.id, keys(e)]));
      expect(byKind.get("e1")).toEqual(["at", "createdAt", "id", "kind", "runId", "state", "taskKey"]);
      expect(byKind.get("e2")).toEqual(["at", "createdAt", "id", "kind", "role", "runId", "subId", "subType", "taskKey"]);
      expect(byKind.get("e3")).toEqual(["at", "createdAt", "id", "kind", "outcome", "role", "runId", "subId", "subType", "taskKey"]);
      expect(byKind.get("e4")).toEqual(["at", "createdAt", "gate", "id", "kind", "runId", "taskKey"]);
      expect(byKind.get("e5")).toEqual(["at", "createdAt", "id", "kind", "runId", "taskKey"]);
      expect(snap.events.find((e) => e.id === "e4")?.kind).toBe("gate");
    });

    it("never copies an unknown payload key into an event", async () => {
      const w = world({
        runs: [run()],
        events: [{ id: "e1", run_id: "r-1", kind: "state", payload: { state: "working", secret: "LEAK", prompt: "LEAK" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) }],
      });
      expect(JSON.stringify(await read(build(w).service))).not.toContain("LEAK");
    });
  });
});

/** Recursive key shape of a snapshot, with value types, to prove two hidden cases serialize alike. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value === null) return "null";
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as object).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, shape(v)]));
  return typeof value;
}

const HIDDEN_SHAPE = shape({
  serverTime: "x",
  runs: [
    {
      id: "x", shortId: "x", agentKind: "x", deviceName: "x", role: "x", mode: null, state: "x", stateSince: "x", startedAt: "x", lastEventAt: "x",
      endedAt: null, endReason: null, stale: false, tool: "x", noteCode: null, attention: null, binding: { hidden: true }, gates: [], returnedCount: 0,
      specKeys: [], label: null, labelSource: null, cwdBase: null, stateFlips: 0, pr: null, activity: null,
      subagents: [
        { id: "x", agentKey: "x", segment: 0, type: "x", role: "x", taskKey: null, state: "x", outcome: null, outcomeCode: null, startedAt: "x", endedAt: null, tool: null, desc: null, summary: null, attempt: null, next: null, checks: null, findings: null, gate: null, activity: null, phase: null, activityCount: 0, activityVerbs: [] },
      ],
    },
  ],
  specs: [],
  events: [
    { id: "x", at: "x", createdAt: "x", runId: "x", kind: "x", subId: "x", role: "x", subType: "x", taskKey: null },
    { id: "x", at: "x", createdAt: "x", runId: "x", kind: "x", taskKey: null },
    { id: "x", at: "x", createdAt: "x", runId: "x", kind: "x", state: "x", taskKey: null },
  ],
});

describe("LiveReadService single reads for the live push (ALY-202.6)", () => {
  const boundWorld = (over: Partial<World> = {}): World =>
    world({
      runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })],
      specs: [spec()],
      readable: new Set(["sp-1"]),
      taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
      specTasks: [stask()],
      ...over,
    });

  it("readRun returns the D-01 run without subagents and scopes the read by tenant, user and run", async () => {
    const b = build(boundWorld({ subagents: [sub()] }));
    const out = await b.service.readRun({ tenantId: TENANT, userId: USER }, "r-1", NOW);
    expect(out).not.toBeNull();
    expect(Object.keys(out as object)).not.toContain("subagents");
    expect(out).toMatchObject({ id: "r-1", binding: { spec: { key: "ALY-7" }, taskKey: "ALY-7.1" } });
    expect(b.calls.findRun[0]).toEqual([TENANT, USER, "r-1"]);
  });

  it("readRun is null for a run that is not the principal's", async () => {
    const b = build(boundWorld());
    expect(await b.service.readRun({ tenantId: TENANT, userId: "someone-else" }, "r-1", NOW)).toBeNull();
    expect(await b.service.readRun({ tenantId: TENANT, userId: USER }, "missing", NOW)).toBeNull();
  });

  it("readRun returns a hidden binding and no attention leak when the spec is not readable", async () => {
    const b = build(boundWorld({ readable: new Set(), runs: [run({ role: "bridge", state: "idle", spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })] }));
    const out = await b.service.readRun({ tenantId: TENANT, userId: USER }, "r-1", NOW);
    expect(out).toMatchObject({ binding: { hidden: true }, attention: null });
  });

  it("readRun keeps the D-01 key set exact", async () => {
    const out = await build(boundWorld()).service.readRun({ tenantId: TENANT, userId: USER }, "r-1", NOW);
    expect(Object.keys(out as object).sort()).toEqual(
      ["activity", "agentKind", "attention", "binding", "cwdBase", "deviceName", "endReason", "endedAt", "gates", "id", "label", "labelSource", "lastEventAt", "mode", "noteCode", "pr", "returnedCount", "role", "shortId", "specKeys", "stale", "startedAt", "state", "stateFlips", "stateSince", "tool"],
    );
  });

  it("readSubagent returns the subagent with its task key, null task key when hidden, null when unknown", async () => {
    const withTask = sub({ id: "s-9", client_agent_id: "c-9", task_id: "tk-1" });
    const visible = await build(boundWorld({ subagents: [withTask] })).service.readSubagent({ tenantId: TENANT, userId: USER }, "r-1", "s-9", NOW);
    expect(visible).toMatchObject({ id: "s-9", taskKey: "ALY-7.1", state: "running" });
    expect(Object.keys(visible as object).sort()).toEqual(["activity", "activityCount", "activityVerbs", "agentKey", "attempt", "checks", "desc", "endedAt", "findings", "gate", "id", "next", "outcome", "outcomeCode", "phase", "role", "segment", "startedAt", "state", "summary", "taskKey", "tool", "type"]);
    const hidden = await build(boundWorld({ subagents: [withTask], readable: new Set() })).service.readSubagent({ tenantId: TENANT, userId: USER }, "r-1", "s-9", NOW);
    expect(hidden).toMatchObject({ id: "s-9", taskKey: null });
    expect(await build(boundWorld({ subagents: [withTask] })).service.readSubagent({ tenantId: TENANT, userId: USER }, "r-1", "nope", NOW)).toBeNull();
  });

  it("readEvent returns the event, null task key when hidden, null when unknown or foreign", async () => {
    const ev: LiveEventRow = { id: "ev-1", run_id: "r-1", kind: "bind", payload: {}, occurred_at: minutesAgo(1), received_at: minutesAgo(1) };
    const visible = await build(boundWorld({ events: [ev] })).service.readEvent({ tenantId: TENANT, userId: USER }, "r-1", "ev-1", NOW);
    expect(visible).toMatchObject({ id: "ev-1", runId: "r-1", kind: "bind", taskKey: "ALY-7.1" });
    const hidden = await build(boundWorld({ events: [ev], readable: new Set() })).service.readEvent({ tenantId: TENANT, userId: USER }, "r-1", "ev-1", NOW);
    expect(hidden).toMatchObject({ taskKey: null });
    expect(Object.keys(visible as object).sort()).toEqual(["at", "createdAt", "id", "kind", "runId", "taskKey"]);
    const gate: LiveEventRow = { id: "ev-2", run_id: "r-1", kind: "gates", payload: { gates: "SHIELD_CLEAR" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) };
    const g = await build(boundWorld({ events: [gate] })).service.readEvent({ tenantId: TENANT, userId: USER }, "r-1", "ev-2", NOW);
    expect(Object.keys(g as object).sort()).toEqual(["at", "createdAt", "gate", "id", "kind", "runId", "taskKey"]);
    expect(await build(boundWorld({ events: [ev] })).service.readEvent({ tenantId: TENANT, userId: USER }, "r-1", "zz", NOW)).toBeNull();
    expect(await build(boundWorld({ events: [ev] })).service.readEvent({ tenantId: TENANT, userId: "other" }, "r-1", "ev-1", NOW)).toBeNull();
  });
});

describe("LiveReadService.canReadSpec (ALY-202.7, BR-02 at emit time)", () => {
  const can = (w: World, row: LiveSpecRow = spec()) => build(w).service.canReadSpec({ tenantId: TENANT, userId: USER }, row);

  it("is true for a spec of the caller's own team that the access rule allows", async () => {
    expect(await can(world({ specs: [spec()], readable: new Set(["sp-1"]), teamIds: ["team-1"] }))).toBe(true);
  });

  it("is false when the caller belongs to no team", async () => {
    expect(await can(world({ specs: [spec()], readable: new Set(["sp-1"]), teamIds: [] }))).toBe(false);
  });

  it("is false for a spec of a team the caller left, unless projects:manage is held", async () => {
    const left = world({ specs: [spec()], readable: new Set(["sp-1"]), teamIds: ["team-2"] });
    expect(await can(left)).toBe(false);
    expect(await can({ ...left, manage: true })).toBe(true);
  });

  it("is false when the access rule denies it, even for the right team", async () => {
    expect(await can(world({ specs: [spec()], readable: new Set(), teamIds: ["team-1"] }))).toBe(false);
  });

  it("reads membership and permissions on every call (nothing cached)", async () => {
    const b = build(world({ specs: [spec()], readable: new Set(["sp-1"]) }));
    await b.service.canReadSpec({ tenantId: TENANT, userId: USER }, spec());
    await b.service.canReadSpec({ tenantId: TENANT, userId: USER }, spec());
    expect(b.calls.findTeamIds).toHaveLength(2);
    expect(b.calls.grantedActions).toHaveLength(2);
  });
});

describe("ALY-216 BR-03: readToolTarget, one scoped query for live.tool", () => {
  const R = "33333333-3333-4333-8333-333333333333";
  const S = "44444444-4444-4444-8444-444444444444";
  function setupTool(found: { id: string } | null) {
    const findFirst = jest.fn(async (_args: unknown) => found);
    const prisma = { agentRun: { findFirst } };
    const repository = new LiveRepository(prisma as any);
    const other = jest.fn();
    const service = new LiveReadService(repository, { readableSpecIds: other } as any, { grantedActions: other } as any);
    return { service, findFirst, other };
  }

  it("AC-06: scopes the main-session check by tenant, user and run, open only, in one query", async () => {
    const { service, findFirst, other } = setupTool({ id: R });
    expect(await service.readToolTarget({ tenantId: TENANT, userId: USER }, R, null)).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0]).toEqual({
      where: { tenant_id: TENANT, user_id: USER, id: R, ended_at: null, state: { not: "ended" } },
      select: { id: true },
    });
    expect(other).not.toHaveBeenCalled();
  });

  it("AC-06: adds the subagent of that run (same tenant) to the same query when an id is given", async () => {
    const { service, findFirst } = setupTool({ id: R });
    expect(await service.readToolTarget({ tenantId: TENANT, userId: USER }, R, S)).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0]).toEqual({
      where: {
        tenant_id: TENANT,
        user_id: USER,
        id: R,
        ended_at: null,
        state: { not: "ended" },
        subagents: { some: { id: S, tenant_id: TENANT } },
      },
      select: { id: true },
    });
  });

  it("AC-06: is false when nothing matches (foreign, ended or missing run, subagent of another run) or the row is another run", async () => {
    expect(await setupTool(null).service.readToolTarget({ tenantId: TENANT, userId: USER }, R, S)).toBe(false);
    expect(await setupTool({ id: "other" }).service.readToolTarget({ tenantId: TENANT, userId: USER }, R, null)).toBe(false);
  });
});

describe("LiveReadService ALY-257.5: crew-step texts, chips and session specs", () => {
  const OWNER = { tenantId: TENANT, userId: USER, interactive: true };
  const readAs = (service: LiveReadService, principal: { tenantId: string; userId: string; interactive?: boolean } = OWNER) =>
    service.read(principal, NOW);
  const on = () => ({ textsAllowed: jest.fn().mockResolvedValue(true) });
  const DESC = "implement the login form validation";
  const SUMMARY = "all checks pass and the form validates";
  const done = (over: Partial<LiveSubagentRow> = {}) =>
    sub({
      state: "ended", outcome: "pass", ended_at: minutesAgo(2), task_id: "tk-1", description: DESC, summary: SUMMARY, attempt: 1, next_step: "watcher",
      checks_ok: 7, checks_run: 8, find_critical: 0, find_high: 1, find_medium: 2, find_low: 3, find_info: 4, gate: "SHIELD_CLEAR", outcome_code: "returned", ...over,
    });
  const bound = (over: Partial<World> = {}): World =>
    world({
      runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })],
      subagents: [done()],
      taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
      specs: [spec()],
      specTasks: [stask({ refs: ["AC-01", "BR-02"] })],
      readable: new Set(["sp-1"]),
      ...over,
    });

  describe("subagent fields (AC-01, AC-02, D-06)", () => {
    it("returns desc, summary and the chips re-nested for the owner's interactive session", async () => {
      const out = (await readAs(build(bound(), on()).service)).runs[0].subagents[0];
      expect(out).toMatchObject({
        desc: DESC, summary: SUMMARY, attempt: 1, next: "watcher", gate: "SHIELD_CLEAR", taskKey: "ALY-7.1", outcomeCode: "returned",
        checks: { ok: 7, run: 8 }, findings: { critical: 0, high: 1, medium: 2, low: 3, info: 4 },
      });
    });

    it("re-scrubs on read: a text stored before a rule existed never leaves raw", async () => {
      const raw = "deploy with token sk-abcdefghijklmnopqrstuvwxyz0123 now please";
      const w = bound({ subagents: [done({ description: raw })] });
      const out = (await readAs(build(w, on()).service)).runs[0].subagents[0];
      expect(JSON.stringify(out)).not.toContain("sk-abcdefghijklmnop");
    });

    it("nulls an all-or-nothing chip whose counters are partly missing or out of range, and an unknown next/gate", async () => {
      const w = bound({ subagents: [done({ checks_run: null, find_info: 100, next_step: "teleport", gate: "EVIL", attempt: 3 })] });
      const out = (await readAs(build(w, on()).service)).runs[0].subagents[0];
      expect(out).toMatchObject({ checks: null, findings: null, next: null, gate: null, attempt: null });
    });

    it("keeps four-byte texts of 140 code points whole", async () => {
      const text = "\u{20000}\u{20000}\u{20000}\u{20000} ".repeat(28).trimEnd();
      const w = bound({ subagents: [done({ description: text, summary: text })] });
      const out = (await readAs(build(w, on()).service)).runs[0].subagents[0];
      expect([...(out.desc as string)].length).toBeLessThanOrEqual(140);
      expect(out.desc).toBe(text);
      expect(out.summary).toBe(text);
    });
  });

  describe("who sees texts (AC-16, D-26, D-23)", () => {
    it("gives a non-interactive principal (PAT, MCP, hook, teammate token) structured fields only, and never asks the setting", async () => {
      const texts = on();
      for (const principal of [{ tenantId: TENANT, userId: USER }, { tenantId: TENANT, userId: USER, interactive: false }]) {
        const out = (await readAs(build(bound(), texts).service, principal)).runs[0].subagents[0];
        expect(out).toMatchObject({ desc: null, summary: null, attempt: 1, next: "watcher", checks: { ok: 7, run: 8 }, taskKey: "ALY-7.1" });
      }
      expect(texts.textsAllowed).not.toHaveBeenCalled();
    });

    it("nulls texts, keeps chips, when the owner turned Detailed Live off", async () => {
      const off = { textsAllowed: jest.fn().mockResolvedValue(false) };
      const out = (await readAs(build(bound(), off).service)).runs[0].subagents[0];
      expect(out).toMatchObject({ desc: null, summary: null, attempt: 1, checks: { ok: 7, run: 8 } });
      expect(off.textsAllowed).toHaveBeenCalledWith(USER);
    });

    it("fails closed when the settings lookup throws", async () => {
      const broken = { textsAllowed: jest.fn().mockRejectedValue(new Error("db down")) };
      const out = (await readAs(build(bound(), broken).service)).runs[0].subagents[0];
      expect(out).toMatchObject({ desc: null, summary: null });
    });

    it("asks the setting once per read whatever the number of runs", async () => {
      const texts = on();
      const w = bound({ runs: [run({ id: "r-1" }), run({ id: "r-2" }), run({ id: "r-3" })] });
      await readAs(build(w, texts).service);
      expect(texts.textsAllowed).toHaveBeenCalledTimes(1);
    });

    it("nulls the texts, the chips and the task key of a step whose task sits in an unreadable spec", async () => {
      const w = bound({
        subagents: [done({ task_id: "tk-x" })],
        taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }, { id: "tk-x", key: "OTH-1.1", spec_id: "sp-other" }],
        specs: [spec(), spec({ id: "sp-other", key: "OTH-1", project: { key: "OTH", team_id: "team-9", deleted_at: null, team: { deleted_at: null } } })],
      });
      const out = (await readAs(build(w, on()).service)).runs[0].subagents[0];
      expect(out).toMatchObject({ taskKey: null, desc: null, summary: null, attempt: null, next: null, checks: null, findings: null, gate: null });
      expect(JSON.stringify(out)).not.toContain(DESC);
    });

    it("nulls the texts of every step of a run whose binding is hidden", async () => {
      const w = bound({ readable: new Set() });
      const out = (await readAs(build(w, on()).service)).runs[0].subagents[0];
      expect(out).toMatchObject({ taskKey: null, desc: null, summary: null, checks: null });
    });

    it("returns the same through readSubagent (the live.subagent.updated body)", async () => {
      const b = build(bound(), on());
      const owner = await b.service.readSubagent(OWNER, "r-1", "s-1", NOW);
      expect(owner).toMatchObject({ desc: DESC, summary: SUMMARY });
      const pat = await b.service.readSubagent({ tenantId: TENANT, userId: USER }, "r-1", "s-1", NOW);
      expect(pat).toMatchObject({ desc: null, summary: null, checks: { ok: 7, run: 8 } });
    });
  });

  describe("step segments (ALY-262.7 AC-09, D-05, D-16): id, agentKey and segment", () => {
    const seg0 = () => sub({ id: "s-a0", client_agent_id: "c-1", segment: 0, state: "ended", outcome: "pass", started_at: minutesAgo(10), ended_at: minutesAgo(5), summary: SUMMARY });
    const seg1 = () => sub({ id: "s-a1", client_agent_id: "c-1", segment: 1, state: "running", started_at: minutesAgo(3), ended_at: null });
    const evOf = (id: string, kind: "sub_start" | "sub_stop", at: number): LiveEventRow => ({
      id, run_id: "r-1", kind, payload: { sub: "c-1", type: "allye:bridge-pilot" }, occurred_at: minutesAgo(at), received_at: minutesAgo(at),
    });

    it("serves every segment as its own item with the row id, the agent key and the segment", async () => {
      const snap = await readAs(build(bound({ subagents: [seg0(), seg1()] }), on()).service);
      expect(snap.runs[0].subagents.map((x) => [x.id, x.agentKey, x.segment, x.state])).toEqual([
        ["s-a0", "c-1", 0, "ended"],
        ["s-a1", "c-1", 1, "running"],
      ]);
      expect(snap.runs[0].returnedCount).toBe(1);
    });

    it("readSubagent names the segment row asked for (the live.subagent.updated body)", async () => {
      const b = build(bound({ subagents: [seg0(), seg1()] }), on());
      expect(await b.service.readSubagent(OWNER, "r-1", "s-a0", NOW)).toMatchObject({ id: "s-a0", agentKey: "c-1", segment: 0 });
      expect(await b.service.readSubagent(OWNER, "r-1", "s-a1", NOW)).toMatchObject({ id: "s-a1", agentKey: "c-1", segment: 1 });
    });

    it("joins a history row to the segment that had started by its time, never always the newest or the oldest", async () => {
      const events = [evOf("e-s0", "sub_start", 10), evOf("e-x0", "sub_stop", 5), evOf("e-s1", "sub_start", 3)];
      const snap = await readAs(build(bound({ subagents: [seg0(), seg1()], events }), on()).service);
      const byId = new Map(snap.events.map((e) => [e.id, e]));
      expect(byId.get("e-s0")).toMatchObject({ subId: "s-a0" });
      expect(byId.get("e-x0")).toMatchObject({ subId: "s-a0", summary: SUMMARY });
      expect(byId.get("e-s1")).toMatchObject({ subId: "s-a1" });
    });

    it("an old payload shape (segment 0 row only) still joins by client id", async () => {
      const snap = await readAs(build(bound({ subagents: [sub({ segment: 0 })], events: [evOf("e-1", "sub_start", 5)] }), on()).service);
      expect(snap.events.find((e) => e.id === "e-1")).toMatchObject({ subId: "s-1" });
      expect(snap.runs[0].subagents[0]).toMatchObject({ agentKey: "c-1", segment: 0 });
    });
  });

  describe("events (AC-01, AC-02, D-06): one shape for the snapshot, the push and the page", () => {
    const evs = (): LiveEventRow[] => [
      { id: "e-start", run_id: "r-1", kind: "sub_start", payload: { sub: "c-1", type: "allye:bridge-pilot", role: "pilot" }, occurred_at: minutesAgo(5), received_at: minutesAgo(5) },
      { id: "e-stop", run_id: "r-1", kind: "sub_stop", payload: { sub: "c-1", type: "allye:bridge-pilot", outcome: "pass" }, occurred_at: minutesAgo(2), received_at: minutesAgo(2) },
    ];

    it("puts desc on sub_start and summary plus chips on sub_stop, with subId, role and outcomeCode", async () => {
      const snap = await readAs(build(bound({ events: evs() }), on()).service);
      const byId = new Map(snap.events.map((e) => [e.id, e]));
      expect(byId.get("e-start")).toMatchObject({ kind: "sub_start", subId: "s-1", role: "pilot", desc: DESC, taskKey: "ALY-7.1" });
      expect(byId.get("e-start")).not.toHaveProperty("summary");
      expect(byId.get("e-start")).not.toHaveProperty("checks");
      expect(byId.get("e-stop")).toMatchObject({
        kind: "sub_stop", outcome: "pass", outcomeCode: "returned", summary: SUMMARY, attempt: 1, next: "watcher",
        checks: { ok: 7, run: 8 }, findings: { critical: 0, high: 1, medium: 2, low: 3, info: 4 },
      });
      expect(byId.get("e-stop")).not.toHaveProperty("desc");
    });

    it("gives the push and the page the same event body (readEvent equals the snapshot entry)", async () => {
      const w = bound({ events: evs() });
      const snap = await readAs(build(w, on()).service);
      const one = await build(w, on()).service.readEvent(OWNER, "r-1", "e-stop", NOW);
      expect(one).toEqual(snap.events.find((e) => e.id === "e-stop"));
    });

    it("drops texts but keeps chips for a non-interactive principal, and drops both when the step is unreadable", async () => {
      const pat = await readAs(build(bound({ events: evs() }), on()).service, { tenantId: TENANT, userId: USER });
      const stop = pat.events.find((e) => e.id === "e-stop");
      expect(stop).toMatchObject({ attempt: 1, checks: { ok: 7, run: 8 } });
      expect(stop).not.toHaveProperty("summary");
      expect(pat.events.find((e) => e.id === "e-start")).not.toHaveProperty("desc");
      const hidden = await readAs(build(bound({ events: evs(), readable: new Set() }), on()).service);
      for (const e of hidden.events) {
        expect(e).not.toHaveProperty("desc");
        expect(e).not.toHaveProperty("summary");
        expect(e).not.toHaveProperty("checks");
        expect(e.taskKey).toBeNull();
      }
    });

    it("never carries a chip or a text from a history payload", async () => {
      const w = bound({
        subagents: [sub({ task_id: "tk-1" })],
        events: [{ id: "e-stop", run_id: "r-1", kind: "sub_stop", payload: { sub: "c-1", summary: "LEAKED-TEXT", checks: { ok: 1 } }, occurred_at: minutesAgo(2), received_at: minutesAgo(2) }],
      });
      const snap = await readAs(build(w, on()).service);
      expect(JSON.stringify(snap)).not.toContain("LEAKED-TEXT");
      expect(snap.events[0]).not.toHaveProperty("checks");
    });

    it("returns task rows with from/to only for a task of a readable spec", async () => {
      const w = bound({
        events: [
          { id: "t-ok", run_id: "r-1", kind: "task", payload: { task: "ALY-7.1", from: "todo", to: "in_progress" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "t-foreign", run_id: "r-1", kind: "task", payload: { task: "OTH-1.1", from: "todo", to: "done" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
          { id: "t-bad", run_id: "r-1", kind: "task", payload: { task: "not a key" }, occurred_at: minutesAgo(1), received_at: minutesAgo(1) },
        ],
      });
      const events = (await readAs(build(w, on()).service)).events;
      expect(events).toEqual([expect.objectContaining({ id: "t-ok", kind: "task", taskKey: "ALY-7.1", from: "todo", to: "in_progress" })]);
    });
  });

  describe("session specs (AC-08, AC-15, D-12)", () => {
    const sp = (n: number, over: Partial<LiveSpecRow> = {}) => spec({ id: `sp-${n}`, key: `ALY-${n}`, ...over });
    const seen = (n: number, minutes: number): LiveRunSpecRow => ({ run_id: "r-1", spec_id: `sp-${n}`, last_seen_at: minutesAgo(minutes) });
    const many = (over: Partial<World> = {}): World =>
      world({
        runs: [run({ spec_id: "sp-5", binding_source: "skill" })],
        specs: [1, 2, 3, 4, 5].map((n) => sp(n)),
        readable: new Set(["sp-1", "sp-2", "sp-3", "sp-4", "sp-5"]),
        specTasks: [stask({ id: "a", spec_id: "sp-5", key: "ALY-5.1", refs: ["AC-01"] }), stask({ id: "b", spec_id: "sp-2", key: "ALY-2.1" })],
        ...over,
      });

    it("orders by last touch descending, ignoring the bound spec unless tied (BR-01)", async () => {
      const w = many({ runSpecs: [seen(5, 50), seen(1, 10), seen(2, 3), seen(3, 3), seen(4, 20)] });
      expect((await readAs(build(w).service)).runs[0].specKeys).toEqual(["ALY-2", "ALY-3", "ALY-1", "ALY-4", "ALY-5"]);
    });

    it("puts the spec touched last first even when another spec is bound", async () => {
      const w = many({ runSpecs: [seen(5, 30), seen(1, 1)] });
      expect((await readAs(build(w).service)).runs[0].specKeys[0]).toBe("ALY-1");
    });

    it("breaks a last-touch tie with the bound spec, then the key", async () => {
      const w = many({ runSpecs: [seen(1, 4), seen(2, 4), seen(5, 4), seen(3, 9)] });
      expect((await readAs(build(w).service)).runs[0].specKeys).toEqual(["ALY-5", "ALY-1", "ALY-2", "ALY-3"]);
    });

    it("lists the bound spec without an agent_run_specs row last, and each spec once", async () => {
      const w = many({ runSpecs: [seen(1, 1), seen(1, 1)] });
      expect((await readAs(build(w).service)).runs[0].specKeys).toEqual(["ALY-1", "ALY-5"]);
    });

    it("lists at most 8 keys", async () => {
      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      const w = many({ specs: ids.map((n) => sp(n)), readable: new Set(ids.map((n) => `sp-${n}`)), runSpecs: ids.map((n) => seen(n, n)) });
      const keys = (await readAs(build(w).service)).runs[0].specKeys;
      expect(keys).toHaveLength(8);
      expect(keys).toEqual(["ALY-1", "ALY-2", "ALY-3", "ALY-4", "ALY-5", "ALY-6", "ALY-7", "ALY-8"]);
    });

    it("omits an unreadable spec from specKeys and from specs[]", async () => {
      const w = many({ readable: new Set(["sp-5", "sp-2"]), runSpecs: [seen(1, 1), seen(2, 2)] });
      const snap = await readAs(build(w).service);
      expect(snap.runs[0].specKeys).toEqual(["ALY-2", "ALY-5"]);
      expect(snap.specs.map((s) => s.key)).toEqual(["ALY-2", "ALY-5"]);
    });

    it("returns specs[] with projectKey and task refs (anchors only, at most 12)", async () => {
      const refs = [...Array.from({ length: 14 }, (_, i) => `AC-${i + 1}`), "not an anchor", "<script>"];
      const w = many({ runSpecs: [seen(2, 1)], specTasks: [stask({ id: "a", spec_id: "sp-5", key: "ALY-5.1", refs })] });
      const spec5 = (await readAs(build(w).service)).specs.find((s) => s.key === "ALY-5");
      expect(spec5?.projectKey).toBe("ALY");
      expect(spec5?.tasks[0].refs).toEqual(Array.from({ length: 12 }, (_, i) => `AC-${i + 1}`));
    });

    it("bounds the tasks per spec and still computes prLinked on all of them", async () => {
      const tasks = Array.from({ length: 130 }, (_, i) => stask({ id: `t${i}`, spec_id: "sp-5", key: `ALY-5.${i}`, position: i, pr_url: i === 129 ? "https://example.test/pr/1" : null }));
      const spec5 = (await readAs(build(many({ specTasks: tasks })).service)).specs[0];
      expect(spec5.tasks).toHaveLength(100);
      expect(spec5.prLinked).toBe(true);
    });

    it("lists backfilled specs (first_seen = last_seen, the migration shape) in specKeys (AC-15)", async () => {
      const backfilled: LiveRunSpecRow[] = [{ run_id: "r-1", spec_id: "sp-5", last_seen_at: minutesAgo(30) }];
      const w = many({ runSpecs: backfilled });
      expect((await readAs(build(w).service)).runs[0].specKeys).toEqual(["ALY-5"]);
    });

    it("readRun carries specKeys too (live.run.updated)", async () => {
      const out = await build(many({ runSpecs: [seen(2, 1)] })).service.readRun(OWNER, "r-1", NOW);
      expect(out?.specKeys).toEqual(["ALY-2", "ALY-5"]);
    });

    it("asks one batched run-spec read whatever the number of runs", async () => {
      const a = build(many({ runs: [run({ id: "r-1" }), run({ id: "r-2" }), run({ id: "r-3" })] }));
      await readAs(a.service);
      expect(a.calls.findRunSpecs).toHaveLength(1);
    });
  });
});

describe("LiveReadService ALY-262.5: step activity and session label fields (AC-05, AC-08)", () => {
  const OWNER = { tenantId: TENANT, userId: USER, interactive: true };
  const on = () => ({ textsAllowed: jest.fn().mockResolvedValue(true) });
  const off = () => ({ textsAllowed: jest.fn().mockResolvedValue(false) });
  const at = (n: number) => `2026-10-23T11:${String(n).padStart(2, "0")}:00.000Z`;
  const stored = (items: Array<{ at: string; text: string }>) => ({ items, verbs: [{ verb: "Read", n: items.length }] });
  const labelled = (over: Partial<LiveRunRow> = {}) => run({ label: "Auth refactor", label_source: "explicit", cwd_base: "allye-api", ...over });

  it("AC-05: serves each step's activity as [{at, text}] oldest to newest, never the verbs", async () => {
    const items = [
      { at: at(1), text: "Read live.service.ts" },
      { at: at(2), text: "Find files" },
      { at: at(3), text: "Run the unit tests for the login form" },
    ];
    const w = world({ runs: [run()], subagents: [sub({ activity: stored(items) })] });
    const out = (await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0];
    expect(out.activity).toEqual(items);
    expect(JSON.stringify(out)).not.toContain("verbs");
  });

  it("AC-05: serves at most the newest 50 and drops malformed items", async () => {
    const items = Array.from({ length: 60 }, (_v, i) => ({ at: at(i), text: `Read file number ${i} now` }));
    const bad = [{ at: "yesterday", text: "Read a file" }, { at: at(1), text: 7 }, null, { at: at(2) }];
    const w = world({ runs: [run()], subagents: [sub({ activity: { items: [...bad, ...items], verbs: [] } })] });
    const out = (await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0].activity as Array<{ at: string; text: string }>;
    expect(out).toHaveLength(50);
    expect(out[0].text).toBe("Read file number 10 now");
    expect(out[49].text).toBe("Read file number 59 now");
  });

  it("AC-05: an empty or absent trail is [] with texts on, and every shape of garbage is []", async () => {
    for (const activity of [null, {}, { items: "x" }, [], 5]) {
      const w = world({ runs: [run()], subagents: [sub({ activity })] });
      expect((await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0].activity).toEqual([]);
    }
  });

  it.each([
    ["Detailed Live off", off(), OWNER],
    ["a non-interactive principal", on(), { tenantId: TENANT, userId: USER, interactive: false }],
  ])("AC-05, AC-08: %s serves activity and the label fields as null", async (_n, texts, principal) => {
    const w = world({ runs: [labelled()], subagents: [sub({ activity: stored([{ at: at(1), text: "Read live.service.ts" }]) })] });
    const out = (await build(w, texts).service.read(principal, NOW)).runs[0];
    expect(out.subagents[0].activity).toBeNull();
    expect([out.label, out.labelSource, out.cwdBase]).toEqual([null, null, null]);
  });

  it("AC-05: a step whose binding the caller cannot read gets no activity", async () => {
    const w = world({ runs: [run({ spec_id: "sp-1", binding_source: "skill" })], subagents: [sub({ activity: stored([{ at: at(1), text: "Read a file" }]) })], specs: [spec()], readable: new Set() });
    expect((await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0].activity).toBeNull();
  });

  it("AC-08: serves label, labelSource and cwdBase on the run when texts are allowed", async () => {
    const out = (await build(world({ runs: [labelled()] }), on()).service.read(OWNER, NOW)).runs[0];
    expect([out.label, out.labelSource, out.cwdBase]).toEqual(["Auth refactor", "explicit", "allye-api"]);
  });

  it("AC-08: null when absent, an unknown source or a cwd with a separator is not served", async () => {
    const a = (await build(world({ runs: [run()] }), on()).service.read(OWNER, NOW)).runs[0];
    expect([a.label, a.labelSource, a.cwdBase]).toEqual([null, null, null]);
    const b = (await build(world({ runs: [labelled({ label_source: "robot", cwd_base: "a/b" })] }), on()).service.read(OWNER, NOW)).runs[0];
    expect([b.label, b.labelSource, b.cwdBase]).toEqual(["Auth refactor", null, null]);
  });

  it("AC-08: the single run read for the live push (readRun) carries the label fields", async () => {
    const out = await build(world({ runs: [labelled({ id: "r-1" })] }), on()).service.readRun(OWNER, "r-1", NOW);
    expect(out).toMatchObject({ label: "Auth refactor", labelSource: "explicit", cwdBase: "allye-api" });
  });

  it("AC-05: a foreign run id reads as not found (readRun, readSubagent)", async () => {
    const w = world({ runs: [labelled({ id: "r-1" })], subagents: [sub()] });
    const { service } = build(w, on());
    const foreign = { tenantId: TENANT, userId: "u-2", interactive: true };
    expect(await service.readRun(foreign, "r-1", NOW)).toBeNull();
    expect(await service.readSubagent(foreign, "r-1", "s-1", NOW)).toBeNull();
  });
});

describe("LiveReadService.readEventsPage (ALY-257.7, AC-10, D-08, BR-04)", () => {
  const OWNER = { tenantId: TENANT, userId: USER, interactive: true };
  const on = () => ({ textsAllowed: jest.fn().mockResolvedValue(true) });
  const ev = (id: string, at: Date, over: Partial<LiveEventRow> = {}): LiveEventRow => ({
    id, run_id: "r-1", kind: "state", payload: { state: "working" }, occurred_at: at, received_at: at, ...over,
  });
  const manyEvents = (n: number): LiveEventRow[] =>
    Array.from({ length: n }, (_, i) => ev(`e-${String(i).padStart(3, "0")}`, new Date(NOW.getTime() - (n - i) * 1000)));
  const page = (w: World, query: { before?: string; limit?: number } = {}, principal = OWNER, texts: { textsAllowed: jest.Mock } | undefined = on()) =>
    build(w, texts).service.readEventsPage(principal, "r-1", query, NOW);
  const worldWith = (events: LiveEventRow[], over: Partial<World> = {}) => world({ runs: [run()], events, ...over });
  const cursorOf = (body: unknown) => Buffer.from(JSON.stringify(body)).toString("base64url");
  const notFound = { status: 404, response: { code: "RUN_NOT_FOUND" } };

  async function failure(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error) {
      const e = error as { getStatus(): number; getResponse(): unknown };
      return { status: e.getStatus(), response: e.getResponse() };
    }
    throw new Error("expected a rejection");
  }

  it("returns newest first, default 50, with nextBefore when more remain", async () => {
    const out = await page(worldWith(manyEvents(60)));
    expect(out.events).toHaveLength(50);
    expect(out.events[0].id).toBe("e-059");
    expect(out.events[49].id).toBe("e-010");
    expect(typeof out.nextBefore).toBe("string");
  });

  it("walks every row once across pages and ends with nextBefore null", async () => {
    const w = worldWith(manyEvents(25));
    const seen: string[] = [];
    let before: string | undefined;
    let pages = 0;
    for (;;) {
      const out = await page(w, { before, limit: 10 });
      seen.push(...out.events.map((e) => e.id));
      pages += 1;
      if (out.nextBefore === null) break;
      before = out.nextBefore;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(manyEvents(25).map((e) => e.id).reverse());
  });

  it("an exact multiple of the limit ends with nextBefore null on the last page", async () => {
    const out = await page(worldWith(manyEvents(10)), { limit: 10 });
    expect(out.events).toHaveLength(10);
    expect(out.nextBefore).toBeNull();
  });

  it("is stable when the row the cursor names was deleted between pages", async () => {
    const w = worldWith(manyEvents(6));
    const first = await page(w, { limit: 2 });
    expect(first.events.map((e) => e.id)).toEqual(["e-005", "e-004"]);
    w.events = w.events.filter((e) => e.id !== "e-004");
    const second = await page(w, { before: first.nextBefore as string, limit: 2 });
    expect(second.events.map((e) => e.id)).toEqual(["e-003", "e-002"]);
  });

  it("is stable when three rows share one creation time (tie broken by id, no skip, no repeat)", async () => {
    const same = new Date(NOW.getTime() - 5000);
    const w = worldWith([ev("e-a", same), ev("e-b", same), ev("e-c", same), ev("e-old", new Date(same.getTime() - 1000))]);
    const first = await page(w, { limit: 1 });
    expect(first.events.map((e) => e.id)).toEqual(["e-c"]);
    const second = await page(w, { before: first.nextBefore as string, limit: 1 });
    expect(second.events.map((e) => e.id)).toEqual(["e-b"]);
    w.events = w.events.filter((e) => e.id !== "e-b");
    const third = await page(w, { before: second.nextBefore as string, limit: 5 });
    expect(third.events.map((e) => e.id)).toEqual(["e-a", "e-old"]);
    expect(third.nextBefore).toBeNull();
  });

  it("uses the same event bodies as the snapshot (toEvent): sub_stop carries summary and re-nested chips", async () => {
    const w = world({
      runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })],
      subagents: [sub({ state: "ended", outcome: "pass", ended_at: minutesAgo(2), task_id: "tk-1", summary: "all checks pass and the form validates", checks_ok: 7, checks_run: 8, find_critical: 0, find_high: 1, find_medium: 2, find_low: 3, find_info: 4 })],
      taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
      specs: [spec()],
      specTasks: [stask()],
      readable: new Set(["sp-1"]),
      events: [ev("e-stop", minutesAgo(2), { kind: "sub_stop", payload: { sub: "c-1", type: "allye:bridge-pilot", outcome: "pass" } })],
    });
    const snap = await build(w, on()).service.read(OWNER, NOW);
    const out = await page(w);
    expect(out.events).toEqual(snap.events);
    expect(out.events[0]).toMatchObject({ summary: "all checks pass and the form validates", checks: { ok: 7, run: 8 }, taskKey: "ALY-7.1" });
  });

  it("drops task rows of unreadable tasks and nulls texts of an unreadable spec", async () => {
    const w = world({
      runs: [run({ spec_id: "sp-1", task_id: "tk-1", binding_source: "skill" })],
      subagents: [sub({ task_id: "tk-1", description: "implement the login form validation" })],
      taskRefs: [{ id: "tk-1", key: "ALY-7.1", spec_id: "sp-1" }],
      specs: [spec()],
      specTasks: [stask()],
      readable: new Set(),
      events: [
        ev("e-start", minutesAgo(3), { kind: "sub_start", payload: { sub: "c-1", type: "allye:bridge-pilot", role: "pilot" } }),
        ev("e-task", minutesAgo(2), { kind: "task", payload: { task: "ALY-7.1", from: "todo", to: "done" } }),
      ],
    });
    const out = await page(w);
    expect(out.events.map((e) => e.id)).toEqual(["e-start"]);
    expect(out.events[0]).not.toHaveProperty("desc");
    expect(out.events[0].taskKey).toBeNull();
  });

  describe("principals and texts (AC-16, D-26)", () => {
    const start = () => [ev("e-start", minutesAgo(3), { kind: "sub_start", payload: { sub: "c-1", type: "allye:bridge-pilot", role: "pilot" } })];
    const withDesc = (): World => worldWith(start(), { subagents: [sub({ description: "implement the login form validation" })] });

    it("returns texts to an interactive owner with Detailed Live on", async () => {
      expect((await page(withDesc())).events[0]).toHaveProperty("desc", "implement the login form validation");
    });
    it("returns no text when Detailed Live is off or the lookup fails (fail closed)", async () => {
      expect((await page(withDesc(), {}, OWNER, { textsAllowed: jest.fn().mockResolvedValue(false) })).events[0]).not.toHaveProperty("desc");
      expect((await page(withDesc(), {}, OWNER, { textsAllowed: jest.fn().mockRejectedValue(new Error("db")) })).events[0]).not.toHaveProperty("desc");
    });
    it("refuses a non-interactive principal and reads nothing", async () => {
      const b = build(withDesc(), on());
      const err = await failure(b.service.readEventsPage({ tenantId: TENANT, userId: USER }, "r-1", {}, NOW));
      expect(err.status).toBe(403);
      expect(b.total()).toBe(0);
    });
    it("re-scrubs a stored text on read", async () => {
      const w = worldWith(start(), { subagents: [sub({ description: "see https://secret.example.com/path now" })] });
      expect(JSON.stringify(await page(w))).not.toContain("secret.example.com");
    });
  });

  describe("404 uniformity and order of checks (BR-04, D-08)", () => {
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["unknown run", () => build(worldWith([])).service.readEventsPage(OWNER, "nope", {}, NOW)],
      ["foreign run", () => build(worldWith([])).service.readEventsPage({ ...OWNER, userId: "someone-else" }, "r-1", {}, NOW)],
      ["expired run", () => build(world({ runs: [run({ ended_at: new Date(NOW.getTime() - 400 * 86_400_000), state: "ended" })] }), on()).service.readEventsPage(OWNER, "r-1", {}, NOW)],
    ];
    it("answers one identical 404 RUN_NOT_FOUND body for unknown, foreign and expired", async () => {
      const results = await Promise.all(cases.map(([, call]) => failure(call())));
      for (const r of results) expect(r).toMatchObject(notFound);
      expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
    });
    it("checks ownership before the cursor: a garbage cursor on a foreign run is still 404", async () => {
      const err = await failure(build(worldWith([])).service.readEventsPage({ ...OWNER, userId: "someone-else" }, "r-1", { before: "!!garbage!!" }, NOW));
      expect(err).toMatchObject(notFound);
    });
    it("reads no event rows for a run that is not found", async () => {
      const b = build(worldWith(manyEvents(3)));
      await failure(b.service.readEventsPage({ ...OWNER, userId: "other" }, "r-1", {}, NOW));
      expect(b.calls.findEventsPage).toBeUndefined();
    });
  });

  describe("invalid cursors (D-08)", () => {
    const INVALID = { status: 400, response: { code: "INVALID_CURSOR", message: "The cursor is not valid; use the value returned by the previous page" } };
    const good = { r: "r-1", t: NOW.getTime() - 1000, i: "e-001" };
    const bad: Array<[string, string]> = [
      ["not base64url", "!!!"],
      ["not json", Buffer.from("hello").toString("base64url")],
      ["json array", cursorOf([1, 2, 3])],
      ["missing key", cursorOf({ r: "r-1", t: 1 })],
      ["extra key", cursorOf({ ...good, x: 1 })],
      ["wrong run", cursorOf({ ...good, r: "r-2" })],
      ["non-integer time", cursorOf({ ...good, t: 1.5 })],
      ["string time", cursorOf({ ...good, t: "12" })],
      ["out of range time", cursorOf({ ...good, t: 9e15 })],
      ["empty id", cursorOf({ ...good, i: "" })],
      ["non-string id", cursorOf({ ...good, i: 5 })],
      ["oversized", "A".repeat(5000)],
      ["empty", ""],
    ];
    it.each(bad)("rejects %s with 400 INVALID_CURSOR", async (_name, before) => {
      const err = await failure(page(worldWith(manyEvents(3)), { before }));
      expect(err).toMatchObject(INVALID);
    });
    it("accepts a well-formed cursor of this run", async () => {
      const out = await page(worldWith(manyEvents(3)), { before: cursorOf(good) });
      expect(Array.isArray(out.events)).toBe(true);
    });
    it("rejects a cursor minted for another run of the same user", async () => {
      const w = world({ runs: [run(), run({ id: "r-2" })], events: manyEvents(3) });
      const other = await build(w, on()).service.readEventsPage(OWNER, "r-1", { limit: 1 }, NOW);
      const err = await failure(build(w, on()).service.readEventsPage(OWNER, "r-2", { before: other.nextBefore as string }, NOW));
      expect(err).toMatchObject(INVALID);
    });
  });

  describe("limit bounds and page bytes (NFR-02, D-27)", () => {
    it("clamps nothing: 100 is served whole, bounded by the limit asked", async () => {
      const out = await page(worldWith(manyEvents(120)), { limit: 100 });
      expect(out.events).toHaveLength(100);
    });
    it("a page of 100 events with the longest texts stays within a fixed byte bound", async () => {
      const text = "word ".repeat(28).trim();
      const events = Array.from({ length: 100 }, (_, i) =>
        ev(`e-${String(i).padStart(3, "0")}`, new Date(NOW.getTime() - (100 - i) * 1000), { kind: "sub_start", payload: { sub: "c-1", type: "allye:bridge-pilot", role: "pilot" } }),
      );
      const out = await page(worldWith(events, { subagents: [sub({ description: text })] }), { limit: 100 });
      expect(out.events).toHaveLength(100);
      for (const e of out.events) expect([...(e.desc ?? "")].length).toBeLessThanOrEqual(140);
      expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(100 * 1200);
    });
  });
});

describe("LiveReadService ALY-262.10: counters, verbs, phase, run trail and steps[] (AC-05, AC-10, AC-15, NFR-01)", () => {
  const OWNER = { tenantId: TENANT, userId: USER, interactive: true };
  const on = () => ({ textsAllowed: jest.fn().mockResolvedValue(true) });
  const off = () => ({ textsAllowed: jest.fn().mockResolvedValue(false) });
  const trail = (n: number, verbs = [{ verb: "Read", n: 3 }, { verb: "Edit", n: 2 }]) => ({
    items: Array.from({ length: n }, (_, i) => ({ at: `2026-05-10T10:${String(i % 60).padStart(2, "0")}:00Z`, text: `Read file ${i}` })),
    verbs,
  });
  const pageOf = (w: World, texts = on(), principal: { tenantId: string; userId: string; interactive?: boolean } = OWNER) =>
    build(w, texts).service.readEventsPage(principal, "r-1", {}, NOW);

  it("serves activityCount, activityVerbs and phase next to activity, and zero/empty when Detailed Live is off", async () => {
    const w = world({
      runs: [run()],
      subagents: [sub({ activity: trail(2), phase: "publish", state: "ended", ended_at: minutesAgo(1), outcome_code: "ready" })],
    });
    const on1 = (await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0];
    expect(on1).toMatchObject({ activityCount: 5, activityVerbs: [{ verb: "Read", n: 3 }, { verb: "Edit", n: 2 }], phase: "publish", outcomeCode: "ready" });
    expect(on1.activity).toHaveLength(2);
    const off1 = (await build(w, off()).service.read(OWNER, NOW)).runs[0].subagents[0];
    expect(off1).toMatchObject({ activityCount: 0, activityVerbs: [], activity: null, phase: "publish" });
    const pat = (await build(w, on()).service.read({ tenantId: TENANT, userId: USER }, NOW)).runs[0].subagents[0];
    expect(pat).toMatchObject({ activityCount: 0, activityVerbs: [], activity: null });
  });

  it("re-validates stored verbs: unknown verb, bad count and duplicates are dropped; counts above the ceiling are dropped", async () => {
    const w = world({
      runs: [run()],
      subagents: [sub({ activity: { items: [], verbs: [{ verb: "Read", n: 2 }, { verb: "Evil", n: 9 }, { verb: "Read", n: 4 }, { verb: "Edit", n: 0 }, { verb: "Run", n: 1_000_001 }, { verb: "Test", n: 1 }] } })],
    });
    const out = (await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0];
    expect(out.activityVerbs).toEqual([{ verb: "Read", n: 2 }, { verb: "Test", n: 1 }]);
    expect(out.activityCount).toBe(3);
  });

  it("serves run.stateFlips always and run.activity only with texts", async () => {
    const w = world({ runs: [run({ state_flips: 7, activity: trail(3) })] });
    const a = (await build(w, on()).service.read(OWNER, NOW)).runs[0];
    expect(a.stateFlips).toBe(7);
    expect(a.activity).toHaveLength(3);
    const b = (await build(w, off()).service.read(OWNER, NOW)).runs[0];
    expect(b.stateFlips).toBe(7);
    expect(b.activity).toBeNull();
  });

  it("ALY-262.11 AC-16: serves run.pr (int or null) on the snapshot, readRun and the events page, with texts on or off", async () => {
    const w = world({ runs: [run({ pr_number: 321 })] });
    expect((await build(w, on()).service.read(OWNER, NOW)).runs[0].pr).toBe(321);
    expect((await build(w, off()).service.read(OWNER, NOW)).runs[0].pr).toBe(321);
    expect((await pageOf(w, off())).run.pr).toBe(321);
    expect((await pageOf(w, on())).run.pr).toBe(321);
    const none = world({ runs: [run()] });
    expect((await build(none, on()).service.read(OWNER, NOW)).runs[0].pr).toBeNull();
    expect((await pageOf(none, on())).run.pr).toBeNull();
  });

  it("ALY-262.11 AC-16: an out-of-range or non-integer stored pr is served as null", async () => {
    for (const bad of [0, 10_000_000, 1.5, -2]) {
      const w = world({ runs: [run({ pr_number: bad })] });
      expect((await build(w, on()).service.read(OWNER, NOW)).runs[0].pr).toBeNull();
    }
  });

  it("steps[] lists every segment, with the full list only for running and the newest segment of each agent", async () => {
    const ended = (id: string, agent: string, segment: number) =>
      sub({ id, client_agent_id: agent, segment, state: "ended", ended_at: minutesAgo(5 - segment), activity: trail(4), started_at: minutesAgo(20 - segment) });
    const w = world({
      runs: [run({ state_flips: 2, activity: trail(1) })],
      subagents: [
        ended("a0", "ag-a", 0), ended("a1", "ag-a", 1), ended("a2", "ag-a", 2), ended("a3", "ag-a", 3),
        ended("b0", "ag-b", 0),
        sub({ id: "c0", client_agent_id: "ag-c", segment: 0, activity: trail(4) }),
        sub({ id: "c1", client_agent_id: "ag-c", segment: 1, activity: trail(4), started_at: minutesAgo(9) }),
      ],
    });
    const out = await pageOf(w);
    expect(out.steps.map((s) => s.id).sort()).toEqual(["a0", "a1", "a2", "a3", "b0", "c0", "c1"]);
    const by = Object.fromEntries(out.steps.map((s) => [s.id, s]));
    expect(by.a0.activity).toBeNull();
    expect(by.a2.activity).toBeNull();
    expect(by.a0).toMatchObject({ activityCount: 5, agentKey: "ag-a", segment: 0 });
    expect(by.a3.activity).toHaveLength(4);
    expect(by.b0.activity).toHaveLength(4);
    expect(by.c0.activity).toHaveLength(4);
    expect(by.c1.activity).toHaveLength(4);
    expect(out.run).toEqual({ stateFlips: 2, activity: [{ at: "2026-05-10T10:00:00Z", text: "Read file 0" }], binding: null, pr: null });
    // the snapshot cap is unchanged
    const snap = await build(w, on()).service.read(OWNER, NOW);
    expect(snap.runs[0].subagents.length).toBeLessThan(w.subagents.length);
  });

  it("steps[] without Detailed Live carries no texts and zero counts; a non-interactive principal is forbidden", async () => {
    const w = world({ runs: [run({ activity: trail(2) })], subagents: [sub({ activity: trail(4), description: "secret desc" })] });
    const out = await pageOf(w, off());
    expect(out.steps[0]).toMatchObject({ activity: null, desc: null, activityCount: 0, activityVerbs: [] });
    expect(out.run.activity).toBeNull();
    await expect(pageOf(w, on(), { tenantId: TENANT, userId: USER })).rejects.toMatchObject({ status: 403 });
  });

  it("a foreign or second user of the same tenant gets not found and no steps", async () => {
    const w = world({ runs: [run()], subagents: [sub({ activity: trail(2) })] });
    await expect(pageOf(w, on(), { tenantId: TENANT, userId: "u-2", interactive: true })).rejects.toMatchObject({ status: 404 });
    await expect(pageOf(w, on(), { tenantId: "other-tenant", userId: USER, interactive: true })).rejects.toMatchObject({ status: 404 });
  });

  it("steps[] of a 128-row run with 128 distinct agents stays under 256 KB and running segments keep their lists first (NFR-01)", async () => {
    const wide = "\u65e5\u65e5\u65e5\u65e5 ".repeat(28); // 3 bytes per CJK character in UTF-8, spaced into words
    const rows: LiveSubagentRow[] = Array.from({ length: 128 }, (_, i) =>
      sub({
        id: `s-${i}`, client_agent_id: `ag-${i}`, segment: 0, state: i < 2 ? "running" : "ended",
        ended_at: i < 2 ? null : minutesAgo(1), started_at: minutesAgo(200 - i), outcome: i < 2 ? null : "pass", outcome_code: "returned",
        description: wide.slice(0, 140), summary: wide.slice(0, 140), attempt: 1, next_step: "watcher", checks_ok: 1, checks_run: 2,
        find_critical: 0, find_high: 0, find_medium: 0, find_low: 0, find_info: 0, gate: "SHIELD_CLEAR", phase: "stage",
        activity: {
          items: Array.from({ length: 50 }, (_, k) => ({ at: `2026-05-10T10:${String(k).padStart(2, "0")}:00Z`, text: `Read ${wide.slice(0, 134)}`.trim() })),
          verbs: AGENT_ACTIVITY_VERBS.map((verb) => ({ verb, n: 999_999 })),
        },
      }),
    );
    expect(rows).toHaveLength(128);
    const out = await pageOf(world({ runs: [run({ activity: trail(50) })], subagents: rows }));
    expect(out.steps).toHaveLength(128);
    expect(Buffer.byteLength(JSON.stringify(out.steps), "utf8")).toBeLessThan(256 * 1024);
    // counts and verbs are never dropped by the budget
    for (const step of out.steps) expect(step).toMatchObject({ activityCount: 20 * 999_999, activityVerbs: expect.any(Array) });
    const byId = Object.fromEntries(out.steps.map((step) => [step.id, step]));
    // the true worst case leaves almost nothing for lists: running segments are served first, ended ones only after every running one is full
    expect((byId["s-0"].activity ?? []).length).toBeGreaterThan(0);
    const endedWithList = out.steps.filter((step) => step.state === "ended" && step.activity !== null);
    if (endedWithList.length > 0) expect(byId["s-1"].activity).toHaveLength(50);
    expect(out.steps.filter((step) => step.activity !== null).length).toBeLessThan(10);
    // lists that survive keep oldest to newest order and are a suffix of the stored list
    for (const step of out.steps.filter((x) => x.activity && x.activity.length > 0)) {
      const minutes = (step.activity ?? []).map((item) => Number(item.at.slice(14, 16)));
      const first = 50 - minutes.length;
      expect(minutes).toEqual(Array.from({ length: minutes.length }, (_, k) => first + k));
    }
  });

  it("an unreadable step and run serve no activity, counts, verbs or phase", async () => {
    const w = world({
      runs: [run({ spec_id: "sp-9", binding_source: "skill", activity: trail(3) })],
      subagents: [sub({ activity: trail(3), phase: "stage", attempt: 1 })],
      specs: [spec({ id: "sp-9", key: "ALY-9" })],
      readable: new Set(),
    });
    const out = await pageOf(w);
    expect(out.run).toMatchObject({ activity: null, binding: { hidden: true } });
    expect(out.steps[0]).toMatchObject({ activity: null, activityCount: 0, activityVerbs: [], phase: null, attempt: null, taskKey: null });
  });

  it("the events page run carries the same binding as the snapshot (spec key + source), hidden when the spec is not readable", async () => {
    const bound = (readable: string[]) =>
      world({
        runs: [run({ spec_id: "sp-1", binding_source: "skill" })],
        specs: [spec()],
        specTasks: [stask()],
        readable: new Set(readable),
      });
    const visible = await pageOf(bound(["sp-1"]));
    const snap = await build(bound(["sp-1"]), on()).service.read(OWNER, NOW);
    expect(visible.run.binding).toEqual(snap.runs[0].binding);
    expect(visible.run.binding).toMatchObject({ spec: { key: "ALY-7" }, source: "skill" });
    expect((await pageOf(bound([]))).run.binding).toEqual({ hidden: true });
  });
});

describe("LiveReadService ALY-268 AC-02: activity[].tu and activity[].end on the snapshot, steps[] and run.activity", () => {
  const OWNER = { tenantId: TENANT, userId: USER, interactive: true };
  const on = () => ({ textsAllowed: jest.fn().mockResolvedValue(true) });
  const off = () => ({ textsAllowed: jest.fn().mockResolvedValue(false) });
  const stored = {
    items: [
      { at: "2026-05-10T10:00:00.000Z", text: "Read live.service.ts" },
      { at: "2026-05-10T10:00:01.000Z", text: "Run the unit tests", tu: "toolu_A", end: "2026-05-10T10:00:09.000Z", ok: true },
      { at: "2026-05-10T10:00:02.000Z", text: "Edit the service file", tu: "toolu_B" },
      { at: "2026-05-10T10:00:03.000Z", text: "Search the code base", tu: "toolu_C", end: "2026-05-10T10:00:04.000Z", ok: null },
    ],
    verbs: [{ verb: "Read", n: 1 }],
    tombstones: [{ tu: "toolu_Z", end: "2026-05-10T10:00:05.000Z", ok: true, until: "2026-05-10T10:02:00.000Z" }],
  };
  const served = [
    { at: "2026-05-10T10:00:00.000Z", text: "Read live.service.ts" },
    { at: "2026-05-10T10:00:01.000Z", text: "Run the unit tests", tu: "toolu_A", end: "2026-05-10T10:00:09.000Z", ok: true },
    { at: "2026-05-10T10:00:02.000Z", text: "Edit the service file", tu: "toolu_B" },
    { at: "2026-05-10T10:00:03.000Z", text: "Search the code base", tu: "toolu_C", end: "2026-05-10T10:00:04.000Z", ok: null },
  ];

  it("the snapshot serves tu, end and ok next to at and text, and never the tombstones", async () => {
    const w = world({ runs: [run({ activity: stored })], subagents: [sub({ activity: stored })] });
    const snap = await build(w, on()).service.read(OWNER, NOW);
    expect(snap.runs[0].subagents[0].activity).toEqual(served);
    expect(snap.runs[0].activity).toEqual(served);
    expect(JSON.stringify(snap)).not.toContain("tombstones");
    expect(JSON.stringify(snap)).not.toContain("toolu_Z");
  });

  it("the events page serves them on steps[] and run.activity", async () => {
    const w = world({ runs: [run({ activity: stored })], subagents: [sub({ activity: stored })] });
    const out = await build(w, on()).service.readEventsPage(OWNER, "r-1", {}, NOW);
    expect(out.run.activity).toEqual(served);
    expect(out.steps[0].activity).toEqual(served);
  });

  it("an item with an invalid tu, end or ok is served without it; an old item (no tu) is served unchanged", async () => {
    const bad = {
      items: [
        { at: "2026-05-10T10:00:00.000Z", text: "Read live.service.ts", tu: "bad id", end: "later", ok: "yes" },
        { at: "2026-05-10T10:00:01.000Z", text: "Run the unit tests", tu: "toolu_A", ok: true },
      ],
      verbs: [],
    };
    const w = world({ runs: [run()], subagents: [sub({ activity: bad })] });
    const out = (await build(w, on()).service.read(OWNER, NOW)).runs[0].subagents[0].activity;
    expect(out).toEqual([
      { at: "2026-05-10T10:00:00.000Z", text: "Read live.service.ts" },
      { at: "2026-05-10T10:00:01.000Z", text: "Run the unit tests", tu: "toolu_A" },
    ]);
  });

  it("without Detailed Live neither the texts nor tu / end are served", async () => {
    const w = world({ runs: [run({ activity: stored })], subagents: [sub({ activity: stored })] });
    const out = await build(w, off()).service.read(OWNER, NOW);
    expect(out.runs[0].subagents[0].activity).toBeNull();
    expect(JSON.stringify(out)).not.toContain("toolu_");
  });
});
