import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { SkillRevisionStatus, SkillScope } from "@prisma/client";
import { PrismaService } from "../../../../database/prisma.service.js";
import { GovernanceAuthorizationService, SkillGovernanceAction } from "../../../../modules/skills/governance-authorization.service.js";
import { MarketplaceRetirementError } from "../../../../modules/skills/marketplace-retirement.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { SkillsService, UserContext } from "../../../../modules/skills/skills.service.js";

const user: UserContext = {
  userId: "actor-1",
  tenantId: "tenant-1",
  teamId: "team-1",
  permissions: [],
};

const request = {
  skillId: "skill-1",
  releaseId: "release-2",
  runtime: "codex",
  runtimeVersion: "1.0.0",
  allowExperimental: false,
  target: "workspace:/repo",
  baseReleaseId: "release-1",
  observedHash: "a".repeat(64),
  idempotencyKey: "request-1",
};

const skill = (status: SkillRevisionStatus = SkillRevisionStatus.approved, supportedAgents = ["codex"]) => ({
  id: "skill-1",
  scope: SkillScope.team,
  tenant_id: "tenant-1",
  team_id: "team-1",
  author_id: "author-1",
  is_active: true,
  approved_revision_id: "release-2",
  approved_revision: {
    id: "release-2",
    status,
    supported_agents: supportedAgents,
    content_digest: "b".repeat(64),
    artifact: {
      package_digest: "b".repeat(64),
      validation_result: { valid: true },
    },
  },
});

