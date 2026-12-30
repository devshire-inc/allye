import { describe, expect, it } from "vitest";
import { GATES } from "@v2/access";
import { GATE_MATRIX, MATRIX_ROLES, ROLE_PERMISSIONS, runRoleMatrix } from "@v2/access/testing";

/**
 * Role matrix scaffold for Memories (ALY-127, AC-12, BR-04): static over the gate inventory (GATES), its v1
 * sources (GATE_SOURCES) and the committed role cases (GATE_MATRIX). v1 renders New, Edit and Delete with no
 * permission check; v2 hides them without memories:update (API rejects; UX only). Edit and Delete also need
 * the row's `owned` flag, which the screen reads from the row (never derived here); the render side lands
 * with the screen slice.
 */
const EXPECTED = ["memories.create", "memories.delete", "memories.edit"];
const AREA_GATE = /^memories\./;

const gates = GATES.filter((g) => AREA_GATE.test(g.id));
const cases = GATE_MATRIX.filter((c) => AREA_GATE.test(c.gate));

describe("Memories role matrix", () => {
  it("the gate inventory holds the create, edit and delete gates, all on memories:update and hidden", () => {
    expect(gates.map((g) => g.id).sort()).toEqual(EXPECTED);
    for (const g of gates) {
      expect(g.expression, g.id).toEqual({ type: "permission", permissions: ["memories:update"] });
      expect(g.v1Outcome, g.id).toBe("hidden");
    }
  });

  it("every gate has committed cases, and admin sees the control in one", () => {
    for (const g of gates) {
      const own = cases.filter((c) => c.gate === g.id);
      expect(own.length, g.id).toBeGreaterThan(0);
      expect(own.some((c) => c.allowed.includes("admin")), `${g.id}: no case lets admin through`).toBe(true);
    }
  });

  it("the control is absent (hidden) for every role without memories:update", () => {
    const readOnly = MATRIX_ROLES.filter((role) => !ROLE_PERMISSIONS[role].includes("memories:update"));
    expect(readOnly).toEqual(["viewer"]);
    const results = runRoleMatrix(cases, (c, role) => (c.allowed.includes(role) ? "render" : GATES.find((g) => g.id === c.gate)!.v1Outcome));
    expect(results.filter((r) => r.actual !== r.expected).map((r) => `${r.gate} / ${r.scenario} / ${r.role}`)).toEqual([]);
    for (const r of results.filter((x) => readOnly.includes(x.role) && !x.scenario.startsWith("only memories"))) {
      expect(r.expected, `${r.gate} / ${r.scenario} / ${r.role}`).toBe("hidden");
    }
  });
});
