import { toPublicDistributionResultStatus } from "../../../../modules/skills/dto/skill-distribution.dto.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import type { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import type { SkillsService, UserContext } from "../../../../modules/skills/skills.service.js";
import type { DistributionLedgerRecord, SkillDistributionRepository } from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";

describe("public skill distribution result contract", () => {
  it.each([
    ["pending", "pending"],
    ["applied", "succeeded"],
    ["failed", "failed"],
  ] as const)("projects persisted %s as public %s", (ledgerStatus, publicStatus) => {
    expect(toPublicDistributionResultStatus(ledgerStatus)).toBe(publicStatus);
  });

  it("does not represent a logical request as a physical success", () => {
    expect(toPublicDistributionResultStatus("pending")).not.toBe("succeeded");
  });
});

describe("applied distribution projection by installKind evidence", () => {
  const repository = { findById: jest.fn(), findEvidence: jest.fn() } as unknown as jest.Mocked<Pick<SkillDistributionRepository, "findById" | "findEvidence">>;
  const skills = { assertDistributionMutationAccess: jest.fn() } as unknown as jest.Mocked<Pick<SkillsService, "assertDistributionMutationAccess">>;
  const service = new SkillDistributionService(repository as unknown as SkillDistributionRepository, skills as unknown as SkillsService, {} as SkillDistributionGateService);
  const user: UserContext = { userId: "actor-1", tenantId: "tenant-1", teamId: "team-1", permissions: [] };
  const appliedPi = (overrides: Partial<DistributionLedgerRecord> = {}): DistributionLedgerRecord => ({
    id: "distribution-1", skill_id: "skill-1", release_id: "release-2", previous_release_id: null, runtime: "pi", target: "pi:project:0123456789abcdef",
    expected_hash: "b".repeat(64), base_observed_hash: "b".repeat(64), observed_hash: "b".repeat(64), idempotency_key: "k", status: "applied",
    requested_by: "actor-1", origin: "api", runtime_version: null, requested_at: new Date(), applied_at: new Date(), applied_by: "actor-1", failed_at: null, failed_by: null,
    failure_code: null, failure_diagnostic: null, created_at: new Date(), updated_at: new Date(), ...overrides,
  });
  const evidence = { runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: "2026-08-18T12:01:00.000Z" };

  beforeEach(() => {
    jest.clearAllMocks();
    repository.findById.mockResolvedValue(appliedPi());
  });

  it("projects succeeded for a pi row applied as a directory install without a receipt", async () => {
    repository.findEvidence.mockResolvedValue({ ...evidence, installKind: "directory" });

    await expect(service.get(user, "skill-1", "distribution-1")).resolves.toMatchObject({ status: "succeeded", evidence: { installKind: "directory" } });
  });

  it("keeps conflict for a pi row whose evidence has neither a receipt nor a directory installKind", async () => {
    repository.findEvidence.mockResolvedValue(evidence);

    await expect(service.get(user, "skill-1", "distribution-1")).resolves.toMatchObject({ status: "conflict" });
  });

  it("keeps conflict for a directory install whose evidence is not bound to the ledger row", async () => {
    repository.findEvidence.mockResolvedValue({ ...evidence, installKind: "directory", releaseId: "release-1" });

    await expect(service.get(user, "skill-1", "distribution-1")).resolves.toMatchObject({ status: "conflict" });
  });
});
