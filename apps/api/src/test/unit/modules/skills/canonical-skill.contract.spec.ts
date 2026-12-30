import { createHash } from "node:crypto";
import {
  CANONICAL_SKILL_CONTRACT_VERSION,
  CANONICAL_SKILL_POLICY,
  buildCanonicalSkillManifest,
  createCanonicalSkillArtifact,
  createCanonicalSkillPackageFromContent,
  validateCanonicalSkillStructure,
  createLegacyCanonicalSkillPackage,
  type CanonicalSkillPackage,
  type ValidationIssue,
  type ValidationResult,
} from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

describe("canonical SKILL.md contract", () => {
  const validPackage: CanonicalSkillPackage = {
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    files: [
      { path: "assets/logo.svg", bytes: "<svg />" },
      { path: "SKILL.md", bytes: "---\nname: release-notes\ndescription: Writes release notes\n---\n" },
      { path: "references/style.md", bytes: "# Style" },
    ],
  };

  it("versions the package, files, issues and result with a deterministic ordered byte manifest", () => {
    const manifest = buildCanonicalSkillManifest(validPackage.files);

    expect(CANONICAL_SKILL_CONTRACT_VERSION).toBe("1.0");
    expect(manifest.files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "assets/logo.svg",
      "references/style.md",
    ]);
    expect(manifest.sha256).toBe(
      createHash("sha256")
        .update("SKILL.md\u0000" + validPackage.files[1].bytes + "\u0000assets/logo.svg\u0000" + validPackage.files[0].bytes + "\u0000references/style.md\u0000" + validPackage.files[2].bytes + "\u0000", "utf8")
        .digest("hex"),
    );

    const result: ValidationResult = { contractVersion: CANONICAL_SKILL_CONTRACT_VERSION, valid: true, issues: [] };
    const issue: ValidationIssue = { severity: "error", code: "CANONICAL_SKILL_MISSING_ROOT", path: "SKILL.md", message: "SKILL.md is required at the package root" };
    expect(result.valid).toBe(true);
    expect(issue.code).toBe("CANONICAL_SKILL_MISSING_ROOT");
  });

  it("binds an immutable artifact to the revision identity without inventing a release identity", () => {
    const validation = validateCanonicalSkillStructure(validPackage);
    const artifact = createCanonicalSkillArtifact("revision-1", validPackage, validation, { license: "MIT", compatibility: { codex: "compatible" } });
    expect(artifact).toMatchObject({ revisionId: "revision-1", packageDigest: validation.manifest?.sha256, license: "MIT" });
    expect(artifact.manifest.files.map((file) => file.path)).toContain("references/style.md");
  });

  it("distinguishes blocking paths from static script warnings while preserving approved resources", () => {
    expect(CANONICAL_SKILL_POLICY.allowedDirectories).toEqual(["assets", "references", "scripts"]);
    expect(CANONICAL_SKILL_POLICY.scriptSeverity).toBe("warning");

    const result = validateCanonicalSkillStructure({
      ...validPackage,
      files: [
        ...validPackage.files,
        { path: "scripts/setup.sh", bytes: "#!/bin/sh\necho never-run" },
        { path: "../escape.md", bytes: "bad" },
        { path: "shortcut", bytes: "target", kind: "symlink" },
        { path: "other/extra.md", bytes: "bad" },
      ],
    });

    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: "warning", code: "CANONICAL_SKILL_SCRIPT_STATIC_ANALYSIS", path: "scripts/setup.sh" }),
      expect.objectContaining({ severity: "error", code: "CANONICAL_SKILL_PATH_TRAVERSAL", path: "../escape.md" }),
      expect.objectContaining({ severity: "error", code: "CANONICAL_SKILL_SYMLINK_FORBIDDEN", path: "shortcut" }),
      expect.objectContaining({ severity: "error", code: "CANONICAL_SKILL_PATH_NOT_ALLOWED", path: "other/extra.md" }),
    ]));
    expect(result.valid).toBe(false);
  });

  it("gives stable errors for missing SKILL.md and unexpected binary files", () => {
    const result = validateCanonicalSkillStructure({
      contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
      files: [{ path: "assets/blob.bin", bytes: new Uint8Array([0, 1, 2]), kind: "binary" }],
    });

    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "CANONICAL_SKILL_MISSING_ROOT", path: "SKILL.md" }),
      expect.objectContaining({ code: "CANONICAL_SKILL_BINARY_FORBIDDEN", path: "assets/blob.bin" }),
    ]));
  });
});

