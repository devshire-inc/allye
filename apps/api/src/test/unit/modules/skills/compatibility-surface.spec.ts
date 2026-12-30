import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import { COMPATIBILITY_MATRIX_V1 } from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";

describe("API compatibility surface", () => {
  it("returns the API gate decision with immutable release/hash and adapter audit fields", async () => {
    const skills = { readCanonicalArtifact: jest.fn().mockResolvedValue({ release_id: "release-1", canonical_hash: "a".repeat(64), integrity: { valid: true } }) };
    const gate = { evaluate: jest.fn().mockReturnValue({ allowed: false, adapter: "codex-workspace", adapterVersion: "1.0.0", code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED", diagnostic: "Experimental runtime compatibility requires explicit distribution policy acknowledgement", compatibility: { runtime: "codex", version: "1.0.0", state: "experimental", adapterStatus: "experimental", contractVersion: "1.0" } }) };
    const service = new SkillDistributionService({} as never, skills as never, gate as never);
    await expect(service.evaluateCompatibility({ userId: "user", tenantId: null, teamId: null, permissions: [] }, { skillId: "skill-1", releaseId: "release-1", canonicalHash: "a".repeat(64), runtime: "codex", contractVersion: "1.0.0", allowExperimental: false })).resolves.toEqual(expect.objectContaining({ release_id: "release-1", canonical_hash: "a".repeat(64), runtime: "codex", contract_version: "1.0.0", state: "experimental", allowed: false, adapter: "codex-workspace", adapter_version: "1.0.0" }));
  });

  it("routes an incompatible contract version through the real gate without mutating release evidence", async () => {
    const release = Object.freeze({ release_id: "release-1", canonical_hash: "a".repeat(64), integrity: Object.freeze({ valid: true }) });
    const service = new SkillDistributionService({} as never, { readCanonicalArtifact: jest.fn().mockResolvedValue(release) } as never, new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1));
    await expect(service.evaluateCompatibility({ userId: "user", tenantId: null, teamId: null, permissions: [] }, { skillId: "skill-1", releaseId: release.release_id, canonicalHash: release.canonical_hash, runtime: "claude", contractVersion: "9.9.9", allowExperimental: false })).resolves.toMatchObject({ state: "unknown", allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN", release_id: release.release_id, canonical_hash: release.canonical_hash });
    expect(release).toEqual({ release_id: "release-1", canonical_hash: "a".repeat(64), integrity: { valid: true } });
  });
});
