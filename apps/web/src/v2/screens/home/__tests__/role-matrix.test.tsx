import { describe, expect, it } from "vitest";
import { GATES } from "@v2/access";

/**
 * Role matrix scaffold for Home and My Work (ALY-74, AC-05, BR-06).
 * ALY-185.4: Home's one gated action (New epic) reuses the `project.epic.create` row; see role-matrix.render.test.tsx.
 * v1 has no route gate on `/` or `/my-work` (App.tsx:86-87) and gates no widget action of the
 * dashboard or My Work: the gate inventory has no row for them, so every role sees the same actions.
 * A future row sourced from these screens must add its role-matrix cases here.
 */
const SCREEN_ROUTE = /^\/$|^\/my-work/;

describe("Home and My Work role matrix", () => {
  it("no gate row sources the dashboard or my-work routes (documented ungated)", () => {
    const hits = GATES.filter((g) => SCREEN_ROUTE.test(g.routeOrAction)).map((g) => g.id);
    expect(hits).toEqual([]);
  });
});
