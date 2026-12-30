// @vitest-environment node
import { describe, expect, it } from "vitest";

import { COLOR_TOKEN_NAMES, SPACING_SCALE, TYPE_SCALE, RADIUS_SCALE, DURATIONS_MS, SIZES } from "@v2/tokens/scales";

import { cn } from "../cn";

describe("cn (v2 class merge)", () => {
  it("keeps font-size and text color apart", () => {
    expect(cn("text-ay-sm", "text-ay-t2")).toBe("text-ay-sm text-ay-t2");
    expect(cn("text-ay-t2", "text-ay-sm")).toBe("text-ay-t2 text-ay-sm");
  });

  it("lets the last font-size win", () => {
    expect(cn("text-ay-sm", "text-ay-md")).toBe("text-ay-md");
    expect(cn("text-ay-2xs", "text-ay-5xl")).toBe("text-ay-5xl");
  });

  it("lets the last text color win", () => {
    expect(cn("text-ay-t", "text-ay-t2")).toBe("text-ay-t2");
  });

  it("merges backgrounds, borders, radius, spacing, motion and fonts", () => {
    expect(cn("bg-ay-p", "bg-ay-r")).toBe("bg-ay-r");
    expect(cn("border-ay-b", "border-ay-b2")).toBe("border-ay-b2");
    expect(cn("border-ay-b", "border")).toBe("border-ay-b border");
    expect(cn("rounded-ay-8", "rounded-ay-12")).toBe("rounded-ay-12");
    expect(cn("rounded-ay-8", "rounded-ay-pill")).toBe("rounded-ay-pill");
    expect(cn("p-ay-8", "p-ay-12")).toBe("p-ay-12");
    expect(cn("gap-ay-4", "gap-ay-16")).toBe("gap-ay-16");
    expect(cn("h-ay-8", "h-ay-12")).toBe("h-ay-12");
    expect(cn("w-ay-8", "w-ay-12")).toBe("w-ay-12");
    expect(cn("size-ay-8", "size-ay-12")).toBe("size-ay-12");
    expect(cn("m-ay-8", "m-ay-12")).toBe("m-ay-12");
    expect(cn("duration-ay-rise", "duration-ay-pop")).toBe("duration-ay-pop");
    expect(cn("ease-ay", "ease-in")).toBe("ease-in");
    expect(cn("font-sans", "font-mono")).toBe("font-mono");
    expect(cn("font-mono", "font-pixel")).toBe("font-pixel");
    expect(cn("font-pixel", "font-bold")).toBe("font-pixel font-bold");
  });

  it("handles conditional and falsy inputs", () => {
    expect(cn("a", Math.random() > 2 && "b", null, undefined, 0, { c: true, d: false }, ["e"])).toBe("a c e");
  });

  it("keeps the ALY-117 tokens through the merge (AC-05)", () => {
    expect(cn("border-ay-b2", "border-ay-bc")).toBe("border-ay-bc");
    expect(cn("text-ay-t", "text-ay-ar")).toBe("text-ay-ar");
    expect(cn("text-ay-sm", "text-ay-mr")).toBe("text-ay-sm text-ay-mr");
    expect(cn("bg-ay-red text-ay-ar", "px-ay-8")).toBe("bg-ay-red text-ay-ar px-ay-8");
  });

  it("still merges unrelated v1-like classes", () => {
    expect(cn("px-2 py-1", "px-4")).toBe("py-1 px-4");
    expect(cn("text-red-500", "text-blue-500")).toBe("text-blue-500");
    expect(cn("text-sm", "text-ay-t2")).toBe("text-sm text-ay-t2");
  });

  it("covers every scale key (fails when a scale drifts from the merge config)", () => {
    for (const n of Object.keys(TYPE_SCALE)) expect(cn("text-ay-t", `text-ay-${n}`)).toBe(`text-ay-t text-ay-${n}`);
    for (const n of Object.keys(TYPE_SCALE)) expect(cn(`text-ay-${n}`, "text-ay-md")).toBe("text-ay-md");
    for (const n of COLOR_TOKEN_NAMES) {
      expect(cn("text-ay-sm", `text-ay-${n}`)).toBe(`text-ay-sm text-ay-${n}`);
      expect(cn("bg-ay-p", `bg-ay-${n}`)).toBe(`bg-ay-${n}`);
      expect(cn("border-ay-p", `border-ay-${n}`)).toBe(`border-ay-${n}`);
    }
    for (const n of Object.keys(RADIUS_SCALE)) expect(cn("rounded-ay-4", `rounded-ay-${n}`)).toBe(`rounded-ay-${n}`);
    for (const n of SPACING_SCALE) {
      expect(cn("p-ay-2", `p-ay-${n}`)).toBe(`p-ay-${n}`);
      expect(cn("gap-ay-2", `gap-ay-${n}`)).toBe(`gap-ay-${n}`);
    }
    for (const n of Object.keys(DURATIONS_MS)) expect(cn("duration-ay-rise", `duration-ay-${n}`)).toBe(`duration-ay-${n}`);
    // Size tokens (ALY-70.9) ride on the spacing theme: same group as the steps, per utility.
    for (const n of Object.keys(SIZES)) {
      expect(cn("h-ay-8", `h-ay-${n}`)).toBe(`h-ay-${n}`);
      expect(cn(`w-ay-${n}`, "w-ay-12")).toBe("w-ay-12");
      expect(cn(`size-ay-${n}`, "size-ay-8")).toBe("size-ay-8");
      expect(cn("pt-ay-4", `pt-ay-${n}`)).toBe(`pt-ay-${n}`);
      expect(cn(`top-ay-${n}`, "top-ay-0")).toBe("top-ay-0");
      expect(cn("min-w-ay-0", `min-w-ay-${n}`)).toBe(`min-w-ay-${n}`);
      expect(cn(`max-h-ay-${n}`, "max-h-ay-40")).toBe("max-h-ay-40");
      expect(cn(`h-ay-${n}`, `w-ay-${n}`)).toBe(`h-ay-${n} w-ay-${n}`);
    }
  });

  it("merges the prototype size tokens with spacing steps but not across groups (ALY-70.9)", () => {
    expect(cn("h-ay-8", "h-ay-control")).toBe("h-ay-control");
    expect(cn("w-ay-search", "w-ay-12")).toBe("w-ay-12");
    expect(cn("size-ay-tile", "size-ay-8")).toBe("size-ay-8");
    expect(cn("h-ay-cover", "h-ay-cover-mobile")).toBe("h-ay-cover-mobile");
    expect(cn("h-ay-control", "w-ay-search")).toBe("h-ay-control w-ay-search");
    expect(cn("size-ay-tile", "text-ay-sm", "bg-ay-p")).toBe("size-ay-tile text-ay-sm bg-ay-p");
  });

  it("merges the safe-area and overlay spacing keys like any spacing step (ALY-272.6)", () => {
    expect(cn("max-h-ay-sheet", "max-h-ay-dvh-safe")).toBe("max-h-ay-dvh-safe");
    expect(cn("h-ay-8", "h-ay-dvh-safe")).toBe("h-ay-dvh-safe");
    expect(cn("pb-ay-sheet-pad-bottom", "p-ay-0")).toBe("p-ay-0");
    expect(cn("pt-ay-safe-top", "pt-ay-inset-top")).toBe("pt-ay-inset-top");
    expect(cn("pt-ay-safe-top", "pr-ay-safe-right", "pb-ay-safe-bottom")).toBe("pt-ay-safe-top pr-ay-safe-right pb-ay-safe-bottom");
    expect(cn("right-ay-16", "right-ay-inset-right")).toBe("right-ay-inset-right");
  });

  it("treats shadow-ay-* and animate-ay-* as their own groups", () => {
    expect(cn("shadow-ay-float", "shadow-ay-menu")).toBe("shadow-ay-menu");
    expect(cn("shadow-ay-menu", "shadow-sm")).toBe("shadow-sm");
    expect(cn("animate-ay-rise", "animate-ay-pop")).toBe("animate-ay-pop");
    expect(cn("animate-ay-dim", "animate-ay-pulse")).toBe("animate-ay-pulse");
    expect(cn("shadow-ay-menu", "text-ay-sm", "animate-ay-dim")).toBe("shadow-ay-menu text-ay-sm animate-ay-dim");
  });
});
