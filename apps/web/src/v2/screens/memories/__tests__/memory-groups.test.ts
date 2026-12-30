// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { TMemory } from "@/types/memory.types";

import { flattenMemories, groupMemories, groupOf, localDayDiff } from "../memory-groups";

// Local-time fixtures: every instant is built with the local Date constructor so the boundaries hold in any TZ.
const NOW = new Date(2026, 9, 17, 12, 0, 0); // Sat 17 Oct 2026 12:00 local
const at = (day: number, h = 12, m = 0, s = 0, month = 9) => new Date(2026, month, day, h, m, s).toISOString();

const memory = (id: string, updatedAt: string, createdAt = updatedAt): TMemory => ({
  id, title: id, content: "", tags: [], importance: "medium", status: "active", accessCount: 0, createdAt, updatedAt,
});

afterEach(() => vi.useRealTimers());

describe("groupOf (AC-06): local calendar date", () => {
  it("splits today, yesterday, this week and earlier on local midnight", () => {
    expect(groupOf(at(17, 0, 0, 0), NOW)).toBe("today");
    expect(groupOf(at(17, 23, 59, 59), NOW)).toBe("today");
    expect(groupOf(at(16, 23, 59, 59), NOW)).toBe("yesterday");
    expect(groupOf(at(16, 0, 0, 0), NOW)).toBe("yesterday");
    expect(groupOf(at(15, 23, 59, 59), NOW)).toBe("week");
  });

  it("the week is the last 7 local days: day 6 back is in, day 7 back is earlier", () => {
    expect(groupOf(at(11, 0, 0, 0), NOW)).toBe("week");
    expect(groupOf(at(10, 23, 59, 59), NOW)).toBe("earlier");
  });

  it("is decided at the local midnight of NOW itself", () => {
    const justAfterMidnight = new Date(2026, 9, 17, 0, 0, 1);
    expect(groupOf(at(16, 23, 59, 59), justAfterMidnight)).toBe("yesterday");
    const justBefore = new Date(2026, 9, 16, 23, 59, 59);
    expect(groupOf(at(17, 0, 0, 0), justBefore)).toBe("today");
  });

  describe("DST (America/New_York pinned: 23h day on 8 Mar 2026, 25h day on 1 Nov 2026)", () => {
    const original = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = "America/New_York";
    });
    afterAll(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });

    it("runs in the pinned zone", () => {
      expect(new Date(2026, 2, 8, 12).getTimezoneOffset()).toBe(240);
      expect(new Date(2026, 2, 7, 12).getTimezoneOffset()).toBe(300);
    });

    it("counts calendar days across the 23h day, not 24h spans", () => {
      // 46 real hours apart (1.92 days) but two calendar days apart: elapsed-time math says yesterday-ish.
      const now = new Date(2026, 2, 8, 23, 30);
      expect(localDayDiff(new Date(2026, 2, 7, 0, 30), now)).toBe(1);
      expect(groupOf(new Date(2026, 2, 7, 0, 30).toISOString(), now)).toBe("yesterday");
      expect(groupOf(new Date(2026, 2, 6, 23, 59).toISOString(), now)).toBe("week");
    });

    it("counts calendar days across the 25h day, not 24h spans", () => {
      // 24h30m apart with a 25h day in between: same calendar day pair, but 1.02 days elapsed.
      const now = new Date(2026, 10, 1, 23, 45);
      expect(localDayDiff(new Date(2026, 10, 1, 0, 15), now)).toBe(0);
      expect(groupOf(new Date(2026, 9, 31, 23, 50).toISOString(), now)).toBe("yesterday");
      const later = new Date(2026, 10, 2, 0, 15);
      expect(localDayDiff(new Date(2026, 9, 31, 23, 45), later)).toBe(2);
      expect(groupOf(new Date(2026, 9, 30, 0, 30).toISOString(), new Date(2026, 10, 1, 23, 30))).toBe("week");
    });

    it("the week edge holds across the transition", () => {
      const now = new Date(2026, 2, 12, 9, 0);
      expect(groupOf(new Date(2026, 2, 6, 0, 5).toISOString(), now)).toBe("week");
      expect(groupOf(new Date(2026, 2, 5, 23, 55).toISOString(), now)).toBe("earlier");
    });
  });

  it("a future date counts as today and an invalid date as earlier", () => {
    expect(groupOf(at(20), NOW)).toBe("today");
    expect(groupOf("not-a-date", NOW)).toBe("earlier");
  });
});

describe("groupMemories", () => {
  const rows = [
    memory("a", at(17, 9)), memory("b", at(16, 9)), memory("c", at(12, 9)), memory("d", at(1, 9)), memory("e", at(17, 8)),
  ];

  it("groups in TODAY, YESTERDAY, THIS WEEK, EARLIER order and keeps the server order inside a group", () => {
    const groups = groupMemories(rows, "updated", NOW);
    expect(groups.map((g) => g.label)).toEqual(["TODAY", "YESTERDAY", "THIS WEEK", "EARLIER"]);
    expect(groups[0].memories.map((m) => m.id)).toEqual(["a", "e"]);
  });

  it("omits empty groups", () => {
    const groups = groupMemories([memory("a", at(17)), memory("d", at(1))], "updated", NOW);
    expect(groups.map((g) => g.label)).toEqual(["TODAY", "EARLIER"]);
    expect(groupMemories([], "updated", NOW)).toEqual([]);
  });

  it("uses createdAt for the created sort and updatedAt for the updated sort", () => {
    const m = memory("a", at(17), at(1));
    expect(groupMemories([m], "updated", NOW)[0].label).toBe("TODAY");
    expect(groupMemories([m], "created", NOW)[0].label).toBe("EARLIER");
  });

  it("importance is one list without headings", () => {
    expect(groupMemories(rows, "importance", NOW)).toHaveLength(1);
    const flat = flattenMemories(rows, "importance", NOW);
    expect(flat.every((r) => r.kind === "item")).toBe(true);
    expect(flat).toHaveLength(5);
  });
});

describe("flattenMemories", () => {
  it("emits heading rows with their count, then items, with unique keys", () => {
    const flat = flattenMemories(
      [memory("a", at(17)), memory("b", at(17, 8)), memory("c", at(1))], "updated", NOW,
    );
    expect(flat.map((r) => (r.kind === "heading" ? `H:${r.label}:${r.count}` : r.kind === "item" ? r.memory.id : "S")))
      .toEqual(["H:TODAY:2", "a", "b", "H:EARLIER:1", "c"]);
    expect(new Set(flat.map((r) => r.key)).size).toBe(flat.length);
  });

  it("reads the clock from the argument, not from the process (fake timers)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2030, 0, 1));
    const flat = flattenMemories([memory("a", at(17))], "updated", NOW);
    expect(flat[0]).toMatchObject({ kind: "heading", label: "TODAY" });
  });
});
