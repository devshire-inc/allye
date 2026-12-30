import {
  AgentRunsRepository,
  RUN_SPEC_TOUCH_INTERVAL_MS,
} from "../../../../../modules/agent-runs/infrastructure/agent-runs.repository.js";

const NOW = new Date("2026-10-28T12:00:00.000Z");

function setup() {
  const tx = {
    agentRun: { count: jest.fn().mockResolvedValue(1) },
    agentRunSpec: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  return { tx, repository: new AgentRunsRepository({} as never) };
}

describe("AgentRunsRepository.touchRunSpecs (ALY-257 D-24)", () => {
  it("inserts new pairs with first_seen = last_seen = now and skips duplicates", async () => {
    const { tx, repository } = setup();
    await repository.touchRunSpecs(tx as never, "t-1", "u-1", "r-1", ["sp-1", "sp-2"], NOW);
    expect(tx.agentRunSpec.createMany).toHaveBeenCalledWith({
      data: [
        { run_id: "r-1", spec_id: "sp-1", first_seen_at: NOW, last_seen_at: NOW },
        { run_id: "r-1", spec_id: "sp-2", first_seen_at: NOW, last_seen_at: NOW },
      ],
      skipDuplicates: true,
    });
  });

  it("moves last_seen_at only for pairs older than the 60 s window, scoped by tenant and user through the run", async () => {
    const { tx, repository } = setup();
    await repository.touchRunSpecs(tx as never, "t-1", "u-1", "r-1", ["sp-1"], NOW);
    expect(RUN_SPEC_TOUCH_INTERVAL_MS).toBe(60_000);
    expect(tx.agentRunSpec.updateMany).toHaveBeenCalledWith({
      where: {
        run_id: "r-1",
        spec_id: { in: ["sp-1"] },
        last_seen_at: { lt: new Date(NOW.getTime() - 60_000) },
        run: { tenant_id: "t-1", user_id: "u-1" },
      },
      data: { last_seen_at: NOW },
    });
  });

  it("does nothing for no specs, and refuses a run that is not the user's", async () => {
    const { tx, repository } = setup();
    await repository.touchRunSpecs(tx as never, "t-1", "u-1", "r-1", [], NOW);
    expect(tx.agentRunSpec.createMany).not.toHaveBeenCalled();
    tx.agentRun.count.mockResolvedValue(0);
    await expect(repository.touchRunSpecs(tx as never, "t-1", "u-1", "r-2", ["sp-1"], NOW)).rejects.toThrow("agent run not owned");
    expect(tx.agentRunSpec.createMany).not.toHaveBeenCalled();
  });
});

describe("AgentRunsRepository.trimHistory (ALY-257 AC-20)", () => {
  it("counts and deletes non-task rows only, scoped by tenant, user and run, so task rows never evict state rows", async () => {
    const executeRaw = jest.fn().mockResolvedValue(0);
    const repository = new AgentRunsRepository({} as never);
    await repository.trimHistory({ $executeRaw: executeRaw } as never, "t-1", "u-1", "r-1", 200);
    const sql = executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect((text.match(/kind <> 'task'/g) ?? []).length).toBe(2);
    expect((text.match(/tenant_id = /g) ?? []).length).toBe(2);
    expect(sql.values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", 200]));
  });
});

describe("AgentRunsRepository.appendSubagentActivity (ALY-262 AC-03, AC-10, D-11)", () => {
  const PHRASES = [
    { at: "2026-10-29T12:00:01.000Z", text: "Read the ingest service", verb: "Read" },
    { at: "2026-10-29T12:00:02.000Z", text: "Edit the ingest service", verb: "Edit" },
  ];
  const run = async (phrases = PHRASES) => {
    const executeRaw = jest.fn().mockResolvedValue(1);
    await new AgentRunsRepository({} as never).appendSubagentActivity({ $executeRaw: executeRaw } as never, "t-1", "u-1", "r-1", "s-1", phrases);
    return executeRaw;
  };

  it("is ONE raw statement per step and batch (no read-modify-write), scoped by tenant and user in every predicate", async () => {
    const executeRaw = await run();
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const sql = executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect(text).toMatch(/UPDATE agent_subagents/);
    expect(text).toMatch(/r\.tenant_id = \? AND r\.user_id = \?/);
    expect(text).toMatch(/AND EXISTS \(SELECT 1 FROM agent_runs r WHERE r\.id = \? AND r\.tenant_id = \? AND r\.user_id = \?\)/);
    expect(sql.values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", "s-1"]));
    expect(sql.values.filter((v) => v === "u-1").length).toBeGreaterThanOrEqual(2);
  });

  it("hands the phrases over as one JSON array in order, with the item cap and the verb ceiling as parameters", async () => {
    const executeRaw = await run();
    const sql = executeRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).toContain(JSON.stringify(PHRASES));
    expect(sql.values).toContain(50);
    expect(sql.values).toContain(1_000_000);
  });

  it("collapses consecutive duplicates against the last stored item, keeps the newest items and caps each verb count", async () => {
    const text = ((await run()).mock.calls[0][0] as { strings: string[] }).strings.join("?");
    expect(text).toMatch(/lag\(i\.text, 1, c\.last_text\) OVER \(ORDER BY i\.ord\)/);
    expect(text).toMatch(/WHERE text IS DISTINCT FROM prev/);
    expect(text).toMatch(/ORDER BY ord DESC LIMIT/);
    expect(text).toMatch(/LEAST\(/);
    expect(text).toMatch(/jsonb_agg\(jsonb_build_object\('verb', verb, 'n', n\) ORDER BY ord\)/);
  });

  it("does nothing without phrases", async () => {
    expect((await run([])).mock.calls).toEqual([]);
  });
});

describe("AgentRunsRepository.fillSubagentDescription (ALY-262.3 AC-06)", () => {
  it("is ONE update that names the step, its run, tenant and user, and only matches a step with no description", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).fillSubagentDescription({ agentSubagent: { updateMany } } as never, "t-1", "u-1", "r-1", "s-1", "Review the plan");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "s-1", run_id: "r-1", tenant_id: "t-1", run: { user_id: "u-1" }, description: null },
      data: { description: "Review the plan" },
    });
  });
});

