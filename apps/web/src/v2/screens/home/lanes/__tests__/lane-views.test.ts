// @vitest-environment node
import { describe, expect, it } from "vitest";

import { isPipelineEmpty, meLaneViews } from "../../lane-views";
import type { LaneSpec } from "../lane-model";
import { makeLane } from "../lane-types";
import type { MeLanes } from "../use-me-lanes";

const noop = () => undefined;
const spec = (id: string, status: LaneSpec["status"]) => ({ id, key: id, status, priority: "medium" }) as LaneSpec;

function meLanes(mySpecs: LaneSpec[], total: number, projectsTotal = 1): MeLanes {
  const empty = makeLane("success", [], 0, null, noop);
  return {
    projects: makeLane("success", [{ id: "p1" }] as never, projectsTotal, null, noop),
    discovery: empty,
    epics: empty as never,
    myEpics: empty as never,
    mySpecs: makeLane("success", mySpecs, total, null, noop),
    review: empty,
    myShipped: empty,
    myTasks: empty as never,
    blocked: empty as never,
    todos: empty as never,
  };
}

describe("Me own-spec lanes (BR-05)", () => {
  it("a cut page never collapses the lanes missing from it: they read 0+ and stay open", () => {
    const rows = Array.from({ length: 50 }, (_, i) => spec(`d${i}`, "draft"));
    const views = meLaneViews(meLanes(rows, 120), "u1");
    const byId = Object.fromEntries(views.map((v) => [v.id, v]));
    expect(byId.blueprint).toMatchObject({ count: 50, approximate: true });
    expect(byId.queue).toMatchObject({ count: 0, approximate: true });
    expect(byId.building).toMatchObject({ count: 0, approximate: true });
    expect(isPipelineEmpty(views)).toBe(false);
  });

  it("a complete page is exact and an all-empty pipeline is still empty", () => {
    const views = meLaneViews(meLanes([spec("a", "approved")], 1), "u1");
    expect(views.find((v) => v.id === "queue")).toMatchObject({ count: 1, approximate: false });
    expect(views.find((v) => v.id === "building")).toMatchObject({ count: 0, approximate: false });
    expect(isPipelineEmpty(meLaneViews(meLanes([], 0), "u1"))).toBe(true);
  });

  it("projects beyond the first page flag Discovery approximate", () => {
    const views = meLaneViews(meLanes([], 0, 25), "u1");
    expect(views.find((v) => v.id === "discovery")).toMatchObject({ count: 0, approximate: true });
  });
});
