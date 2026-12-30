import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

type Fixture = { id: string; valid: boolean; files: Array<{ path: string; bytes: string | number[]; kind?: "file" | "symlink" | "binary" }>; issues: Array<{ severity: string; code: string; path: string }> };

describe("canonical skill conformance fixtures", () => {
  const fixtures = JSON.parse(readFileSync(join(__dirname, "../../../fixtures/canonical-skills/manifest.json"), "utf8")).cases as Fixture[];
  const validator = new CanonicalSkillValidator();

  it.each(fixtures)("matches the audit-safe semantic result for $id", (fixture) => {
    const result = validator.validate({
      contractVersion: "1.0",
      files: fixture.files.map((file) => ({ ...file, bytes: Array.isArray(file.bytes) ? new Uint8Array(file.bytes) : file.bytes })),
    });
    expect(result.valid).toBe(fixture.valid);
    expect(result.issues.map(({ severity, code, path }) => ({ severity, code, path }))).toEqual(expect.arrayContaining(fixture.issues));
    expect(JSON.stringify(result)).not.toContain("NEVER_EXECUTE");
  });
});
