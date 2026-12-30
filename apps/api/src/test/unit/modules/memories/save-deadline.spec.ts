import {
  DEFAULT_SAVE_DEADLINE_MS,
  DEFAULT_SAVE_DEADLINE_TOLERANCE_MS,
  MCP_SAVE_TIMEOUT_MS,
  SaveDeadline,
  SaveDeadlineConfigError,
  MIN_EMBEDDING_BUDGET_MS,
  TWIN_LOCK_WAIT_DEFAULT_MS,
  TWIN_LOCK_WAIT_FLOOR_MS,
  assertWorstCaseBelowMcp,
  parseMergedDecisionFlag,
  parseSaveDeadlineSettings,
} from "../../../../modules/memories/domain/save-deadline.js";

describe("save deadline settings (AC-22)", () => {
  it("defaults to 20000 ms + 500 ms against an MCP timeout of 30000 ms", () => {
    expect(MCP_SAVE_TIMEOUT_MS).toBe(30000);
    expect(parseSaveDeadlineSettings({})).toEqual({
      deadlineMs: DEFAULT_SAVE_DEADLINE_MS,
      toleranceMs: DEFAULT_SAVE_DEADLINE_TOLERANCE_MS,
    });
    expect(DEFAULT_SAVE_DEADLINE_MS).toBe(20000);
    expect(DEFAULT_SAVE_DEADLINE_TOLERANCE_MS).toBe(500);
  });

  it("accepts plain decimal strings and numbers", () => {
    expect(
      parseSaveDeadlineSettings({ deadlineMs: "15000", toleranceMs: "250" }),
    ).toEqual({ deadlineMs: 15000, toleranceMs: 250 });
    expect(parseSaveDeadlineSettings({ deadlineMs: 12000 }).deadlineMs).toBe(12000);
  });

  it("accepts the largest combination that stays below the MCP timeout", () => {
    expect(
      parseSaveDeadlineSettings({ deadlineMs: "29499", toleranceMs: "500" }),
    ).toEqual({ deadlineMs: 29499, toleranceMs: 500 });
  });

  it("rejects deadline + tolerance >= the MCP timeout, naming variables only", () => {
    let message = "";
    try {
      parseSaveDeadlineSettings({ deadlineMs: "29500", toleranceMs: "500" });
    } catch (err) {
      expect(err).toBeInstanceOf(SaveDeadlineConfigError);
      message = (err as Error).message;
    }
    expect(message).toContain("MEMORY_SAVE_DEADLINE_MS");
    expect(message).toContain("MEMORY_SAVE_DEADLINE_TOLERANCE_MS");
    expect(message).not.toContain("29500");
    expect(() =>
      parseSaveDeadlineSettings({ deadlineMs: "30000" }),
    ).toThrow(SaveDeadlineConfigError);
    expect(() =>
      parseSaveDeadlineSettings({ deadlineMs: "40000" }),
    ).toThrow(SaveDeadlineConfigError);
  });

  it.each(["0x20", "1e3", "-5", " 100", "12.5", "abc", "0"])(
    "rejects the non plain-integer deadline %p",
    (raw) => {
      expect(() => parseSaveDeadlineSettings({ deadlineMs: raw })).toThrow(
        SaveDeadlineConfigError,
      );
    },
  );

  it("rejects a non integer tolerance and never echoes the value", () => {
    try {
      parseSaveDeadlineSettings({ toleranceMs: "secret-ish" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SaveDeadlineConfigError);
      expect((err as Error).message).toContain("MEMORY_SAVE_DEADLINE_TOLERANCE_MS");
      expect((err as Error).message).not.toContain("secret-ish");
    }
  });
});

describe("worst case below the MCP timeout", () => {
  const settings = { deadlineMs: 20000, toleranceMs: 500 };

  it("accepts the defaults with the 8000 ms embedding bound (29000 < 30000)", () => {
    expect(() => assertWorstCaseBelowMcp(settings, 8000)).not.toThrow();
  });

  it("counts max(tolerance, the twin-lock floor): passes with tolerance 0 but fails with the floor", () => {
    expect(TWIN_LOCK_WAIT_FLOOR_MS).toBe(1000);
    // 20000 + 0 + 9500 = 29500 < 30000 would pass on the tolerance alone ...
    expect(() =>
      assertWorstCaseBelowMcp({ deadlineMs: 20000, toleranceMs: 0 }, 9500),
    ).toThrow(SaveDeadlineConfigError);
    // ... the floor makes it 20000 + 1000 + 9500 = 30500.
    expect(() =>
      assertWorstCaseBelowMcp({ deadlineMs: 20000, toleranceMs: 0 }, 8999),
    ).not.toThrow();
    // A tolerance above the floor still wins.
    expect(() =>
      assertWorstCaseBelowMcp({ deadlineMs: 20000, toleranceMs: 2000 }, 8000),
    ).toThrow(SaveDeadlineConfigError);
  });

  it("rejects deadline + tolerance + embedding bound >= the MCP timeout, names only", () => {
    try {
      assertWorstCaseBelowMcp(settings, 60000);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SaveDeadlineConfigError);
      const m = (err as Error).message;
      expect(m).toContain("EMBEDDING_BOUND_MS");
      expect(m).toContain("MEMORY_SAVE_DEADLINE_MS");
      expect(m).not.toContain("60000");
    }
    expect(() => assertWorstCaseBelowMcp(settings, 9000)).toThrow(SaveDeadlineConfigError);
    expect(() => assertWorstCaseBelowMcp(settings, 8999)).not.toThrow();
  });
});