describe("AgentRunsRepository.fillSubagentTask (ALY-262.9 AC-14, BR-04)", () => {
  it("is ONE update scoped by step, run, tenant and user that only matches a step with no task", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).fillSubagentTask({ agentSubagent: { updateMany } } as never, "t-1", "u-1", "r-1", "s-1", "task-9");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "s-1", run_id: "r-1", tenant_id: "t-1", run: { user_id: "u-1" }, task_id: null },
      data: { task_id: "task-9" },
    });
  });
});

describe("AgentRunsRepository subagent phase (ALY-262.9 AC-12)", () => {
  it("insertSubagents writes phase (null by default) and updateSubagent patches it", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue({ id: "r-1" });
    const tx = { agentSubagent: { createMany, updateMany }, agentRun: { findFirst, count: jest.fn().mockResolvedValue(1) } } as never;
    const repo = new AgentRunsRepository({} as never);
    jest.spyOn(repo as never, "ensureRunOwned" as never).mockResolvedValue(undefined as never);
    const base = { id: "s", clientAgentId: "a", segment: 0, agentType: "x", role: null, state: "ended", startedAt: new Date(0), outcome: "pass", endedAt: new Date(0), lastTool: null, lastEventAt: new Date(0), taskId: null };
    await repo.insertSubagents(tx, "t-1", "u-1", "r-1", [{ ...base, phase: "stage" }, base]);
    expect(createMany.mock.calls[0][0].data.map((d: { phase: unknown }) => d.phase)).toEqual(["stage", null]);
    await repo.updateSubagent(tx, "t-1", "u-1", "r-1", "s", { phase: "publish" });
    expect(updateMany.mock.calls[0][0].data).toMatchObject({ phase: "publish" });
  });
});

describe("AgentRunsRepository.setRunLabel (ALY-262.3 AC-07, D-15)", () => {
  const call = async (source: "explicit" | "ai", cwdBase: string | null) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).setRunLabel({ agentRun: { updateMany } } as never, "t-1", "u-1", "r-1", { text: "Fix the login flow", source, cwdBase });
    expect(updateMany).toHaveBeenCalledTimes(1);
    return updateMany.mock.calls[0][0] as { where: Record<string, unknown>; data: Record<string, unknown> };
  };

  it("an ai label replaces only an empty or ai label; it never matches an explicit one", async () => {
    const { where, data } = await call("ai", "allye-api");
    expect(where).toEqual({ id: "r-1", tenant_id: "t-1", user_id: "u-1", OR: [{ label_source: null }, { label_source: "ai" }] });
    expect(data).toEqual({ label: "Fix the login flow", label_source: "ai", cwd_base: "allye-api" });
  });

  it("an explicit label replaces an empty, ai or explicit one", async () => {
    const { where } = await call("explicit", null);
    expect(where).toEqual({
      id: "r-1", tenant_id: "t-1", user_id: "u-1",
      OR: [{ label_source: null }, { label_source: "explicit" }, { label_source: "ai" }],
    });
  });

  it("leaves cwd_base alone when the batch carried no usable basename", async () => {
    const { data } = await call("ai", null);
    expect(data).not.toHaveProperty("cwd_base");
  });
});

