import { ConflictException, ForbiddenException, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import type { SkillDistributionRepository, DistributionLedgerRecord } from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";
import type { SkillsService, UserContext } from "../../../../modules/skills/skills.service.js";
import type { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import type { JwtService, SkillDistributionExecutionClaims } from "../../../../access/jwt/jwt.service.js";

const actor: UserContext = { userId: "actor-1", tenantId: "tenant-1", teamId: "team-1", permissions: [] };
const claims: SkillDistributionExecutionClaims = {
  typ: "skill_distribution_execution",
  actor: "actor-1",
  skillId: "skill-1",
  distributionId: "distribution-1",
  releaseId: "release-2",
  version: "2.4.0",
  origin: { repository: "allye/skills", commit: "abc123" },
  runtime: "codex",
  target: "workspace:/repo",
  expectedHash: "b".repeat(64),
  exp: 1_800_000_000,
};

const ledger = (overrides: Partial<DistributionLedgerRecord> = {}): DistributionLedgerRecord => ({
  id: "distribution-1", skill_id: "skill-1", release_id: "release-2", previous_release_id: "release-1",
  runtime: "codex", target: "workspace:/repo", expected_hash: "b".repeat(64), base_observed_hash: "a".repeat(64), observed_hash: null,
  idempotency_key: "request-1", status: "pending", requested_by: "actor-1", origin: "api", runtime_version: null, requested_at: new Date(), applied_at: null,
  applied_by: null, failed_at: null, failed_by: null, failure_code: null, failure_diagnostic: null, created_at: new Date(), updated_at: new Date(), ...overrides,
});

describe("SkillDistributionService execution context", () => {
  const repository = { findById: jest.fn(), complete: jest.fn(), fail: jest.fn(), findEvidence: jest.fn() } as unknown as jest.Mocked<Pick<SkillDistributionRepository, "findById" | "complete" | "fail" | "findEvidence">>;
  const skills = { assertDistributionMutationAccess: jest.fn(), assertInstallAccess: jest.fn(), assertInstallAccessFromMembership: jest.fn(), canReadAllDistributions: jest.fn(), readCanonicalArtifact: jest.fn() } as unknown as jest.Mocked<Pick<SkillsService, "assertDistributionMutationAccess" | "assertInstallAccess" | "assertInstallAccessFromMembership" | "canReadAllDistributions" | "readCanonicalArtifact">>;
  const jwt = { signSkillDistributionExecution: jest.fn(), verifySkillDistributionExecutionBearer: jest.fn() } as unknown as jest.Mocked<Pick<JwtService, "signSkillDistributionExecution" | "verifySkillDistributionExecutionBearer">>;
  const service = new SkillDistributionService(repository as unknown as SkillDistributionRepository, skills as unknown as SkillsService, {} as SkillDistributionGateService, jwt as unknown as JwtService);

  beforeEach(() => {
    jest.clearAllMocks();
    repository.findById.mockResolvedValue(ledger());
    skills.readCanonicalArtifact.mockResolvedValue({ skill_id: "skill-1", release_id: "release-2", version: "2.4.0", origin: { repository: "allye/skills", commit: "abc123" }, canonical_hash: "b".repeat(64), manifest: { sha256: "b".repeat(64), files: [] }, files: [], license: null, compatibility: null, compatibility_matrix: { contractVersion: "1.0", profiles: [] }, integrity: { valid: true, package_digest: "b".repeat(64) } });
    jwt.signSkillDistributionExecution.mockResolvedValue({ executionToken: "short.jwt", expiresAt: "2027-01-15T08:00:00.000Z" });
    jwt.verifySkillDistributionExecutionBearer.mockResolvedValue(claims);
    skills.assertInstallAccess.mockResolvedValue(undefined);
    skills.assertInstallAccessFromMembership.mockResolvedValue(undefined);
    skills.canReadAllDistributions.mockResolvedValue(false);
  });

  it("issues a short execution context only for the authorized pending ledger operation", async () => {
    const result = await service.executionContext(actor, "skill-1", "distribution-1");

    expect(skills.assertInstallAccess).toHaveBeenCalledWith(actor, "skill-1");
    expect(skills.assertDistributionMutationAccess).not.toHaveBeenCalled();
    expect(jwt.signSkillDistributionExecution).toHaveBeenCalledWith(expect.objectContaining({
      typ: "skill_distribution_execution", actor: "actor-1", skillId: "skill-1", distributionId: "distribution-1",
      releaseId: "release-2", version: "2.4.0", origin: { repository: "allye/skills", commit: "abc123" }, runtime: "codex", target: "workspace:/repo", expectedHash: "b".repeat(64),
    }));
    expect(skills.readCanonicalArtifact).toHaveBeenCalledWith(actor, { skillId: "skill-1", releaseId: "release-2", canonicalHash: "b".repeat(64), requireCurrent: false });
    expect(result).toEqual({ operationId: "distribution-1", skillId: "skill-1", releaseId: "release-2", version: "2.4.0", origin: { repository: "allye/skills", commit: "abc123" }, runtime: "codex", target: "workspace:/repo", expectedHash: "b".repeat(64), expiresAt: "2027-01-15T08:00:00.000Z", executionToken: "short.jwt" });
  });

  it("does not issue a context to a caller without INSTALL", async () => {
    skills.assertInstallAccess.mockRejectedValueOnce(new ConflictException({ code: "DISTRIBUTION_NOT_AUTHORIZED" }));

    await expect(service.executionContext(actor, "skill-1", "distribution-1")).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: "DISTRIBUTION_NOT_AUTHORIZED" }) });
    expect(jwt.signSkillDistributionExecution).not.toHaveBeenCalled();
  });

  it("preflights the exact pending token context before an installer stages files", async () => {
    const result = await service.preflight(actor, "skill-1", "distribution-1", "Bearer short.jwt");

    expect(result).toMatchObject({ operationId: "distribution-1", status: "pending", version: "2.4.0", origin: { repository: "allye/skills", commit: "abc123" }, runtime: "codex", target: "workspace:/repo", expectedHash: "b".repeat(64) });
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("returns real per-runtime results with a fail-closed aggregate", async () => {
    repository.findById
      .mockResolvedValueOnce(ledger({ id: "operation-pi", runtime: "pi", status: "applied", observed_hash: "b".repeat(64) }))
      .mockResolvedValueOnce(ledger({ id: "operation-codex", runtime: "codex", status: "failed", failure_code: "WRITE_FAILED" }));
    repository.findEvidence.mockResolvedValueOnce({
      runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:00:00.000Z",
      piPackage: { releaseId: "release-2", canonicalHash: "b".repeat(64), packageSource: "npm:allye-pi", packageVersion: "1.7.1", packageManifestDigest: "c".repeat(64), packageContentDigest: "d".repeat(64), layoutIdentity: "pi:extensions+skills/v1" },
    });

    const result = await service.multiRuntimeResults(actor, "skill-1", ["operation-pi", "operation-codex"]);

    expect(result.aggregate).toBe("failed");
    expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ runtime: "pi", status: "succeeded" }), expect.objectContaining({ runtime: "codex", status: "failed" })]));
  });

  it.each([
    ["actor", { actor: "other" }], ["skill", { skillId: "other-skill" }], ["operation", { distributionId: "other-operation" }],
    ["release", { releaseId: "other-release" }], ["runtime", { runtime: "claude" }], ["target", { target: "workspace:/other" }], ["hash", { expectedHash: "c".repeat(64) }],
  ])("rejects execution token %s claim mismatch before mutation", async (_name, override) => {
    jwt.verifySkillDistributionExecutionBearer.mockResolvedValue({ ...claims, ...override });

    await expect(service.complete(actor, "skill-1", "distribution-1", { observedHash: "b".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:01:00.000Z" }, "Bearer short.jwt")).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("rejects expired or tampered execution tokens before mutation", async () => {
    jwt.verifySkillDistributionExecutionBearer.mockRejectedValue(new UnauthorizedException("Execution token expired or invalid"));

    await expect(service.fail(actor, "skill-1", "distribution-1", { code: "WRITE_FAILED", diagnostic: "write failed" }, "Bearer expired-or-tampered")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("persists a Pi receipt only when it is bound to the pending release/hash/runtime", async () => {
    const piClaims = { ...claims, runtime: "pi" };
    const piLedger = ledger({ runtime: "pi" });
    const piReceipt = {
      releaseId: "release-2",
      canonicalHash: "b".repeat(64),
      packageSource: "npm:allye-pi",
      packageVersion: "1.7.1",
      packageManifestDigest: "c".repeat(64),
      packageContentDigest: "d".repeat(64),
      layoutIdentity: "pi:extensions+skills/v1",
    };
    jwt.verifySkillDistributionExecutionBearer.mockResolvedValue(piClaims);
    repository.findById.mockResolvedValue(piLedger);
    repository.complete.mockResolvedValue(piLedger);
    repository.findEvidence.mockResolvedValue({
      runtime: "pi", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: "2026-08-18T12:01:00.000Z", piPackage: piReceipt,
    });

    const result = await service.complete(actor, "skill-1", "distribution-1", {
      observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: "2026-08-18T12:01:00.000Z", piPackage: piReceipt,
    }, "Bearer short.jwt");

    expect(repository.complete).toHaveBeenCalledWith("distribution-1", "b".repeat(64), "actor-1", expect.objectContaining({ piPackage: piReceipt }));
    expect(result.evidence?.piPackage).toEqual(piReceipt);
  });

  it("rejects malformed or mismatched Pi receipt before the success transition", async () => {
    const piClaims = { ...claims, runtime: "pi" };
    jwt.verifySkillDistributionExecutionBearer.mockResolvedValue(piClaims);
    repository.findById.mockResolvedValue(ledger({ runtime: "pi" }));

    await expect(service.complete(actor, "skill-1", "distribution-1", {
      observedHash: "b".repeat(64), runtimeVersion: "0.84.1", verifiedAt: "2026-08-18T12:01:00.000Z",
      piPackage: { releaseId: "other-release", canonicalHash: "b".repeat(64), packageSource: "npm:allye-pi", packageVersion: "1.7.1", packageManifestDigest: "c".repeat(64), packageContentDigest: "d".repeat(64), layoutIdentity: "pi:extensions+skills/v1" },
    }, "Bearer short.jwt")).rejects.toBeInstanceOf(ConflictException);
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("rejects observed-hash mismatch before completing a pending operation", async () => {
    await expect(service.complete(actor, "skill-1", "distribution-1", { observedHash: "c".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:01:00.000Z" }, "Bearer short.jwt")).rejects.toBeInstanceOf(ConflictException);
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("rejects non-pending execution before complete or fail transitions", async () => {
    repository.findById.mockResolvedValue(ledger({ status: "applied", observed_hash: "b".repeat(64) }));

    await expect(service.fail(actor, "skill-1", "distribution-1", { code: "WRITE_FAILED", diagnostic: "write failed" }, "Bearer short.jwt")).rejects.toBeInstanceOf(ConflictException);
    expect(repository.fail).not.toHaveBeenCalled();
  });

  describe("row binding to requested_by (BR-03, D-11, AC-05)", () => {
    const completeInput = { observedHash: "b".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:01:00.000Z" };
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      repository.findById.mockResolvedValue(ledger({ requested_by: "other-user" }));
    });

    afterEach(() => warn.mockRestore());

    it("answers execution-context on another user's row as non-existent, even for a distributor", async () => {
      skills.canReadAllDistributions.mockResolvedValue(true);

      await expect(service.executionContext(actor, "skill-1", "distribution-1")).rejects.toBeInstanceOf(NotFoundException);
      expect(jwt.signSkillDistributionExecution).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_requested_by_mismatch" }));
    });

    it("answers token preflight, complete and fail on another user's row as non-existent without mutation", async () => {
      await expect(service.preflight(actor, "skill-1", "distribution-1", "Bearer short.jwt")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.complete(actor, "skill-1", "distribution-1", completeInput, "Bearer short.jwt")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.fail(actor, "skill-1", "distribution-1", { code: "WRITE_FAILED", diagnostic: "x" }, "Bearer short.jwt")).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.complete).not.toHaveBeenCalled();
      expect(repository.fail).not.toHaveBeenCalled();
    });

    it("answers tokenless complete and fail on another user's row as non-existent, even for a distributor", async () => {
      jwt.verifySkillDistributionExecutionBearer.mockResolvedValue(null);
      skills.canReadAllDistributions.mockResolvedValue(true);

      await expect(service.complete(actor, "skill-1", "distribution-1", completeInput, "Bearer web.jwt")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.fail(actor, "skill-1", "distribution-1", { code: "WRITE_FAILED", diagnostic: "x" })).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.complete).not.toHaveBeenCalled();
      expect(repository.fail).not.toHaveBeenCalled();
    });

    it("hides another user's row from GET and results unless the caller holds the oversight read", async () => {
      await expect(service.get(actor, "skill-1", "distribution-1")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.multiRuntimeResults(actor, "skill-1", ["distribution-1"])).rejects.toBeInstanceOf(NotFoundException);
      expect(skills.canReadAllDistributions).toHaveBeenCalledWith(actor, "skill-1");

      skills.canReadAllDistributions.mockResolvedValue(true);
      await expect(service.get(actor, "skill-1", "distribution-1")).resolves.toMatchObject({ distributionId: "distribution-1", actorId: "other-user" });
    });

    it("returns the caller's own row from GET without the oversight check or DISTRIBUTE", async () => {
      repository.findById.mockResolvedValue(ledger());

      await expect(service.get(actor, "skill-1", "distribution-1")).resolves.toMatchObject({ distributionId: "distribution-1", actorId: "actor-1" });
      expect(skills.canReadAllDistributions).not.toHaveBeenCalled();
      expect(skills.assertDistributionMutationAccess).not.toHaveBeenCalled();
    });

    it("answers a row of another skill as non-existent", async () => {
      repository.findById.mockResolvedValue(ledger({ skill_id: "skill-2" }));
      skills.canReadAllDistributions.mockResolvedValue(true);

      await expect(service.get(actor, "skill-1", "distribution-1")).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.executionContext(actor, "skill-1", "distribution-1")).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe("INSTALL re-evaluated from DB on preflight, complete and fail (D-15, AC-13)", () => {
    const completeInput = { observedHash: "b".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:01:00.000Z" };
    const denied = () => new ConflictException({ code: "DISTRIBUTION_NOT_AUTHORIZED" });
    const tokenUser: UserContext = { userId: "actor-1", tenantId: null, teamId: null, teamIds: [], permissions: [] };
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => warn.mockRestore());

    it("completes on the token path for a plain member using only DB membership, never req.user context", async () => {
      repository.complete.mockResolvedValue(ledger({ status: "applied", observed_hash: "b".repeat(64) }));
      repository.findEvidence.mockResolvedValue({ runtime: "codex", releaseId: "release-2", observedHash: "b".repeat(64), runtimeVersion: "1", verifiedAt: "2026-08-18T12:01:00.000Z" });

      await expect(service.complete(tokenUser, "skill-1", "distribution-1", completeInput, "Bearer short.jwt")).resolves.toMatchObject({ status: "succeeded" });
      expect(skills.assertInstallAccessFromMembership).toHaveBeenCalledWith("actor-1", "skill-1");
      expect(skills.assertInstallAccess).not.toHaveBeenCalled();
      expect(skills.assertDistributionMutationAccess).not.toHaveBeenCalled();
    });

    it.each([
      ["token", "Bearer short.jwt"],
      ["tokenless", "Bearer web.jwt"],
    ])("returns 409 DISTRIBUTION_NOT_AUTHORIZED on %s complete and fail when the requester lost view, keeping the row pending", async (path, header) => {
      if (path === "tokenless") jwt.verifySkillDistributionExecutionBearer.mockResolvedValue(null);
      skills.assertInstallAccessFromMembership.mockRejectedValue(denied());

      await expect(service.complete(tokenUser, "skill-1", "distribution-1", completeInput, header)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: "DISTRIBUTION_NOT_AUTHORIZED" }) });
      await expect(service.fail(tokenUser, "skill-1", "distribution-1", { code: "WRITE_FAILED", diagnostic: "x" }, header)).rejects.toMatchObject({ status: 409 });
      expect(skills.assertInstallAccessFromMembership).toHaveBeenCalledWith("actor-1", "skill-1");
      expect(repository.complete).not.toHaveBeenCalled();
      expect(repository.fail).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "skill_distribution_install_denied" }));
    });

    it("preflights for a member whose token request context has no tenant or team, using DB membership only", async () => {
      await expect(service.preflight(tokenUser, "skill-1", "distribution-1", "Bearer short.jwt")).resolves.toMatchObject({ operationId: "distribution-1", status: "pending" });
      expect(skills.assertInstallAccessFromMembership).toHaveBeenCalledWith("actor-1", "skill-1");
      expect(skills.assertInstallAccess).not.toHaveBeenCalled();
    });

    it("rejects token preflight when INSTALL no longer holds in the DB", async () => {
      skills.assertInstallAccessFromMembership.mockRejectedValue(denied());

      await expect(service.preflight(tokenUser, "skill-1", "distribution-1", "Bearer short.jwt")).rejects.toMatchObject({ status: 409 });
    });
  });
});
