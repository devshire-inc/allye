import { ConflictException, NotFoundException } from "@nestjs/common";
import { SkillRevisionStatus, SkillScope } from "@prisma/client";
import { SkillsService, type UserContext } from "../../../../modules/skills/skills.service.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { buildCanonicalSkillManifest } from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";

const hash = buildCanonicalSkillManifest([{ path: "SKILL.md", bytes: Buffer.from("abc") }]).sha256;
const user: UserContext = { userId: "user-1", tenantId: "tenant-1", teamId: "team-1", permissions: [] };
const input = { skillId: "skill-1", releaseId: "release-1", canonicalHash: hash, requireCurrent: true };
const fileHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const artifact = {
  revision: { id: "release-1", version: "1.2.3" },
  package_digest: hash,
  manifest: { files: [{ path: "SKILL.md", bytes: 3, sha256: fileHash }], sha256: hash },
  origin: { repository: "allye/skills" }, license: "MIT", compatibility: { agents: ["claude"] },
  validation_result: { valid: true },
  files: [{ path: "SKILL.md", content: Buffer.from("abc"), byte_length: 3, sha256: fileHash, kind: "file" }],
};
const skill = () => ({ id: "skill-1", scope: SkillScope.team, tenant_id: "tenant-1", team_id: "team-1", author_id: "user-1", is_active: true, approved_revision_id: "release-1", approved_revision: { id: "release-1", status: SkillRevisionStatus.approved } });

describe("canonical artifact read contract", () => {
  const repository = { get: jest.fn() };
  const lifecycle = { readCanonicalArtifact: jest.fn() };
  const service = new SkillsService(repository as unknown as SkillsRepository, lifecycle as unknown as SkillLifecycleRepository);
  beforeEach(() => { jest.clearAllMocks(); repository.get.mockResolvedValue(skill()); lifecycle.readCanonicalArtifact.mockResolvedValue(artifact); });
  it("returns only the authorized current immutable package bound to skill, release and hash", async () => {
    await expect(service.readCanonicalArtifact(user, input)).resolves.toEqual(expect.objectContaining({ skill_id: "skill-1", release_id: "release-1", version: "1.2.3", origin: artifact.origin, canonical_hash: hash, files: [{ path: "SKILL.md", bytes_base64: Buffer.from("abc").toString("base64"), kind: "file" }] }));
  });
  it("rejects unreadable skills and mismatched release/hash before exposing files", async () => {
    repository.get.mockResolvedValue({ ...skill(), team_id: "other-team" });
    await expect(service.readCanonicalArtifact(user, input)).rejects.toBeInstanceOf(NotFoundException);
    repository.get.mockResolvedValue(skill());
    await expect(service.readCanonicalArtifact(user, { ...input, releaseId: "other" })).rejects.toBeInstanceOf(ConflictException);
    await expect(service.readCanonicalArtifact(user, { ...input, canonicalHash: "c".repeat(64) })).rejects.toBeInstanceOf(ConflictException);
    expect(lifecycle.readCanonicalArtifact).toHaveBeenCalledTimes(1);
  });
  it("rejects a cross-skill release even when current-release mode is disabled", async () => {
    lifecycle.readCanonicalArtifact.mockResolvedValueOnce(null);
    await expect(service.readCanonicalArtifact(user, { ...input, releaseId: "release-on-another-skill", requireCurrent: false })).rejects.toBeInstanceOf(ConflictException);
    expect(lifecycle.readCanonicalArtifact).toHaveBeenCalledWith("skill-1", "release-on-another-skill");
  });
  it("rejects matching forged package/manifest hashes when bytes recompute differently", async () => {
    const forged = "d".repeat(64);
    lifecycle.readCanonicalArtifact.mockResolvedValueOnce({ ...artifact, package_digest: forged, manifest: { ...artifact.manifest, sha256: forged } });
    await expect(service.readCanonicalArtifact(user, { ...input, canonicalHash: forged })).rejects.toBeInstanceOf(ConflictException);
  });
  it("rejects a manipulated aggregate manifest before bytes are exposed", async () => {
    lifecycle.readCanonicalArtifact.mockResolvedValueOnce({ ...artifact, manifest: { ...artifact.manifest, sha256: "c".repeat(64) } });
    await expect(service.readCanonicalArtifact(user, input)).rejects.toBeInstanceOf(ConflictException);
  });
  it("rejects inactive/current-invalid or invalid artifact data without publishing a package", async () => {
    repository.get.mockResolvedValue({ ...skill(), is_active: false });
    await expect(service.readCanonicalArtifact(user, input)).rejects.toBeInstanceOf(ConflictException);
    repository.get.mockResolvedValue(skill()); lifecycle.readCanonicalArtifact.mockResolvedValue({ ...artifact, validation_result: { valid: false } });
    await expect(service.readCanonicalArtifact(user, input)).rejects.toBeInstanceOf(ConflictException);
  });
});
