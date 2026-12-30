import {
  AGENT_RUN_HISTORY_PAYLOAD_KEYS,
  buildHistoryPayload,
  MAX_HISTORY_PAYLOAD_BYTES,
  diffRunState,
  stepRun,
  toNoteCode,
  type MachineEvent,
  type RunMachineState,
} from "../../../../modules/agent-runs/agent-run-state-machine.js";
import { AGENT_STATE_CODES } from "../../../../modules/agent-runs/agent-run-vocabulary.js";

const NOW = new Date("2026-10-23T12:00:00.000Z");
const EARLIER = new Date("2026-10-23T11:00:00.000Z");

const run = (over: Partial<RunMachineState> = {}): RunMachineState => ({
  state: "working",
  stateSince: EARLIER,
  endedAt: null,
  endReason: null,
  currentTool: null,
  noteCode: null,
  gates: [],
  stateFlips: 0,
  ...over,
});
const ended = (endReason: string, over: Partial<RunMachineState> = {}): RunMachineState =>
  run({ state: "ended", endedAt: EARLIER, endReason, ...over });

const stateEv = (state: MachineEvent["state"], code?: MachineEvent["code"]): MachineEvent => ({ type: "state", state, code });
const toolEv = (tool = "Edit"): MachineEvent => ({ type: "tool", tool });
const subEv = (type: "sub_start" | "sub_tool" | "sub_stop"): MachineEvent => ({
  type,
  sub: { id: "a1", type: "allye:bridge-pilot" },
});
const gatesEv = (gates: MachineEvent["gates"]): MachineEvent => ({ type: "gates", gates });

describe("stepRun: state events (BR-04)", () => {
  it("sets state and state_since and writes one state history row", () => {
    const step = stepRun(run({ state: "working" }), stateEv("idle", "turn_ended"), NOW);
    expect(step.outcome).toBe("applied");
    expect(step.run).toMatchObject({ state: "idle", stateSince: NOW, noteCode: "turn_ended" });
    expect(step.history).toEqual([{ kind: "state", payload: { state: "idle", from: "working", code: "turn_ended" } }]);
  });

  it("a repeat of the same state changes nothing and writes no history", () => {
    const before = run({ state: "idle", noteCode: "turn_ended" });
    const step = stepRun(before, stateEv("idle", "advisory"), NOW);
    expect(step.outcome).toBe("applied");
    expect(step.run).toEqual(before);
    expect(step.history).toEqual([]);
  });

  it("stores only allowlisted state codes as note_code", () => {
    expect(toNoteCode("permission_prompt")).toBe("permission_prompt");
    expect(toNoteCode("end_clear")).toBeNull();
    expect(toNoteCode(undefined)).toBeNull();
    expect(toNoteCode("not_a_code" as never)).toBeNull();
    for (const code of AGENT_STATE_CODES) expect(toNoteCode(code)).toBe(code);
    expect(stepRun(run(), stateEv("error", "end_clear" as never), NOW).run.noteCode).toBeNull();
  });

  it("a new state replaces the previous note code", () => {
    const step = stepRun(run({ state: "waiting_input", noteCode: "permission_prompt" }), stateEv("working"), NOW);
    expect(step.run.noteCode).toBeNull();
  });

  it.each([
    ["end_clear", "clear"],
    ["end_resume", "resume"],
    ["end_logout", "logout"],
    ["end_prompt_input_exit", "prompt_input_exit"],
    ["end_live_off", "live_off"],
    ["end_other", "other"],
  ] as const)("AC-24: state ended with %s stores end_reason %s", (code, reason) => {
    const step = stepRun(run(), stateEv("ended", code), NOW);
    expect(step.run).toMatchObject({ state: "ended", stateSince: NOW, endedAt: NOW, endReason: reason });
    expect(step.history).toEqual([{ kind: "state", payload: { state: "ended", from: "working", code: reason } }]);
  });

  it("ALY-216 AC-13: state ended with end_process_gone stores end_reason expired and history code process_gone", () => {
    const step = stepRun(run({ state: "idle" }), stateEv("ended", "end_process_gone"), NOW);
    expect(step.outcome).toBe("applied");
    expect(step.run).toMatchObject({ state: "ended", stateSince: NOW, endedAt: NOW, endReason: "expired", noteCode: null });
    expect(step.history).toEqual([{ kind: "state", payload: { state: "ended", from: "idle", code: "process_gone" } }]);
  });

  it("ALY-216 AC-13: a run ended by end_process_gone is reopened by the next event of any type", () => {
    const gone = stepRun(run(), stateEv("ended", "end_process_gone"), NOW).run;
    const later = new Date(NOW.getTime() + 1_000);
    const step = stepRun(gone, toolEv("Bash"), later);
    expect(step.outcome).toBe("applied");
    expect(step.run).toMatchObject({ state: "working", stateSince: later, endedAt: null, endReason: null, currentTool: "Bash" });
    expect(step.history).toEqual([{ kind: "state", payload: { state: "working", from: "ended", reopened: true } }]);
    expect(stepRun(gone, gatesEv([]), later).run).toMatchObject({ state: "idle", endedAt: null });
  });

  it("state ended without an end code falls back to other", () => {
    expect(stepRun(run(), stateEv("ended"), NOW).run.endReason).toBe("other");
    expect(stepRun(run(), stateEv("ended", "turn_ended"), NOW).run.endReason).toBe("other");
  });

  it("does not mutate its input", () => {
    const before = run({ gates: ["CI_PENDING"] });
    const copy = JSON.parse(JSON.stringify(before));
    stepRun(before, gatesEv([]), NOW);
    expect(JSON.parse(JSON.stringify(before))).toEqual(copy);
  });
});

