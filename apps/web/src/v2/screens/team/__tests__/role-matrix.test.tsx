import { describe, expect, it } from "vitest";
import { GATES, NAV_PERMISSIONS } from "@v2/access";
import { GATE_MATRIX, MATRIX_ROLES, ROLE_PERMISSIONS, runRoleMatrix } from "@v2/access/testing";

/**
 * Role matrix scaffold for Team (ALY-76, AC-11, BR-01): static over the gate inventory (GATES) and the committed role cases (GATE_MATRIX). The screens' own role-matrix render test
 * (runRoleMatrix with a real probe) lands with the screen slice and reuses these gate ids.
 */
const EXPECTED = ["team.create", "team.create.mobile-action", "team.update", "team.users.resend-invite", "team.users.deactivate", "team.users.activate", "team.reset-mfa", "team.access-group.change", "team.delete", "team.teams.update", "team.teams.delete", "team.groups.set-default", "team.groups.delete-enabled"];
const AREA_GATE = /^team\./;

const gates = GATES.filter((g) => AREA_GATE.test(g.id));
const cases = GATE_MATRIX.filter((c) => AREA_GATE.test(c.gate));

describe("Team role matrix", () => {
  it("the gate inventory holds the expected gate ids for this area", () => {
    expect(gates.map((g) => g.id).sort()).toEqual(EXPECTED.slice().sort());
  });

  it("every gate has at least one committed matrix case, and one where admin sees the control", () => {
    for (const g of gates) {
      const own = cases.filter((c) => c.gate === g.id);
      expect(own.length, g.id).toBeGreaterThan(0);
      expect(own.some((c) => c.allowed.includes("admin")), `${g.id}: no case lets admin through`).toBe(true);
    }
  });

  it("per role, the expected outcome is render exactly when the case allows the role, else the row's v1 outcome or hidden", () => {
    const results = runRoleMatrix(cases, (c, role) => {
      if (c.allowed.includes(role)) return "render";
      if (c.absentFor?.includes(role)) return "hidden";
      return GATES.find((g) => g.id === c.gate)!.v1Outcome;
    });
    expect(results.length).toBe(cases.length * MATRIX_ROLES.length);
    expect(results.filter((r) => r.actual !== r.expected).map((r) => `${r.gate} / ${r.scenario} / ${r.role}`)).toEqual([]);
  });
  it("the nav entry is gated by access_management:select (v2/access/nav-permissions.ts) and only roles holding it see it", () => {
    const item = NAV_PERMISSIONS.find((n) => n.id === "team");
    expect(item?.permission).toBe("access_management:select");
    const visible = MATRIX_ROLES.filter((role) => ROLE_PERMISSIONS[role].includes("access_management:select"));
    expect(visible).toEqual(["admin"]);
  });

  it("the mobile stat drawers (Users, Teams, Access Groups create buttons) reuse the team.create gate", () => {
    const row = GATES.find((g) => g.id === "team.create");
    expect(row?.routeOrAction).toMatch(/mobile stat drawers/);
    expect(row?.surfaces).toContain("mobile");
  });
});