describe("AgentRunsRepository.appendRunActivity (ALY-262.8 AC-11, D-06)", () => {
  const PHRASES = [
    { at: "2026-10-29T12:00:01.000Z", text: "Read the ingest service", verb: "Read" },
    { at: "2026-10-29T12:00:02.000Z", text: "Edit the ingest service", verb: "Edit" },
  ];
  const run = async (phrases = PHRASES) => {
    const executeRaw = jest.fn().mockResolvedValue(1);
    await new AgentRunsRepository({} as never).appendRunActivity({ $executeRaw: executeRaw } as never, "t-1", "u-1", "r-1", phrases);
    return executeRaw;
  };
  const sqlOf = (executeRaw: jest.Mock) => executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };

  it("is ONE raw statement updating agent_runs, naming tenant AND user in every predicate", async () => {
    const executeRaw = await run();
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const text = sqlOf(executeRaw).strings.join("?");
    expect(text).toMatch(/UPDATE agent_runs/);
    expect(text).toMatch(/FROM agent_runs r\s+WHERE r\.id = \? AND r\.tenant_id = \? AND r\.user_id = \?/);
    expect(text).toMatch(/WHERE id = \? AND tenant_id = \? AND user_id = \?/);
    expect(sqlOf(executeRaw).values.filter((v) => v === "u-1").length).toBeGreaterThanOrEqual(2);
    expect(sqlOf(executeRaw).values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1"]));
  });

  it("hands the phrases as one JSON array in order with the item cap and the verb ceiling as parameters", async () => {
    const values = sqlOf(await run()).values;
    expect(values).toContain(JSON.stringify(PHRASES));
    expect(values).toContain(50);
    expect(values).toContain(1_000_000);
  });

  it("applies the duplicate and the one-per-second rules in order against the last KEPT item, by the event's own at", async () => {
    const text = sqlOf(await run()).strings.join("?");
    expect(text).toMatch(/WITH RECURSIVE/);
    expect(text).toMatch(/IS DISTINCT FROM/);
    expect(text).toMatch(/interval '1 second'/);
    expect(text).toMatch(/::timestamptz/);
    expect(text).not.toMatch(/now\(\)|clock_timestamp|current_timestamp/i);
    expect(text).toMatch(/ORDER BY ord DESC LIMIT/);
    expect(text).toMatch(/LEAST\(/);
  });

  it("does nothing without phrases", async () => {
    expect((await run([])).mock.calls).toEqual([]);
  });
});

describe("AgentRunsRepository.updateProgress stateFlips (ALY-262.8 AC-13)", () => {
  it("adds the flips to the column in the same UPDATE as the state, named by tenant and user", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).updateProgress({ agentRun: { updateMany } } as never, "t-1", "u-1", "r-1", { state: "idle", stateFlips: 2 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "r-1", tenant_id: "t-1", user_id: "u-1" },
      data: { state: "idle", state_flips: { increment: 2 } },
    });
  });

  it("writes no state_flips without flips", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).updateProgress({ agentRun: { updateMany } } as never, "t-1", "u-1", "r-1", { state: "idle" });
    expect(updateMany.mock.calls[0][0].data).not.toHaveProperty("state_flips");
  });
});

describe("AgentRunsRepository.updateProgress pr (ALY-262.11 AC-16, D-19)", () => {
  it("writes pr_number in the same UPDATE as the gates, named by tenant and user", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).updateProgress({ agentRun: { updateMany } } as never, "t-1", "u-1", "r-1", { gates: ["CI_PENDING"], pr: 42 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "r-1", tenant_id: "t-1", user_id: "u-1" },
      data: { gates: ["CI_PENDING"], pr_number: 42 },
    });
  });

  it("writes no pr_number without a pr", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await new AgentRunsRepository({} as never).updateProgress({ agentRun: { updateMany } } as never, "t-1", "u-1", "r-1", { gates: [] });
    expect(updateMany.mock.calls[0][0].data).not.toHaveProperty("pr_number");
  });
});