test("legacy Markdown becomes a valid minimum canonical package", () => {
  const packageInput = createLegacyCanonicalSkillPackage("Legacy Skill", "A legacy skill", "# Body");
  expect(packageInput.files).toEqual([{ path: "SKILL.md", bytes: expect.stringContaining("name: legacy-skill") }]);
  expect(new CanonicalSkillValidator().validate(packageInput).valid).toBe(true);
});

test.each([
  ["closed frontmatter", '---\nname: a\ndescription: "d"\n---\n# Body\n', true],
  ["CRLF frontmatter", '---\r\nname: a\r\ndescription: "d"\r\n---\r\n# Body\r\n', true],
  ["no frontmatter", "# Body\n", false],
  ["unclosed block", "---\nname: a\n# Body\n", false],
  ["leading whitespace", ' \n---\nname: a\ndescription: "d"\n---\n', false],
  ["empty content", "", false],
])("content package candidate detection: %s", (_label, content, expected) => {
  const candidate = createCanonicalSkillPackageFromContent(content);
  expect(candidate !== null).toBe(expected);
  if (candidate) {
    expect(candidate.contractVersion).toBe(CANONICAL_SKILL_CONTRACT_VERSION);
    expect(candidate.files[0].path).toBe(CANONICAL_SKILL_POLICY.rootFile);
    expect(candidate.files[0].bytes).toBe(content.replace(/\r\n?/g, "\n"));
  }
});

test("a closed but non-canonical frontmatter block is still a candidate; validity stays the validator's job", () => {
  const candidate = createCanonicalSkillPackageFromContent("---\ntitle: x\n---\n# Body\n");
  expect(candidate).not.toBeNull();
  expect(new CanonicalSkillValidator().validate(candidate!).valid).toBe(false);
});

test.each([
  ['references//guide.md', undefined],
  ['references/./guide.md', undefined],
  ['references\\guide.md', 'references/guide.md'],
])('rejects non-canonical path spelling %s before manifest persistence', (first, second) => {
  const files = [{ path: 'SKILL.md', bytes: '---\nname: valid\ndescription: valid\n---\n' }, { path: first, bytes: 'a' }];
  if (second) files.push({ path: second, bytes: 'b' });
  const result = validateCanonicalSkillStructure({ contractVersion: '1.0', files });
  expect(result.valid).toBe(false);
  expect(result.issues.some((entry) => entry.code === 'CANONICAL_SKILL_PATH_NOT_ALLOWED' || entry.code === 'CANONICAL_SKILL_DUPLICATE_PATH')).toBe(true);
});

test.each(['a: b', '# comment', '"quoted"', 'tab\tvalue', 'line one\r\nline two'])('serializes unsafe legacy descriptions as valid YAML scalars: %s', (description) => {
  const packageInput = createLegacyCanonicalSkillPackage('safe', description, 'body');
  expect(new CanonicalSkillValidator().validate(packageInput).valid).toBe(true);
  expect(packageInput.files[0].bytes).toContain(`description: ${JSON.stringify(description.replace(/[\r\n]+/g, ' '))}`);
});

test('rejects an unsupported version and malformed package shape deterministically', () => {
  expect(validateCanonicalSkillStructure({ contractVersion: '2.0', files: [] } as unknown as CanonicalSkillPackage).valid).toBe(false);
  expect(validateCanonicalSkillStructure({ contractVersion: '1.0' } as unknown as CanonicalSkillPackage).valid).toBe(false);
});
