// @vitest-environment node
import { describe, expect, it } from "vitest";

import { buttonVariants } from "../button-variants";
import { FOCUS_RING, FOCUS_WITHIN_RING } from "../focus";

describe("focus constants", () => {
  it("use the accent outline token", () => {
    for (const c of [FOCUS_RING, FOCUS_WITHIN_RING]) {
      expect(c).toContain("outline-ay-a");
      expect(c).toContain("outline-2");
      expect(c).toContain("outline-offset-2");
    }
    expect(FOCUS_RING).toContain("focus-visible:");
    expect(FOCUS_WITHIN_RING).toContain("focus-within:");
  });

  it("button variants include the ring and default to primary md", () => {
    const c = buttonVariants({});
    expect(c).toContain(FOCUS_RING);
    expect(c).toContain("bg-ay-a");
    expect(c).toContain("h-ay-40");
  });
});
