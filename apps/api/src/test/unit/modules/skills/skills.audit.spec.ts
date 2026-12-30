import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";

describe("Skills audit instrumentation", () => {
  const user = {
    userId: "actor-1",
    tenantId: "tenant-1",
    teamId: "team-1",
    scope: undefined,
    permissions: [],
    channel: "mcp" as const,
    correlationId: "corr-1",
    requestId: "req-1",
  };

  it("forwards API-authorized lifecycle events with channel correlation and release metadata", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
    });
    await (service as any).emitSkillAudit(user, {
      resourceType: "skill_revision",
      resourceId: "revision-1",
      action: "publish",
      scope: "team",
      result: "success",
      releaseId: "revision-1",
      digest: "a".repeat(64),
      justification: "Approved by team administrator",
    });
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "mcp",
        correlationId: "corr-1",
        requestId: "req-1",
        releaseId: "revision-1",
        digest: "a".repeat(64),
        justification: "Approved by team administrator",
      }),
    );
  });

  it("does not turn an audit outage into a successful or blocked operation change", async () => {
    const auditService = {
      recordSkillAuditEvent: jest
        .fn()
        .mockRejectedValue(new Error("audit unavailable")),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
    });
    await expect(
      (service as any).emitSkillAudit(user, {
        resourceType: "skill_distribution",
        resourceId: "operation-1",
        action: "block",
        scope: "team",
        result: "blocked",
        releaseId: "revision-1",
        digest: "a".repeat(64),
      }),
    ).resolves.toBeUndefined();
  });

  it("does not emit a foreign personal resource ID for an unauthorized lifecycle attempt", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const repository = {
      get: jest.fn().mockResolvedValue({
        id: "foreign-skill",
        scope: "personal",
        author_id: "other-user",
        tenant_id: "tenant-1",
        team_id: null,
        is_active: true,
        approved_revision_id: "foreign-release",
      }),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      repository,
      governance: {},
    });
    Object.assign(service, {
      // View gate isolated (BR-01 is covered in skills.service.spec); this case targets audit emission.
      canView: jest.fn().mockReturnValue(true),
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn().mockImplementation(() => {
        throw new ForbiddenException("denied");
      }),
    });
    await expect(
      (service as SkillsService).revoke(
        "foreign-skill",
        { ...user, userId: "actor-2" },
        { reason: "attempt" },
      ),
    ).rejects.toThrow("denied");
    expect(auditService.recordSkillAuditEvent).not.toHaveBeenCalled();
  });

  it("audits target-known lifecycle preconditions and reopenRevision through public mutation paths", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const skill = {
      id: "skill-1",
      scope: "team",
      author_id: "actor-1",
      tenant_id: "tenant-1",
      team_id: "team-1",
      is_active: true,
      approved_revision_id: "release-1",
    };
    const repository = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle = {
      createRevision: jest.fn().mockResolvedValue({ id: "revision-2" }),
      publishRevision: jest.fn().mockResolvedValue({ id: "revision-2" }),
      createSubmission: jest.fn(),
      getSubmissionById: jest.fn().mockResolvedValue({
        submission_id: "submission-1",
        skill_id: "skill-1",
        revision_id: "revision-2",
        status: "pending",
        lifecycle_status: "in_review",
      }),
      decideSubmission: jest.fn(),
      getRevision: jest
        .fn()
        .mockResolvedValue({ id: "revision-1", skill_id: "skill-1" }),
      reopenRevision: jest.fn().mockResolvedValue({ id: "revision-3" }),
      getCanonicalArtifact: jest
        .fn()
        .mockResolvedValue({ package_digest: "a".repeat(64) }),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      repository,
      lifecycle,
      governance: {},
    });
    Object.assign(service, {
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn(),
      assertGovernance: jest.fn(),
      assertCurrentReleaseWritable: jest.fn(),
      canonicalDigestForRevision: jest.fn().mockResolvedValue("a".repeat(64)),
    });
    (service as any).assertCurrentReleaseWritable.mockImplementationOnce(() => {
      throw new Error("revision is not writable");
    });
    await expect(
      (service as SkillsService).createRevision("skill-1", user, {
        content: "# draft",
      }),
    ).rejects.toThrow("revision is not writable");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "failure",
        resourceId: "skill-1",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    await (service as SkillsService).reopenRevision(
      "skill-1",
      "revision-1",
      user,
    );
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "success",
        resourceId: "revision-3",
        releaseId: "revision-3",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    (service as any).assertGovernance.mockImplementationOnce(() => {
      throw new Error("decision precondition failed");
    });
    await expect(
      (service as SkillsService).publishRevision("skill-1", user, {
        revisionId: "revision-2",
        version: "2.0.0",
        changelog: "release",
      }),
    ).rejects.toThrow("decision precondition failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "publish",
        result: "failure",
        resourceId: "revision-2",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    (service as any).assertCurrentReleaseWritable.mockImplementationOnce(() => {
      throw new Error("submission state precondition failed");
    });
    await expect(
      (service as SkillsService).submitForReview("skill-1", user, {
        revisionId: "revision-2",
        scope: "team",
        tenantId: "tenant-1",
        teamId: "team-1",
      }),
    ).rejects.toThrow("submission state precondition failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "submit",
        result: "failure",
        resourceId: "revision-2",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    (service as any).assertGovernance.mockImplementationOnce(() => {
      throw new Error("decision state precondition failed");
    });
    await expect(
      (service as SkillsService).decideSubmission("submission-1", user, {
        decision: "approve",
        comment: "approved",
      }),
    ).rejects.toThrow("decision state precondition failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "approve",
        result: "failure",
        resourceId: "submission-1",
      }),
    );
  });

  it("preserves wrapper exception classes/status and omits foreign personal failures for both wrappers", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const repository = {
      get: jest.fn().mockResolvedValue({
        id: "foreign-skill",
        scope: "personal",
        author_id: "other-user",
        tenant_id: "tenant-1",
        team_id: null,
        is_active: true,
      }),
    };
    const lifecycle = {
      getRevision: jest
        .fn()
        .mockResolvedValue({ id: "revision-1", skill_id: "foreign-skill" }),
      getPendingSubmissionForRevision: jest.fn(),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      repository,
      lifecycle,
      governance: {},
    });
    Object.assign(service, {
      // View gate isolated (BR-01 is covered in skills.service.spec); this case targets audit emission.
      canView: jest.fn().mockReturnValue(true),
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn().mockImplementationOnce(() => {
        throw new ForbiddenException("foreign personal submit");
      }),
      assertGovernance: jest.fn().mockImplementationOnce(() => {
        throw new ForbiddenException("foreign personal review");
      }),
      assertCurrentReleaseWritable: jest.fn(),
    });
    const submit = (service as SkillsService).submitRevision(
      "foreign-skill",
      "revision-1",
      { ...user, userId: "actor-2" },
    );
    await expect(submit).rejects.toBeInstanceOf(BadRequestException);
    await expect(submit).rejects.toHaveProperty("status", 400);
    const review = (service as SkillsService).reviewRevision(
      "foreign-skill",
      "revision-1",
      { ...user, userId: "actor-2" },
      { decision: "approve" } as any,
    );
    await expect(review).rejects.toBeInstanceOf(ForbiddenException);
    await expect(review).rejects.toHaveProperty("status", 403);
    expect(auditService.recordSkillAuditEvent).not.toHaveBeenCalled();

    repository.get.mockResolvedValue({
      id: "team-skill",
      scope: "team",
      author_id: "other-user",
      tenant_id: "tenant-1",
      team_id: "team-1",
      is_active: true,
    });
    lifecycle.getRevision.mockResolvedValue({
      id: "revision-1",
      skill_id: "team-skill",
    });
    (service as any).assertCanAccessMutation
      .mockReset()
      .mockImplementationOnce(() => {
        throw new ConflictException("wrapper conflict");
      });
    const conflict = (service as SkillsService).submitRevision(
      "team-skill",
      "revision-1",
      user,
    );
    await expect(conflict).rejects.toBeInstanceOf(ConflictException);
    await expect(conflict).rejects.toHaveProperty("status", 409);
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "submit",
        result: "failure",
        ownerId: "team-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();

    (service as any).assertCanAccessMutation
      .mockReset()
      .mockImplementationOnce(() => {
        throw new BadRequestException("wrapper bad request");
      });
    const badRequest = (service as SkillsService).submitRevision(
      "team-skill",
      "revision-1",
      user,
    );
    await expect(badRequest).rejects.toBeInstanceOf(BadRequestException);
    await expect(badRequest).rejects.toHaveProperty("status", 400);
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "submit",
        result: "failure",
        ownerId: "team-1",
      }),
    );
  });

  it("resolves revision, submission and distribution targets with API-owned release/digest", async () => {
    const skill = {
      id: "skill-1",
      scope: "team",
      author_id: "actor-1",
      tenant_id: "tenant-1",
      team_id: "team-1",
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      repository: { get: jest.fn().mockResolvedValue(skill) },
      lifecycle: {
        getRevision: jest
          .fn()
          .mockResolvedValue({ id: "revision-1", skill_id: "skill-1" }),
        getSubmissionById: jest.fn().mockResolvedValue({
          submission_id: "submission-1",
          skill_id: "skill-1",
          revision_id: "revision-1",
        }),
        getCanonicalArtifact: jest
          .fn()
          .mockResolvedValue({ package_digest: "a".repeat(64) }),
      },
      distributionRepository: {
        findById: jest.fn().mockResolvedValue({
          id: "operation-1",
          skill_id: "skill-1",
          release_id: "revision-1",
          expected_hash: "a".repeat(64),
        }),
      },
    });
    const actor = {
      userId: "actor-1",
      tenantId: "tenant-1",
      teamId: "team-1",
      teamIds: ["team-1"],
    };
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill_revision",
        "revision-1",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "team",
      teamId: "team-1",
      releaseId: "revision-1",
      digest: "a".repeat(64),
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill_submission",
        "submission-1",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "team",
      releaseId: "revision-1",
      digest: "a".repeat(64),
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill_distribution",
        "operation-1",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "team",
      releaseId: "revision-1",
      digest: "a".repeat(64),
    });
  });

  it("audits public submitRevision and reviewRevision wrapper precondition failures", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const skill = {
      id: "skill-1",
      scope: "team",
      author_id: "actor-1",
      tenant_id: "tenant-1",
      team_id: "team-1",
      is_active: true,
      approved_revision_id: "release-1",
    };
    const repository = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle = {
      getRevision: jest
        .fn()
        .mockResolvedValue({ id: "revision-1", skill_id: "skill-1" }),
      getPendingSubmissionForRevision: jest.fn(),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      repository,
      lifecycle,
      governance: {},
    });
    Object.assign(service, {
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn().mockImplementationOnce(() => {
        throw new Error("wrapper access failed");
      }),
      assertGovernance: jest.fn(),
      assertCurrentReleaseWritable: jest.fn(),
    });
    await expect(
      (service as SkillsService).submitRevision("skill-1", "revision-1", user),
    ).rejects.toThrow("wrapper access failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "submit",
        result: "failure",
        resourceId: "revision-1",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    (service as any).assertGovernance.mockImplementationOnce(() => {
      throw new Error("review wrapper failed");
    });
    await expect(
      (service as SkillsService).reviewRevision("skill-1", "revision-1", user, {
        decision: "approve",
      } as any),
    ).rejects.toThrow("review wrapper failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "approve",
        result: "failure",
        resourceId: "revision-1",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    (service as any).assertCanAccessMutation.mockImplementationOnce(() => {
      throw new ForbiddenException("foreign personal target");
    });
    const submitForbidden = (service as SkillsService).submitRevision(
      "skill-1",
      "revision-1",
      user,
    );
    await expect(submitForbidden).rejects.toBeInstanceOf(ForbiddenException);
    await expect(submitForbidden).rejects.toHaveProperty("status", 403);
    expect(auditService.recordSkillAuditEvent).not.toHaveBeenCalled();

    (service as any).assertGovernance.mockImplementationOnce(() => {
      throw new ForbiddenException("foreign personal review target");
    });
    const reviewForbidden = (service as SkillsService).reviewRevision(
      "skill-1",
      "revision-1",
      user,
      { decision: "approve" } as any,
    );
    await expect(reviewForbidden).rejects.toBeInstanceOf(ForbiddenException);
    await expect(reviewForbidden).rejects.toHaveProperty("status", 403);
    expect(auditService.recordSkillAuditEvent).not.toHaveBeenCalled();
  });

  it("resolves manual audit targets through API-owned personal, team and organization containers", async () => {
    const skills = new Map([
      [
        "personal-skill",
        {
          id: "personal-skill",
          scope: "personal",
          author_id: "actor-1",
          tenant_id: "tenant-1",
          team_id: null,
        },
      ],
      [
        "personal-null-tenant",
        {
          id: "personal-null-tenant",
          scope: "personal",
          author_id: "actor-1",
          tenant_id: null,
          team_id: null,
        },
      ],
      [
        "non-selected-team",
        {
          id: "non-selected-team",
          scope: "team",
          author_id: "other",
          tenant_id: "tenant-1",
          team_id: "team-2",
        },
      ],
      [
        "team-skill",
        {
          id: "team-skill",
          scope: "team",
          author_id: "other",
          tenant_id: "tenant-1",
          team_id: "team-1",
        },
      ],
      [
        "org-skill",
        {
          id: "org-skill",
          scope: "organization",
          author_id: "other",
          tenant_id: "tenant-1",
          team_id: null,
        },
      ],
      [
        "foreign-personal",
        {
          id: "foreign-personal",
          scope: "personal",
          author_id: "other",
          tenant_id: "tenant-1",
          team_id: null,
        },
      ],
    ]);
    const service = Object.assign(Object.create(SkillsService.prototype), {
      repository: {
        get: jest.fn((id: string) => Promise.resolve(skills.get(id))),
      },
      lifecycle: undefined,
      distributionRepository: undefined,
    });
    const actor = {
      userId: "actor-1",
      tenantId: "tenant-1",
      teamId: "team-1",
      teamIds: ["team-1"],
    };
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "personal-skill",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "personal",
      ownerId: "actor-1",
      teamId: null,
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "personal-null-tenant",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "personal",
      ownerId: "actor-1",
      tenantId: null,
      teamId: null,
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "non-selected-team",
        actor,
      ),
    ).resolves.toBeNull();
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "team-skill",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "team",
      ownerId: "team-1",
      teamId: "team-1",
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "org-skill",
        actor,
      ),
    ).resolves.toMatchObject({
      scope: "organization",
      ownerId: "tenant-1",
      teamId: null,
    });
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "foreign-personal",
        actor,
      ),
    ).resolves.toBeNull();
    await expect(
      (service as SkillsService).resolveSkillAuditTarget(
        "skill",
        "unknown",
        actor,
      ),
    ).resolves.toBeNull();
  });

  it("audits actual create/archive/revoke lifecycle success and failure paths", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const skill = {
      id: "skill-1",
      scope: "team",
      author_id: "actor-1",
      tenant_id: "tenant-1",
      team_id: "team-1",
      is_active: true,
      approved_revision_id: "revision-1",
    };
    const repository = {
      create: jest.fn().mockResolvedValue({ id: "created-skill" }),
      get: jest.fn().mockResolvedValue(skill),
      transitionLifecycle: jest.fn().mockResolvedValue({ state: "archived" }),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      repository,
      lifecycle: undefined,
      governance: {},
    });
    Object.assign(service, {
      rejectMarketplaceScope: jest.fn(),
      assertWritableOrigin: jest.fn(),
      canonicalPackage: jest.fn().mockReturnValue({ files: [] }),
      canonicalRootContent: jest.fn().mockReturnValue("# skill"),
      assertCanCreateTarget: jest.fn(),
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn(),
      assertGovernance: jest.fn(),
      assertCurrentReleaseWritable: jest.fn(),
    });
    await (service as SkillsService).create(user, {
      name: "Created",
      description: "d",
      content: "# skill",
      scope: "team",
    } as any);
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "success",
        resourceId: "created-skill",
      }),
    );
    await (service as SkillsService).archive("skill-1", user, {
      reason: "retiring old release",
    });
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "update",
        result: "success",
        resourceId: "skill-1",
        reason: "retiring old release",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    repository.transitionLifecycle.mockRejectedValue(
      new Error("lifecycle transition failed"),
    );
    await expect(
      (service as SkillsService).revoke("skill-1", user, {
        reason: "security incident",
      }),
    ).rejects.toThrow("lifecycle transition failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "revoke",
        result: "failure",
        resourceId: "skill-1",
        reason: "SKILL_LIFECYCLE_FAILED",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    repository.create.mockRejectedValue(new Error("create failed"));
    await expect(
      (service as SkillsService).create(user, {
        name: "Broken",
        description: "d",
        content: "# skill",
        scope: "team",
      } as any),
    ).rejects.toThrow("create failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "create", result: "failure" }),
    );
  });

  it("audits the real lifecycle-backed updateSkillWithDraft success and failure paths", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const lifecycle = {
      hasLifecycleArtifacts: jest.fn().mockResolvedValue(true),
      updateSkillWithDraft: jest.fn().mockResolvedValue({ id: "skill-1" }),
      listRevisions: jest
        .fn()
        .mockResolvedValue([{ release_id: "revision-2" }]),
      getCanonicalArtifact: jest
        .fn()
        .mockResolvedValue({ package_digest: "b".repeat(64) }),
    };
    const skill = {
      id: "skill-1",
      scope: "team",
      approved_revision_id: "revision-1",
    };
    const repository = {
      get: jest.fn().mockResolvedValue(skill),
      update: jest.fn(),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      lifecycle,
      repository,
    });
    Object.assign(service, {
      assertWritableOrigin: jest.fn(),
      // View gate isolated (BR-01 is covered in skills.service.spec); this case targets audit emission.
      canView: jest.fn().mockReturnValue(true),
      assertMarketplaceReadOnly: jest.fn(),
      assertCanAccessMutation: jest.fn(),
      assertGovernance: jest.fn(),
      assertCurrentReleaseWritable: jest.fn(),
      withLifecycle: (value: unknown) => value,
    });
    await (service as SkillsService).update("skill-1", user, {
      content: "# updated",
    } as any);
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "update",
        result: "success",
        resourceType: "skill_revision",
        resourceId: "revision-2",
        releaseId: "revision-2",
        digest: "b".repeat(64),
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    lifecycle.updateSkillWithDraft.mockRejectedValue(
      new Error("draft update failed"),
    );
    await expect(
      (service as SkillsService).update("skill-1", user, {
        content: "# broken",
      } as any),
    ).rejects.toThrow("draft update failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "update", result: "failure" }),
    );
  });

  it("audits GitHub and file import/createMany success and failure paths", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const lifecycle = {
      listRevisions: jest
        .fn()
        .mockResolvedValue([{ release_id: "revision-imported" }]),
      getCanonicalArtifact: jest
        .fn()
        .mockResolvedValue({ package_digest: "c".repeat(64) }),
    };
    const repository = {
      create: jest.fn().mockResolvedValue({ id: "github-skill" }),
      createMany: jest
        .fn()
        .mockResolvedValue([{ id: "file-1" }, { id: "file-2" }]),
    };
    const service = Object.assign(Object.create(SkillsService.prototype), {
      auditService,
      lifecycle,
      repository,
    });
    Object.assign(service, {
      assertCanCreateTarget: jest.fn(),
      canonicalPackage: jest.fn().mockReturnValue({
        files: [{ path: "SKILL.md", bytes: "# imported" }],
      }),
      canonicalRootContent: jest.fn().mockReturnValue("# imported"),
      hydrateImportedSkills: jest.fn().mockResolvedValue([]),
    });
    const fileDto = {
      files: [
        { path: "one.md", content: "# One" },
        { path: "two.md", content: "# Two" },
      ],
    };
    await (service as SkillsService).importFromFile(
      { ...user, teamId: null },
      fileDto as any,
    );
    expect(repository.createMany).toHaveBeenCalled();
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledTimes(2);
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "success",
        resourceId: "file-1",
        digest: "c".repeat(64),
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    repository.createMany.mockRejectedValue(new Error("batch failed"));
    await expect(
      (service as SkillsService).importFromFile(
        { ...user, teamId: null },
        fileDto as any,
      ),
    ).rejects.toThrow("batch failed");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "failure",
        resourceId: "file-import",
      }),
    );

    auditService.recordSkillAuditEvent.mockClear();
    repository.create.mockResolvedValue({ id: "github-skill" });
    (global as any).fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ default_branch: "main" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          content: Buffer.from("# GitHub").toString("base64"),
          encoding: "base64",
          html_url: "https://github.com/a/b/blob/main/SKILL.md",
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => [] });
    await (service as SkillsService).importFromGithub(
      { ...user, teamId: null },
      {
        url: "https://github.com/a/b",
        paths: ["SKILL.md"],
        scope: "personal",
      } as any,
    );
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "success",
        resourceId: "github-skill",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    (global as any).fetch = jest
      .fn()
      .mockRejectedValue(new Error("GitHub unavailable"));
    await expect(
      (service as SkillsService).importFromGithub(
        { ...user, teamId: null },
        {
          url: "https://github.com/a/b",
          paths: ["SKILL.md"],
          scope: "personal",
        } as any,
      ),
    ).rejects.toThrow("GitHub unavailable");
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "create",
        result: "failure",
        resourceId: "github-import:a/b",
      }),
    );
  });

  it("audits authoritative distribution, export, rollback, remove, complete and fail paths", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const hash = "a".repeat(64);
    const release = {
      skillId: "skill-1",
      releaseId: "release-1",
      packageHash: hash,
      scope: "team" as const,
      artifact: {
        packageDigest: hash,
        expectedHash: hash,
        validationResult: { valid: true },
      },
    };
    const pending = {
      id: "operation-1",
      skill_id: "skill-1",
      release_id: "release-1",
      previous_release_id: null,
      runtime: "claude",
      target: "global",
      expected_hash: hash,
      base_observed_hash: hash,
      observed_hash: null,
      idempotency_key: "idempotency-1",
      status: "pending",
      requested_by: "actor-1",
      origin: "api",
      requested_at: new Date(),
      applied_at: null,
      applied_by: null,
      failed_at: null,
      failed_by: null,
      failure_code: null,
      failure_diagnostic: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const repository = {
      request: jest.fn().mockImplementation(async (input: any) => ({
        outcome: "pending",
        distribution: { ...pending, origin: input.origin },
      })),
      requestRollback: jest.fn().mockResolvedValue({
        outcome: "pending",
        distribution: { ...pending, origin: "api:rollback" },
      }),
      findById: jest.fn().mockResolvedValue(pending),
      findEvidence: jest.fn().mockResolvedValue({
        runtime: "claude",
        releaseId: "release-1",
        observedHash: hash,
        runtimeVersion: "1.0.0",
        verifiedAt: "2026-08-28T00:00:00.000Z",
      }),
      complete: jest.fn().mockResolvedValue({
        ...pending,
        status: "applied",
        observed_hash: hash,
        applied_at: new Date(),
        release_id: "release-1",
      }),
      fail: jest.fn().mockResolvedValue({
        ...pending,
        status: "failed",
        failure_code: "RUNTIME_FAILED",
        failure_diagnostic: "runtime failed",
      }),
    };
    const skills = {
      resolveApprovedRelease: jest.fn().mockResolvedValue(release),
      resolveRollbackRelease: jest.fn().mockResolvedValue(release),
      assertDistributionIntegrity: jest.fn().mockResolvedValue({
        releaseId: "release-1",
        canonicalHash: hash,
        eligible: true,
        integrityStatus: "authorized",
        reasonCodes: [],
        findings: [],
      }),
      assertDistributionMutationAccess: jest.fn(),
      assertInstallAccessFromMembership: jest.fn().mockResolvedValue(undefined),
      readCanonicalArtifact: jest
        .fn()
        .mockResolvedValue({ release_id: "release-1", canonical_hash: hash }),
      getSkillAuditContext: jest.fn().mockResolvedValue({
        scope: "team",
        ownerId: "team-1",
        tenantId: "tenant-1",
        teamId: "team-1",
      }),
    };
    const gate = {
      evaluate: jest.fn().mockReturnValue({
        allowed: true,
        adapter: "claude",
        adapterVersion: "1",
        code: null,
        diagnostic: "ok",
        compatibility: null,
      }),
    };
    const service = new SkillDistributionService(
      repository as any,
      skills as any,
      gate as any,
      undefined,
      auditService as any,
    );
    const requestInput = {
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "claude",
      runtimeVersion: "1.0.0",
      allowExperimental: false,
      target: "global",
      idempotencyKey: "idempotency-1",
    } as any;

    await service.request(user, requestInput);
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "distribute",
        result: "success",
        resourceId: "operation-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    repository.request.mockResolvedValue({
      outcome: "applied",
      distribution: { ...pending, status: "applied", origin: "api:export" },
    });
    await service.requestClaudeExport(user, {
      ...requestInput,
      runtime: "claude",
    });
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "block",
        result: "blocked",
        operation: "export",
        resourceId: "operation-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    await service.requestRollback(user, {
      ...requestInput,
      targetReleaseId: "release-0",
      observedHash: hash,
    });
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "distribute",
        resourceId: "operation-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    await service.remove(user, requestInput);
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "block",
        result: "blocked",
        resourceId: "idempotency-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    await service.complete(user, "skill-1", "operation-1", {
      observedHash: hash,
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-28T00:00:00.000Z",
    } as any);
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "distribute",
        result: "success",
        resourceId: "operation-1",
      }),
    );
    auditService.recordSkillAuditEvent.mockClear();
    await service.fail(user, "skill-1", "operation-1", {
      code: "RUNTIME_FAILED",
      diagnostic: "runtime failed",
    } as any);
    expect(auditService.recordSkillAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "distribute",
        result: "failure",
        resourceId: "operation-1",
      }),
    );
  });

  it("does not let audit context lookup failure abort the original distribution operation", async () => {
    const auditService = { recordSkillAuditEvent: jest.fn() };
    const hash = "a".repeat(64);
    const repository = {
      request: jest.fn().mockResolvedValue({
        outcome: "pending",
        distribution: {
          id: "operation-1",
          skill_id: "skill-1",
          release_id: "release-1",
          previous_release_id: null,
          runtime: "claude",
          target: "global",
          expected_hash: hash,
          base_observed_hash: hash,
          observed_hash: null,
          idempotency_key: "idempotency-1",
          status: "pending",
          requested_by: "actor-1",
          origin: "api",
          requested_at: new Date(),
          applied_at: null,
          applied_by: null,
          failed_at: null,
          failed_by: null,
          failure_code: null,
          failure_diagnostic: null,
          created_at: new Date(),
          updated_at: new Date(),
        },
      }),
    };
    const skills = {
      getSkillAuditContext: jest
        .fn()
        .mockRejectedValue(new Error("diagnostic lookup unavailable")),
      resolveApprovedRelease: jest.fn().mockResolvedValue({
        skillId: "skill-1",
        releaseId: "release-1",
        packageHash: hash,
        artifact: {
          packageDigest: hash,
          expectedHash: hash,
          validationResult: { valid: true },
        },
      }),
      assertDistributionIntegrity: jest.fn().mockResolvedValue({
        releaseId: "release-1",
        canonicalHash: hash,
        eligible: true,
        integrityStatus: "authorized",
        reasonCodes: [],
        findings: [],
      }),
    };
    const gate = {
      evaluate: jest.fn().mockReturnValue({
        allowed: true,
        code: null,
        diagnostic: "ok",
        adapter: "claude",
        adapterVersion: "1",
        compatibility: null,
      }),
    };
    const service = new SkillDistributionService(
      repository as any,
      skills as any,
      gate as any,
      undefined,
      auditService as any,
    );
    await expect(
      service.request(user, {
        skillId: "skill-1",
        releaseId: "release-1",
        runtime: "claude",
        runtimeVersion: "1.0.0",
        allowExperimental: false,
        target: "global",
        idempotencyKey: "idempotency-1",
      } as any),
    ).resolves.toMatchObject({ status: "pending", operationId: "operation-1" });
    expect(repository.request).toHaveBeenCalled();
  });

  it("preserves a blocked integrity result when audit persistence fails on the real request path", async () => {
    const auditService = {
      recordSkillAuditEvent: jest
        .fn()
        .mockRejectedValue(new Error("audit unavailable")),
    };
    const skills = {
      resolveApprovedRelease: jest.fn().mockResolvedValue({
        skillId: "skill-1",
        releaseId: "release-1",
        packageHash: "a".repeat(64),
        scope: "team",
        artifact: {},
      }),
      assertDistributionIntegrity: jest
        .fn()
        .mockRejectedValue(new Error("RISK_FINDING_BLOCKED")),
    };
    const repository = { request: jest.fn() };
    const service = new SkillDistributionService(
      repository as any,
      skills as any,
      { evaluate: jest.fn() } as any,
      undefined,
      auditService as any,
    );
    await expect(
      service.request(user, {
        skillId: "skill-1",
        releaseId: "release-1",
        runtime: "claude",
        runtimeVersion: "1.0.0",
        allowExperimental: false,
        target: "global",
        idempotencyKey: "idempotency-1",
      } as any),
    ).rejects.toThrow("RISK_FINDING_BLOCKED");
    expect(repository.request).not.toHaveBeenCalled();
  });

  it("emits a bounded block event for API integrity/enforcement failures", async () => {
    const auditService = {
      recordSkillAuditEvent: jest.fn().mockResolvedValue(undefined),
    };
    const service = Object.assign(
      Object.create(SkillDistributionService.prototype),
      { auditService },
    );
    await (service as any).emitDistributionAudit(
      user,
      {
        skillId: "skill-1",
        releaseId: "revision-1",
        runtime: "claude",
        target: "global",
        idempotencyKey: "operation-1",
      },
      "team",
      "blocked",
      "operation-1",
      "revision-1",
      "a".repeat(64),
      new Error("RISK_FINDING_BLOCKED"),
    );
    expect(auditService.recordSkillAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "block",
        result: "blocked",
        resourceId: "operation-1",
        reason: "RISK_FINDING_BLOCKED",
      }),
    );
  });
});
