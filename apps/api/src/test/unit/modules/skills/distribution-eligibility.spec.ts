import { ConflictException } from "@nestjs/common";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import type { SkillsService, UserContext } from "../../../../modules/skills/skills.service.js";
import type { SkillDistributionRepository } from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";
import type { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import { COMPATIBILITY_MATRIX_V1 } from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";

const hash = "a".repeat(64);
const user: UserContext = { userId: "actor-1", tenantId: "tenant-1", teamId: "team-1", permissions: [] };
const request = { skillId: "skill-1", releaseId: "release-1", runtime: "claude", runtimeVersion: "1.0.0", allowExperimental: false, target: "claude:global", idempotencyKey: "request-1" } as const;
const release = { skillId: "skill-1", releaseId: "release-1", packageHash: hash, artifact: { packageDigest: hash, expectedHash: hash, validationResult: { valid: true } } };

describe("DistributionEligibility official API gate", () => {
  const repository = { request: jest.fn(), requestRollback: jest.fn() } as unknown as jest.Mocked<Pick<SkillDistributionRepository, "request" | "requestRollback">>;
  const skills = {
    resolveApprovedRelease: jest.fn(),
    resolveRollbackRelease: jest.fn(),
    assertDistributionIntegrity: jest.fn(),
    readCanonicalArtifact: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillsService, "resolveApprovedRelease" | "resolveRollbackRelease" | "assertDistributionIntegrity" | "readCanonicalArtifact">>;
  const gate = { evaluate: jest.fn() } as unknown as jest.Mocked<Pick<SkillDistributionGateService, "evaluate">>;
  const service = new SkillDistributionService(repository as unknown as SkillDistributionRepository, skills as unknown as SkillsService, gate as unknown as SkillDistributionGateService);

  beforeEach(() => {
    jest.clearAllMocks();
    skills.resolveApprovedRelease.mockResolvedValue(release);
    skills.resolveRollbackRelease.mockResolvedValue(release);
    skills.assertDistributionIntegrity.mockResolvedValue({ releaseId: "release-1", canonicalHash: hash, eligible: true, integrityStatus: "authorized", reasonCodes: [], findings: [] });
    skills.readCanonicalArtifact.mockResolvedValue({
      skill_id: "skill-1", release_id: "release-1", version: "1.2.3", canonical_hash: hash,
      manifest: {}, files: [], origin: null, license: null, compatibility: null,
      compatibility_matrix: COMPATIBILITY_MATRIX_V1,
      integrity: { valid: true, package_digest: hash },
    });
    gate.evaluate.mockReturnValue({ allowed: true, adapter: "claude-workspace", adapterVersion: "1.0.0", code: null, diagnostic: "ok", compatibility: null });
  });

  it.each(["RELEASE_REVOKED", "LEGACY_HASH_MISSING", "CANONICAL_HASH_INCONSISTENT", "RISK_FINDING_BLOCKED", "RELEASE_NOT_AUTHORIZED", "DISTRIBUTION_NOT_AUTHORIZED", "TEAM_SELECTION_REQUIRED", "RUNTIME_INCOMPATIBLE"])("blocks %s before an official request writer", async (code) => {
    skills.assertDistributionIntegrity.mockRejectedValue(new ConflictException({ code }));

    await expect(service.request(user, request)).rejects.toBeInstanceOf(ConflictException);

    expect(skills.assertDistributionIntegrity).toHaveBeenCalledWith("release-1");
    expect(gate.evaluate).not.toHaveBeenCalled();
    expect(repository.request).not.toHaveBeenCalled();
  });

  it("applies the same API decision before export and rollback writers", async () => {
    skills.assertDistributionIntegrity.mockRejectedValue(new ConflictException({ code: "RISK_FINDING_BLOCKED" }));
    const rollback = { ...request, targetReleaseId: "release-0", observedHash: hash };

    await expect(service.requestClaudeExport(user, request)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.requestRollback(user, rollback)).rejects.toBeInstanceOf(ConflictException);

    expect(repository.request).not.toHaveBeenCalled();
    expect(repository.requestRollback).not.toHaveBeenCalled();
  });

  it("keeps authorized artifact reads distinct from distribution writers", async () => {
    await service.evaluateCompatibility(user, { ...request, canonicalHash: hash, contractVersion: "1.0.0" });

    expect(skills.readCanonicalArtifact).toHaveBeenCalled();
    expect(skills.assertDistributionIntegrity).not.toHaveBeenCalled();
    expect(repository.request).not.toHaveBeenCalled();
    expect(repository.requestRollback).not.toHaveBeenCalled();
  });
});
