// @vitest-environment node
import { describe, expect, it } from "vitest";
import { GLYPH_NAMES, GLYPHS } from "../glyphs";

describe("glyph data (AC-11, BR-08)", () => {
  it("has 158 unique lowercase names without hyphens", () => {
    expect(GLYPH_NAMES).toHaveLength(158);
    expect(new Set(GLYPH_NAMES).size).toBe(158);
    for (const name of GLYPH_NAMES) expect(name).toMatch(/^[a-z0-9]+$/);
  });

  it("every path is a family of 1-high rects inside the 9x9 grid", () => {
    for (const name of GLYPH_NAMES) {
      const d = GLYPHS[name];
      expect(d, name).toMatch(/^(M\d+ \d+h\d+v1h-\d+z)+$/);
      for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
        const [x, y, w, back] = [m[1], m[2], m[3], m[4]].map(Number);
        expect(w, name).toBe(back);
        expect(w, name).toBeGreaterThan(0);
        expect(x + w, name).toBeLessThanOrEqual(9);
        expect(y, name).toBeLessThanOrEqual(8);
      }
    }
  });
});