describe("SkillsService distribution release authority", () => {
  const repository = { get: jest.fn(), findInstallViewer: jest.fn() };
  const lifecycle = {
    getRollbackRelease: jest.fn(),
    getCanonicalArtifact: jest.fn(),
    evaluateIntegrityEligibility: jest.fn(),
  } satisfies Pick<SkillLifecycleRepository, "getRollbackRelease" | "getCanonicalArtifact" | "evaluateIntegrityEligibility">;
  const governance = { assert: jest.fn() };
  const service = new SkillsService(
    repository as unknown as SkillsRepository,
    lifecycle as unknown as SkillLifecycleRepository,
    undefined,
    governance as unknown as GovernanceAuthorizationService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    governance.assert.mockResolvedValue(undefined);
    lifecycle.getCanonicalArtifact.mockImplementation(async (releaseId: string) => ({
      package_digest: releaseId === "release-1" ? "a".repeat(64) : "b".repeat(64),
      validation_result: { valid: true },
    }));
    lifecycle.evaluateIntegrityEligibility.mockResolvedValue({ releaseId: "release-2", canonicalHash: "b".repeat(64), eligible: true, integrityStatus: "authorized", reasonCodes: [], findings: [] });
  });

  it("blocks a persisted integrity/artifact digest mismatch before any official writer", async () => {
    lifecycle.evaluateIntegrityEligibility.mockResolvedValueOnce({ releaseId: "release-2", canonicalHash: "b".repeat(64), eligible: true, integrityStatus: "authorized", reasonCodes: [], findings: [] });
    lifecycle.getCanonicalArtifact.mockResolvedValueOnce({ package_digest: "c".repeat(64), validation_result: { valid: true } });

    await expect(service.assertDistributionIntegrity("release-2")).rejects.toMatchObject({
      response: expect.objectContaining({ code: "CANONICAL_HASH_INCONSISTENT", eligible: false, integrity_status: "hash_inconsistent", reason_codes: ["CANONICAL_HASH_INCONSISTENT"] }),
    });
  });

  it("resolves only the API-authorized current approved release and its canonical digest", async () => {
    repository.get.mockResolvedValue(skill());

    await expect(service.resolveApprovedRelease(user, request)).resolves.toEqual({
      skillId: "skill-1",
      releaseId: "release-2",
      packageHash: "b".repeat(64),
      artifact: {
        packageDigest: "b".repeat(64),
        expectedHash: "b".repeat(64),
        validationResult: { valid: true },
      },
    });
    expect(governance.assert).toHaveBeenCalled();
  });

  it("projects immutable artifact validation evidence from the real repository select into release resolution", async () => {
    const prisma = {
      skill: { findUnique: jest.fn().mockResolvedValue(skill()) },
    };
    const projectedRepository = new SkillsRepository(prisma as unknown as PrismaService);
    const projectedService = new SkillsService(
      projectedRepository,
      lifecycle as unknown as SkillLifecycleRepository,
      undefined,
      governance as unknown as GovernanceAuthorizationService,
    );

    await expect(projectedService.resolveApprovedRelease(user, request)).resolves.toEqual(expect.objectContaining({
      packageHash: "b".repeat(64),
      artifact: {
        packageDigest: "b".repeat(64),
        expectedHash: "b".repeat(64),
        validationResult: { valid: true },
      },
    }));
    expect(prisma.skill.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "skill-1" },
      select: expect.objectContaining({
        approved_revision: {
          include: {
            artifact: {
              select: expect.objectContaining({ validation_result: true }),
            },
          },
        },
      }),
    }));
  });

  it.each([SkillRevisionStatus.draft, SkillRevisionStatus.deprecated, SkillRevisionStatus.revoked])(
    "blocks a %s release before it can create a distribution ledger record",
    async (status) => {
      repository.get.mockResolvedValue(skill(status));
      const reason = status === SkillRevisionStatus.revoked ? "RELEASE_REVOKED" : "RELEASE_NOT_AUTHORIZED";
      const integrityStatus = status === SkillRevisionStatus.revoked ? "revoked" : "release_not_authorized";
      lifecycle.evaluateIntegrityEligibility.mockResolvedValueOnce({ releaseId: "release-2", canonicalHash: "b".repeat(64), eligible: false, integrityStatus, reasonCodes: [reason], findings: [] });

      await expect(service.resolveApprovedRelease(user, request)).rejects.toMatchObject({
        response: expect.objectContaining({ release_id: "release-2", canonical_hash: "b".repeat(64), eligible: false, integrity_status: integrityStatus, reason_codes: [reason], findings: [] }),
      });
    },
  );

  it("leaves exact runtime compatibility to the distribution CompatibilityMatrix gate", async () => {
    repository.get.mockResolvedValue(skill(SkillRevisionStatus.approved, ["claude"]));

    await expect(service.resolveApprovedRelease(user, request)).resolves.toEqual(expect.objectContaining({
      releaseId: "release-2",
      packageHash: "b".repeat(64),
    }));
  });

  it("resolves an explicit prior approved release only after API rollback policy authorization", async () => {
    repository.get.mockResolvedValue(skill());
    lifecycle.getRollbackRelease.mockResolvedValue({
      id: "release-1",
      skill_id: "skill-1",
      status: SkillRevisionStatus.approved,
      supported_agents: ["codex"],
      content_digest: "a".repeat(64),
    });

    await expect(service.resolveRollbackRelease(user, {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-1",
    })).resolves.toEqual({
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: "a".repeat(64),
      artifact: {
        packageDigest: "a".repeat(64),
        expectedHash: "a".repeat(64),
        validationResult: { valid: true },
      },
    });
    expect(governance.assert).toHaveBeenCalledWith(user, expect.objectContaining({ id: "skill-1" }), "revoke");
  });

  it("blocks a current rollback target but leaves exact runtime compatibility to the shared gate", async () => {
    repository.get.mockResolvedValue(skill());

    await expect(service.resolveRollbackRelease(user, {
      skillId: "skill-1",
      targetReleaseId: "release-2",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-current",
    })).rejects.toThrow("Rollback target must be an approved prior release");

    lifecycle.getRollbackRelease.mockResolvedValue({
      id: "release-1",
      skill_id: "skill-1",
      status: SkillRevisionStatus.approved,
      supported_agents: ["claude"],
      content_digest: "a".repeat(64),
    });
    await expect(service.resolveRollbackRelease(user, {
      skillId: "skill-1",
      targetReleaseId: "release-1",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-incompatible",
    })).resolves.toEqual(expect.objectContaining({
      releaseId: "release-1",
      artifact: expect.objectContaining({ packageDigest: "a".repeat(64) }),
    }));
  });

  it.each([SkillRevisionStatus.draft, SkillRevisionStatus.deprecated, SkillRevisionStatus.revoked])(
    "blocks a %s rollback target before it can create a ledger record",
    async (status) => {
      repository.get.mockResolvedValue(skill());
      lifecycle.getRollbackRelease.mockResolvedValue({
        id: "release-1",
        skill_id: "skill-1",
        status,
        supported_agents: ["codex"],
        content_digest: "a".repeat(64),
      });

      await expect(service.resolveRollbackRelease(user, {
        skillId: "skill-1",
        targetReleaseId: "release-1",
        runtime: "codex",
        runtimeVersion: "1.0.0",
        requiredCapabilities: ["instructions"],
        inputFormat: "canonical-skill-package",
        outputFormat: "workspace-files",
        allowExperimental: false,
        target: "workspace:/repo",
        observedHash: "b".repeat(64),
        idempotencyKey: "rollback-invalid",
      })).rejects.toThrow("Rollback target must be an approved available release");
    },
  );

  it("blocks a missing rollback target without reaching the ledger", async () => {
    repository.get.mockResolvedValue(skill());
    lifecycle.getRollbackRelease.mockResolvedValue(null);

    await expect(service.resolveRollbackRelease(user, {
      skillId: "skill-1",
      targetReleaseId: "missing-release",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
      allowExperimental: false,
      target: "workspace:/repo",
      observedHash: "b".repeat(64),
      idempotencyKey: "rollback-missing",
    })).rejects.toThrow("Rollback target must be an approved available release");
  });

  it("returns a stable policy block when governance denies rollback", async () => {
    repository.get.mockResolvedValue(skill());
    governance.assert.mockRejectedValue(new ForbiddenException("denied"));

    await expect(service.assertRollbackAllowed(user, "skill-1", "codex", "workspace:/repo"))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: "SKILL_ROLLBACK_POLICY_BLOCKED" }) });
    expect(lifecycle.getRollbackRelease).not.toHaveBeenCalled();
  });

  it("derives a stable distribution authorization decision from server-side governance denial (export keeps DISTRIBUTE)", async () => {
    repository.get.mockResolvedValue(skill());
    governance.assert.mockRejectedValue(new ForbiddenException("denied"));

    await expect(service.resolveApprovedRelease(user, request, SkillGovernanceAction.DISTRIBUTE)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "DISTRIBUTION_NOT_AUTHORIZED", eligible: false, integrity_status: "release_not_authorized", reason_codes: ["DISTRIBUTION_NOT_AUTHORIZED"], findings: [] }),
    });
    await expect(service.resolveApprovedRelease(user, request, SkillGovernanceAction.DISTRIBUTE)).rejects.toBeInstanceOf(ConflictException);
    expect(governance.assert).toHaveBeenCalledWith(user, expect.objectContaining({ id: "skill-1" }), "distribute");
  });

  it("keeps TEAM_SELECTION_REQUIRED for DISTRIBUTE callers without the skill team selected (NFR-01)", async () => {
    repository.get.mockResolvedValue(skill());

    await expect(service.resolveApprovedRelease({ ...user, teamId: null, authorizedTeamIds: ["team-1"] }, request, SkillGovernanceAction.DISTRIBUTE)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "TEAM_SELECTION_REQUIRED" }),
    });
  });

  describe("INSTALL for request and update (BR-02, D-10, AC-03, AC-04)", () => {
    const member = (overrides: Partial<UserContext> = {}): UserContext => ({
      userId: "member-1", tenantId: "tenant-1", teamId: null, authorizedTeamIds: ["team-1", "team-2"], permissions: [], ...overrides,
    });
    const notAuthorized = expect.objectContaining({
      status: 409,
      response: expect.objectContaining({ code: "DISTRIBUTION_NOT_AUTHORIZED", reason_codes: ["DISTRIBUTION_NOT_AUTHORIZED"], release_id: "release-2" }),
    });

    it.each([
      ["no active team", member()],
      ["another active team", member({ teamId: "team-2", activeTeamId: "team-2" })],
      ["the skill team", member({ teamId: "team-1", activeTeamId: "team-1" })],
    ])("resolves the release for a plain team member with %s, without governance", async (_name, caller) => {
      repository.get.mockResolvedValue(skill());

      await expect(service.resolveApprovedRelease(caller, request, SkillGovernanceAction.INSTALL)).resolves.toEqual(expect.objectContaining({ releaseId: "release-2" }));
      expect(governance.assert).not.toHaveBeenCalled();
    });

    it("resolves an organization skill for any tenant member", async () => {
      repository.get.mockResolvedValue({ ...skill(), scope: SkillScope.organization, team_id: null });

      await expect(service.resolveApprovedRelease(member({ authorizedTeamIds: [] }), request, SkillGovernanceAction.INSTALL)).resolves.toEqual(expect.objectContaining({ releaseId: "release-2" }));
    });

    it.each([
      ["a skills:manage admin outside the team", () => skill(), member({ authorizedTeamIds: ["team-9"], teamId: "team-9", permissions: ["skills:manage"] })],
      ["a caller of another tenant", () => skill(), member({ tenantId: "tenant-2" })],
      ["a non-author on a personal skill", () => ({ ...skill(), scope: SkillScope.personal, tenant_id: null, team_id: null }), member()],
    ])("rejects %s with the 404 of a missing skill before integrity (ALY-223 BR-01)", async (_name, record, caller) => {
      repository.get.mockResolvedValue(record());

      await expect(service.resolveApprovedRelease(caller, request, SkillGovernanceAction.INSTALL)).rejects.toBeInstanceOf(NotFoundException);
      expect(lifecycle.evaluateIntegrityEligibility).not.toHaveBeenCalled();
      expect(governance.assert).not.toHaveBeenCalled();
    });

    it.each([
      ["an inactive skill", () => ({ ...skill(), is_active: false }), member()],
    ])("rejects %s with 409 DISTRIBUTION_NOT_AUTHORIZED before integrity", async (_name, record, caller) => {
      repository.get.mockResolvedValue(record());

      await expect(service.resolveApprovedRelease(caller, request, SkillGovernanceAction.INSTALL)).rejects.toEqual(notAuthorized);
      expect(lifecycle.evaluateIntegrityEligibility).not.toHaveBeenCalled();
      expect(governance.assert).not.toHaveBeenCalled();
    });

    it("keeps the marketplace retirement 410 for read-only marketplace skills", async () => {
      repository.get.mockResolvedValue({ ...skill(), scope: "marketplace" });

      await expect(service.resolveApprovedRelease(member(), request, SkillGovernanceAction.INSTALL)).rejects.toBeInstanceOf(MarketplaceRetirementError);
    });
  });

  describe("INSTALL seams for execution and completion", () => {
    const member: UserContext = { userId: "member-1", tenantId: "tenant-1", teamId: null, authorizedTeamIds: ["team-1"], permissions: [] };

    it("assertInstallAccess evaluates INSTALL from the request context", async () => {
      repository.get.mockResolvedValue(skill());

      await expect(service.assertInstallAccess(member, "skill-1")).resolves.toBeUndefined();
      await expect(service.assertInstallAccess({ ...member, authorizedTeamIds: ["team-9"] }, "skill-1")).rejects.toBeInstanceOf(NotFoundException);
      expect(governance.assert).not.toHaveBeenCalled();
    });

    it("assertInstallAccessFromMembership evaluates INSTALL only from persisted membership", async () => {
      repository.get.mockResolvedValue(skill());
      repository.findInstallViewer.mockResolvedValueOnce({ userId: "member-1", tenantId: "tenant-1", teamIds: ["team-1"] });

      await expect(service.assertInstallAccessFromMembership("member-1", "skill-1")).resolves.toBeUndefined();
      expect(repository.findInstallViewer).toHaveBeenCalledWith(expect.objectContaining({ id: "skill-1" }), "member-1");

      repository.findInstallViewer.mockResolvedValueOnce({ userId: "member-1", tenantId: "tenant-1", teamIds: [] });
      await expect(service.assertInstallAccessFromMembership("member-1", "skill-1")).rejects.toMatchObject({
        status: 409, response: expect.objectContaining({ code: "DISTRIBUTION_NOT_AUTHORIZED" }),
      });
    });

    it("assertInstallAccessFromMembership keeps 410 for marketplace skills", async () => {
      repository.get.mockResolvedValue({ ...skill(), scope: "marketplace" });

      await expect(service.assertInstallAccessFromMembership("member-1", "skill-1")).rejects.toBeInstanceOf(MarketplaceRetirementError);
      expect(repository.findInstallViewer).not.toHaveBeenCalled();
    });

    describe("canReadAllDistributions against the real governance service (D-11)", () => {
      const build = (options: { manage?: boolean } = {}) => {
        const realRepository = {
          get: jest.fn(),
          findActiveEditorGrant: jest.fn().mockResolvedValue(null),
          isSkillContainerOwner: jest.fn().mockResolvedValue(false),
        };
        const permissions = { hasPermission: jest.fn().mockResolvedValue(options.manage ?? false) };
        const realGovernance = new GovernanceAuthorizationService(
          realRepository as unknown as SkillsRepository,
          permissions as never,
        );
        return {
          realRepository,
          real: new SkillsService(
            realRepository as unknown as SkillsRepository,
            lifecycle as unknown as SkillLifecycleRepository,
            permissions as never,
            realGovernance,
          ),
        };
      };

      it("denies the oversight read on a personal skill to everyone but its author (others see no rows)", async () => {
        const { real, realRepository } = build({ manage: true });
        realRepository.get.mockResolvedValue({ ...skill(), scope: SkillScope.personal, tenant_id: null, team_id: null, author_id: "actor-1" });
        realRepository.isSkillContainerOwner.mockResolvedValue(true);

        await expect(real.canReadAllDistributions({ ...user, tenantId: null, teamId: null }, "skill-1")).resolves.toBe(true);
        await expect(real.canReadAllDistributions({ ...user, userId: "other", tenantId: null, teamId: null }, "skill-1")).resolves.toBe(false);
      });

      it("denies a skills:manage holder without DISTRIBUTE (not owner, not maintainer)", async () => {
        const { real, realRepository } = build({ manage: true });
        realRepository.get.mockResolvedValue(skill());

        await expect(real.canReadAllDistributions(user, "skill-1")).resolves.toBe(false);
      });

      it("allows a container owner and an active maintainer who can view the skill", async () => {
        const owner = build();
        owner.realRepository.get.mockResolvedValue(skill());
        owner.realRepository.isSkillContainerOwner.mockResolvedValue(true);
        await expect(owner.real.canReadAllDistributions(user, "skill-1")).resolves.toBe(true);

        const maintainer = build();
        maintainer.realRepository.get.mockResolvedValue(skill());
        maintainer.realRepository.findActiveEditorGrant.mockResolvedValue({ id: "g1", user_id: "actor-1", revoked_at: null });
        await expect(maintainer.real.canReadAllDistributions(user, "skill-1")).resolves.toBe(true);
      });
    });

    it("canReadAllDistributions requires view access and today's DISTRIBUTE check (D-11)", async () => {
      repository.get.mockResolvedValue(skill());

      await expect(service.canReadAllDistributions(user, "skill-1")).resolves.toBe(true);
      expect(governance.assert).toHaveBeenCalledWith(user, expect.objectContaining({ id: "skill-1" }), "distribute");

      governance.assert.mockRejectedValueOnce(new ForbiddenException("denied"));
      await expect(service.canReadAllDistributions(user, "skill-1")).resolves.toBe(false);

      governance.assert.mockClear();
      await expect(service.canReadAllDistributions({ ...user, teamId: "team-9", authorizedTeamIds: ["team-9"] }, "skill-1")).resolves.toBe(false);
      expect(governance.assert).not.toHaveBeenCalled();

      repository.get.mockResolvedValue(null);
      await expect(service.canReadAllDistributions(user, "skill-1")).resolves.toBe(false);
    });
  });
});
