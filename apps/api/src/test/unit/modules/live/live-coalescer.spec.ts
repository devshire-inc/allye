import { LiveCoalescer, COALESCE_WINDOW_MS, carriesTexts, stripTexts } from "../../../../modules/live/live-coalescer.js";

type Sent = { event: string; data: Record<string, unknown> };

function setup() {
  const sent: Sent[] = [];
  const coalescer = new LiveCoalescer((event, data) => {
    sent.push({ event, data });
  });
  return { sent, coalescer };
}

const upd = (id: string, n: number) => ({ id, n });

describe("LiveCoalescer", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("AC-08: ten run.updated within 1s deliver the first at once and one trailing with the latest", () => {
    const { sent, coalescer } = setup();
    for (let i = 1; i <= 10; i++) {
      coalescer.push("live.run.updated", upd("r1", i));
      jest.advanceTimersByTime(90);
    }
    expect(sent).toEqual([{ event: "live.run.updated", data: upd("r1", 1) }]);
    jest.advanceTimersByTime(COALESCE_WINDOW_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ event: "live.run.updated", data: upd("r1", 10) });
    expect(coalescer.coalescedCount).toBe(8);
    jest.advanceTimersByTime(5000);
    expect(sent).toHaveLength(2);
    coalescer.dispose();
  });

  it("a single update delivers once with no trailing duplicate and the next one after the window is immediate", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", upd("r1", 1));
    jest.advanceTimersByTime(COALESCE_WINDOW_MS + 1);
    expect(sent).toHaveLength(1);
    coalescer.push("live.run.updated", upd("r1", 2));
    expect(sent).toHaveLength(2);
    expect(coalescer.coalescedCount).toBe(0);
    coalescer.dispose();
  });

  it("keeps independent timers per run id", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", upd("a", 1));
    coalescer.push("live.run.updated", upd("b", 1));
    coalescer.push("live.run.updated", upd("a", 2));
    coalescer.push("live.run.updated", upd("b", 2));
    expect(sent.map((s) => s.data)).toEqual([upd("a", 1), upd("b", 1)]);
    jest.advanceTimersByTime(COALESCE_WINDOW_MS);
    expect(sent.map((s) => s.data)).toEqual([upd("a", 1), upd("b", 1), upd("a", 2), upd("b", 2)]);
    coalescer.dispose();
  });

  it("never drops or merges event, ended and spec.progress, and resync, in order", () => {
    const { sent, coalescer } = setup();
    const events = [
      "live.event",
      "live.spec.progress",
      "live.resync",
      "live.event",
    ];
    events.forEach((e, i) => coalescer.push(e, { id: "r1", i }));
    coalescer.push("live.run.ended", { id: "r1" });
    expect(sent.map((s) => s.event)).toEqual([...events, "live.run.ended"]);
    expect(coalescer.coalescedCount).toBe(0);
    coalescer.dispose();
  });

  describe("ALY-212 BR-04: live.subagent.updated per subagent", () => {
    const sub = (runId: string, id: string, n: number) => ({ runId, subagent: { id, n } });

    it("AC-05: several updates of one subagent in a window deliver the first at once and the latest at the window end", () => {
      const { sent, coalescer } = setup();
      for (let i = 1; i <= 5; i++) coalescer.push("live.subagent.updated", sub("r1", "s1", i));
      expect(sent).toEqual([{ event: "live.subagent.updated", data: sub("r1", "s1", 1) }]);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS);
      expect(sent).toEqual([
        { event: "live.subagent.updated", data: sub("r1", "s1", 1) },
        { event: "live.subagent.updated", data: sub("r1", "s1", 5) },
      ]);
      expect(coalescer.coalescedCount).toBe(3);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS * 3);
      expect(sent).toHaveLength(2);
      coalescer.dispose();
    });

    it("AC-05: different subagents, the run update and every live.event are never merged with each other", () => {
      const { sent, coalescer } = setup();
      coalescer.push("live.run.updated", { id: "s1", n: 0 });
      coalescer.push("live.subagent.updated", sub("r1", "s1", 1));
      coalescer.push("live.subagent.updated", sub("r1", "s2", 1));
      coalescer.push("live.subagent.updated", sub("r2", "s1", 1));
      coalescer.push("live.event", { event: { id: "e1" } });
      coalescer.push("live.event", { event: { id: "e2" } });
      expect(sent.map((s) => s.event)).toEqual([
        "live.run.updated",
        "live.subagent.updated",
        "live.subagent.updated",
        "live.subagent.updated",
        "live.event",
        "live.event",
      ]);
      expect(coalescer.coalescedCount).toBe(0);
      coalescer.dispose();
    });

    it("run.ended does not cancel a pending subagent update of that run", () => {
      const { sent, coalescer } = setup();
      coalescer.push("live.subagent.updated", sub("r1", "s1", 1));
      coalescer.push("live.subagent.updated", sub("r1", "s1", 2));
      coalescer.push("live.run.ended", { id: "r1" });
      jest.advanceTimersByTime(COALESCE_WINDOW_MS);
      expect(sent.map((s) => [s.event, (s.data.subagent as { n?: number } | undefined)?.n])).toEqual([
        ["live.subagent.updated", 1],
        ["live.run.ended", undefined],
        ["live.subagent.updated", 2],
      ]);
      coalescer.dispose();
    });

    it("delivers a subagent.updated without string run or subagent ids immediately (cannot be keyed)", () => {
      const { sent, coalescer } = setup();
      coalescer.push("live.subagent.updated", { runId: "r1", subagent: null });
      coalescer.push("live.subagent.updated", { runId: "r1", subagent: null });
      coalescer.push("live.subagent.updated", { subagent: { id: "s1" } });
      coalescer.push("live.subagent.updated", { subagent: { id: "s1" } });
      expect(sent).toHaveLength(4);
      expect(jest.getTimerCount()).toBe(0);
      coalescer.dispose();
    });
  });

  describe("ALY-216: live.tool per (run, subagent)", () => {
    const tl = (runId: string, subagentId: string | null, tool: string) => ({ runId, subagentId, tool, activity: null, at: "2026-10-23T12:00:00.000Z" });

    it("AC-04: several live.tool of one (run, subagent) in a window deliver the first at once and the latest at the window end", () => {
      const { sent, coalescer } = setup();
      for (const t of ["A", "B", "C"]) coalescer.push("live.tool", tl("r1", null, t));
      expect(sent).toEqual([{ event: "live.tool", data: tl("r1", null, "A") }]);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS);
      expect(sent.map((s) => s.data.tool)).toEqual(["A", "C"]);
      expect(coalescer.coalescedCount).toBe(1);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS * 3);
      expect(sent).toHaveLength(2);
      coalescer.dispose();
    });

    it("AC-04: another subagent, the main session and another run are coalesced independently", () => {
      const { sent, coalescer } = setup();
      coalescer.push("live.tool", tl("r1", null, "A"));
      coalescer.push("live.tool", tl("r1", "s1", "A"));
      coalescer.push("live.tool", tl("r1", "s2", "A"));
      coalescer.push("live.tool", tl("r2", null, "A"));
      coalescer.push("live.tool", tl("r1", null, "B"));
      coalescer.push("live.tool", tl("r1", "s1", "B"));
      expect(sent.map((s) => [s.data.runId, s.data.subagentId, s.data.tool])).toEqual([
        ["r1", null, "A"],
        ["r1", "s1", "A"],
        ["r1", "s2", "A"],
        ["r2", null, "A"],
      ]);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS);
      expect(sent.slice(4).map((s) => [s.data.runId, s.data.subagentId, s.data.tool])).toEqual([
        ["r1", null, "B"],
        ["r1", "s1", "B"],
      ]);
      coalescer.dispose();
    });

    it("AC-05: run.ended cancels every pending tool slot of that run only, matched with the trailing colon, and counts them", () => {
      const { sent, coalescer } = setup();
      // "r1" is a prefix of "r10": its slots must survive the end of r1
      for (const [runId, sub] of [["r1", null], ["r1", "s1"], ["r10", null], ["r10", "s1"]] as const) {
        coalescer.push("live.tool", tl(runId, sub, "A"));
        coalescer.push("live.tool", tl(runId, sub, "B"));
      }
      coalescer.push("live.run.ended", { id: "r1" });
      expect(coalescer.coalescedCount).toBe(2);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS * 3);
      expect(sent.slice(4).map((s) => [s.event, s.data.runId ?? s.data.id, s.data.subagentId ?? null, s.data.tool ?? null])).toEqual([
        ["live.run.ended", "r1", null, null],
        ["live.tool", "r10", null, "B"],
        ["live.tool", "r10", "s1", "B"],
      ]);
      coalescer.push("live.tool", tl("r1", null, "C"));
      expect(sent[sent.length - 1].data.tool).toBe("C");
      coalescer.dispose();
    });

    it("delivers a live.tool without a string runId or a string/null subagentId immediately (cannot be keyed)", () => {
      const { sent, coalescer } = setup();
      coalescer.push("live.tool", { subagentId: null, tool: "A" });
      coalescer.push("live.tool", { subagentId: null, tool: "A" });
      coalescer.push("live.tool", { runId: "r1", tool: "A" });
      coalescer.push("live.tool", { runId: "r1", subagentId: 5, tool: "A" });
      expect(sent).toHaveLength(4);
      expect(jest.getTimerCount()).toBe(0);
      coalescer.dispose();
    });
  });

  it("keeps order between an immediate event and pending trailing updates", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", upd("r1", 1));
    coalescer.push("live.run.updated", upd("r1", 2));
    coalescer.push("live.event", { id: "e1" });
    expect(sent.map((s) => s.event)).toEqual(["live.run.updated", "live.event"]);
    jest.advanceTimersByTime(COALESCE_WINDOW_MS);
    expect(sent.map((s) => s.event)).toEqual(["live.run.updated", "live.event", "live.run.updated"]);
    coalescer.dispose();
  });

  it("run.ended cancels that run's pending trailing update only", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", upd("a", 1));
    coalescer.push("live.run.updated", upd("a", 2));
    coalescer.push("live.run.updated", upd("b", 1));
    coalescer.push("live.run.updated", upd("b", 2));
    coalescer.push("live.run.ended", { id: "a" });
    jest.advanceTimersByTime(COALESCE_WINDOW_MS * 3);
    expect(sent.map((s) => [s.event, s.data.id, (s.data as { n?: number }).n])).toEqual([
      ["live.run.updated", "a", 1],
      ["live.run.updated", "b", 1],
      ["live.run.ended", "a", undefined],
      ["live.run.updated", "b", 2],
    ]);
    coalescer.dispose();
  });

  it("dispose clears all timers and delivers nothing afterwards", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", upd("a", 1));
    coalescer.push("live.run.updated", upd("a", 2));
    coalescer.push("live.run.updated", upd("b", 1));
    expect(jest.getTimerCount()).toBe(2);
    coalescer.dispose();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(5000);
    expect(sent).toHaveLength(2);
    coalescer.push("live.run.updated", upd("a", 3));
    coalescer.push("live.event", { id: "x" });
    expect(sent).toHaveLength(2);
  });

  it("clears its timer once a window passes with nothing pending", () => {
    const { coalescer } = setup();
    coalescer.push("live.run.updated", upd("a", 1));
    jest.advanceTimersByTime(COALESCE_WINDOW_MS);
    expect(jest.getTimerCount()).toBe(0);
    coalescer.dispose();
  });

  it("delivers a run.updated without a string id immediately (cannot be keyed)", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.run.updated", { n: 1 });
    coalescer.push("live.run.updated", { n: 2 });
    expect(sent).toHaveLength(2);
    coalescer.dispose();
  });

  it("a throwing deliver never escapes and never leaves a stuck window (leading and trailing)", () => {
    const calls: number[] = [];
    let fail = true;
    const coalescer = new LiveCoalescer((_e, data) => {
      calls.push(data.n as number);
      if (fail) throw new Error("stream closed");
    });
    expect(() => coalescer.push("live.run.updated", upd("r1", 1))).not.toThrow();
    coalescer.push("live.run.updated", upd("r1", 2));
    expect(() => jest.advanceTimersByTime(COALESCE_WINDOW_MS)).not.toThrow();
    expect(calls).toEqual([1, 2]);
    expect(() => coalescer.push("live.event", { n: 3 })).not.toThrow();
    fail = false;
    jest.advanceTimersByTime(COALESCE_WINDOW_MS * 2);
    expect(jest.getTimerCount()).toBe(0);
    coalescer.push("live.run.updated", upd("r1", 4));
    expect(calls).toEqual([1, 2, 3, 4]);
    coalescer.dispose();
  });
});

