// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { LaneSpec } from "../../lanes/lane-model";
import { makeLane } from "../../lanes/lane-types";
import { epicSegments, type SegmentLists } from "../epic-segments";

const spec = (id: string, epicId: string | null) => ({ id, epic: epicId ? { id: epicId, key: epicId, title: epicId } : null }) as unknown as LaneSpec;
const lane = (rows: LaneSpec[], total = rows.length, status: "success" | "pending" = "success") =>
  makeLane(status, rows, total, null, () => undefined);
const lists = (over: Partial<SegmentLists> = {}): SegmentLists => ({
  draft: lane([]),
  in_review: lane([]),
  approved: lane([]),
  in_progress: lane([]),
  ...over,
});
const epic = { id: "e1", progress: { done: 5, total: 9, percent: 55 } };

describe("epicSegments", () => {
  it("counts the loaded specs of the epic by status and takes done from the progress", () => {
    const result = epicSegments(
      epic,
      lists({ in_progress: lane([spec("1", "e1"), spec("2", "e2")]), approved: lane([spec("3", "e1")]), draft: lane([spec("4", "e1"), spec("5", "e1"), spec("6", null)]) }),
    );
    expect(result.counts).toEqual({ done: 5, in_progress: 1, approved: 1, in_review: 0, draft: 2 });
    expect(result.line).toBe("1 in progress · 1 approved · 2 draft");
    expect(result.partial).toBe(false);
  });

  it("is partial when a lane has more rows than loaded or did not load", () => {
    expect(epicSegments(epic, lists({ approved: lane([spec("1", "e1")], 25) })).partial).toBe(true);
    expect(epicSegments(epic, lists({ draft: lane([], 0, "pending") })).partial).toBe(true);
  });

  it("has an empty line when none of the epic's specs is loaded", () => {
    expect(epicSegments(epic, lists()).line).toBe("");
  });
});