describe("AgentRunsRepository ends and closes (ALY-268 AC-02)", () => {
  const E = { tu: "toolu_A", end: "2026-10-29T12:00:09.000Z", ok: true, until: "2026-10-29T12:02:09.000Z", now: "2026-10-29T12:00:09.000Z" };
  const exec = async (fn: (r: AgentRunsRepository, tx: never) => Promise<void>) => {
    const executeRaw = jest.fn().mockResolvedValue(1);
    await fn(new AgentRunsRepository({} as never), { $executeRaw: executeRaw } as never);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const sql = executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    return { text: sql.strings.join("?"), values: sql.values };
  };

  it("endRunActivityItem: one statement scoped by tenant AND user; sets end only on an item without one (a repeated end is ignored); keeps a tombstone only when no item has the tu", async () => {
    const { text, values } = await exec((r, tx) => r.endRunActivityItem(tx, "t-1", "u-1", "r-1", E));
    expect(text).toMatch(/UPDATE agent_runs/);
    expect(text).toMatch(/WHERE id = \? AND tenant_id = \? AND user_id = \?/);
    expect(text).toMatch(/x\.value->>'tu' = \? AND x\.value->'end' IS NULL/);
    expect(text).toMatch(/WHERE NOT \(SELECT v FROM has_item\)/);
    expect(text).toMatch(/> \?::timestamptz/);
    expect(values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", "toolu_A", E.end, "true", E.until, E.now]));
  });

  it("endSubagentActivityItem: names the step, its run and the owning user", async () => {
    const { text, values } = await exec((r, tx) => r.endSubagentActivityItem(tx, "t-1", "u-1", "r-1", "s-1", { ...E, ok: null }));
    expect(text).toMatch(/UPDATE agent_subagents/);
    expect(text).toMatch(/r\.tenant_id = \? AND r\.user_id = \?/);
    expect(values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", "s-1", "null"]));
  });

  it("closeRunOpenActivity: ONE statement closing the run's and its steps' open items started at or before the end, ok null", async () => {
    const { text, values } = await exec((r, tx) => r.closeRunOpenActivity(tx, "t-1", "u-1", "r-1", E.end));
    expect(text).toMatch(/WITH closed_run AS \(\s*UPDATE agent_runs/);
    expect(text).toMatch(/UPDATE agent_subagents/);
    expect(text).toMatch(/'ok', 'null'::jsonb/);
    expect(text).toMatch(/\(x\.value->>'at'\)::timestamptz <= \?::timestamptz/);
    expect(text).toMatch(/r\.tenant_id = \? AND r\.user_id = \?/);
    expect(values).toEqual(expect.arrayContaining(["t-1", "u-1", "r-1", E.end]));
  });

  it("closeSubagentOpenActivity: one step, owned by the user", async () => {
    const { text } = await exec((r, tx) => r.closeSubagentOpenActivity(tx, "t-1", "u-1", "r-1", "s-1", E.end));
    expect(text).toMatch(/WHERE id = \? AND run_id = \? AND tenant_id = \?/);
    expect(text).toMatch(/r\.tenant_id = \? AND r\.user_id = \?/);
  });

  it("the appends carry tu through, close the previous open items by the first kept phrase and apply a live tombstone", async () => {
    const run = await exec((r, tx) => r.appendRunActivity(tx, "t-1", "u-1", "r-1", [{ at: E.end, text: "Run the unit tests", verb: "Run", tu: "toolu_A" }], new Date(E.now)));
    expect(run.text).toMatch(/e\.value->>'tu' AS tu/);
    expect(run.text).toMatch(/tb\.value->>'tu' = k\.tu/);
    expect(run.text).toMatch(/jsonb_build_object\('tu', k\.tu\)/);
    expect(run.text).toMatch(/lead\(k\.ev_at\) OVER \(ORDER BY k\.ord\)/);
    expect(run.values).toContain(E.now);
    const sub = await exec((r, tx) => r.appendSubagentActivity(tx, "t-1", "u-1", "r-1", "s-1", [{ at: E.end, text: "Run the unit tests", verb: "Run", tu: "toolu_A" }]));
    expect(sub.text).toMatch(/tb\.value->>'tu' = k\.tu/);
    expect(sub.text).toMatch(/'ok', 'null'::jsonb/);
  });
});