describe("LiveCoalescer ALY-257 (D-23, D-31, AC-07)", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const tool = (activity: string | null) => ({ runId: "r1", subagentId: null, tool: "Bash", activity, at: "2026-10-28T12:00:00Z" });
  const sub = (desc: string | null) => ({ runId: "r1", subagent: { id: "s1", desc, summary: "summary text here", tool: "Bash" } });

  it("coalesces repeated live.spec.progress per spec and task: first at once, latest at the trailing edge", async () => {
    const { sent, coalescer } = setup();
    for (let i = 1; i <= 5; i++) coalescer.push("live.spec.progress", { specKey: "ALY-7", taskKey: "ALY-7.1", from: "todo", to: `s${i}` });
    coalescer.push("live.spec.progress", { specKey: "ALY-7", taskKey: "ALY-7.2", from: "todo", to: "done" });
    expect(sent.map((m) => m.data.taskKey)).toEqual(["ALY-7.1", "ALY-7.2"]);
    await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
    expect(sent).toHaveLength(3);
    expect(sent[2].data).toMatchObject({ taskKey: "ALY-7.1", to: "s5" });
  });

  it("delivers a live.spec.progress without a task key unmerged", () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.spec.progress", { specKey: "ALY-7" });
    coalescer.push("live.spec.progress", { specKey: "ALY-7" });
    expect(sent).toHaveLength(2);
  });

  it("a run going idle cancels its pending tool activity, so none arrives after the idle", async () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.tool", tool("reading the config"));
    coalescer.push("live.tool", tool("editing the config"));
    coalescer.push("live.run.updated", { id: "r1", state: "idle" });
    await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS * 3);
    expect(sent.map((m) => m.event)).toEqual(["live.tool", "live.run.updated"]);
    expect(JSON.stringify(sent)).not.toContain("editing the config");
  });

  it("a run that stays working keeps its pending tool push", async () => {
    const { sent, coalescer } = setup();
    coalescer.push("live.tool", tool("reading the config"));
    coalescer.push("live.tool", tool("editing the config"));
    coalescer.push("live.run.updated", { id: "r1", state: "working" });
    await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
    expect(sent.filter((m) => m.event === "live.tool")).toHaveLength(2);
  });

  describe("allowTexts at the trailing flush", () => {
    function guarded(allow: () => boolean | Promise<boolean>) {
      const sent: Sent[] = [];
      const coalescer = new LiveCoalescer((event, data) => void sent.push({ event, data }), { allowTexts: allow });
      return { sent, coalescer };
    }

    it("strips tool activity, desc and summary from a pending push when the owner turned the setting off", async () => {
      const { sent, coalescer } = guarded(() => false);
      coalescer.push("live.tool", tool("first phrase here"));
      coalescer.push("live.tool", tool("second phrase here"));
      coalescer.push("live.subagent.updated", sub("first desc text"));
      coalescer.push("live.subagent.updated", sub("second desc text"));
      coalescer.push("live.event", { event: { id: "e1", kind: "sub_start", desc: "d d d d" } });
      await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      const trailing = sent.slice(3);
      expect(trailing.find((m) => m.event === "live.tool")?.data.activity).toBeNull();
      expect(trailing.find((m) => m.event === "live.subagent.updated")?.data.subagent).toMatchObject({ desc: null, summary: null, tool: "Bash" });
      expect(JSON.stringify(trailing)).not.toContain("second");
    });

    it("keeps the texts while the setting is on", async () => {
      const { sent, coalescer } = guarded(() => true);
      coalescer.push("live.tool", tool("first phrase here"));
      coalescer.push("live.tool", tool("second phrase here"));
      await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      expect(sent[1].data.activity).toBe("second phrase here");
    });

    it("fails closed when the lookup throws, and a push without texts never asks", async () => {
      const allow = jest.fn().mockRejectedValue(new Error("db down"));
      const { sent, coalescer } = guarded(allow);
      coalescer.push("live.tool", tool("first phrase here"));
      coalescer.push("live.tool", tool("second phrase here"));
      coalescer.push("live.run.updated", { id: "r2", n: 1 });
      coalescer.push("live.run.updated", { id: "r2", n: 2 });
      await jest.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      expect(sent.find((m) => m.event === "live.tool" && m.data.activity === null)).toBeDefined();
      expect(allow).toHaveBeenCalledTimes(2); // leading + trailing tool push; run.updated never asks
    });

    it("strips texts from IMMEDIATE and LEADING deliveries too, and keeps the order of the stream", async () => {
      const { sent, coalescer } = guarded(() => false);
      coalescer.push("live.event", { event: { id: "e1", kind: "sub_start", desc: "secret words here" } });
      coalescer.push("live.tool", tool("leading phrase here"));
      coalescer.push("live.run.updated", { id: "r9", n: 1 });
      await jest.advanceTimersByTimeAsync(1);
      expect(sent.map((m) => m.event)).toEqual(["live.event", "live.tool", "live.run.updated"]);
      expect(JSON.stringify(sent)).not.toContain("secret words");
      expect(JSON.stringify(sent)).not.toContain("leading phrase");
    });

    it("re-checks right before each delivery: a setting turned off between two pushes strips only the later one", async () => {
      let on = true;
      const { sent, coalescer } = guarded(() => on);
      coalescer.push("live.event", { event: { id: "e1", kind: "sub_start", desc: "first text here" } });
      await jest.advanceTimersByTimeAsync(1);
      on = false;
      coalescer.push("live.event", { event: { id: "e2", kind: "sub_start", desc: "second text here" } });
      await jest.advanceTimersByTimeAsync(1);
      expect((sent[0].data.event as Record<string, unknown>).desc).toBe("first text here");
      expect(sent[1].data.event).not.toHaveProperty("desc");
    });

    it("drops a pending flush after dispose", async () => {
      const { sent, coalescer } = guarded(() => true);
      coalescer.push("live.tool", tool("first phrase here"));
      coalescer.push("live.tool", tool("second phrase here"));
      await jest.advanceTimersByTimeAsync(1);
      jest.advanceTimersByTime(COALESCE_WINDOW_MS);
      coalescer.dispose();
      await jest.advanceTimersByTimeAsync(10);
      expect(sent).toHaveLength(1);
    });
  });

  it("carriesTexts and stripTexts are pure and leave other events alone", () => {
    const data = { id: "r1" };
    expect(carriesTexts("live.run.updated", data)).toBe(false);
    expect(stripTexts("live.run.updated", data)).toBe(data);
    const original = sub("desc desc desc");
    stripTexts("live.subagent.updated", original);
    expect((original.subagent as Record<string, unknown>).desc).toBe("desc desc desc");
  });
});

