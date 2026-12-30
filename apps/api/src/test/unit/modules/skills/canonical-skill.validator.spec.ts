import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";
import { CANONICAL_SKILL_CONTRACT_VERSION } from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";

describe("CanonicalSkillValidator", () => {
  const validator = new CanonicalSkillValidator();
  const skill = (content: string) => ({
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    files: [{ path: "SKILL.md", bytes: content }],
  } as const);

  it("accepts required YAML frontmatter and a kebab-case name", () => {
    expect(validator.validate(skill("---\nname: release-notes\ndescription: Writes release notes\n---\n# Notes\n"))).toMatchObject({ valid: true, issues: [] });
  });

  it.each([
    ["# no frontmatter", "CANONICAL_SKILL_FRONTMATTER_MISSING"],
    ["---\nname: [bad\n---\n", "CANONICAL_SKILL_FRONTMATTER_INVALID"],
    ["---\nname: release-notes\n---\n", "CANONICAL_SKILL_DESCRIPTION_REQUIRED"],
    ["---\nname: Release Notes\ndescription: valid\n---\n", "CANONICAL_SKILL_NAME_INVALID"],
  ])("returns an actionable stable issue for invalid frontmatter", (content, code) => {
    const result = validator.validate(skill(content));
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ severity: "error", code, path: "SKILL.md" })]));
  });

  it("only statically signals scripts and never invokes their body", () => {
    const result = validator.validate({
      contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
      files: [
        { path: "SKILL.md", bytes: "---\nname: no-execution\ndescription: Statically inspected\n---\n" },
        { path: "scripts/should-not-run.sh", bytes: "exit 99\n" },
      ],
    });
    expect(result).toMatchObject({ valid: true });
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: "warning", code: "CANONICAL_SKILL_SCRIPT_STATIC_ANALYSIS" }),
    ]));
  });
});
