import {
  CANONICAL_SKILL_CONTRACT_VERSION,
  buildCanonicalRelease,
  buildCanonicalSkillManifest,
  type CanonicalSkillPackage,
} from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

const packageInput: CanonicalSkillPackage = {
  contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
  files: [
    { path: "references/guide.md", bytes: "# Guide\n" },
    { path: "SKILL.md", bytes: "---\nname: provenance\ndescription: Provenance contract\n---\n" },
  ],
};

describe("canonical release contract", () => {
  it("distinguishes absent optional metadata from invalid metadata fields", () => {
    const validator = new CanonicalSkillValidator();
    const absent = validator.validate(packageInput);
    const invalid = validator.validate({
      ...packageInput,
      origin: { url: 42, repository: [], path: false, commit: {}, author: 7 },
      license: "",
      compatibility: { agents: ["pi", 7] },
    });

    expect(absent.valid).toBe(true);
    expect(absent.issues).toEqual([]);
    expect(invalid.valid).toBe(false);
    expect(invalid.issues.map((issue) => issue.path)).toEqual(expect.arrayContaining([
      "origin.url", "origin.repository", "origin.path", "origin.commit", "origin.author",
      "license", "compatibility.agents",
    ]));
  });

  it("projects SkillRevision.id as the only release identity and keeps the container separate from author", () => {
    const manifest = buildCanonicalSkillManifest(packageInput.files);
    const release = buildCanonicalRelease({
      revisionId: "revision-1",
      version: "1.2.3",
      canonicalHash: manifest.sha256,
      container: { type: "team", id: "team-1", name: "Platform" },
    });

    expect(release).toEqual({
      release_id: "revision-1",
      version: "1.2.3",
      canonical_hash: manifest.sha256,
      origin: null,
      license: null,
      compatibility: null,
      container: { type: "team", id: "team-1", name: "Platform" },
    });
    expect(release).not.toHaveProperty("author");
  });

  it.each(["url", "repository", "path", "commit", "author"] as const)("rejects empty or whitespace origin.%s without rejecting absence", (field) => {
    const validator = new CanonicalSkillValidator();
    for (const invalidValue of ["", "   "]) {
      const result = validator.validate({ ...packageInput, origin: { [field]: invalidValue } });
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "CANONICAL_SKILL_ORIGIN_INVALID", path: `origin.${field}` }),
      ]));
    }
    expect(validator.validate(packageInput).valid).toBe(true);
  });

  it("rejects a declared URL that is not an absolute http(s) or file URL", () => {
    const result = new CanonicalSkillValidator().validate({ ...packageInput, origin: { url: "not a URL" } });
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "CANONICAL_SKILL_ORIGIN_INVALID", path: "origin.url" }),
    ]));
  });

  it("hashes sorted manifest paths and bytes while excluding metadata", () => {
    const forward = buildCanonicalSkillManifest(packageInput.files);
    const reverse = buildCanonicalSkillManifest([...packageInput.files].reverse());
    const changed = buildCanonicalSkillManifest([
      { ...packageInput.files[0], bytes: "# Changed\n" },
      packageInput.files[1],
    ]);

    expect(forward).toEqual(reverse);
    expect(changed.sha256).not.toBe(forward.sha256);
    expect(new CanonicalSkillValidator().validate({ ...packageInput, license: "MIT" }).manifest?.sha256)
      .toBe(forward.sha256);
  });
});
