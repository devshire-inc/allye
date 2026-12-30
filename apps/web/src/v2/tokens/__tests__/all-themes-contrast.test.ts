// @vitest-environment node
// All-themes contrast gate (ALY-117.1: AC-02, AC-03, AC-04, NFR-01). The per-theme tokens ar (ink on red),
// bc (control border) and mr (muted text on card) must reach their thresholds in every theme; a theme that
// cannot fails here, there is no fallback.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contrast } from "./contrast-util";

type Themes = Record<string, { light: boolean; tokens: Record<string, string> }>;
const themes = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../themes.json"), "utf8")) as Themes;
const entries = Object.entries(themes);

describe("new tokens in all themes", () => {
  it("covers the 26 themes", () => {
    expect(entries).toHaveLength(26);
  });

  for (const [id, { tokens }] of entries) {
    describe(id, () => {
      it("defines ar, bc and mr as #rrggbb", () => {
        for (const name of ["ar", "bc", "mr"]) expect(tokens[name], name).toMatch(/^#[0-9a-fA-F]{6}$/);
      });
      it("ar on red >= 4.5 (AC-02)", () => {
        expect(contrast(tokens.ar!, tokens.red!)).toBeGreaterThanOrEqual(4.5);
      });
      it("bc against bg and against r >= 3 (AC-03)", () => {
        expect(contrast(tokens.bc!, tokens.bg!)).toBeGreaterThanOrEqual(3);
        expect(contrast(tokens.bc!, tokens.r!)).toBeGreaterThanOrEqual(3);
      });
      it("mr on r >= 4.5 (AC-04)", () => {
        expect(contrast(tokens.mr!, tokens.r!)).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
});

// ALY-286 (AC-05, AC-06, BR-02, D-03): text tokens on the raised surface r reach 4.5:1 in every theme; the fix
// lives in the r token of themes.json, never in the Button.
describe("text on r in all themes (ALY-286)", () => {
  for (const [id, { tokens }] of entries) {
    for (const name of ["t", "t2", "m"]) {
      it(`${id}: ${name} on r >= 4.5`, () => {
        expect(contrast(tokens[name]!, tokens.r!)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
