// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { LaneSpec } from "../../lanes/lane-model";
import { groupDrafts } from "../draft-groups";
import { ageLabel, openTaskCount } from "../format";

const spec = (key: string, epic: { id: string; key: string; title: string } | null, total: number, cancelled = 0) =>
  ({ id: key, key, epic, task_stats: { total, done: 0, cancelled } }) as unknown as LaneSpec;
const E1 = { id: "e1", key: "ALY-93", title: "Security" };
const E2 = { id: "e2", key: "TEMA-1", title: "Portal" };

describe("groupDrafts", () => {
  it("groups drafts by epic in first-seen order with the No epic group last", () => {
    const groups = groupDrafts([spec("A-1", null, 1), spec("A-2", E1, 0), spec("A-3", E2, 2), spec("A-4", E1, 3), spec("A-5", null, 0)]);
    expect(groups.map((g) => g.epic?.key ?? "none")).toEqual(["ALY-93", "TEMA-1", "none"]);
    expect(groups[0]!.specs.map((s) => s.key)).toEqual(["A-2", "A-4"]);
    expect(groups[2]!.specs.map((s) => s.key)).toEqual(["A-1", "A-5"]);
  });

  it("counts a draft with total minus cancelled equal to 0 as a 0-task draft", () => {
    const [group] = groupDrafts([spec("A-1", E1, 0), spec("A-2", E1, 3, 3), spec("A-3", E1, 3, 1)]);
    expect(group!.zeroTasks).toBe(2);
  });

  it("does not mutate its input", () => {
    const input = [spec("A-1", null, 1), spec("A-2", E1, 1)];
    const copy = [...input];
    groupDrafts(input);
    expect(input).toEqual(copy);
  });
});

describe("ageLabel and openTaskCount", () => {
  const now = Date.parse("2026-10-21T12:00:00Z");
  it("writes minutes, hours and days, and nothing for a missing or bad date", () => {
    expect(ageLabel("2026-10-21T11:48:00Z", now)).toBe("12m");
    expect(ageLabel("2026-10-21T07:00:00Z", now)).toBe("5h");
    expect(ageLabel("2026-10-19T11:00:00Z", now)).toBe("2d");
    expect(ageLabel("2026-10-21T11:59:59Z", now)).toBe("1m");
    expect(ageLabel(null, now)).toBeNull();
    expect(ageLabel("nope", now)).toBeNull();
  });

  it("excludes cancelled tasks and never goes negative", () => {
    expect(openTaskCount({ total: 6, cancelled: 2 })).toBe(4);
    expect(openTaskCount({ total: 1, cancelled: 3 })).toBe(0);
    expect(openTaskCount(undefined)).toBe(0);
  });
});