describe("ALY-262.5 AC-05, AC-08: texts of phrases, labels and activity lists", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const ph = (...texts: string[]) => texts.map((text, i) => ({ at: `2026-10-23T12:00:0${i}.000Z`, text }));

  it("carriesTexts: live.tool with phrases, live.run.updated with a label field, live.subagent.updated with an activity list", () => {
    expect(carriesTexts("live.tool", { runId: "r", activity: null, phrases: ph("Read a file") })).toBe(true);
    expect(carriesTexts("live.tool", { runId: "r", activity: null, phrases: [] })).toBe(false);
    expect(carriesTexts("live.run.updated", { id: "r", label: "Auth refactor", labelSource: null, cwdBase: null })).toBe(true);
    expect(carriesTexts("live.run.updated", { id: "r", label: null, labelSource: "ai", cwdBase: null })).toBe(true);
    expect(carriesTexts("live.run.updated", { id: "r", label: null, labelSource: null, cwdBase: "allye-api" })).toBe(true);
    expect(carriesTexts("live.run.updated", { id: "r", label: null, labelSource: null, cwdBase: null })).toBe(false);
    expect(carriesTexts("live.subagent.updated", { runId: "r", subagent: { id: "s", desc: null, summary: null, activity: [] } })).toBe(true);
    expect(carriesTexts("live.subagent.updated", { runId: "r", subagent: { id: "s", desc: null, summary: null, activity: null } })).toBe(false);
  });

  it("stripTexts removes phrases, the latest phrase, the label fields and the step activity, and is pure", () => {
    const tool = { runId: "r", subagentId: "s", tool: "Read", activity: "Read a file", phrases: ph("Read a file"), at: "t" };
    expect(stripTexts("live.tool", tool)).toEqual({ ...tool, activity: null, phrases: [] });
    expect(tool.phrases).toHaveLength(1);
    const run = { id: "r", state: "working", label: "L", labelSource: "ai", cwdBase: "x" };
    expect(stripTexts("live.run.updated", run)).toEqual({ id: "r", state: "working", label: null, labelSource: null, cwdBase: null, activity: null });
    const sub = { runId: "r", subagent: { id: "s", desc: "d", summary: "m", activity: ph("Read a file"), state: "running" } };
    expect(stripTexts("live.subagent.updated", sub)).toEqual({ runId: "r", subagent: { id: "s", desc: null, summary: null, activity: null, activityCount: 0, activityVerbs: [], state: "running" } });
  });

  it("a trailing live.tool merges the phrases of the pending ones in order (never the latest only), newest 50", () => {
    const sent: Array<{ event: string; data: any }> = [];
    const coalescer = new LiveCoalescer((event, data) => sent.push({ event, data }));
    const tl = (n: number, count: number) => ({
      runId: "r1", subagentId: "s1", tool: `T${n}`, activity: `Read file ${n}`,
      phrases: Array.from({ length: count }, (_v, i) => ({ at: "t", text: `Read file ${n}-${i}` })),
    });
    coalescer.push("live.tool", tl(1, 1));
    coalescer.push("live.tool", tl(2, 40));
    coalescer.push("live.tool", tl(3, 30));
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(COALESCE_WINDOW_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1].data.tool).toBe("T3");
    expect(sent[1].data.phrases).toHaveLength(50);
    expect(sent[1].data.phrases[49].text).toBe("Read file 3-29");
    expect(sent[1].data.phrases[0].text).toBe("Read file 2-20");
    coalescer.dispose();
  });

  it("allowTexts false strips a live.run.updated label and a live.tool phrase list at delivery (fail closed)", async () => {
    jest.useRealTimers();
    const sent: Array<{ event: string; data: any }> = [];
    const coalescer = new LiveCoalescer((event, data) => sent.push({ event, data }), { allowTexts: () => false });
    coalescer.push("live.run.updated", { id: "r1", label: "L", labelSource: "ai", cwdBase: "x" });
    coalescer.push("live.tool", { runId: "r1", subagentId: null, tool: "Read", activity: null, phrases: ph("Read a file") });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([
      { event: "live.run.updated", data: { id: "r1", label: null, labelSource: null, cwdBase: null, activity: null } },
      { event: "live.tool", data: { runId: "r1", subagentId: null, tool: "Read", activity: null, phrases: [] } },
    ]);
    coalescer.dispose();
  });
});

