import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { HIDDEN_IDEMPOTENCY_KEY, SkillDistributionService, displayIdempotencyKey } from "../../../../modules/skills/skill-distribution.service.js";
import { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import { COMPATIBILITY_MATRIX_V1, COMPATIBILITY_MATRIX_V1_PROFILES } from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";
import type { DistributionRequest, DistributionUpdateRequest, RollbackRequest } from "../../../../modules/skills/dto/skill-distribution.dto.js";
import type { SkillsService, UserContext } from "../../../../modules/skills/skills.service.js";
import {
  type DistributionLedgerRecord,
  SkillDistributionRepository,
} from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";
import type { PrismaService } from "../../../../database/prisma.service.js";

const actor: UserContext = {
  userId: "actor-1",
  tenantId: "tenant-1",
  teamId: "team-1",
  permissions: [],
};

const request: DistributionUpdateRequest = {
  skillId: "skill-1",
  releaseId: "release-2",
  runtime: "codex",
  runtimeVersion: "1.0.0",
  allowExperimental: false,
  target: "workspace:/repo",
  baseReleaseId: "release-1",
  observedHash: "a".repeat(64),
  idempotencyKey: "update-001",
};

const distribution = (overrides: Partial<DistributionLedgerRecord> = {}): DistributionLedgerRecord => ({
  id: "distribution-1",
  skill_id: "skill-1",
  release_id: "release-2",
  previous_release_id: "release-1",
  runtime: "codex",
  target: "workspace:/repo",
  expected_hash: "b".repeat(64),
  base_observed_hash: "a".repeat(64),
  observed_hash: null,
  idempotency_key: "update-001",
  status: "pending",
  requested_by: "actor-1",
  origin: "api",
  runtime_version: null,
  requested_at: new Date("2026-08-18T12:00:00.000Z"),
  applied_at: null,
  applied_by: null,
  failed_at: null,
  failed_by: null,
  failure_code: null,
  failure_diagnostic: null,
  created_at: new Date("2026-08-18T12:00:00.000Z"),
  updated_at: new Date("2026-08-18T12:00:00.000Z"),
  ...overrides,
});

describe("SkillDistributionService", () => {
  const repository = {
    request: jest.fn(),
    requestRollback: jest.fn(),
    findById: jest.fn(),
    findEvidence: jest.fn(),
    complete: jest.fn(),
    fail: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillDistributionRepository, "request" | "requestRollback" | "findById" | "findEvidence" | "complete" | "fail">>;
  const skills = {
    resolveApprovedRelease: jest.fn(),
    resolveRollbackRelease: jest.fn(),
    assertDistributionIntegrity: jest.fn(),
    assertDistributionMutationAccess: jest.fn(),
    assertInstallAccessFromMembership: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillsService, "resolveApprovedRelease" | "resolveRollbackRelease" | "assertDistributionIntegrity" | "assertDistributionMutationAccess" | "assertInstallAccessFromMembership">>;
  const gate = {
    evaluate: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillDistributionGateService, "evaluate">>;
  const service = new SkillDistributionService(
    repository as unknown as SkillDistributionRepository,
    skills as unknown as SkillsService,
    gate as unknown as SkillDistributionGateService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    skills.assertInstallAccessFromMembership.mockResolvedValue(undefined);
    skills.resolveApprovedRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-2",
      packageHash: "b".repeat(64),
      artifact: {
        packageDigest: "b".repeat(64),
        expectedHash: "b".repeat(64),
        validationResult: { valid: true },
      },
    });
    skills.assertDistributionIntegrity.mockResolvedValue({ releaseId: "release-2", canonicalHash: "b".repeat(64), eligible: true, integrityStatus: "authorized", reasonCodes: [], findings: [] });
    gate.evaluate.mockReturnValue({
      allowed: true,
      adapter: "codex-workspace",
      adapterVersion: "1.0.0",
      code: null,
      diagnostic: "verified",
      compatibility: null,
    });
  });

  it("blocks a persisted blocking finding before an official distribution writer", async () => {
    skills.assertDistributionIntegrity.mockRejectedValue(new ConflictException({ code: "RISK_FINDING_BLOCKED" }));

    await expect(service.request(actor, request)).rejects.toBeInstanceOf(ConflictException);

    expect(skills.assertDistributionIntegrity).toHaveBeenCalledWith("release-2");
    expect(repository.request).not.toHaveBeenCalled();
  });

  it("creates a pending ledger request from the API-authorized canonical release", async () => {
    repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution() });

    const result = await service.request(actor, request);

    expect(skills.resolveApprovedRelease).toHaveBeenCalledWith(actor, request, "install");
    expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
      skillId: request.skillId,
      releaseId: request.releaseId,
      runtime: request.runtime,
      target: request.target,
      baseReleaseId: request.baseReleaseId,
      baseObservedHash: request.observedHash,
      idempotencyKey: request.idempotencyKey,
      expectedHash: "b".repeat(64),
      actorId: "actor-1",
      origin: "api",
    }));
    expect(result.status).toBe("pending");
    expect(result.releaseId).toBe("release-2");
    expect(result.previousReleaseId).toBe("release-1");
  });

  it("creates an identifiable pending initial operation without projecting physical success", async () => {
    const initialRequest: DistributionRequest = {
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      allowExperimental: false,
      target: "workspace:/repo",
      idempotencyKey: "initial-001",
    };
    repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ previous_release_id: null }) });

    const result = await service.request(actor, initialRequest);

    expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: null,
      // The persisted TEMA-2163 column is non-null; it contains no evidence on an initial request.
      baseObservedHash: "b".repeat(64),
      actorId: "actor-1",
    }));
    expect(result).toMatchObject({
      status: "pending",
      operationId: "distribution-1",
      distributionId: "distribution-1",
      previousReleaseId: null,
      actorId: "actor-1",
      runtime: "codex",
      releaseId: "release-2",
      requestedAt: new Date("2026-08-18T12:00:00.000Z"),
    });
    expect(result.status).not.toBe("succeeded");
  });

  it("uses the injected authoritative compatible profile to reach the logical ledger", async () => {
    const authoritativeService = new SkillDistributionService(
      repository as unknown as SkillDistributionRepository,
      skills as unknown as SkillsService,
      new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1),
    );
    const claudeRequest: DistributionUpdateRequest = {
      ...request,
      runtime: "claude",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
    };
    repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution() });

    await expect(authoritativeService.request(actor, claudeRequest)).resolves.toMatchObject({ status: "pending" });
    expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
      runtime: "claude",
      releaseId: "release-2",
      expectedHash: "b".repeat(64),
    }));
  });

  it("uses the same authoritative gate for rollback without a legacy supported_agents decision", async () => {
    const authoritativeService = new SkillDistributionService(
      repository as unknown as SkillDistributionRepository,
      skills as unknown as SkillsService,
      new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1),
    );
    const rollback: RollbackRequest = {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "claude",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-v1-compatible",
    };
    skills.resolveRollbackRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: "a".repeat(64),
      artifact: {
        packageDigest: "a".repeat(64),
        expectedHash: "a".repeat(64),
        validationResult: { valid: true },
      },
    });
    repository.requestRollback.mockResolvedValue({ outcome: "pending", distribution: distribution({
      release_id: "release-1",
      previous_release_id: "release-2",
      expected_hash: "a".repeat(64),
      origin: "api:rollback",
    }) });

    await expect(authoritativeService.requestRollback(actor, rollback)).resolves.toMatchObject({ status: "pending" });
    expect(repository.requestRollback).toHaveBeenCalledWith(expect.objectContaining({
      runtime: "claude",
      releaseId: "release-1",
      expectedHash: "a".repeat(64),
    }));
  });

  it("blocks an unsupported rollback before ledger persistence or installation declaration", async () => {
    const authoritativeService = new SkillDistributionService(
      repository as unknown as SkillDistributionRepository,
      skills as unknown as SkillsService,
      new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1),
    );
    const rollback: RollbackRequest = {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "pi",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-v1-unsupported",
    };
    skills.resolveRollbackRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: "a".repeat(64),
      artifact: {
        packageDigest: "a".repeat(64),
        expectedHash: "a".repeat(64),
        validationResult: { valid: true },
      },
    });

    await expect(authoritativeService.requestRollback(actor, rollback)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "RUNTIME_INCOMPATIBLE", runtime_code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED", eligible: false, integrity_status: "authorized", reason_codes: ["RUNTIME_INCOMPATIBLE"] }),
    });
    expect(repository.requestRollback).not.toHaveBeenCalled();
  });

  it("blocks before ledger mutation when the server-side evaluator denies distribution", async () => {
    gate.evaluate.mockReturnValue({
      allowed: false,
      adapter: null,
      adapterVersion: null,
      code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN",
      diagnostic: "Runtime compatibility is unknown",
      compatibility: null,
    });

    await expect(service.request(actor, request)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "RUNTIME_INCOMPATIBLE", runtime_code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN", eligible: false, integrity_status: "authorized", reason_codes: ["RUNTIME_INCOMPATIBLE"] }),
    });
    expect(repository.request).not.toHaveBeenCalled();
  });

  describe("compatibility profile 1.1.0 through the authoritative gate", () => {
    const authoritative = () => new SkillDistributionService(
      repository as unknown as SkillDistributionRepository,
      skills as unknown as SkillsService,
      new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1),
    );
    const v11 = (runtime: string, runtimeVersion: string, allowExperimental: boolean): DistributionRequest => ({
      skillId: "skill-1",
      releaseId: "release-2",
      runtime,
      runtimeVersion,
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental,
      target: "opencode:project:0123456789abcdef",
      idempotencyKey: `key-${runtime}-${runtimeVersion}-${allowExperimental}`,
    });

    it("creates a pending row for opencode 1.1.0 with allowExperimental", async () => {
      repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ runtime: "opencode", previous_release_id: null }) });

      await expect(authoritative().request(actor, v11("opencode", "1.1.0", true))).resolves.toMatchObject({ status: "pending", runtime: "opencode" });
      expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ runtime: "opencode" }));
    });

    it("rejects opencode 1.1.0 without allowExperimental exactly like codex experimental", async () => {
      const service = authoritative();
      const codexError = await service.request(actor, v11("codex", "1.0.0", false)).catch((error: unknown) => error);
      const opencodeError = await service.request(actor, v11("opencode", "1.1.0", false)).catch((error: unknown) => error);

      expect(codexError).toBeInstanceOf(ConflictException);
      expect(opencodeError).toBeInstanceOf(ConflictException);
      expect((opencodeError as ConflictException).getStatus()).toBe(409);
      expect((opencodeError as ConflictException).getResponse()).toEqual((codexError as ConflictException).getResponse());
      expect((opencodeError as ConflictException).getResponse()).toMatchObject({ code: "RUNTIME_INCOMPATIBLE", runtime_code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
      expect(repository.request).not.toHaveBeenCalled();
    });

    it("treats pi 1.1.0 as compatible", async () => {
      repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ runtime: "pi", previous_release_id: null }) });

      await expect(authoritative().request(actor, v11("pi", "1.1.0", false))).resolves.toMatchObject({ status: "pending", runtime: "pi" });
    });

    it.each([
      ["claude", "1.0.0", false, null],
      ["codex", "1.0.0", true, null],
      ["opencode", "1.0.0", true, "SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE"],
      ["pi", "1.0.0", true, "SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED"],
      ["pi", "9.9.9", true, "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN"],
      ["omp", "1.1.0", true, "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN"],
    ] as const)("keeps %s %s results (allowExperimental %s) and blocks unknown with 409 RUNTIME_INCOMPATIBLE", async (runtime, runtimeVersion, allowExperimental, runtimeCode) => {
      repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ runtime, previous_release_id: null }) });
      const result = authoritative().request(actor, v11(runtime, runtimeVersion, allowExperimental));

      if (runtimeCode === null) {
        await expect(result).resolves.toMatchObject({ status: "pending" });
        return;
      }
      await expect(result).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: "RUNTIME_INCOMPATIBLE", runtime_code: runtimeCode }),
      });
      expect(repository.request).not.toHaveBeenCalled();
    });
  });

  describe("rollback through the authoritative gate: runtimeVersion is persisted, so unknown versions never reach the repository", () => {
    const authoritative = () => new SkillDistributionService(
      repository as unknown as SkillDistributionRepository,
      skills as unknown as SkillsService,
      new SkillDistributionGateService(COMPATIBILITY_MATRIX_V1),
    );
    const rollback = (runtimeVersion: string): RollbackRequest => ({
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "claude",
      runtimeVersion,
      allowExperimental: false,
      target: "claude:dir:0123456789abcdef",
      observedHash: "a".repeat(64),
      idempotencyKey: "rb-gate",
    });

    beforeEach(() => {
      skills.resolveRollbackRelease.mockResolvedValue({
        skillId: "skill-1",
        releaseId: "release-1",
        packageHash: "a".repeat(64),
        artifact: { packageDigest: "a".repeat(64), expectedHash: "a".repeat(64), validationResult: { valid: true } },
      });
      repository.requestRollback.mockResolvedValue({
        outcome: "pending",
        distribution: distribution({ origin: "api:rollback", release_id: "release-1", runtime: "claude" }),
      });
    });

    it.each([
      ["an unknown version", "9.9.9"],
      ["a 21-character version (one over the VARCHAR(20) column)", "1".repeat(21)],
      ["a 100-character version", "1".repeat(100)],
    ])("rejects %s with 409 RUNTIME_INCOMPATIBLE and never calls the repository", async (_name, runtimeVersion) => {
      const error = await authoritative().requestRollback(actor, rollback(runtimeVersion)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getStatus()).toBe(409);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: "RUNTIME_INCOMPATIBLE",
        runtime_code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN",
      });
      expect(repository.requestRollback).not.toHaveBeenCalled();
    });

    it.each(["1.0.0", "1.1.0"])("control: a valid %s rollback reaches the repository with runtimeVersion unchanged", async (runtimeVersion) => {
      await expect(authoritative().requestRollback(actor, rollback(runtimeVersion))).resolves.toMatchObject({ status: "pending" });

      expect(repository.requestRollback).toHaveBeenCalledTimes(1);
      expect(repository.requestRollback).toHaveBeenCalledWith(expect.objectContaining({ runtimeVersion }));
    });
  });

  describe("completion installKind", () => {
    const evidenceAt = "2026-08-18T12:01:00.000Z";
    const piReceipt = {
      releaseId: "release-2",
      canonicalHash: "b".repeat(64),
      packageSource: "npm:allye-pi",
      packageVersion: "1.7.1",
      packageManifestDigest: "c".repeat(64),
      packageContentDigest: "d".repeat(64),
      layoutIdentity: "pi:extensions+skills/v1",
    };
    const applied = (runtime: string) => distribution({ runtime, status: "applied", observed_hash: "b".repeat(64), applied_at: new Date(evidenceAt), applied_by: "actor-1" });
    const base = { observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: evidenceAt };

    it("applies a pi row with installKind directory and no receipt, recording directory", async () => {
      repository.findById.mockResolvedValue(distribution({ runtime: "pi" }));
      repository.complete.mockResolvedValue(applied("pi"));
      repository.findEvidence.mockResolvedValue({ runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: evidenceAt, installKind: "directory" });

      const result = await service.complete(actor, "skill-1", "distribution-1", { ...base, installKind: "directory" });

      expect(repository.complete).toHaveBeenCalledWith("distribution-1", "b".repeat(64), "actor-1", { runtimeVersion: "0.84.1", verifiedAt: evidenceAt, installKind: "directory" });
      expect(result.status).toBe("succeeded");
    });

    it("applies a non-pi row with installKind directory", async () => {
      repository.findById.mockResolvedValue(distribution());
      repository.complete.mockResolvedValue(applied("codex"));
      repository.findEvidence.mockResolvedValue({ runtime: "codex", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: evidenceAt, installKind: "directory" });

      await expect(service.complete(actor, "skill-1", "distribution-1", { ...base, installKind: "directory" })).resolves.toMatchObject({ status: "succeeded" });
      expect(repository.complete).toHaveBeenCalledWith("distribution-1", "b".repeat(64), "actor-1", expect.objectContaining({ installKind: "directory" }));
    });

    it.each([
      ["pi-package", { installKind: "pi-package" as const }],
      ["absent", {}],
    ])("requires and records a validated receipt on pi when installKind is %s", async (_name, kind) => {
      repository.findById.mockResolvedValue(distribution({ runtime: "pi" }));
      repository.complete.mockResolvedValue(applied("pi"));
      repository.findEvidence.mockResolvedValue({ runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: evidenceAt, piPackage: piReceipt, installKind: "pi-package" });

      await expect(service.complete(actor, "skill-1", "distribution-1", { ...base, ...kind, piPackage: piReceipt })).resolves.toMatchObject({ status: "succeeded" });
      expect(repository.complete).toHaveBeenCalledWith("distribution-1", "b".repeat(64), "actor-1", { runtimeVersion: "0.84.1", verifiedAt: evidenceAt, piPackage: piReceipt, installKind: "pi-package" });
    });

    it.each([
      ["pi-package without receipt", { installKind: "pi-package" as const }, BadRequestException],
      ["absent without receipt", {}, BadRequestException],
      ["pi-package with mismatched receipt", { installKind: "pi-package" as const, piPackage: { ...piReceipt, releaseId: "other" } }, ConflictException],
      ["absent with mismatched receipt", { piPackage: { ...piReceipt, releaseId: "other" } }, ConflictException],
      ["directory with a receipt", { installKind: "directory" as const, piPackage: piReceipt }, BadRequestException],
    ])("rejects a pi completion with %s before the success transition", async (_name, extra, errorType) => {
      repository.findById.mockResolvedValue(distribution({ runtime: "pi" }));

      await expect(service.complete(actor, "skill-1", "distribution-1", { ...base, ...extra })).rejects.toBeInstanceOf(errorType);
      expect(repository.complete).not.toHaveBeenCalled();
    });

    it.each([
      ["pi-package on a non-pi runtime", { installKind: "pi-package" as const, piPackage: piReceipt }],
      ["pi-package on a non-pi runtime without receipt", { installKind: "pi-package" as const }],
      ["a receipt on a non-pi runtime without installKind", { piPackage: piReceipt }],
      ["directory with a receipt on a non-pi runtime", { installKind: "directory" as const, piPackage: piReceipt }],
      ["an unknown installKind", { installKind: "tarball" as unknown as "directory" }],
    ])("rejects %s with 400", async (_name, extra) => {
      repository.findById.mockResolvedValue(distribution());

      await expect(service.complete(actor, "skill-1", "distribution-1", { ...base, ...extra })).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.complete).not.toHaveBeenCalled();
    });

    it("rejects success when the durable evidence installKind differs from the completion", async () => {
      repository.findById.mockResolvedValue(distribution({ runtime: "pi" }));
      repository.complete.mockResolvedValue(applied("pi"));
      repository.findEvidence.mockResolvedValue({ runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: evidenceAt, piPackage: piReceipt, installKind: "pi-package" });

      await expect(service.complete(actor, "skill-1", "distribution-1", { ...base, installKind: "directory" })).rejects.toBeInstanceOf(ConflictException);
    });
  });

  it("returns noop rather than creating another event for the active release", async () => {
    repository.request.mockResolvedValue({ outcome: "noop", distribution: distribution({ status: "applied" }) });

    const result = await service.request(actor, request);

    expect(result.status).toBe("noop");
    expect(result.ledgerStatus).toBe("applied");
  });

  it("reports conflict without representing it as applied", async () => {
    repository.request.mockResolvedValue({
      outcome: "conflict",
      distribution: distribution({ release_id: "release-1", status: "applied" }),
      diagnostic: "Base release or observed hash no longer matches the active distribution",
    });

    const result = await service.request(actor, request);

    expect(result.status).toBe("conflict");
    expect(result.ledgerStatus).toBe("applied");
    expect(result.diagnostic).toContain("Base release");
  });

  it("authorizes request and update with INSTALL but keeps export on DISTRIBUTE (D-10, NFR-01)", async () => {
    const denied = new ConflictException({ code: "DISTRIBUTION_NOT_AUTHORIZED" });
    skills.resolveApprovedRelease.mockRejectedValue(denied);

    await expect(service.request(actor, request)).rejects.toBe(denied);
    expect(skills.resolveApprovedRelease).toHaveBeenLastCalledWith(actor, request, "install");

    const exportRequest = { skillId: "skill-1", releaseId: "release-2", runtime: "claude" as const, runtimeVersion: "1.0.0", allowExperimental: false, target: "workspace:/repo", idempotencyKey: "export-1" };
    await expect(service.requestClaudeExport(actor, exportRequest)).rejects.toBe(denied);
    expect(skills.resolveApprovedRelease).toHaveBeenLastCalledWith(actor, exportRequest);
    expect(repository.request).not.toHaveBeenCalled();
  });

  it("rejects completion before repository mutation when runtime evidence does not match expected hash", async () => {
    repository.findById.mockResolvedValue(distribution());

    await expect(service.complete(actor, "skill-1", "distribution-1", { observedHash: "c".repeat(64), runtimeVersion: "1.0.0", verifiedAt: "2026-08-18T12:01:00.000Z" }))
      .rejects.toBeInstanceOf(ConflictException);

    // Tokenless completion re-evaluates INSTALL from DB membership (D-15).
    expect(skills.assertInstallAccessFromMembership).toHaveBeenCalledWith("actor-1", "skill-1");
    expect(skills.assertDistributionMutationAccess).not.toHaveBeenCalled();
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("records an applied result only with matching runtime evidence", async () => {
    const pending = distribution();
    repository.findById.mockResolvedValue(pending);
    repository.findEvidence.mockResolvedValue({
      runtime: "codex",
      releaseId: "release-2",
      observedHash: "b".repeat(64),
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-18T12:01:00.000Z",
    });
    repository.complete.mockResolvedValue(distribution({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
    }));

    const result = await service.complete(actor, "skill-1", "distribution-1", { observedHash: "b".repeat(64), runtimeVersion: "1.0.0", verifiedAt: "2026-08-18T12:01:00.000Z" });

    expect(repository.complete).toHaveBeenCalledWith("distribution-1", "b".repeat(64), "actor-1", {
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-18T12:01:00.000Z",
    });
    expect(result.status).toBe("succeeded");
    expect(result.observedHash).toBe("b".repeat(64));
    expect(result.evidence).toEqual({
      runtime: "codex",
      releaseId: "release-2",
      observedHash: "b".repeat(64),
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-18T12:01:00.000Z",
    });
  });

  it("requests rollback to an explicit approved predecessor with audit evidence", async () => {
    const rollback: RollbackRequest = {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "a".repeat(64),
      idempotencyKey: "rollback-001",
      reason: "Known-good release",
    };
    skills.resolveRollbackRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: "a".repeat(64),
      artifact: {
        packageDigest: "a".repeat(64),
        expectedHash: "a".repeat(64),
        validationResult: { valid: true },
      },
    });
    repository.requestRollback.mockResolvedValue({ outcome: "pending", distribution: distribution({
      release_id: "release-1",
      previous_release_id: "release-2",
      expected_hash: "a".repeat(64),
      idempotency_key: "rollback-001",
      origin: "api:rollback",
    }), audit: {
      actorId: "actor-1",
      source: "api:rollback",
      fromReleaseId: "release-2",
      targetReleaseId: "release-1",
      target: "workspace:/repo",
      reason: "Known-good release",
      timestamp: new Date("2026-08-18T12:00:00.000Z"),
      status: "pending",
    } });

    const result = await service.requestRollback(actor, rollback);

    expect(skills.resolveRollbackRelease).toHaveBeenCalledWith(actor, rollback);
    expect(gate.evaluate).toHaveBeenCalledWith({
      request: expect.objectContaining({
        runtime: "codex",
        runtimeVersion: "1.0.0",
        requiredCapabilities: ["instructions"],
        inputFormat: "canonical-skill-package",
        outputFormat: "workspace-files",
        allowExperimental: false,
      }),
      artifact: expect.objectContaining({ packageDigest: "a".repeat(64) }),
    });
    expect(repository.requestRollback).toHaveBeenCalledWith(expect.objectContaining({
      skillId: "skill-1",
      releaseId: "release-1",
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-001",
      reason: "Known-good release",
      actorId: "actor-1",
      origin: "api:rollback",
    }));
    expect(result).toMatchObject({
      status: "pending",
      releaseId: "release-1",
      previousReleaseId: "release-2",
      audit: expect.objectContaining({
        actorId: "actor-1",
        source: "api:rollback",
        fromReleaseId: "release-2",
        targetReleaseId: "release-1",
        reason: "Known-good release",
        status: "pending",
      }),
    });
  });

  it("does not synthesize rollback audit data from a retry body", async () => {
    const rollback: RollbackRequest = {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "a".repeat(64),
      idempotencyKey: "rollback-retry",
      reason: "Different retry reason",
    };
    skills.resolveRollbackRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: "a".repeat(64),
      artifact: {
        packageDigest: "a".repeat(64),
        expectedHash: "a".repeat(64),
        validationResult: { valid: true },
      },
    });
    repository.requestRollback.mockResolvedValue({
      outcome: "pending",
      distribution: distribution({
        release_id: "release-1",
        previous_release_id: "release-2",
        origin: "api:rollback",
      }),
    });

    const result = await service.requestRollback(actor, rollback);

    expect(result).not.toHaveProperty("audit");
  });

  it("does not create a rollback record when organization policy blocks it", async () => {
    const rollback: RollbackRequest = {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "a".repeat(64),
      idempotencyKey: "rollback-policy-blocked",
    };
    skills.resolveRollbackRelease.mockRejectedValue(new ConflictException({
      code: "SKILL_ROLLBACK_POLICY_BLOCKED",
      message: "Organization policy does not allow rollback for this target",
    }));

    await expect(service.requestRollback(actor, rollback)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "SKILL_ROLLBACK_POLICY_BLOCKED" }),
    });
    expect(repository.requestRollback).not.toHaveBeenCalled();
  });

  it("does not project a historical applied ledger row as succeeded without durable evidence", async () => {
    repository.findById.mockResolvedValue(distribution({ status: "applied", observed_hash: "b".repeat(64) }));
    repository.findEvidence.mockResolvedValue(undefined);

    const result = await service.get(actor, "skill-1", "distribution-1");

    expect(result.status).toBe("conflict");
    expect(result.evidence).toBeUndefined();
    expect(result.diagnostic).toContain("no durable runtime evidence");
  });

  it("reads completed evidence from the durable ledger audit without inventing success", async () => {
    repository.findById.mockResolvedValue(distribution({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
    }));
    repository.findEvidence.mockResolvedValue({
      runtime: "codex",
      releaseId: "release-2",
      observedHash: "b".repeat(64),
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-18T12:01:00.000Z",
    });

    const result = await service.get(actor, "skill-1", "distribution-1");

    expect(result.status).toBe("succeeded");
    expect(result.operationId).toBe("distribution-1");
    expect(result.evidence).toMatchObject({ runtimeVersion: "1.0.0" });
  });

  it("blocks removal before any ledger or runtime mutation while ownership policy is unavailable", async () => {
    const result = await service.remove(actor, {
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      idempotencyKey: "remove-1",
    });

    expect(result).toMatchObject({
      operationId: null,
      status: "blocked",
      diagnostic: expect.stringContaining("ownership and conflict policy"),
      runtime: "codex",
      releaseId: "release-2",
    });
    expect(repository.request).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("records failure detail without changing the previous release", async () => {
    repository.findById.mockResolvedValue(distribution());
    repository.fail.mockResolvedValue(distribution({
      status: "failed",
      failed_at: new Date("2026-08-18T12:01:00.000Z"),
      failed_by: "actor-1",
      failure_code: "RUNTIME_WRITE_FAILED",
      failure_diagnostic: "Runtime rejected the content",
    }));

    const result = await service.fail(actor, "skill-1", "distribution-1", {
      code: "RUNTIME_WRITE_FAILED",
      diagnostic: "Runtime rejected the content",
    });

    expect(repository.fail).toHaveBeenCalledWith(
      "distribution-1",
      "RUNTIME_WRITE_FAILED",
      "Runtime rejected the content",
      "actor-1",
    );
    expect(result.status).toBe("failed");
    expect(result.previousReleaseId).toBe("release-1");
    expect(result.failureCode).toBe("RUNTIME_WRITE_FAILED");
  });

  describe("scoped idempotency keys, target rule and reinstall (D-18, D-19, D-34, OQ-1)", () => {
    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";
    const member: UserContext = { ...actor, userId: uuidA };
    const v11 = (overrides: Partial<DistributionRequest> = {}): DistributionRequest => ({
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      runtimeVersion: "1.1.0",
      allowExperimental: false,
      target: "codex:dir:0123456789abcdef",
      idempotencyKey: "key-1",
      ...overrides,
    });
    const v10 = (overrides: Partial<DistributionRequest> = {}): DistributionRequest => v11({ runtimeVersion: "1.0.0", ...overrides });
    let warn: jest.SpyInstance;
    let info: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      info = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
      repository.request.mockResolvedValue({
        outcome: "pending",
        distribution: distribution({ requested_by: uuidA, previous_release_id: null, idempotency_key: `${uuidA}:key-1`, runtime_version: "1.1.0" }),
      });
    });

    afterEach(() => {
      warn.mockRestore();
      info.mockRestore();
    });

    it("stores the caller-scoped key on 1.1.0 and shows the key as sent", async () => {
      const result = await service.request(member, v11());

      expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `${uuidA}:key-1`, actorId: uuidA }));
      expect(result.idempotencyKey).toBe("key-1");
    });

    it("keeps 1.0.0 keys unscoped", async () => {
      repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ requested_by: uuidA, idempotency_key: "key-1" }) });

      const result = await service.request(member, v10());

      expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "key-1" }));
      expect(result.idempotencyKey).toBe("key-1");
    });

    it("accepts a 218-character 1.1.0 key and rejects 219 naming idempotencyKey without touching the ledger", async () => {
      await expect(service.request(member, v11({ idempotencyKey: "k".repeat(218) }))).resolves.toMatchObject({ status: "pending" });
      repository.request.mockClear();

      const error = await service.request(member, v11({ idempotencyKey: "k".repeat(219) })).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("idempotencyKey");
      expect(repository.request).not.toHaveBeenCalled();
    });

    it("does not limit a 1.0.0 key to 218 characters", async () => {
      await expect(service.request(member, v10({ idempotencyKey: "k".repeat(255) }))).resolves.toMatchObject({ status: "pending" });
    });

    describe("1.0.0 foreign uuid prefix (OQ-1)", () => {
      it.each([
        ["request", (key: string) => service.request(member, v10({ idempotencyKey: key }))],
        ["update", (key: string) => service.request(member, v10({ idempotencyKey: key, baseReleaseId: "release-1", observedHash: "a".repeat(64) }))],
        ["export", (key: string) => service.requestClaudeExport(member, { ...v10({ idempotencyKey: key, runtime: "claude", target: "claude:global" }), runtime: "claude" })],
        ["rollback", (key: string) => service.requestRollback(member, {
          skillId: "skill-1", targetReleaseId: "release-1", runtime: "codex", runtimeVersion: "1.0.0", allowExperimental: false,
          target: "workspace:/repo", observedHash: "a".repeat(64), idempotencyKey: key,
        })],
      ])("rejects a foreign uuid prefix on %s naming idempotencyKey", async (_name, call) => {
        const error = await call(`${uuidB}:forged`).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("idempotencyKey");
        expect(repository.request).not.toHaveBeenCalled();
        expect(repository.requestRollback).not.toHaveBeenCalled();
      });

      it.each([uuidA.toUpperCase() + ":mine", `${uuidA}:mine`, "not-a-uuid:key", "plain-key", `${uuidB}-no-colon`])("leaves %s unchanged", async (key) => {
        repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ requested_by: uuidA, idempotency_key: key }) });

        await expect(service.request(member, v10({ idempotencyKey: key }))).resolves.toMatchObject({ status: "pending" });
        expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: key }));
      });

      it("does not apply to 1.1.0 callers, whose keys are scoped by the server", async () => {
        await expect(service.request(member, v11({ idempotencyKey: `${uuidB}:anything` }))).resolves.toMatchObject({ status: "pending" });
        expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `${uuidA}:${uuidB}:anything` }));
      });
    });

    describe("1.1.0 target rule (D-19)", () => {
      it.each(["", "Codex:dir", "has space", "dir/with/slash", "x".repeat(201), "UPPER"])("rejects target %p naming target, warns and creates no row", async (target) => {
        const error = await service.request(member, v11({ target })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("target");
        expect(repository.request).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_target_rejected", runtimeVersion: "1.1.0" }));
      });

      it("accepts conforming targets and a 200-character target", async () => {
        await expect(service.request(member, v11({ target: "x".repeat(200) }))).resolves.toMatchObject({ status: "pending" });
        await expect(service.request(member, v11({ target: "opencode:project_1-a:0123456789abcdef" }))).resolves.toMatchObject({ status: "pending" });
      });

      it("keeps today's free-form target on 1.0.0", async () => {
        await expect(service.request(member, v10({ target: "Workspace:/Some Path/with spaces" }))).resolves.toMatchObject({ status: "pending" });
      });

      it("validates the target on update and export too", async () => {
        await expect(service.request(member, v11({ target: "Bad Target", baseReleaseId: "release-1", observedHash: "a".repeat(64) }))).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.requestClaudeExport(member, { ...v11({ runtime: "claude", target: "Bad Target" }), runtime: "claude" })).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.request).not.toHaveBeenCalled();
      });
    });

    it("scopes the export key on 1.1.0 and displays it as sent", async () => {
      (skills as unknown as { readCanonicalArtifact: jest.Mock }).readCanonicalArtifact = jest.fn().mockResolvedValue({});
      repository.request.mockResolvedValue({
        outcome: "pending",
        distribution: distribution({ requested_by: uuidA, origin: "api:export", runtime: "claude", idempotency_key: `${uuidA}:key-1`, runtime_version: "1.1.0" }),
      });

      const result = await service.requestClaudeExport(member, { ...v11({ runtime: "claude", target: "claude:global" }), runtime: "claude" });

      expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `${uuidA}:key-1`, origin: "api:export" }));
      expect(result.idempotencyKey).toBe("key-1");
    });

    it("guards storage scoping and key display together: every matrix runtimeVersion is 1.0.0 (unscoped) or scoped and hidden from other readers", async () => {
      const versions = [...new Set(COMPATIBILITY_MATRIX_V1_PROFILES.map((profile) => profile.version as string))];
      expect(versions).toEqual(expect.arrayContaining(["1.0.0", "1.1.0"]));
      for (const version of versions) {
        repository.request.mockClear();
        repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution({ requested_by: uuidA, previous_release_id: null }) });

        await service.request(member, v11({ runtimeVersion: version, idempotencyKey: "guard-key" }));

        const stored = (repository.request.mock.calls[0][0] as { idempotencyKey: string }).idempotencyKey;
        if (version === "1.0.0") {
          expect({ version, stored }).toEqual({ version, stored: "guard-key" });
          expect(displayIdempotencyKey(stored, version, uuidB)).toBe(stored);
        } else {
          // A new matrix version must be scoped by scopeKey; displayIdempotencyKey already treats it as scoped.
          expect({ version, stored }).toEqual({ version, stored: `${uuidA}:guard-key` });
          expect(displayIdempotencyKey(stored, version, uuidA)).toBe("guard-key");
          expect(displayIdempotencyKey(stored, version, uuidB)).toBe(HIDDEN_IDEMPOTENCY_KEY);
        }
      }
    });

    describe("reinstall", () => {
      const reinstallRow = (overrides: Partial<DistributionLedgerRecord> = {}) => distribution({
        requested_by: uuidA,
        origin: "api:reinstall",
        idempotency_key: `${uuidA}:key-1`,
        runtime_version: "1.1.0",
        ...overrides,
      });

      it("derives the new row's expected hash as base for missing and returns the reinstall origin", async () => {
        repository.request.mockResolvedValue({ outcome: "pending", distribution: reinstallRow() });

        const result = await service.request(member, v11({ reinstall: { observedLocalState: "missing" } }));

        expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
          baseReleaseId: null,
          baseObservedHash: "b".repeat(64),
          reinstall: { observedLocalState: "missing" },
          origin: "api",
        }));
        expect(result).toMatchObject({ status: "pending", origin: "api:reinstall" });
      });

      it("derives the observed local hash as base for modified", async () => {
        repository.request.mockResolvedValue({ outcome: "pending", distribution: reinstallRow({ base_observed_hash: "e".repeat(64) }) });

        await service.request(member, v11({ reinstall: { observedLocalState: "modified", observedLocalHash: "e".repeat(64) } }));

        expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
          baseObservedHash: "e".repeat(64),
          reinstall: { observedLocalState: "modified", observedLocalHash: "e".repeat(64) },
        }));
      });

      it("rejects modified without a valid hash and missing with a hash, naming observedLocalHash", async () => {
        for (const reinstall of [
          { observedLocalState: "modified" as const },
          { observedLocalState: "modified" as const, observedLocalHash: "E".repeat(64) },
          { observedLocalState: "missing" as const, observedLocalHash: "e".repeat(64) },
        ]) {
          const error = await service.request(member, v11({ reinstall })).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(BadRequestException);
          expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("observedLocalHash");
        }
        expect(repository.request).not.toHaveBeenCalled();
      });

      it.each([
        ["baseReleaseId", { baseReleaseId: "release-1" }],
        ["observedHash", { observedHash: "a".repeat(64) }],
      ])("rejects reinstall together with %s naming reinstall and creates no row", async (_field, extra) => {
        const error = await service.request(member, v11({ reinstall: { observedLocalState: "missing" }, ...extra })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("reinstall");
        expect(repository.request).not.toHaveBeenCalled();
      });

      it("rejects reinstall on export naming reinstall", async () => {
        const error = await service.requestClaudeExport(member, {
          ...v11({ runtime: "claude", target: "claude:global", reinstall: { observedLocalState: "missing" } }),
          runtime: "claude",
        }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("reinstall");
        expect(repository.request).not.toHaveBeenCalled();
      });

      it("logs at info level when a reinstall fell back to an ordinary row", async () => {
        repository.request.mockResolvedValue({ outcome: "pending", reinstallFallback: true, distribution: distribution({ requested_by: uuidA, origin: "api" }) });

        await service.request({ ...member, correlationId: "corr-1" }, v11({ reinstall: { observedLocalState: "missing" } }));

        expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_reinstall_fallback", correlationId: "corr-1", observedLocalState: "missing" }));
      });

      it("does not derive a reinstall hash for a plain request", async () => {
        await service.request(member, v11());

        expect(repository.request).toHaveBeenCalledWith(expect.not.objectContaining({ reinstall: expect.anything() }));
      });
    });

    describe("rollback ledger owner (D-33)", () => {
      const rollbackBody = (overrides: Partial<RollbackRequest> = {}): RollbackRequest => ({
        skillId: "skill-1",
        targetReleaseId: "release-1",
        runtime: "codex",
        runtimeVersion: "1.1.0",
        allowExperimental: false,
        target: "codex:dir:0123456789abcdef",
        observedHash: "a".repeat(64),
        idempotencyKey: "rb-1",
        ...overrides,
      });

      beforeEach(() => {
        skills.resolveRollbackRelease.mockResolvedValue({
          skillId: "skill-1",
          releaseId: "release-1",
          packageHash: "a".repeat(64),
          artifact: { packageDigest: "a".repeat(64), expectedHash: "a".repeat(64), validationResult: { valid: true } },
        });
        repository.requestRollback.mockResolvedValue({
          outcome: "pending",
          distribution: distribution({ requested_by: uuidB, origin: "api:rollback", release_id: "release-1", idempotency_key: `${uuidA}:rb-1`, runtime_version: "1.1.0" }),
        });
      });

      it("passes the named owner selectors and the actor separately and scopes the key with the caller", async () => {
        const result = await service.requestRollback(member, rollbackBody({ requestedBy: uuidB }));

        expect(repository.requestRollback).toHaveBeenCalledWith(expect.objectContaining({
          requestedBy: uuidB, distributionId: undefined, actorId: uuidA, idempotencyKey: `${uuidA}:rb-1`,
        }));
        expect(result.idempotencyKey).toBe("rb-1");
      });

      it("passes a named distributionId through for the repository to resolve", async () => {
        await service.requestRollback(member, rollbackBody({ distributionId: uuidB }));

        expect(repository.requestRollback).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: undefined, distributionId: uuidB }));
      });

      it("rejects sending both requestedBy and distributionId naming the fields, without a row", async () => {
        const error = await service.requestRollback(member, rollbackBody({ requestedBy: uuidB, distributionId: uuidA })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify((error as BadRequestException).getResponse())).toMatch(/requestedBy.*distributionId|distributionId.*requestedBy/);
        expect(repository.requestRollback).not.toHaveBeenCalled();
      });

      it("surfaces 409 LEDGER_OWNER_REQUIRED from the repository and warns with the correlation id", async () => {
        repository.requestRollback.mockRejectedValue(new ConflictException({ code: "LEDGER_OWNER_REQUIRED", message: "name the owner" }));

        const error = await service.requestRollback({ ...member, correlationId: "corr-2" }, rollbackBody()).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toMatchObject({ code: "LEDGER_OWNER_REQUIRED" });
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_ledger_owner_required", correlationId: "corr-2", actorId: uuidA }));
      });

      it("authorizes the rollback before any ledger lookup, so a caller without REVOKE learns nothing about ledgers", async () => {
        skills.resolveRollbackRelease.mockRejectedValue(new ConflictException("blocked"));

        await expect(service.requestRollback(member, rollbackBody({ distributionId: uuidB }))).rejects.toBeInstanceOf(ConflictException);
        expect(repository.requestRollback).not.toHaveBeenCalled();
      });

      it("logs at info level when the rollback conflicts after the owner re-read", async () => {
        repository.requestRollback.mockResolvedValue({ outcome: "conflict", distribution: null, diagnostic: "Rollback target is not the predecessor of the active distribution" });

        const result = await service.requestRollback({ ...member, correlationId: "corr-3" }, rollbackBody());

        expect(result.status).toBe("conflict");
        expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_rollback_conflict", correlationId: "corr-3" }));
      });
    });
  });

  describe("displayIdempotencyKey (AC-26, D-35)", () => {
    const A = "11111111-1111-4111-8111-111111111111";
    const B = "22222222-2222-4222-8222-222222222222";

    it.each([
      ["NULL", null],
      ["1.0.0", "1.0.0"],
    ])("shows the stored key unchanged to every reader for a %s row, including a key that starts with the reader's id", (_name, version) => {
      for (const stored of ["plain-key", `${A}:own-looking`, `${B}:other-looking`]) {
        for (const reader of [A, B, "owner-3"]) {
          expect(displayIdempotencyKey(stored, version, reader)).toBe(stored);
        }
      }
    });

    it.each(["1.1.0", "1.2.0", "2.0.0", ""])("scopes a %p row: the creator sees the key as sent, everyone else sees [hidden]", (version) => {
      const stored = `${A}:the-key`;
      expect(displayIdempotencyKey(stored, version, A)).toBe("the-key");
      expect(displayIdempotencyKey(stored, version, B)).toBe(HIDDEN_IDEMPOTENCY_KEY);
      expect(HIDDEN_IDEMPOTENCY_KEY).toBe("[hidden]");
      expect(displayIdempotencyKey(stored, version, B)).not.toContain(A);
    });

    it("matches the creator prefix exactly: an id that is a prefix of another id, or a different case, sees [hidden]", () => {
      expect(displayIdempotencyKey("abc-def:key", "1.1.0", "abc")).toBe(HIDDEN_IDEMPOTENCY_KEY);
      expect(displayIdempotencyKey("abc:key", "1.1.0", "abc-def")).toBe(HIDDEN_IDEMPOTENCY_KEY);
      expect(displayIdempotencyKey("abc:key", "1.1.0", "ABC")).toBe(HIDDEN_IDEMPOTENCY_KEY);
      expect(displayIdempotencyKey("abc:key", "1.1.0", "abc")).toBe("key");
    });

    it("removes only the first prefix, so a key that itself contains the creator id is shown as sent", () => {
      expect(displayIdempotencyKey(`${A}:${A}:again`, "1.1.0", A)).toBe(`${A}:again`);
    });

    it("hides a scoped row with no creator prefix at all", () => {
      expect(displayIdempotencyKey("unprefixed", "1.1.0", A)).toBe(HIDDEN_IDEMPOTENCY_KEY);
    });
  });

  describe("ledger behaviour through the real repository on a stateful fake (AC-11, AC-19)", () => {
    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    const callerA: UserContext = { ...actor, userId: userA };
    const callerB: UserContext = { ...actor, userId: userB };
    const target = "codex:dir:0123456789abcdef";
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    const body = (overrides: Partial<DistributionRequest> = {}): DistributionRequest => ({
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      runtimeVersion: "1.1.0",
      allowExperimental: false,
      target,
      idempotencyKey: "fresh-key",
      ...overrides,
    });
    // A row applied through runtimeVersion 1.0.0: its key is unscoped and no version is stored.
    const appliedRow = (overrides: Partial<DistributionLedgerRecord> = {}) => distribution({
      id: "row-a",
      status: "applied",
      requested_by: userA,
      release_id: "release-2",
      previous_release_id: "release-1",
      target,
      expected_hash: hashB,
      observed_hash: hashB,
      idempotency_key: "legacy-1-0-0-key",
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      ...overrides,
    });

    // The fake honours every scalar filter of `where` (so a requested_by or version
    // filter in production changes the result) but only returns what was seeded.
    const fakeLedger = (seed: DistributionLedgerRecord[]) => {
      const rows = [...seed];
      const audits: Array<Record<string, unknown>> = [];
      const matches = (where: Record<string, unknown>, row: DistributionLedgerRecord) =>
        Object.entries(where).every(([key, value]) => typeof value === "object" || (row as unknown as Record<string, unknown>)[key] === value);
      const updateMany = jest.fn();
      const fakePrisma = {
        skillDistribution: {
          findUnique: async ({ where }: any) => rows.find((row) =>
            row.skill_id === where.skill_id_idempotency_key.skill_id
            && row.idempotency_key === where.skill_id_idempotency_key.idempotency_key) ?? null,
          findMany: async ({ where }: any) => rows.filter((row) => matches(where, row)),
          findFirst: async ({ where }: any) => rows
            .filter((row) => matches(where, row))
            .sort((a, b) => (b.applied_at?.getTime() ?? 0) - (a.applied_at?.getTime() ?? 0))[0] ?? null,
          create: async ({ data }: any) => {
            const row = distribution({ id: `new-${rows.length}`, ...data });
            rows.push(row);
            return row;
          },
          updateMany,
        },
        auditLog: {
          create: async ({ data }: any) => { audits.push({ ...data, created_at: new Date() }); return data; },
          findFirst: async ({ where }: any) => audits.find((entry) => matches(where, entry as never)) ?? null,
        },
        skill: { findUnique: async () => ({ tenant_id: "tenant-1", tenant: { type: "enterprise" } }) },
        $queryRaw: async () => [{ locked: true }],
        $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(fakePrisma),
      };
      const realRepository = new SkillDistributionRepository(fakePrisma as unknown as PrismaService);
      const realService = new SkillDistributionService(
        realRepository,
        skills as unknown as SkillsService,
        gate as unknown as SkillDistributionGateService,
      );
      return { rows, updateMany, service: realService };
    };

    describe("AC-19: a row applied through 1.0.0 is the same caller's ledger on 1.1.0", () => {
      it("answers noop to a plain 1.1.0 request for the same release", async () => {
        const { service: svc, rows } = fakeLedger([appliedRow()]);

        await expect(svc.request(callerA, body())).resolves.toMatchObject({ status: "noop", distributionId: "row-a" });
        expect(rows).toHaveLength(1);
      });

      it("creates an api:reinstall row for a 1.1.0 reinstall, keeping the 1.0.0 row's predecessor", async () => {
        const { service: svc, rows, updateMany } = fakeLedger([appliedRow()]);

        const result = await svc.request(callerA, body({ reinstall: { observedLocalState: "missing" } }));

        expect(result).toMatchObject({ status: "pending", origin: "api:reinstall", previousReleaseId: "release-1", idempotencyKey: "fresh-key" });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toEqual(appliedRow());
        expect(updateMany).not.toHaveBeenCalled();
      });

      it("applies today's base check to a 1.1.0 update: matching base creates the update row, a wrong hash conflicts", async () => {
        skills.resolveApprovedRelease.mockResolvedValue({
          skillId: "skill-1", releaseId: "release-3", packageHash: "c".repeat(64),
          artifact: { packageDigest: "c".repeat(64), expectedHash: "c".repeat(64), validationResult: { valid: true } },
        });
        const { service: svc, rows } = fakeLedger([appliedRow()]);

        const wrong = await svc.request(callerA, body({ releaseId: "release-3", baseReleaseId: "release-2", observedHash: hashA, idempotencyKey: "update-wrong" }));
        expect(wrong.status).toBe("conflict");
        expect(rows).toHaveLength(1);

        const good = await svc.request(callerA, body({ releaseId: "release-3", baseReleaseId: "release-2", observedHash: hashB, idempotencyKey: "update-good" }));
        expect(good).toMatchObject({ status: "pending", previousReleaseId: "release-2" });
        expect(rows).toHaveLength(2);
      });
    });

    describe("AC-11: user B on a target where only user A has an applied row", () => {
      it("gives B a pending row for a plain request, not noop, and leaves A's row and replay intact", async () => {
        const { service: svc, rows, updateMany } = fakeLedger([appliedRow()]);

        const forB = await svc.request(callerB, body({ idempotencyKey: "b-plain" }));

        expect(forB).toMatchObject({ status: "pending", actorId: userB });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toEqual(appliedRow());
        expect(updateMany).not.toHaveBeenCalled();
        await expect(svc.request(callerA, body({ idempotencyKey: "a-replay" }))).resolves.toMatchObject({ status: "noop", distributionId: "row-a" });
      });

      it("returns the existing base-mismatch conflict for B's update based on A's release and hash", async () => {
        skills.resolveApprovedRelease.mockResolvedValue({
          skillId: "skill-1", releaseId: "release-3", packageHash: "c".repeat(64),
          artifact: { packageDigest: "c".repeat(64), expectedHash: "c".repeat(64), validationResult: { valid: true } },
        });
        const { service: svc, rows } = fakeLedger([appliedRow()]);

        const result = await svc.request(callerB, body({ releaseId: "release-3", baseReleaseId: "release-2", observedHash: hashB, idempotencyKey: "b-update" }));

        expect(result).toMatchObject({ status: "conflict", distributionId: null });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual(appliedRow());
      });

      it("creates an ordinary pending row (origin api) for B's reinstall, never api:reinstall", async () => {
        const { service: svc, rows } = fakeLedger([appliedRow()]);

        const result = await svc.request(callerB, body({ reinstall: { observedLocalState: "missing" }, idempotencyKey: "b-reinstall" }));

        expect(result).toMatchObject({ status: "pending", origin: "api", previousReleaseId: null, actorId: userB });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toEqual(appliedRow());
      });
    });

    describe("runtime_version is recorded on every new row and drives key display (AC-27, AC-26, D-35)", () => {
      const rollbackBody = (overrides: Partial<RollbackRequest> = {}): RollbackRequest => ({
        skillId: "skill-1",
        targetReleaseId: "release-1",
        runtime: "codex",
        runtimeVersion: "1.1.0",
        allowExperimental: false,
        target,
        observedHash: hashB,
        idempotencyKey: "rb-key",
        ...overrides,
      });
      const rollbackRelease = () => skills.resolveRollbackRelease.mockResolvedValue({
        skillId: "skill-1", releaseId: "release-1", packageHash: hashA,
        artifact: { packageDigest: hashA, expectedHash: hashA, validationResult: { valid: true } },
      });

      it.each(["1.1.0", "1.0.0"])("stores %s on an initial request row", async (version) => {
        const { service: svc, rows } = fakeLedger([]);
        await svc.request(callerA, body({ runtimeVersion: version }));
        expect(rows[0].runtime_version).toBe(version);
      });

      it("stores it on update, reinstall over an active row and reinstall fallback rows", async () => {
        skills.resolveApprovedRelease.mockResolvedValue({
          skillId: "skill-1", releaseId: "release-3", packageHash: "c".repeat(64),
          artifact: { packageDigest: "c".repeat(64), expectedHash: "c".repeat(64), validationResult: { valid: true } },
        });
        const { service: svc, rows } = fakeLedger([appliedRow()]);
        await svc.request(callerA, body({ releaseId: "release-3", baseReleaseId: "release-2", observedHash: hashB, idempotencyKey: "u" }));
        await svc.request(callerA, body({ releaseId: "release-3", reinstall: { observedLocalState: "missing" }, idempotencyKey: "r" }));
        await svc.request(callerB, body({ releaseId: "release-3", reinstall: { observedLocalState: "missing" }, idempotencyKey: "f" }));
        expect(rows.slice(1).map((row) => [row.origin, row.runtime_version])).toEqual([
          ["api", "1.1.0"],
          ["api:reinstall", "1.1.0"],
          ["api", "1.1.0"],
        ]);
      });

      it("stores it on an export row", async () => {
        (skills as unknown as { readCanonicalArtifact: jest.Mock }).readCanonicalArtifact = jest.fn().mockResolvedValue({});
        const { service: svc, rows } = fakeLedger([]);
        await svc.requestClaudeExport(callerA, { ...body({ runtime: "claude", target: "claude:global" }), runtime: "claude" });
        expect(rows[0]).toMatchObject({ origin: "api:export", runtime_version: "1.1.0" });
      });

      it("stores it on a rollback row and shows the admin's key as sent but [hidden] to the member whose ledger it is on", async () => {
        rollbackRelease();
        const { service: svc, rows } = fakeLedger([appliedRow({ requested_by: userB })]);

        const created = await svc.requestRollback(callerA, rollbackBody({ requestedBy: userB }));

        expect(rows[1]).toMatchObject({ origin: "api:rollback", requested_by: userB, runtime_version: "1.1.0" });
        expect(created.idempotencyKey).toBe("rb-key");
        expect(JSON.stringify(created)).not.toContain(`${userA}:`);
        expect(displayIdempotencyKey(rows[1].idempotency_key, rows[1].runtime_version, userB)).toBe(HIDDEN_IDEMPOTENCY_KEY);
      });

      it("keeps a 1.0.0 rollback key as stored for the member", async () => {
        rollbackRelease();
        const { service: svc, rows } = fakeLedger([appliedRow({ requested_by: userB })]);
        await svc.requestRollback(callerA, rollbackBody({ requestedBy: userB, runtimeVersion: "1.0.0", idempotencyKey: "legacy-rb" }));
        expect(rows[1]).toMatchObject({ runtime_version: "1.0.0", idempotency_key: "legacy-rb" });
        expect(displayIdempotencyKey(rows[1].idempotency_key, rows[1].runtime_version, userB)).toBe("legacy-rb");
      });

      it("recognises a row created under 1.0.0 when the same caller sends 1.1.0 with the same stored key form (BR-10)", async () => {
        const { service: svc, rows } = fakeLedger([]);
        const legacyKey = `${userA}:shared`;
        await svc.request(callerA, body({ runtimeVersion: "1.0.0", idempotencyKey: legacyKey }));
        const replay = await svc.request(callerA, body({ runtimeVersion: "1.1.0", idempotencyKey: legacyKey.slice(userA.length + 1) }));
        expect(rows).toHaveLength(1);
        expect(replay).toMatchObject({ distributionId: rows[0].id, status: "pending" });
      });
    });
  });
});
