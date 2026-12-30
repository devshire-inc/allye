import { describe, expect, it } from "vitest";

import { flowSizes, NO_SIZES, withPinned } from "../card-window";

// Card list helpers (ALY-70.4, ALY-70.11): the pinned window and the flow sizes seeding the virtualizer at
// the 50 -> 51 crossing (D2). A size of 0 is not a measurement (a hidden column, a list not laid out yet):
// it seeds nothing, so the virtualizer keeps its estimate for that card.

function list(heights: number[]) {
  const ul = document.createElement("ul");
  for (const height of heights) {
    const li = document.createElement("li");
    Object.defineProperty(li, "offsetHeight", { configurable: true, value: height });
    ul.append(li);
  }
  return ul;
}

describe("flowSizes", () => {
  it("measures each flow item once, keyed by its card id", () => {
    expect(flowSizes(list([80, 160]), ["a", "b"]).map(({ key, size }) => ({ key, size }))).toEqual([
      { key: "a", size: 80 },
      { key: "b", size: 160 },
    ]);
  });

  it("seeds nothing for an item that measures 0 (hidden or not laid out): the estimate applies", () => {
    expect(flowSizes(list([80, 0, 120]), ["a", "b", "c"]).map(({ key, size }) => ({ key, size }))).toEqual([
      { key: "a", size: 80 },
      { key: "c", size: 120 },
    ]);
    expect(flowSizes(list([0, 0]), ["a", "b"])).toEqual([]);
  });

  it("seeds nothing without a list, and ignores items beyond the committed ids", () => {
    expect(flowSizes(null, ["a"])).toBe(NO_SIZES);
    expect(flowSizes(list([80, 90]), ["a"]).map(({ key }) => key)).toEqual(["a"]);
  });
});

describe("withPinned", () => {
  it("adds the pinned indexes in range, sorted, without duplicates", () => {
    expect(withPinned([3, 4, 5], [9, 4, -1, 20], 10)).toEqual([3, 4, 5, 9]);
  });
});