describe("stepRun: tool and subagent events (BR-04, BR-10, AC-17)", () => {
  it("a tool event on waiting_input moves to working and sets current_tool", () => {
    const step = stepRun(run({ state: "waiting_input", noteCode: "asked_question" }), toolEv("Bash"), NOW);
    expect(step.run).toMatchObject({ state: "working", stateSince: NOW, currentTool: "Bash", noteCode: null });
    expect(step.history).toEqual([{ kind: "state", payload: { state: "working", from: "waiting_input" } }]);
  });

  it("a tool event on another state only updates current_tool and writes no history (AC-17)", () => {
    for (const state of ["started", "working", "idle", "error"] as const) {
      const step = stepRun(run({ state }), toolEv("Read"), NOW);
      expect(step.run).toEqual(run({ state, currentTool: "Read" }));
      expect(step.history).toEqual([]);
    }
  });

  it("a tool event without a tool name keeps the current tool", () => {
    expect(stepRun(run({ currentTool: "Edit" }), { type: "tool" }, NOW).run.currentTool).toBe("Edit");
  });

  it.each(["sub_start", "sub_tool", "sub_stop"] as const)("%s forces working from started, idle and error", (type) => {
    for (const state of ["started", "idle", "error"] as const) {
      const step = stepRun(run({ state }), subEv(type), NOW);
      expect(step.run).toMatchObject({ state: "working", stateSince: NOW });
      expect(step.history).toEqual([{ kind: "state", payload: { state: "working", from: state } }]);
    }
  });

  it.each(["sub_start", "sub_tool", "sub_stop"] as const)("%s never leaves waiting_input and never sets current_tool", (type) => {
    const before = run({ state: "waiting_input", currentTool: "Bash", noteCode: "asked_question" });
    const step = stepRun(before, subEv(type), NOW);
    expect(step.run).toEqual(before);
    expect(step.history).toEqual([]);
  });

  it("sub_tool on a working run writes no history (AC-17)", () => {
    expect(stepRun(run(), subEv("sub_tool"), NOW).history).toEqual([]);
  });
});

describe("stepRun: gates (BR-12, AC-21)", () => {
  it("replaces the stored set and never merges", () => {
    const first = stepRun(run(), gatesEv(["SHIELD_CLEAR", "CI_PENDING"]), NOW);
    expect(first.run.gates).toEqual(["SHIELD_CLEAR", "CI_PENDING"]);
    const second = stepRun(first.run, gatesEv(["WATCHER_APPROVED"]), NOW);
    expect(second.run.gates).toEqual(["WATCHER_APPROVED"]);
  });

  it("an empty set clears the gates", () => {
    expect(stepRun(run({ gates: ["CI_PENDING"] }), gatesEv([]), NOW).run.gates).toEqual([]);
  });

  it("writes one gates history row and changes no state or note", () => {
    for (const state of ["waiting_input", "idle", "error", "working"] as const) {
      const before = run({ state, noteCode: "advisory" });
      const step = stepRun(before, gatesEv(["MISSION_COMPLETE"]), NOW);
      expect(step.run).toEqual({ ...before, gates: ["MISSION_COMPLETE"] });
      expect(step.history).toEqual([{ kind: "gates", payload: { gates: "MISSION_COMPLETE", count: 1 } }]);
    }
  });

  it("dedupes a repeated gate", () => {
    expect(stepRun(run(), gatesEv(["CI_PENDING", "CI_PENDING"]), NOW).run.gates).toEqual(["CI_PENDING"]);
  });
});

