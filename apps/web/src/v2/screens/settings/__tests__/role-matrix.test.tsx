import { describe, expect, it } from "vitest";
import { GATES } from "@v2/access";

/**
 * Role matrix scaffold for Settings (ALY-76, AC-11, BR-01).
 * v1 gates nothing in Settings: /settings has no route gate and no tab, token, profile, personalization,
 * security or OAuth grant control reads a permission (pages/Settings.tsx, components/settings/*), so every role
 * sees the same actions. A future gate row sourced from these files must add its role-matrix cases here.
 */
const SCREEN_ROUTE = /^\/settings/;

describe("Settings role matrix", () => {
  it("no gate row sources the settings route (documented ungated)", () => {
    const hits = GATES.filter((g) => SCREEN_ROUTE.test(g.routeOrAction)).map((g) => g.id);
    expect(hits).toEqual([]);
  });
});