describe("parseMergedDecisionFlag", () => {
  it.each([
    [undefined, false],
    ["", false],
    [true, true],
    [false, false],
    ["true", true],
    ["TRUE", true],
    ["False", false],
  ])("accepts %p", (raw, expected) => {
    expect(parseMergedDecisionFlag(raw)).toBe(expected);
  });

  it.each(["1", "yes", "on", "tru", " true", "0"])("rejects %p naming the variable only", (raw) => {
    try {
      parseMergedDecisionFlag(raw);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SaveDeadlineConfigError);
      expect((err as Error).message).toContain("MEMORY_SAVE_MERGED_DECISION");
      expect((err as Error).message).not.toContain(`"${raw}"`);
    }
  });
});

describe("SaveDeadline embedding budget and twin lock wait (AC-14 B2, A1)", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const settings = { deadlineMs: 20000, toleranceMs: 500 };

  it("names the minimum budget", () => {
    expect(MIN_EMBEDDING_BUDGET_MS).toBe(1000);
  });

  it("gives the embedding bound when there is room (not deadline driven)", () => {
    const d = new SaveDeadline(settings);
    expect(d.embeddingBudget(8000)).toEqual({ timeoutMs: 8000, deadlineDriven: false });
    jest.advanceTimersByTime(11500);
    // room = 8500 - 500 = 8000
    expect(d.embeddingBudget(8000)).toEqual({ timeoutMs: 8000, deadlineDriven: false });
    d.dispose();
  });

  it("clamps to remaining - tolerance and flags it deadline driven", () => {
    const d = new SaveDeadline(settings);
    jest.advanceTimersByTime(15000);
    expect(d.embeddingBudget(8000)).toEqual({ timeoutMs: 4500, deadlineDriven: true });
    d.dispose();
  });

  it("returns null when remaining - tolerance is below the minimum budget", () => {
    const d = new SaveDeadline(settings);
    jest.advanceTimersByTime(18501);
    expect(d.embeddingBudget(8000)).toBeNull();
    jest.advanceTimersByTime(1000);
    expect(d.embeddingBudget(8000)).toBeNull();
    d.dispose();
  });

  it("boundary: exactly the minimum budget is still usable", () => {
    const d = new SaveDeadline(settings);
    jest.advanceTimersByTime(18500);
    expect(d.embeddingBudget(8000)).toEqual({ timeoutMs: 1000, deadlineDriven: true });
    d.dispose();
  });

  it("twinLockWaitMs = min(default, max(1000, remaining + tolerance))", () => {
    const d = new SaveDeadline(settings);
    expect(TWIN_LOCK_WAIT_DEFAULT_MS).toBe(5000);
    expect(d.twinLockWaitMs()).toBe(5000);
    jest.advanceTimersByTime(17000);
    // remaining 3000 + 500
    expect(d.twinLockWaitMs()).toBe(3500);
    jest.advanceTimersByTime(3000);
    // expired: floor of 1000
    expect(d.twinLockWaitMs()).toBe(1000);
    d.dispose();
  });

  it("a rejecting promise that settles before the deadline propagates as a rejection, never as a timeout", async () => {
    const d = new SaveDeadline(settings);
    await expect(d.race(Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    d.dispose();
  });

  it("a clock stamp in the future (skew) never extends the deadline", () => {
    const d = new SaveDeadline(settings, { startedAt: Date.now() + 60000 });
    expect(d.remainingMs()).toBe(20000);
    jest.advanceTimersByTime(20000);
    expect(d.expired).toBe(true);
    d.dispose();
  });

  it("race on an expired deadline with a rejecting promise raises no unhandled rejection", async () => {
    jest.useRealTimers();
    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    const d = new SaveDeadline(settings, { startedAt: Date.now() - 25000 });
    const res = await d.race(Promise.reject(new Error("late boom")));
    expect(res).toEqual({ timedOut: true });
    await new Promise((r) => setImmediate(r));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    d.dispose();
  });
});

describe("save warning messages claim no cause", () => {
  it("fixed English texts, no ids or content, no 'time budget' claim", () => {
    const { SAVE_WARNINGS } = require("../../../../modules/memories/domain/save-warnings.js");
    expect(SAVE_WARNINGS.SAVE_SKIPPED_RESOLVER.message).toBe(
      "The conflict check was skipped and the memory was added.",
    );
    expect(SAVE_WARNINGS.SAVE_SKIPPED_SECTOR.message).toBe(
      "Sector classification was skipped; a heuristic sector was used.",
    );
    expect(SAVE_WARNINGS.SAVE_SKIPPED_RELATIONS.message).toBe(
      "Relations were not created for this save.",
    );
  });
});

describe("SaveDeadline (AC-14)", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const settings = { deadlineMs: 20000, toleranceMs: 500 };

  it("measures the clock from the request entry, not from construction", () => {
    const entry = Date.now();
    jest.advanceTimersByTime(7000);
    const deadline = new SaveDeadline(settings, { startedAt: entry });
    expect(deadline.remainingMs()).toBe(13000);
    expect(deadline.expired).toBe(false);
    deadline.dispose();
  });

  it("aborts its signal exactly at the deadline", () => {
    const deadline = new SaveDeadline(settings);
    jest.advanceTimersByTime(19999);
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.expired).toBe(false);
    jest.advanceTimersByTime(1);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.expired).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    deadline.dispose();
  });

  it("is already expired and aborted when the clock started past the deadline", () => {
    const deadline = new SaveDeadline(settings, {
      startedAt: Date.now() - 21000,
    });
    expect(deadline.expired).toBe(true);
    expect(deadline.signal.aborted).toBe(true);
    deadline.dispose();
  });

  it("gives every step the REMAINING time as its timeout (>= 1 ms, integer)", () => {
    const deadline = new SaveDeadline(settings);
    jest.advanceTimersByTime(5000);
    expect(deadline.stepTimeoutMs()).toBe(15000);
    jest.advanceTimersByTime(14999);
    expect(deadline.stepTimeoutMs()).toBe(1);
    deadline.dispose();
  });

  it("dispose clears the timer and never aborts afterwards", () => {
    const deadline = new SaveDeadline(settings);
    deadline.dispose();
    jest.advanceTimersByTime(60000);
    expect(deadline.signal.aborted).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("lockTimeoutMs stays below the remaining deadline minus the tolerance", () => {
    const deadline = new SaveDeadline(settings);
    expect(deadline.lockTimeoutMs(3000)).toBe(3000);
    jest.advanceTimersByTime(18000);
    // remaining 2000, tolerance 500 -> 1500
    expect(deadline.lockTimeoutMs(3000)).toBe(1500);
    jest.advanceTimersByTime(1900);
    expect(deadline.lockTimeoutMs(3000)).toBe(1);
    deadline.dispose();
  });

  it("race resolves with the value when it wins and reports timeout otherwise", async () => {
    const deadline = new SaveDeadline(settings);
    const won = await deadline.race(Promise.resolve("ok"));
    expect(won).toEqual({ timedOut: false, value: "ok" });

    const never = new Promise<string>(() => undefined);
    const pending = deadline.race(never);
    jest.advanceTimersByTime(20000);
    await expect(pending).resolves.toEqual({ timedOut: true });
    deadline.dispose();
  });

  it("race swallows a late rejection of the abandoned promise", async () => {
    const deadline = new SaveDeadline(settings);
    let rejectLate: (e: Error) => void = () => undefined;
    const late = new Promise<string>((_, reject) => {
      rejectLate = reject;
    });
    const pending = deadline.race(late);
    jest.advanceTimersByTime(20000);
    await expect(pending).resolves.toEqual({ timedOut: true });
    rejectLate(new Error("boom"));
    await Promise.resolve();
    deadline.dispose();
  });

  it("race on an already expired deadline reports timeout without waiting", async () => {
    const deadline = new SaveDeadline(settings, { startedAt: Date.now() - 25000 });
    await expect(
      deadline.race(new Promise<string>(() => undefined)),
    ).resolves.toEqual({ timedOut: true });
    deadline.dispose();
  });

  it("childSignal aborts with the deadline and on its own controller", () => {
    const deadline = new SaveDeadline(settings);
    const own = new AbortController();
    const child = deadline.childSignal(own.signal);
    expect(child.aborted).toBe(false);
    own.abort();
    expect(child.aborted).toBe(true);
    const other = deadline.childSignal(new AbortController().signal);
    jest.advanceTimersByTime(20000);
    expect(other.aborted).toBe(true);
    deadline.dispose();
  });
});