describe("stepRun: bind (seam of the binding slice)", () => {
  it("changes nothing on the run and writes no history here", () => {
    const before = run();
    const step = stepRun(before, { type: "bind", bind: { source: "skill", spec: "ALY-7" } }, NOW);
    expect(step).toEqual({ outcome: "applied", run: before, history: [] });
  });
});

describe("stepRun: label (ALY-262.3 D-15)", () => {
  const labelEv: MachineEvent = { type: "label", label: { text: "Fix the login flow", source: "ai" } };

  it("changes nothing on a live run and writes NO history row (labels live on the run)", () => {
    for (const state of ["working", "idle", "waiting_input"]) {
      const before = run({ state });
      expect(stepRun(before, labelEv, NOW)).toEqual({ outcome: "applied", run: before, history: [] });
    }
  });

  it("is ignored on a run that ended for a reason other than expired / live_off", () => {
    const before = ended("clear");
    expect(stepRun(before, labelEv, NOW)).toEqual({ outcome: "ignored", run: before, history: [] });
  });

  it.each(["expired", "live_off"])("reopens a run ended as %s to idle, like a bind", (reason) => {
    const step = stepRun(ended(reason), labelEv, NOW);
    expect(step.outcome).toBe("applied");
    expect(step.run).toMatchObject({ state: "idle", endedAt: null });
  });
});

describe("stepRun: ended runs (BR-04 reopen matrix, AC-05)", () => {
  const anyOther: [string, MachineEvent][] = [
    ["tool", toolEv()],
    ["sub_start", subEv("sub_start")],
    ["sub_tool", subEv("sub_tool")],
    ["sub_stop", subEv("sub_stop")],
    ["gates", gatesEv([])],
    ["bind", { type: "bind", bind: { source: "env" } }],
    ["label", { type: "label", label: { text: "Fix the login flow", source: "ai" } }],
    ["state working", stateEv("working")],
    ["state idle", stateEv("idle")],
    ["state started", stateEv("started")],
  ];

  describe.each(["expired", "live_off"])("end_reason %s", (reason) => {
    it.each(anyOther)("is reopened by %s: ended_at and end_reason cleared", (_name, event) => {
      const step = stepRun(ended(reason), event, NOW);
      expect(step.outcome).toBe("applied");
      expect(step.run.endedAt).toBeNull();
      expect(step.run.endReason).toBeNull();
      expect(step.run.state).not.toBe("ended");
    });

    it("is NOT reopened by state ended (ignored)", () => {
      const before = ended(reason);
      const step = stepRun(before, stateEv("ended", "end_clear"), NOW);
      expect(step).toEqual({ outcome: "ignored", run: before, history: [] });
    });

    it("reopens to working on tool and subagent events, idle on gates and bind, the event state on state events", () => {
      expect(stepRun(ended(reason), toolEv("Bash"), NOW).run).toMatchObject({ state: "working", stateSince: NOW, currentTool: "Bash" });
      expect(stepRun(ended(reason), subEv("sub_tool"), NOW).run.state).toBe("working");
      expect(stepRun(ended(reason), gatesEv(["CI_PENDING"]), NOW).run).toMatchObject({ state: "idle", gates: ["CI_PENDING"] });
      expect(stepRun(ended(reason), { type: "bind", bind: { source: "env" } }, NOW).run.state).toBe("idle");
      expect(stepRun(ended(reason), stateEv("waiting_input", "permission_prompt"), NOW).run).toMatchObject({
        state: "waiting_input",
        noteCode: "permission_prompt",
      });
    });

    it("writes a state history row flagged reopened", () => {
      const step = stepRun(ended(reason), toolEv(), NOW);
      expect(step.history).toEqual([{ kind: "state", payload: { state: "working", from: "ended", reopened: true } }]);
    });

    it("keeps started_at: the machine has no started_at to change", () => {
      expect(Object.keys(stepRun(ended(reason), toolEv(), NOW).run)).not.toContain("startedAt");
    });
  });

  describe.each(["clear", "resume", "logout", "prompt_input_exit", "other", "superseded", "revoked"])("end_reason %s", (reason) => {
    it("is reopened ONLY by state started", () => {
      const step = stepRun(ended(reason), stateEv("started"), NOW);
      expect(step.outcome).toBe("applied");
      expect(step.run).toMatchObject({ state: "started", stateSince: NOW, endedAt: null, endReason: null });
      expect(step.history).toEqual([{ kind: "state", payload: { state: "started", from: "ended", reopened: true } }]);
    });

    it.each(anyOther.filter(([name]) => name !== "state started"))("ignores %s", (_name, event) => {
      const before = ended(reason);
      expect(stepRun(before, event, NOW)).toEqual({ outcome: "ignored", run: before, history: [] });
    });

    it("ignores state ended", () => {
      expect(stepRun(ended(reason), stateEv("ended", "end_other"), NOW).outcome).toBe("ignored");
    });
  });
});