describe("ALY-262.10: run.activity and step counters are texts", () => {
  it("carriesTexts sees run.activity and subagent counters/verbs; stripTexts zeroes them", () => {
    expect(carriesTexts("live.run.updated", { id: "r", activity: [{ at: "2026-05-10T10:00:00Z", text: "Read a file" }] })).toBe(true);
    expect(carriesTexts("live.run.updated", { id: "r", activity: [], stateFlips: 3 })).toBe(false);
    expect(carriesTexts("live.subagent.updated", { runId: "r", subagent: { id: "s", activity: null, activityCount: 4, activityVerbs: [] } })).toBe(true);
    expect(carriesTexts("live.subagent.updated", { runId: "r", subagent: { id: "s", activity: null, activityCount: 0, activityVerbs: [{ verb: "Read", n: 1 }] } })).toBe(true);
    const run = { id: "r", stateFlips: 3, activity: [{ at: "2026-05-10T10:00:00Z", text: "Read a file" }] };
    expect(stripTexts("live.run.updated", run)).toMatchObject({ stateFlips: 3, activity: null });
    expect(stripTexts("live.subagent.updated", { runId: "r", subagent: { id: "s", phase: "stage", activityCount: 4, activityVerbs: [{ verb: "Read", n: 4 }], activity: [] } })).toEqual({
      runId: "r",
      subagent: { id: "s", phase: "stage", desc: null, summary: null, activity: null, activityCount: 0, activityVerbs: [] },
    });
  });
});

