import {
  CANONICAL_SKILL_CONTRACT_VERSION,
  buildCanonicalSkillManifest,
  createCanonicalSkillArtifact,
} from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";

const root = "---\nname: integrity\ndescription: Integrity test\n---\n";

it("uses the same SHA-256 for equal path bytes independent of input order, and changes it for every resource change", () => {
  const files = [{ path: "SKILL.md", bytes: root }, { path: "references/guide.md", bytes: "one" }];
  const hash = buildCanonicalSkillManifest(files).sha256;
  expect(buildCanonicalSkillManifest([...files].reverse()).sha256).toBe(hash);
  expect(buildCanonicalSkillManifest([{ path: "SKILL.md", bytes: root + "changed" }, files[1]]).sha256).not.toBe(hash);
  expect(buildCanonicalSkillManifest([files[0], { path: "references/guide.md", bytes: "two" }]).sha256).not.toBe(hash);
});

it("preserves explicit import provenance fields and leaves omitted optional metadata absent", () => {
  const input = {
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    files: [{ path: "SKILL.md", bytes: root }],
    origin: { url: "https://example.test/org/repo/blob/main/SKILL.md", repository: "org/repo", path: "SKILL.md", commit: "abc123", author: "Ada" },
  } as const;
  const validation = new CanonicalSkillValidator().validate(input);
  const artifact = createCanonicalSkillArtifact("revision-1", input, validation, { origin: input.origin });

  expect(validation.valid).toBe(true);
  expect(artifact.origin).toEqual(input.origin);
  expect(artifact.license).toBeUndefined();
  expect(artifact.compatibility).toBeUndefined();
});

it("rejects mutation of an existing release identity instead of rewriting its snapshot", async () => {
  type RevisionLookupDouble = {
    skillRevision: Pick<PrismaService["skillRevision"], "findUnique">;
  };
  const prismaDouble: RevisionLookupDouble = {
    skillRevision: { findUnique: jest.fn().mockResolvedValue({ id: "revision-1" }) },
  };
  const repository = new SkillLifecycleRepository(prismaDouble as unknown as PrismaService);

  await expect(repository.updateRevisionContent("revision-1", { content: root + "changed" }))
    .rejects.toThrow("SkillRevision content is immutable");
});
