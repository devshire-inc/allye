import { describe, expect, it } from "vitest";
import { GATES } from "@v2/access";

/**
 * Role matrix scaffold for Skills (ALY-75, AC-09, BR-06).
 * The live v1 screen is pages/Skills.tsx with SkillsLibrary and SkillEditor. Exactly two gates are
 * sourced from it: skill.edit (the in-place body editor and the Edit details button, Restore revision) and skill.trash (Move to trash). History
 * and New skill / Create skill are ungated in v1 and stay ungated in v2. Per-role visibility cases for
 * the two gates are added with the screen slices of ALY-75 using `runRoleMatrix` / `roleAuth`.
 */

describe("Skills role matrix", () => {
  it("the gate inventory has exactly skill.edit and skill.trash for the Skills area", () => {
    const ids = GATES.filter((g) => g.id.startsWith("skill.")).map((g) => g.id);
    expect([...ids].sort()).toEqual(["skill.edit", "skill.trash"]);
  });

  it("both gates are skill capabilities of the loaded detail", () => {
    const rows = GATES.filter((g) => g.id === "skill.edit" || g.id === "skill.trash");
    expect(rows.map((r) => r.expression)).toEqual(
      expect.arrayContaining([
        { type: "capability", scope: "skill", capability: "edit" },
        { type: "capability", scope: "skill", capability: "trash" },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("no gate row is sourced from the library or editor besides skill.edit and skill.trash", () => {
    const ungatedIds = GATES.map((g) => g.id).filter((id) => /^skill\./.test(id));
    expect([...ungatedIds].sort()).toEqual(["skill.edit", "skill.trash"]);
  });
});
