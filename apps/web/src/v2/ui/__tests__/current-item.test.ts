// @vitest-environment node
import { describe, expect, it } from "vitest";

import { CURRENT_ITEM, CURRENT_SURFACE, IDLE_ITEM, navItemVariants } from "../current-item";
import { FOCUS_RING } from "../focus";

const classes = (value: string) => value.split(/\s+/).filter(Boolean);

describe("current item look", () => {
  it("current is the nav style: subtle border, accent-soft fill, accent text, no ring or outline", () => {
    expect(classes(CURRENT_SURFACE)).toEqual(["border-ay-b", "bg-ay-as"]);
    expect(classes(CURRENT_ITEM)).toEqual(expect.arrayContaining(["border-ay-b", "bg-ay-as", "text-ay-a", "font-semibold"]));
    for (const c of classes(CURRENT_ITEM)) expect(c).not.toMatch(/^(ring|outline)/);
    expect(CURRENT_ITEM).not.toMatch(/border-ay-a\b/);
  });

  it("idle keeps a transparent border and the hover surface", () => {
    expect(classes(IDLE_ITEM)).toEqual(expect.arrayContaining(["border-transparent", "hover:bg-ay-r"]));
  });

  it("navItemVariants adds the border box and the focus-visible ring only", () => {
    const on = classes(navItemVariants({ current: true }));
    const off = classes(navItemVariants({ current: false }));
    for (const c of classes(FOCUS_RING)) {
      expect(on).toContain(c);
      expect(off).toContain(c);
      expect(c.startsWith("focus-visible:")).toBe(true);
    }
    expect(on).toEqual(expect.arrayContaining(["border", "bg-ay-as"]));
    expect(off).toEqual(expect.arrayContaining(["border", "border-transparent"]));
    expect(navItemVariants()).toBe(navItemVariants({ current: false }));
  });
});
