// @vitest-environment node
import { describe, expect, it } from "vitest";

import { dropModeAt, pointerClientY } from "../drop";

describe("dropModeAt", () => {
  const rect = { top: 100, height: 40 };
  it("splits a row into before (top quarter), inside (middle) and after (bottom quarter)", () => {
    expect(dropModeAt(rect, 101)).toBe("before");
    expect(dropModeAt(rect, 120)).toBe("inside");
    expect(dropModeAt(rect, 139)).toBe("after");
  });
  it("clamps a pointer outside the row (autoscroll edges)", () => {
    expect(dropModeAt(rect, 0)).toBe("before");
    expect(dropModeAt(rect, 999)).toBe("after");
  });
  it("is inside for a zero-height rect", () => {
    expect(dropModeAt({ top: 0, height: 0 }, 5)).toBe("inside");
  });
});

describe("pointerClientY", () => {
  it("reads pointer, touch and falls back to null", () => {
    expect(pointerClientY({ clientY: 7 })).toBe(7);
    expect(pointerClientY({ touches: [{ clientY: 9 }] })).toBe(9);
    expect(pointerClientY({ changedTouches: [{ clientY: 11 }] })).toBe(11);
    expect(pointerClientY({ type: "keydown" })).toBeNull();
    expect(pointerClientY(null)).toBeNull();
  });
});
