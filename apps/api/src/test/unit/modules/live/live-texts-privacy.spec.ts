import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import type { LiveChange } from "../../../../modules/agent-runs/live-change-sink.js";
import { LiveBus } from "../../../../modules/live/live-bus.js";
import { LiveReadService } from "../../../../modules/live/live-read.service.js";
import { LiveSink } from "../../../../modules/live/live-sink.js";

/**
 * ALY-257 D-26, NFR-01, BR-02: texts reach the owner's open streams only, are never written to sse_events (Live is
 * never persisted) and never reach a log line.
 */
const LIVE_DIR = join(__dirname, "../../../../modules/live");
const AGENT_RUNS_DIR = join(__dirname, "../../../../modules/agent-runs");
const sources = (dir: string): string[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => readFileSync(join(dir, f), "utf8"));

describe("no sse_events path for Live pushes (D-26)", () => {
  it("no live or agent-runs source persists an event or names the sse_events store", () => {
    for (const text of [...sources(LIVE_DIR), ...sources(AGENT_RUNS_DIR)]) {
      expect(text).not.toMatch(/emitEvent|pollEvents|sse_events|sseEvent|EventsRepository/);
    }
  });

  it("the live bus calls only broadcastEphemeral (and the recipient listing) on the events service", () => {
    const text = readFileSync(join(LIVE_DIR, "live-bus.ts"), "utf8");
    const used = new Set([...text.matchAll(/this\.events\.(\w+)/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual(["broadcastEphemeral"]);
  });

  it("a push carrying texts goes through broadcastEphemeral alone, never the persisting calls", async () => {
    const events = { broadcastEphemeral: jest.fn(), emitEvent: jest.fn(), repository: { create: jest.fn() } };
    const bus = new LiveBus(events as never, { query: jest.fn() }, jest.fn() as never, { url: undefined, production: false }, { list: () => [] });
    await bus.publish("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "live.subagent.updated", { runId: "r", subagent: { id: "s", desc: "implement the login form", summary: "all checks pass here" } });
    expect(events.broadcastEphemeral).toHaveBeenCalledTimes(1);
    expect(events.emitEvent).not.toHaveBeenCalled();
    expect(events.repository.create).not.toHaveBeenCalled();
  });
});

describe("no text in logs (NFR-01)", () => {
  const MARKER = "zebra-quartz-marker";
  const T = "11111111-1111-4111-8111-111111111111";
  const U = "22222222-2222-4222-8222-222222222222";
  const R = "33333333-3333-4333-8333-333333333333";
  const S = "44444444-4444-4444-8444-444444444444";
  const NOW = new Date("2026-10-28T12:00:00.000Z");

  it("sink, read model and bus never log a desc, summary or activity, even when the bus and the lookup fail", async () => {
    const spies = (["logDebug", "logInfo", "logWarn", "logError"] as const).map((m) => jest.spyOn(LoggerService, m).mockImplementation(() => undefined));
    const consoleSpies = (["log", "warn", "error", "info", "debug"] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const run = {
        id: R, agent_kind: "claude-code", short_id: "ab12cd34", role: "session", bridge_mode: null, state: "working", state_since: NOW,
        started_at: NOW, last_event_at: NOW, ended_at: null, end_reason: null, current_tool: "Bash", note_code: null, spec_id: null,
        task_id: null, binding_source: null, gates: [], hook_credential: { device_name: "dev" },
        label: `${MARKER} label words`, label_source: "ai", cwd_base: `${MARKER}-dir`,
      };
      const subRow = {
        id: S, run_id: R, client_agent_id: "c1", agent_type: "allye:bridge-pilot", role: "pilot", task_id: null, state: "ended", outcome: "pass",
        outcome_code: null, started_at: NOW, ended_at: NOW, last_tool: null, last_event_at: NOW, description: `${MARKER} description words`,
        summary: `${MARKER} summary words`, attempt: 0, next_step: null, checks_ok: null, checks_run: null, find_critical: null, find_high: null,
        find_medium: null, find_low: null, find_info: null, gate: null,
        activity: { items: [{ at: NOW.toISOString(), text: `${MARKER} reading config files` }], verbs: [] },
      };
      const repository = {
        findTeamIds: async () => [], findRuns: async () => [run], findRecentEvents: async () => [], findRun: async () => run, findSubagents: async () => [subRow], findEvent: async () => null,
        findTaskRefs: async () => [], findRunSpecs: async () => [], findSpecs: async () => [], findSpecTasks: async () => [],
        findOpenToolRun: async () => ({ id: R }),
      };
      const read = new LiveReadService(
        repository as never,
        { readableSpecIds: async () => new Set<string>() } as never,
        { grantedActions: async () => new Set<string>() } as never,
        { textsAllowed: async () => { throw new Error(`lookup failed ${MARKER}`); } },
      );
      const executor = { query: jest.fn().mockRejectedValue(new Error(`bus down ${MARKER}`)) };
      const bus = new LiveBus({ broadcastEphemeral: jest.fn() } as never, executor, jest.fn() as never, { url: "postgresql://x@y.invalid/z", production: false }, { list: () => [] });
      const sink = new LiveSink(read, bus, { textsAllowed: async () => true });
      const change = (over: Partial<LiveChange>): LiveChange => ({ kind: "subagent", tenantId: T, userId: U, runId: R, ...over }) as LiveChange;
      sink.publish(change({ subagentId: S }));
      sink.publish(change({ kind: "tool", tool: "Bash", at: NOW.toISOString(), activity: `${MARKER} reading config files`, phrases: [{ at: NOW.toISOString(), text: `${MARKER} reading config files` }] }));
      await sink.idle();
      await read.read({ tenantId: T, userId: U, interactive: true }, NOW);
      const logged = JSON.stringify([...spies, ...consoleSpies].flatMap((s) => s.mock.calls));
      expect(logged).not.toContain(MARKER);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
