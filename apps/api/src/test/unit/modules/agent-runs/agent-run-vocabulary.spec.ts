import {
  AGENT_ACTIVITY_MAX_ITEMS,
  AGENT_ACTIVITY_VERBS,
  AGENT_ACTIVITY_VERB_CEILING,
  AGENT_EVENT_TYPES,
  AGENT_LABEL_SOURCES,
  activityVerb,
  AGENT_LIMITS,
  AGENT_REJECT_REASONS,
  AGENT_SUB_NEXT,
  AGENT_SUB_PHASES,
  AGENT_SUB_STOP_CODES,
  AGENT_STATE_CODES,
  AGENT_EVENT_CODES,
  isAgentActivity,
  takeTextBudget,
  AGENT_TEXT_RATE_CAP_PER_RUN,
} from "../../../../modules/agent-runs/agent-run-vocabulary.js";

describe("activity phrase (ALY-257 D-02: 140 code points)", () => {
  it("raises the cap from 48 to 140", () => {
    expect(AGENT_LIMITS.maxActivityLength).toBe(140);
  });

  it.each([
    ["139 ASCII", "a".repeat(139), true],
    ["140 ASCII", "a".repeat(140), true],
    ["141 ASCII", "a".repeat(141), false],
    ["140 four-byte code points", "\u{1F600}".repeat(140), true],
    ["141 four-byte code points", "\u{1F600}".repeat(141), false],
    ["old 48 limit no longer applies", "b".repeat(49), true],
    ["blank", "   ", false],
    ["control character", "a\nb", false],
    ["non string", 42, false],
  ])("isAgentActivity: %s", (_name, value, expected) => {
    expect(isAgentActivity(value)).toBe(expected);
  });
});

describe("ingest vocabulary additions (ALY-257 D-02, D-25)", () => {
  it("pins the next enum, the integer bounds and the byte cap", () => {
    expect(AGENT_SUB_NEXT).toEqual(["reviewers", "pilot_correction", "mothership", "watcher", "done"]);
    expect(AGENT_LIMITS.maxAttempt).toBe(2);
    expect(AGENT_LIMITS.maxCount).toBe(99);
    expect(AGENT_LIMITS.maxTextBytes).toBe(2048);
  });

  it("pins the reject reason labels of live.activity.rejected", () => {
    expect(AGENT_REJECT_REASONS).toEqual(["text", "int", "enum", "gate", "setting_off", "rate_cap", "segment_cap"]);
  });
});

describe("per-run text rate cap (AC-19)", () => {
  it("grants up to the cap and drops the rest, without a clock", () => {
    expect(takeTextBudget(0, 3, 5)).toEqual({ granted: 3, dropped: 0 });
    expect(takeTextBudget(3, 3, 5)).toEqual({ granted: 2, dropped: 1 });
    expect(takeTextBudget(5, 2, 5)).toEqual({ granted: 0, dropped: 2 });
    expect(takeTextBudget(9, 1, 5)).toEqual({ granted: 0, dropped: 1 });
    expect(takeTextBudget(0, 0, 5)).toEqual({ granted: 0, dropped: 0 });
  });

  it("uses a documented positive default", () => {
    expect(Number.isInteger(AGENT_TEXT_RATE_CAP_PER_RUN)).toBe(true);
    expect(AGENT_TEXT_RATE_CAP_PER_RUN).toBeGreaterThan(0);
    expect(takeTextBudget(0, AGENT_TEXT_RATE_CAP_PER_RUN + 1)).toEqual({
      granted: AGENT_TEXT_RATE_CAP_PER_RUN,
      dropped: 1,
    });
  });
});

describe("activity verbs (ALY-262 AC-10, D-06)", () => {
  it("pins the fixed vocabulary, the item cap and the count ceiling", () => {
    expect(AGENT_ACTIVITY_VERBS).toEqual([
      "Read", "Edit", "Write", "Search", "Find", "Run", "Test", "Lint", "Typecheck", "Build",
      "Check", "Start", "Submit", "Complete", "Load", "Update", "Publish", "Stage", "Fetch", "Other",
    ]);
    expect(AGENT_ACTIVITY_MAX_ITEMS).toBe(50);
    expect(AGENT_ACTIVITY_VERB_CEILING).toBe(1_000_000);
  });

  it.each([
    ["Read the ingest service", "Read"],
    ["Edit agent-runs.service.ts", "Edit"],
    ["Typecheck the api", "Typecheck"],
    ["Other things happen", "Other"],
    ["Reading the file", "Other"],
    ["read lowercase", "Other"],
    ["Readme first", "Other"],
    ["Run", "Run"],
    ["", "Other"],
  ])("%s -> %s", (phrase, verb) => {
    expect(activityVerb(phrase)).toBe(verb);
  });
});

describe("label event vocabulary (ALY-262.3 AC-07, D-04, D-15)", () => {
  it("adds the label event type (then ALY-268 cmd_end last), keeps the others, and pins the sources and caps", () => {
    expect(AGENT_EVENT_TYPES).toEqual(["state", "tool", "sub_start", "sub_tool", "sub_stop", "bind", "gates", "label", "cmd_end"]);
    expect(AGENT_LABEL_SOURCES).toEqual(["explicit", "ai"]);
    expect(AGENT_LIMITS.maxLabelLength).toBe(60);
    expect(AGENT_LIMITS.maxCwdBaseLength).toBe(100);
  });
});

describe("stop phase and stop-only codes (ALY-262.9 AC-12)", () => {
  it("pins the phase vocabulary", () => {
    expect(AGENT_SUB_PHASES).toEqual(["stage", "publish"]);
  });

  it("ready and approved are sub_stop outcome codes only: never run state or event codes", () => {
    for (const code of ["ready", "approved"]) {
      expect(AGENT_SUB_STOP_CODES).toContain(code);
      expect(AGENT_STATE_CODES as readonly string[]).not.toContain(code);
      expect(AGENT_EVENT_CODES as readonly string[]).not.toContain(code);
    }
    for (const code of AGENT_STATE_CODES) expect(AGENT_SUB_STOP_CODES).toContain(code);
  });
});