describe("ALY-262.11: run.pr is metadata, never a text", () => {
  it("carriesTexts ignores pr and stripTexts keeps it", () => {
    expect(carriesTexts("live.run.updated", { id: "r", pr: 12, activity: null })).toBe(false);
    const run = { id: "r", pr: 12, label: "x", labelSource: "ai", cwdBase: "b", activity: [{ at: "2026-05-10T10:00:00Z", text: "Read a file" }] };
    expect(stripTexts("live.run.updated", run)).toEqual({ id: "r", pr: 12, label: null, labelSource: null, cwdBase: null, activity: null });
  });
});

describe("request events (ALY-268.7 AC-13, AC-24, BR-03)", () => {
  const ev = { id: "r1", runId: "run", state: "pending", expiresAt: "x", answerable: true, kind: "permission", tool: "Read", risk: "normal" };
  it("carriesTexts: phrase, questions or nonce only", () => {
    expect(carriesTexts("request", ev)).toBe(false);
    expect(carriesTexts("request", { ...ev, phrase: "p" })).toBe(true);
    expect(carriesTexts("request", { ...ev, questions: [] })).toBe(true);
    expect(carriesTexts("request", { ...ev, nonce: "n" })).toBe(true);
  });
  it("stripTexts removes phrase, questions and nonce, keeps the structure and makes it not answerable", () => {
    const out = stripTexts("request", { ...ev, phrase: "p", questions: [{}], nonce: "n" });
    expect(out).toEqual({ ...ev, answerable: false });
  });
});
