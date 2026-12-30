// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { LaneId, LaneView } from "../../lane-views";
import { formatVelocity, pipelineTotals } from "../pipeline-totals";

const view = (id: LaneId, count: number, over: Partial<LaneView> = {}) => ({ id, count, status: "success", approximate: false, ...over }) as LaneView;
const ALL = (counts: number[], over: Partial<Record<LaneId, Partial<LaneView>>> = {}) =>
  (["discovery", "blueprint", "review", "queue", "building", "shipped"] as const).map((id, i) => view(id, counts[i]!, over[id]));

describe("pipelineTotals", () => {
  it("sums the lane counts into not concluded and moving (BR-10)", () => {
    const totals = pipelineTotals(ALL([6, 19, 3, 4, 4, 7]));
    expect(totals.notConcluded).toEqual({ total: "28", parts: { discovery: "6", blueprint: "19", review: "3" } });
    expect(totals.moving).toEqual({ total: "15", parts: { queue: "4", building: "4", shipped: "7" } });
  });

  it("marks a sum approximate when a lane count is a lower bound", () => {
    const totals = pipelineTotals(ALL([6, 19, 3, 4, 4, 7], { shipped: { approximate: true } }));
    expect(totals.moving?.total).toBe("15+");
    expect(totals.moving?.parts.shipped).toBe("7+");
    expect(totals.notConcluded?.total).toBe("28");
  });

  it("gives no number for a group with a pending or failed lane", () => {
    const totals = pipelineTotals(ALL([6, 19, 3, 4, 4, 7], { review: { status: "pending" }, queue: { status: "error" } }));
    expect(totals.notConcluded).toBeNull();
    expect(totals.moving).toBeNull();
  });
});

describe("formatVelocity", () => {
  it("keeps one decimal at most and adds + for an approximate figure", () => {
    expect(formatVelocity(27.5, false)).toBe("27.5");
    expect(formatVelocity(3, false)).toBe("3");
    expect(formatVelocity(2.349, true)).toBe("2.3+");
  });
});