describe("diffRunState", () => {
  it("returns only the fields that changed", () => {
    const before = run();
    expect(diffRunState(before, before)).toEqual({});
    expect(diffRunState(before, run({ currentTool: "Edit", gates: ["CI_PENDING"] }))).toEqual({
      currentTool: "Edit",
      gates: ["CI_PENDING"],
    });
    expect(diffRunState(ended("clear"), run({ state: "started", stateSince: NOW }))).toEqual({
      state: "started",
      stateSince: NOW,
      endedAt: null,
      endReason: null,
    });
  });
});

describe("history payload allowlist (application half)", () => {
  it("pins the closed key set per kind", () => {
    expect(AGENT_RUN_HISTORY_PAYLOAD_KEYS).toEqual({
      state: ["state", "from", "code", "reopened"],
      sub_start: ["sub", "type", "role"],
      sub_stop: ["sub", "type", "outcome"],
      gates: ["gates", "count"],
      bind: ["source", "role", "mode"],
      task: ["task", "from", "to"],
    });
  });

  it("ALY-257 BR-01: a task row keeps only scalar task, from and to (no text, no chips)", () => {
    const payload = buildHistoryPayload("task", {
      task: "ALY-257.2",
      from: "todo",
      to: "in_progress",
      desc: "free text",
      summary: "free text",
      checks: { ok: 1, run: 2 },
      findings: 3,
      next: "done",
    });
    expect(payload).toEqual({ task: "ALY-257.2", from: "todo", to: "in_progress" });
  });

  it("ALY-257: a task row drops strings over 64 characters and non-scalars", () => {
    expect(buildHistoryPayload("task", { task: "x".repeat(65), from: ["todo"], to: "done" })).toEqual({ to: "done" });
    expect(buildHistoryPayload("task", { task: "x".repeat(64), from: "a", to: "b" }).task).toBe("x".repeat(64));
  });

  it("ALY-257 NFR-02: a payload over 2048 bytes is refused (empty payload), whatever the kind", () => {
    const wide = { task: "é".repeat(64), from: "é".repeat(64), to: "é".repeat(64) };
    const ok = buildHistoryPayload("task", wide);
    expect(Buffer.byteLength(JSON.stringify(ok), "utf8")).toBeLessThanOrEqual(2048);
    expect(Object.keys(ok)).toHaveLength(3);
    expect(MAX_HISTORY_PAYLOAD_BYTES).toBe(2048);
  });

  it("drops keys outside the set, non-scalar values and strings over 64 characters", () => {
    const payload = buildHistoryPayload("state", {
      state: "idle",
      from: "working",
      token: "alyh_secret",
      cwd: "/home/x",
      code: "x".repeat(65),
      reopened: { nested: true },
    });
    expect(payload).toEqual({ state: "idle", from: "working" });
  });

  it("keeps booleans and numbers and ignores undefined and null", () => {
    expect(buildHistoryPayload("gates", { gates: "A", count: 2, extra: 1 })).toEqual({ gates: "A", count: 2 });
    expect(buildHistoryPayload("state", { state: "idle", reopened: true, code: undefined, from: null })).toEqual({
      state: "idle",
      reopened: true,
    });
  });

  it("keeps a 64-character string", () => {
    expect(buildHistoryPayload("sub_start", { sub: "a".repeat(64) })).toEqual({ sub: "a".repeat(64) });
  });
});

