// @vitest-environment node
import { describe, expect, it } from "vitest";

import { computeNeighbours } from "../neighbours";

// computeNeighbours (ALY-150.1, AC-01): the neighbours the active row has once dropped on the row `overId`
// (it takes the place of that row). afterId = the row it goes right after (above it), beforeId = the row it goes
// right before (below it); null at an end of the list (API move contract). null = no move.

const LIST = ["a", "b", "c", "d"];

describe("computeNeighbours", () => {
  it.each([
    ["to the first place", LIST, "c", "a", { beforeId: "a", afterId: null }],
    ["to the last place", LIST, "b", "d", { beforeId: null, afterId: "d" }],
    ["down to the middle", LIST, "a", "c", { beforeId: "d", afterId: "c" }],
    ["up to the middle", LIST, "d", "b", { beforeId: "b", afterId: "a" }],
    ["one step down", LIST, "a", "b", { beforeId: "c", afterId: "b" }],
    ["one step up", LIST, "d", "c", { beforeId: "c", afterId: "b" }],
    ["first to last", LIST, "a", "d", { beforeId: null, afterId: "d" }],
    ["last to first", LIST, "d", "a", { beforeId: "a", afterId: null }],
    ["in a filtered list (ids are the visible ones only)", ["x2", "x7", "x9"], "x9", "x7", { beforeId: "x7", afterId: "x2" }],
    ["in a two-item list", ["a", "b"], "a", "b", { beforeId: null, afterId: "b" }],
  ])("%s", (_name, ids, activeId, overId, expected) => {
    expect(computeNeighbours(ids, activeId, overId)).toEqual(expected);
  });

  it.each([
    ["same position (dropped on itself)", LIST, "b", "b"],
    ["single item", ["a"], "a", "a"],
    ["empty list", [], "a", "a"],
    ["unknown active id", LIST, "zz", "a"],
    ["unknown over id", LIST, "a", "zz"],
  ])("no move: %s", (_name, ids, activeId, overId) => {
    expect(computeNeighbours(ids, activeId, overId)).toBeNull();
  });

  it("does not change the list it reads", () => {
    const ids = [...LIST];
    computeNeighbours(ids, "a", "d");
    expect(ids).toEqual(LIST);
  });
});