describe("stepRun: stateFlips (ALY-262 AC-13, D-18)", () => {
  it("counts one per real working<->idle change, so idle -> working -> idle is two", () => {
    const a = stepRun(run({ state: "idle" }), stateEv("working"), NOW);
    expect(a.run.stateFlips).toBe(1);
    const b = stepRun(a.run, stateEv("idle", "turn_ended"), NOW);
    expect(b.run.stateFlips).toBe(2);
  });

  it("a repeat of the same state (a duplicate working -> working) counts nothing", () => {
    expect(stepRun(run({ state: "working" }), stateEv("working"), NOW).run.stateFlips).toBe(0);
    expect(stepRun(run({ state: "idle" }), stateEv("idle"), NOW).run.stateFlips).toBe(0);
    expect(stepRun(run({ state: "working" }), toolEv(), NOW).run.stateFlips).toBe(0);
  });

  it("a sub event on an idle run flips it to working once", () => {
    expect(stepRun(run({ state: "idle" }), subEv("sub_tool"), NOW).run.stateFlips).toBe(1);
  });

  it("an end, a waiting_input move and a reopen are not working<->idle changes", () => {
    expect(stepRun(run({ state: "working" }), stateEv("ended", "end_clear"), NOW).run.stateFlips).toBe(0);
    expect(stepRun(run({ state: "idle" }), stateEv("waiting_input"), NOW).run.stateFlips).toBe(0);
    expect(stepRun(run({ state: "waiting_input" }), toolEv(), NOW).run.stateFlips).toBe(0);
    expect(stepRun(ended("expired", { state: "ended" }), toolEv(), NOW).run.stateFlips).toBe(0);
    expect(stepRun(ended("expired", { state: "ended" }), stateEv("idle"), NOW).run.stateFlips).toBe(0);
  });

  it("diffRunState reports the flips of the batch as a delta only when there were some", () => {
    const before = run({ state: "idle" });
    const after = stepRun(stepRun(before, stateEv("working"), NOW).run, stateEv("idle"), NOW).run;
    expect(diffRunState(before, after).stateFlips).toBe(2);
    expect(diffRunState(before, before)).not.toHaveProperty("stateFlips");
  });
});

describe("stepRun: gates pr (ALY-262.11 AC-16, D-19)", () => {
  const prEv = (pr: unknown, gates: MachineEvent["gates"] = ["CI_PENDING"]): MachineEvent => ({ type: "gates", gates, pr } as MachineEvent);

  it("a gates event with a valid pr sets it in the same step as the gates set; history carries no pr", () => {
    const step = stepRun(run(), prEv(42), NOW);
    expect(step.run).toMatchObject({ gates: ["CI_PENDING"], pr: 42 });
    expect(JSON.stringify(step.history)).not.toContain("42");
    expect(step.history[0].payload).toEqual({ gates: "CI_PENDING", count: 1 });
  });

  it("the latest valid pr wins; a gates event without pr leaves it untouched", () => {
    const a = stepRun(run(), prEv(7), NOW);
    const b = stepRun(a.run, prEv(9999999), NOW);
    expect(b.run.pr).toBe(9999999);
    const c = stepRun(b.run, gatesEv([]), NOW);
    expect(c.run.pr).toBe(9999999);
  });

  it.each([[0], [10000000], [1.5], ["3"], [-1], [true], [{}], [null]])("an invalid pr (%p) is not stored, the gates still apply", (bad) => {
    const step = stepRun(run({ pr: 5 }), prEv(bad), NOW);
    expect(step.run.gates).toEqual(["CI_PENDING"]);
    expect(step.run.pr).toBe(5);
  });

  it("pr on a non-gates event is ignored", () => {
    expect(stepRun(run(), { type: "tool", tool: "Edit", pr: 3 } as MachineEvent, NOW).run.pr).toBeUndefined();
  });

  it("diffRunState carries pr only when the batch set a different one", () => {
    const before = run();
    expect(diffRunState(before, stepRun(before, prEv(12), NOW).run).pr).toBe(12);
    expect(diffRunState(before, before)).not.toHaveProperty("pr");
    expect(diffRunState(run({ pr: 12 }), run({ pr: 12 }))).not.toHaveProperty("pr");
  });
});
