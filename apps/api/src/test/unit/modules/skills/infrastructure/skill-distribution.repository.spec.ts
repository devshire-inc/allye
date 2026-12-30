import { BadRequestException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../../../../../database/prisma.service.js";
import {
  DistributionLedgerRecord,
  SkillDistributionRepository,
} from "../../../../../modules/skills/infrastructure/skill-distribution.repository.js";

const record = (overrides: Partial<DistributionLedgerRecord> = {}): DistributionLedgerRecord => ({
  id: "distribution-1",
  skill_id: "skill-1",
  release_id: "release-2",
  previous_release_id: "release-1",
  runtime: "codex",
  target: "workspace:/repo",
  expected_hash: "b".repeat(64),
  base_observed_hash: "a".repeat(64),
  observed_hash: null,
  idempotency_key: "request-1",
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

describe("SkillDistributionRepository", () => {
  const skillDistribution = {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  };
  const auditLog = { create: jest.fn(), findFirst: jest.fn() };
  const skill = { findUnique: jest.fn() };
  const transaction = {
    skillDistribution,
    auditLog,
    skill,
    $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
  };
  const prisma = {
    skillDistribution,
    auditLog,
    $transaction: jest.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
  };
  const repository = new SkillDistributionRepository(prisma as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns the original pending record for the same idempotency key without creating another event", async () => {
    skillDistribution.findUnique.mockResolvedValue(record());

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "release-1",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-1",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "pending", distribution: { id: "distribution-1" } });
    expect(skillDistribution.create).not.toHaveBeenCalled();
  });

  it.each([
    ["origin", { origin: "api" }],
    ["release", { release_id: "release-other" }],
    ["runtime", { runtime: "codex" }],
    ["target", { target: "workspace:/other" }],
    ["hash", { expected_hash: "c".repeat(64) }],
    ["actor", { requested_by: "other-actor" }],
  ])("rejects an idempotency key reused for a different %s", async (_field, overrides) => {
    skillDistribution.findUnique.mockResolvedValue(record({ idempotency_key: "export-1", origin: "api:export", runtime: "claude", target: "claude:global", previous_release_id: null, base_observed_hash: "b".repeat(64), expected_hash: "b".repeat(64), ...overrides }));

    await expect(repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "claude",
      target: "claude:global",
      baseReleaseId: null,
      baseObservedHash: "b".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "export-1",
      actorId: "actor-1",
      origin: "api:export",
    })).rejects.toBeInstanceOf(ConflictException);
    expect(skillDistribution.create).not.toHaveBeenCalled();
  });

  it("does not select an applied install as the active export operation", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(null);
    skillDistribution.create.mockResolvedValue(record({ origin: "api:export", runtime: "claude", target: "claude:global", previous_release_id: null, base_observed_hash: "b".repeat(64), expected_hash: "b".repeat(64) }));

    await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1", releaseId: "release-2", runtime: "claude", target: "claude:global", baseReleaseId: null,
      baseObservedHash: "b".repeat(64), expectedHash: "b".repeat(64), idempotencyKey: "export-distinct", actorId: "actor-1", origin: "api:export",
    });

    expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ origin: "api:export" }) }));
  });

  it("returns noop for the same active release without creating another ledger row", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(record({ status: "applied", observed_hash: "b".repeat(64) }));

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "release-1",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-2",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "noop", distribution: { id: "distribution-1" } });
    expect(skillDistribution.create).not.toHaveBeenCalled();
  });

  it("creates a pending initial operation when no applied distribution exists", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(null);
    skillDistribution.create.mockResolvedValue(record({ previous_release_id: null, base_observed_hash: "b".repeat(64) }));

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: null,
      baseObservedHash: "b".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "initial-1",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "pending", distribution: { previous_release_id: null } });
    expect(skillDistribution.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      previous_release_id: null,
      expected_hash: "b".repeat(64),
      base_observed_hash: "b".repeat(64),
      status: "pending",
    }) }));
  });

  it("returns conflict without creating a row when base release or evidence differs", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(record({
      status: "applied",
      release_id: "release-1",
      observed_hash: "a".repeat(64),
    }));

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "other-release",
      baseObservedHash: "c".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-3",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "conflict" });
    expect(skillDistribution.create).not.toHaveBeenCalled();
  });

  it("creates pending with the previous release only after matching base evidence", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(record({
      status: "applied",
      release_id: "release-1",
      observed_hash: "a".repeat(64),
    }));
    skillDistribution.create.mockResolvedValue(record({ idempotency_key: "request-4" }));

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "release-1",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-4",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "pending" });
    expect(skillDistribution.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ previous_release_id: "release-1", status: "pending" }),
    }));
  });

  it("creates an auditable pending rollback without replacing the active distribution", async () => {
    skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(record({
      status: "applied",
      release_id: "release-2",
      previous_release_id: "release-1",
      observed_hash: "b".repeat(64),
    }));
    skillDistribution.create.mockResolvedValue(record({
      release_id: "release-1",
      previous_release_id: "release-2",
      expected_hash: "a".repeat(64),
      idempotency_key: "rollback-1",
      origin: "api:rollback",
    }));

    const result = await repository.requestRollback({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "b".repeat(64),
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-1",
      actorId: "actor-1",
      origin: "api:rollback",
      reason: "Known-good release",
    });

    expect(result).toMatchObject({ outcome: "pending", distribution: { previous_release_id: "release-2" } });
    expect(skillDistribution.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        release_id: "release-1",
        previous_release_id: "release-2",
        origin: "api:rollback",
      }),
    }));
    expect(auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      action: "SKILL_DISTRIBUTION_ROLLBACK_PENDING",
      entity: "skill_distribution",
      user_id: "actor-1",
      tenant_id: "tenant-1",
      tenant_type: "enterprise",
    }) }));
    const tenantScopedAudit = auditLog.create.mock.calls
      .map(([call]) => call.data)
      .filter((entry) => entry.tenant_id === "tenant-1");
    expect(tenantScopedAudit).toHaveLength(1);
    const metadata = JSON.parse(auditLog.create.mock.calls[0][0].data.metadata);
    expect(metadata).toMatchObject({
      source: "api:rollback",
      from_release_id: "release-2",
      target_release_id: "release-1",
      target: "workspace:/repo",
      reason: "Known-good release",
      status: "pending",
    });
  });

  it("returns the persisted rollback audit for an identical idempotent retry", async () => {
    skillDistribution.findUnique.mockResolvedValue(record({
      origin: "api:rollback",
      release_id: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      base_observed_hash: "b".repeat(64),
      expected_hash: "a".repeat(64),
      idempotency_key: "rollback-repeat",
    }));
    auditLog.findFirst.mockResolvedValue({
      metadata: JSON.stringify({
        actor_id: "actor-1",
        source: "api:rollback",
        from_release_id: "release-2",
        target_release_id: "release-1",
        target: "workspace:/repo",
        reason: "Known-good release",
        timestamp: "2026-08-18T12:00:00.000Z",
        status: "pending",
      }),
      created_at: new Date("2026-08-18T12:00:00.000Z"),
    });

    const result = await repository.requestRollback({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "b".repeat(64),
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-repeat",
      actorId: "actor-1",
      origin: "api:rollback",
      reason: "Known-good release",
    });

    expect(result).toMatchObject({
      outcome: "pending",
      distribution: { idempotency_key: "rollback-repeat" },
      audit: expect.objectContaining({ reason: "Known-good release", source: "api:rollback" }),
    });
    expect(skillDistribution.create).not.toHaveBeenCalled();
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects an idempotency collision with a normal distribution or divergent rollback fingerprint", async () => {
    // The replay lookup and the in-transaction read each consume one stored row.
    const mockStoredTwice = (row: DistributionLedgerRecord) => skillDistribution.findUnique.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
    const input = {
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "b".repeat(64),
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-collision",
      actorId: "actor-1",
      origin: "api:rollback" as const,
      reason: "Known-good release",
    };
    mockStoredTwice(record({ origin: "api", idempotency_key: input.idempotencyKey }));

    await expect(repository.requestRollback(input)).rejects.toBeInstanceOf(ConflictException);

    mockStoredTwice(record({
      origin: "api:rollback",
      release_id: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      base_observed_hash: "b".repeat(64),
      expected_hash: "a".repeat(64),
      idempotency_key: input.idempotencyKey,
    }));
    const staleAudit = { metadata: JSON.stringify({ reason: "Different reason" }), created_at: new Date("2026-08-18T12:00:00.000Z") };
    auditLog.findFirst.mockResolvedValueOnce(staleAudit).mockResolvedValueOnce(staleAudit);

    await expect(repository.requestRollback(input)).rejects.toBeInstanceOf(ConflictException);

    mockStoredTwice(record({
      origin: "api:rollback",
      release_id: "release-2",
      idempotency_key: input.idempotencyKey,
    }));
    await expect(repository.requestRollback(input)).rejects.toBeInstanceOf(ConflictException);

    mockStoredTwice(record({
      origin: "api:rollback",
      release_id: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      base_observed_hash: "c".repeat(64),
      expected_hash: "d".repeat(64),
      idempotency_key: input.idempotencyKey,
    }));
    await expect(repository.requestRollback(input)).rejects.toBeInstanceOf(ConflictException);
    expect(skillDistribution.create).not.toHaveBeenCalled();
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("returns conflict after a rollback idempotency P2002 when the recovered fingerprint differs", async () => {
    prisma.$transaction.mockRejectedValueOnce({ code: "P2002" });
    skillDistribution.findUnique.mockResolvedValue(record({
      origin: "api:rollback",
      release_id: "release-2",
      idempotency_key: "rollback-race",
    }));

    await expect(repository.requestRollback({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "b".repeat(64),
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-race",
      actorId: "actor-1",
      origin: "api:rollback",
      reason: "Known-good release",
    })).rejects.toBeInstanceOf(ConflictException);
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("blocks a target that is not the applied distribution predecessor", async () => {
    skillDistribution.findUnique.mockResolvedValue(null);
    skillDistribution.findFirst.mockResolvedValue(record({
      status: "applied",
      release_id: "release-1",
      previous_release_id: "release-0",
      observed_hash: "a".repeat(64),
    }));

    await expect(repository.requestRollback({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "rollback-forward",
      actorId: "actor-1",
      origin: "api:rollback",
      reason: "Not a predecessor",
    })).resolves.toMatchObject({ outcome: "conflict" });
    expect(skillDistribution.create).not.toHaveBeenCalled();
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("records a rollback completion audit only after matching hash evidence", async () => {
    skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
    skillDistribution.updateMany.mockResolvedValue({ count: 1 });
    skillDistribution.findUnique.mockResolvedValue(record({
      origin: "api:rollback",
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
    }));

    await repository.complete("distribution-1", "b".repeat(64), "actor-1");

    expect(auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      action: "SKILL_DISTRIBUTION_ROLLBACK_APPLIED",
      entity_id: "distribution-1",
      user_id: "actor-1",
      tenant_id: "tenant-1",
      tenant_type: "enterprise",
    }) }));
  });

  it("does not apply a rollback whose target release is no longer approved", async () => {
    skillDistribution.updateMany.mockResolvedValue({ count: 0 });
    skillDistribution.findUnique.mockResolvedValue(record({
      origin: "api:rollback",
      status: "pending",
      observed_hash: null,
    }));

    await expect(repository.complete("distribution-1", "b".repeat(64), "actor-1"))
      .rejects.toBeInstanceOf(ConflictException);

    expect(skillDistribution.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        release: { is: { status: "approved" } },
      }),
    }));
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("records rollback failure audit while retaining the previous release", async () => {
    skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
    skillDistribution.updateMany.mockResolvedValue({ count: 1 });
    skillDistribution.findUnique.mockResolvedValue(record({
      origin: "api:rollback",
      status: "failed",
      failed_at: new Date("2026-08-18T12:01:00.000Z"),
      failed_by: "actor-1",
      failure_code: "RUNTIME_WRITE_FAILED",
      failure_diagnostic: "runtime rejected content",
    }));

    const result = await repository.fail("distribution-1", "RUNTIME_WRITE_FAILED", "runtime rejected content", "actor-1");

    expect(result.previous_release_id).toBe("release-1");
    expect(auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      action: "SKILL_DISTRIBUTION_ROLLBACK_FAILED",
      entity_id: "distribution-1",
      user_id: "actor-1",
      tenant_id: "tenant-1",
      tenant_type: "enterprise",
    }) }));
  });

  it("cannot complete a pending row when the atomic expected-hash guard misses", async () => {
    skillDistribution.updateMany.mockResolvedValue({ count: 0 });
    skillDistribution.findUnique.mockResolvedValue(record());

    await expect(repository.complete("distribution-1", "c".repeat(64), "actor-1"))
      .rejects.toBeInstanceOf(ConflictException);
  });

  it("persists failure metadata on the existing row instead of replacing its previous release", async () => {
    const failed = record({
      status: "failed",
      failure_code: "RUNTIME_WRITE_FAILED",
      failure_diagnostic: "runtime rejected content",
      failed_at: new Date("2026-08-18T12:01:00.000Z"),
      failed_by: "actor-1",
    });
    skillDistribution.updateMany.mockResolvedValue({ count: 1 });
    skillDistribution.findUnique.mockResolvedValue(failed);

    const result = await repository.fail("distribution-1", "RUNTIME_WRITE_FAILED", "runtime rejected content", "actor-1");

    expect(result.previous_release_id).toBe("release-1");
    expect(skillDistribution.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "distribution-1", status: "pending" },
      data: expect.objectContaining({ status: "failed", failure_code: "RUNTIME_WRITE_FAILED" }),
    }));
  });

  it("serializes request evaluation under the runtime-target advisory lock", async () => {
    skillDistribution.findUnique.mockResolvedValue(record());

    await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "release-1",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-lock",
      actorId: "actor-1",
      origin: "api",
    });

    expect(transaction.$queryRaw).toHaveBeenCalledTimes(1);
    expect(transaction.$queryRaw.mock.calls[0][1]).toBe("skill-1:codex:actor-1:workspace:/repo");
    expect(transaction.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      skillDistribution.findUnique.mock.invocationCallOrder[0],
    );
  });

  it("recovers the original record after a concurrent idempotency P2002", async () => {
    prisma.$transaction.mockRejectedValueOnce({ code: "P2002" });
    skillDistribution.findUnique.mockResolvedValue(record({ status: "applied", observed_hash: "b".repeat(64) }));

    const result = await repository.request({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: "release-1",
      baseObservedHash: "a".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "request-race",
      actorId: "actor-1",
      origin: "api",
    });

    expect(result).toMatchObject({ outcome: "applied", distribution: { id: "distribution-1" } });
    expect(skillDistribution.findUnique).toHaveBeenCalledWith({
      where: { skill_id_idempotency_key: { skill_id: "skill-1", idempotency_key: "request-race" } },
    });
  });

  it("completes a pending record only through the matching atomic state guard", async () => {
    const applied = record({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
    });
    skillDistribution.updateMany.mockResolvedValue({ count: 1 });
    skillDistribution.findUnique.mockResolvedValue(applied);

    const result = await repository.complete("distribution-1", "b".repeat(64), "actor-1");

    expect(result.status).toBe("applied");
    expect(skillDistribution.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "distribution-1",
        status: "pending",
        expected_hash: "b".repeat(64),
        release: { is: { status: "approved" } },
        origin: { not: "api:export" },
      },
      data: expect.objectContaining({ status: "applied", observed_hash: "b".repeat(64), applied_by: "actor-1" }),
    }));
  });

  it("records adapter runtime version and verification timestamp only on the successful transition", async () => {
    const applied = record({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
    });
    skillDistribution.updateMany.mockResolvedValue({ count: 1 });
    skillDistribution.findUnique.mockResolvedValue(applied);

    await repository.complete("distribution-1", "b".repeat(64), "actor-1", {
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-08-18T12:01:00.000Z",
    });

    expect(auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      action: "SKILL_DISTRIBUTION_SUCCEEDED",
      entity_id: "distribution-1",
      user_id: "actor-1",
    }) }));
    expect(JSON.parse(auditLog.create.mock.calls[0][0].data.metadata)).toMatchObject({
      operation_id: "distribution-1",
      runtime: "codex",
      observed_hash: "b".repeat(64),
      runtime_version: "1.0.0",
      verified_at: "2026-08-18T12:01:00.000Z",
      status: "succeeded",
    });
  });

  describe("installKind and origin in the success audit", () => {
    const appliedRecord = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
      ...overrides,
    });
    const receipt = {
      releaseId: "release-2",
      canonicalHash: "b".repeat(64),
      packageSource: "npm:allye-pi",
      packageVersion: "1.7.1",
      packageManifestDigest: "c".repeat(64),
      packageContentDigest: "d".repeat(64),
      layoutIdentity: "pi:extensions+skills/v1",
    };
    const metadataOf = () => JSON.parse(auditLog.create.mock.calls[0][0].data.metadata) as Record<string, unknown>;

    beforeEach(() => {
      skillDistribution.updateMany.mockResolvedValue({ count: 1 });
      skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
    });

    it("records installKind directory and the row origin in the same transaction", async () => {
      skillDistribution.findUnique.mockResolvedValue(appliedRecord({ runtime: "pi", origin: "api" }));

      await repository.complete("distribution-1", "b".repeat(64), "actor-1", {
        runtimeVersion: "0.84.1",
        verifiedAt: "2026-08-18T12:01:00.000Z",
        installKind: "directory",
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(metadataOf()).toMatchObject({ runtime: "pi", origin: "api", install_kind: "directory" });
      expect(metadataOf()).not.toHaveProperty("pi_package");
    });

    it("records installKind pi-package with its receipt", async () => {
      skillDistribution.findUnique.mockResolvedValue(appliedRecord({ runtime: "pi", origin: "api:rollback" }));

      await repository.complete("distribution-1", "b".repeat(64), "actor-1", {
        runtimeVersion: "0.84.1",
        verifiedAt: "2026-08-18T12:01:00.000Z",
        piPackage: receipt,
        installKind: "pi-package",
      });

      expect(metadataOf()).toMatchObject({ origin: "api:rollback", install_kind: "pi-package", pi_package: receipt });
    });

    it("records installKind null when a non-pi completion omits it", async () => {
      skillDistribution.findUnique.mockResolvedValue(appliedRecord());

      await repository.complete("distribution-1", "b".repeat(64), "actor-1", {
        runtimeVersion: "1.0.0",
        verifiedAt: "2026-08-18T12:01:00.000Z",
      });

      expect(metadataOf()).toMatchObject({ runtime: "codex", origin: "api", install_kind: null });
    });

    const auditEntry = (metadata: Record<string, unknown>) => ({ metadata: JSON.stringify({
      release_id: "release-2",
      observed_hash: "b".repeat(64),
      runtime_version: "0.84.1",
      verified_at: "2026-08-18T12:01:00.000Z",
      ...metadata,
    }) });

    it("reads a pi directory install as evidence without a receipt", async () => {
      auditLog.findFirst.mockResolvedValue(auditEntry({ runtime: "pi", install_kind: "directory" }));

      await expect(repository.findEvidence("distribution-1")).resolves.toEqual({
        runtime: "pi",
        releaseId: "release-2",
        observedHash: "b".repeat(64),
        runtimeVersion: "0.84.1",
        verifiedAt: "2026-08-18T12:01:00.000Z",
        installKind: "directory",
      });
    });

    it.each([
      ["pi without installKind or receipt", { runtime: "pi" }],
      ["pi-package without receipt", { runtime: "pi", install_kind: "pi-package" }],
      ["directory carrying a receipt", { runtime: "pi", install_kind: "directory", pi_package: receipt }],
      ["an unknown installKind", { runtime: "codex", install_kind: "tarball" }],
    ])("rejects evidence for %s", async (_name, metadata) => {
      auditLog.findFirst.mockResolvedValue(auditEntry(metadata));

      await expect(repository.findEvidence("distribution-1")).resolves.toBeUndefined();
    });

    it("reads pi-package evidence with its receipt and installKind", async () => {
      auditLog.findFirst.mockResolvedValue(auditEntry({ runtime: "pi", install_kind: "pi-package", pi_package: receipt }));

      await expect(repository.findEvidence("distribution-1")).resolves.toMatchObject({ installKind: "pi-package", piPackage: receipt });
    });
  });

  it("returns the already-applied record on a repeat matching completion without a second transition", async () => {
    const applied = record({
      status: "applied",
      observed_hash: "b".repeat(64),
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      applied_by: "actor-1",
    });
    skillDistribution.updateMany.mockResolvedValue({ count: 0 });
    skillDistribution.findUnique.mockResolvedValue(applied);

    await expect(repository.complete("distribution-1", "b".repeat(64), "actor-1"))
      .resolves.toMatchObject({ status: "applied", observed_hash: "b".repeat(64) });
  });

  it("returns the already-failed record on a repeat failure without replacing evidence", async () => {
    const failed = record({
      status: "failed",
      failure_code: "RUNTIME_WRITE_FAILED",
      failure_diagnostic: "runtime rejected content",
      failed_at: new Date("2026-08-18T12:01:00.000Z"),
      failed_by: "actor-1",
    });
    skillDistribution.updateMany.mockResolvedValue({ count: 0 });
    skillDistribution.findUnique.mockResolvedValue(failed);

    await expect(repository.fail("distribution-1", "DIFFERENT_FAILURE", "different diagnostic", "actor-2"))
      .resolves.toMatchObject({
        status: "failed",
        failure_code: "RUNTIME_WRITE_FAILED",
        failure_diagnostic: "runtime rejected content",
      });
  });

  describe("ledger keyed by requested_by (D-12)", () => {
    const base = {
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: null,
      baseObservedHash: "b".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "key-1",
      actorId: "actor-1",
      origin: "api",
    };
    const applied = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
      id: "applied-1",
      status: "applied",
      release_id: "release-2",
      previous_release_id: "release-1",
      observed_hash: "b".repeat(64),
      idempotency_key: "old-key",
      ...overrides,
    });

    it("looks up the active row for the requesting user only, so another user's row never gives noop", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(null);
      skillDistribution.create.mockResolvedValue(record({ requested_by: "actor-2" }));

      const result = await repository.request({ ...base, actorId: "actor-2" });

      expect(result).toMatchObject({ outcome: "pending" });
      expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ requested_by: "actor-2", status: "applied" }),
      }));
      expect(transaction.$queryRaw.mock.calls[0][1]).toBe("skill-1:codex:actor-2:workspace:/repo");
    });

    it("scopes the export active lookup to the requesting user too", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(null);
      skillDistribution.create.mockResolvedValue(record({ origin: "api:export" }));

      await repository.request({ ...base, runtime: "claude", origin: "api:export" });

      expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ origin: "api:export", requested_by: "actor-1" }),
      }));
    });

    it("still returns noop for a plain request when the caller holds the applied row for the release", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(applied());

      await expect(repository.request(base)).resolves.toMatchObject({ outcome: "noop" });
      expect(skillDistribution.create).not.toHaveBeenCalled();
    });
  });

  describe("reinstall (D-04, D-14, D-18)", () => {
    const missing = { observedLocalState: "missing" as const };
    const modifiedHash = "e".repeat(64);
    const modified = { observedLocalState: "modified" as const, observedLocalHash: modifiedHash };
    const reinstallInput = (overrides: Record<string, unknown> = {}) => ({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      target: "workspace:/repo",
      baseReleaseId: null,
      baseObservedHash: "b".repeat(64),
      expectedHash: "b".repeat(64),
      idempotencyKey: "reinstall-1",
      actorId: "actor-1",
      origin: "api",
      reinstall: missing,
      ...overrides,
    });
    const rowR = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
      id: "row-r",
      status: "applied",
      release_id: "release-2",
      previous_release_id: "release-1",
      observed_hash: "b".repeat(64),
      idempotency_key: "old-key",
      ...overrides,
    });

    beforeEach(() => {
      skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.create.mockImplementation(async ({ data }: { data: Partial<DistributionLedgerRecord> }) => record({ id: "new-row", ...data }));
    });

    it("inserts a same-release api:reinstall row keeping R's predecessor and never mutates R (missing)", async () => {
      skillDistribution.findFirst.mockResolvedValue(rowR());

      const result = await repository.request(reinstallInput());

      expect(result).toMatchObject({ outcome: "pending", distribution: { id: "new-row", origin: "api:reinstall" } });
      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        release_id: "release-2",
        previous_release_id: "release-1",
        base_observed_hash: "b".repeat(64),
        expected_hash: "b".repeat(64),
        origin: "api:reinstall",
        requested_by: "actor-1",
        status: "pending",
      }) });
      expect(skillDistribution.updateMany).not.toHaveBeenCalled();
      const audit = auditLog.create.mock.calls[0][0].data;
      expect(audit).toMatchObject({ action: "SKILL_DISTRIBUTION_REINSTALL_REQUESTED", entity: "skill_distribution", entity_id: "new-row", user_id: "actor-1", tenant_id: "tenant-1" });
      expect(JSON.parse(audit.metadata)).toEqual({
        observedLocalState: "missing",
        priorDistributionId: "row-r",
        distributionId: "new-row",
        releaseId: "release-2",
        runtime: "codex",
        target: "workspace:/repo",
      });
    });

    it("uses the observed local hash as base and audit evidence for modified, with R's release as previous on a newer release", async () => {
      skillDistribution.findFirst.mockResolvedValue(rowR({ release_id: "release-1", previous_release_id: "release-0" }));

      await repository.request(reinstallInput({ reinstall: modified, baseObservedHash: modifiedHash, idempotencyKey: "reinstall-2" }));

      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        release_id: "release-2",
        previous_release_id: "release-1",
        base_observed_hash: modifiedHash,
        origin: "api:reinstall",
      }) });
      expect(JSON.parse(auditLog.create.mock.calls[0][0].data.metadata)).toMatchObject({
        observedLocalState: "modified",
        observedLocalHash: modifiedHash,
        priorDistributionId: "row-r",
      });
    });

    it("keeps a null predecessor when R was an initial row of the same release", async () => {
      skillDistribution.findFirst.mockResolvedValue(rowR({ previous_release_id: null }));

      await repository.request(reinstallInput());

      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ previous_release_id: null, origin: "api:reinstall" }) });
    });

    it("falls back to an ordinary api row with no audit and no 409 for missing without an applied row", async () => {
      skillDistribution.findFirst.mockResolvedValue(null);

      const result = await repository.request(reinstallInput());

      expect(result).toMatchObject({ outcome: "pending", reinstallFallback: true, distribution: { origin: "api" } });
      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ origin: "api", previous_release_id: null, base_observed_hash: "b".repeat(64) }) });
      expect(auditLog.create).not.toHaveBeenCalled();
    });

    it("falls back for modified and still audits it with a null prior row and the observed hash", async () => {
      skillDistribution.findFirst.mockResolvedValue(null);

      const result = await repository.request(reinstallInput({ reinstall: modified, baseObservedHash: modifiedHash }));

      expect(result).toMatchObject({ outcome: "pending", reinstallFallback: true, distribution: { origin: "api" } });
      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ base_observed_hash: modifiedHash }) });
      expect(JSON.parse(auditLog.create.mock.calls[0][0].data.metadata)).toMatchObject({
        observedLocalState: "modified",
        observedLocalHash: modifiedHash,
        priorDistributionId: null,
        distributionId: "new-row",
      });
    });

    it("leaves no new row when the reinstall audit write fails: the row is created inside the same transaction", async () => {
      skillDistribution.findFirst.mockResolvedValue(rowR());
      let insideTransaction = false;
      let createdInside = false;
      prisma.$transaction.mockImplementationOnce(async (callback: (tx: typeof transaction) => Promise<unknown>) => {
        insideTransaction = true;
        try {
          return await callback(transaction);
        } finally {
          insideTransaction = false;
        }
      });
      skillDistribution.create.mockImplementationOnce(async ({ data }: { data: Partial<DistributionLedgerRecord> }) => {
        createdInside = insideTransaction;
        return record({ id: "new-row", ...data });
      });
      auditLog.create.mockRejectedValueOnce(new Error("audit store down"));

      await expect(repository.request(reinstallInput())).rejects.toThrow("audit store down");

      expect(createdInside).toBe(true);
      expect(skillDistribution.create.mock.invocationCallOrder[0]).toBeLessThan(auditLog.create.mock.invocationCallOrder[0]);
    });

    it("never bypasses noop or the base check for a plain request while the caller holds an applied row", async () => {
      skillDistribution.findFirst.mockResolvedValue(rowR());

      await expect(repository.request(reinstallInput({ reinstall: undefined }))).resolves.toMatchObject({ outcome: "noop" });
      expect(skillDistribution.create).not.toHaveBeenCalled();
      expect(auditLog.create).not.toHaveBeenCalled();
    });

    describe("replay (D-18, AC-10)", () => {
      const stored = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
        id: "stored-1",
        idempotency_key: "reinstall-1",
        origin: "api:reinstall",
        release_id: "release-2",
        previous_release_id: "release-1",
        base_observed_hash: "b".repeat(64),
        expected_hash: "b".repeat(64),
        ...overrides,
      });

      it("returns the api:reinstall row of a newer release created over a release N row", async () => {
        skillDistribution.findUnique.mockResolvedValue(stored({ previous_release_id: "release-1" }));

        await expect(repository.request(reinstallInput())).resolves.toMatchObject({ outcome: "pending", distribution: { id: "stored-1" } });
        expect(skillDistribution.create).not.toHaveBeenCalled();
        expect(auditLog.create).not.toHaveBeenCalled();
      });

      it("returns a same-release api:reinstall row whose previous_release_id is not null", async () => {
        skillDistribution.findUnique.mockResolvedValue(stored({ previous_release_id: "release-0" }));

        await expect(repository.request(reinstallInput())).resolves.toMatchObject({ distribution: { id: "stored-1" } });
      });

      it("returns an ordinary fallback row that was applied after the first call", async () => {
        skillDistribution.findUnique.mockResolvedValue(stored({ origin: "api", previous_release_id: null, status: "applied", observed_hash: "b".repeat(64) }));

        await expect(repository.request(reinstallInput())).resolves.toMatchObject({ outcome: "applied", distribution: { id: "stored-1" } });
      });

      it.each([
        ["a modified replay of a missing row", { reinstall: modified, baseObservedHash: modifiedHash }, {}],
        ["a different observedLocalHash", { reinstall: { observedLocalState: "modified", observedLocalHash: "f".repeat(64) }, baseObservedHash: "f".repeat(64) }, { base_observed_hash: modifiedHash }],
        ["a different runtime", { runtime: "claude" }, {}],
        ["a different target", { target: "workspace:/other" }, {}],
        ["a different release", { releaseId: "release-3" }, {}],
        ["a different requester", { actorId: "actor-2" }, {}],
      ])("rejects %s with the idempotency conflict error", async (_name, inputOverrides, rowOverrides) => {
        skillDistribution.findUnique.mockResolvedValue(stored(rowOverrides as Partial<DistributionLedgerRecord>));

        await expect(repository.request(reinstallInput(inputOverrides))).rejects.toBeInstanceOf(ConflictException);
        expect(skillDistribution.create).not.toHaveBeenCalled();
      });

      it("compares previous_release_id only with a baseReleaseId the request sends", async () => {
        skillDistribution.findUnique.mockResolvedValue(stored({ origin: "api", previous_release_id: "release-1" }));
        await expect(repository.request(reinstallInput({ reinstall: undefined }))).resolves.toMatchObject({ distribution: { id: "stored-1" } });

        skillDistribution.findUnique.mockResolvedValue(stored({ origin: "api", previous_release_id: "release-1" }));
        await expect(repository.request(reinstallInput({ reinstall: undefined, baseReleaseId: "release-9", baseObservedHash: "a".repeat(64) }))).rejects.toBeInstanceOf(ConflictException);
      });
    });
  });

  describe("rollback ledger owner (D-33)", () => {
    const rollbackInput = (overrides: Record<string, unknown> = {}) => ({
      runtimeVersion: "1.0.0",
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "codex",
      target: "workspace:/repo",
      baseObservedHash: "b".repeat(64),
      expectedHash: "a".repeat(64),
      idempotencyKey: "rollback-owner-1",
      actorId: "admin-1",
      requestedBy: "member-1",
      origin: "api:rollback" as const,
      reason: "restore",
      ...overrides,
    });
    const ownerRow = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
      id: "owner-row",
      status: "applied",
      release_id: "release-2",
      previous_release_id: "release-1",
      observed_hash: "b".repeat(64),
      requested_by: "member-1",
      ...overrides,
    });

    it("locks the owner's ledger, creates the row for the owner and audits actor and ledger owner", async () => {
      skill.findUnique.mockResolvedValue({ tenant_id: "tenant-1", tenant: { type: "enterprise" } });
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(ownerRow());
      skillDistribution.create.mockImplementation(async ({ data }: { data: Partial<DistributionLedgerRecord> }) => record({ id: "rb-1", ...data }));

      const result = await repository.requestRollback(rollbackInput());

      expect(result).toMatchObject({ outcome: "pending", distribution: { requested_by: "member-1", origin: "api:rollback" } });
      expect(transaction.$queryRaw.mock.calls[0][1]).toBe("skill-1:codex:member-1:workspace:/repo");
      expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ requested_by: "member-1", status: "applied" }),
      }));
      expect(skillDistribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ requested_by: "member-1", previous_release_id: "release-2" }) });
      const audit = auditLog.create.mock.calls[0][0].data;
      expect(audit.user_id).toBe("admin-1");
      expect(JSON.parse(audit.metadata)).toMatchObject({ actor_id: "admin-1", ledger_owner_id: "member-1", status: "pending" });
    });

    it("defaults the owner to the actor so single-user rollbacks keep today's behaviour", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(null);
      skillDistribution.findMany.mockResolvedValue([]);

      await repository.requestRollback(rollbackInput({ requestedBy: undefined, actorId: "actor-1" }));

      expect(transaction.$queryRaw.mock.calls[0][1]).toBe("skill-1:codex:actor-1:workspace:/repo");
    });

    it("re-reads the owner's latest applied row inside the lock and returns the rollback conflict when it changed (AC-23)", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      // The owner lookup saw release-2 as latest; by the time the lock is held the owner applied release-3.
      skillDistribution.findFirst
        .mockResolvedValueOnce({ requested_by: "member-1" })
        .mockResolvedValueOnce(ownerRow({ id: "owner-row-3", release_id: "release-3", previous_release_id: "release-2" }));

      const result = await repository.requestRollback(rollbackInput({ actorId: "member-1", requestedBy: undefined }));

      expect(result).toMatchObject({ outcome: "conflict", distribution: { id: "owner-row-3" } });
      expect(skillDistribution.create).not.toHaveBeenCalled();
      expect(auditLog.create).not.toHaveBeenCalled();
      expect(transaction.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(skillDistribution.findFirst.mock.invocationCallOrder[1]);
    });

    it("rejects a distributionId that is not an applied row on the target with 400 naming it, before any lock or row", async () => {
      skillDistribution.findFirst.mockResolvedValue(null);

      const error = await repository.requestRollback(rollbackInput({ requestedBy: undefined, distributionId: "row-9" })).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("distributionId");
      expect(transaction.$queryRaw).not.toHaveBeenCalled();
      expect(skillDistribution.create).not.toHaveBeenCalled();
    });

    it("rejects an ambiguous ledger with 409 LEDGER_OWNER_REQUIRED, before any lock or row", async () => {
      skillDistribution.findFirst.mockResolvedValue(null);
      skillDistribution.findMany.mockResolvedValue([{ requested_by: "member-1" }, { requested_by: "member-2" }]);

      const error = await repository.requestRollback(rollbackInput({ requestedBy: undefined })).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({ code: "LEDGER_OWNER_REQUIRED" });
      expect(transaction.$queryRaw).not.toHaveBeenCalled();
      expect(skillDistribution.create).not.toHaveBeenCalled();
    });

    it("returns the rollback conflict when the owner no longer has an applied row inside the lock", async () => {
      skillDistribution.findUnique.mockResolvedValue(null);
      skillDistribution.findFirst.mockResolvedValue(null);

      await expect(repository.requestRollback(rollbackInput())).resolves.toMatchObject({ outcome: "conflict", distribution: null });
      expect(skillDistribution.create).not.toHaveBeenCalled();
    });

    it("rejects a rollback replay that resolves to a different ledger owner", async () => {
      skillDistribution.findUnique.mockResolvedValue(record({
        origin: "api:rollback",
        release_id: "release-1",
        base_observed_hash: "b".repeat(64),
        expected_hash: "a".repeat(64),
        idempotency_key: "rollback-owner-1",
        requested_by: "member-2",
      }));

      await expect(repository.requestRollback(rollbackInput())).rejects.toBeInstanceOf(ConflictException);
    });

    describe("unique-violation recovery after a replayed owner (AC-25)", () => {
      const rollbackAudit = (overrides: Record<string, unknown> = {}) => ({
        metadata: JSON.stringify({
          actor_id: "admin-1", source: "api:rollback", from_release_id: "release-2", target_release_id: "release-1",
          target: "workspace:/repo", reason: "restore", status: "pending", ...overrides,
        }),
        created_at: new Date("2026-08-18T12:00:00.000Z"),
      });
      const stored = (overrides: Partial<DistributionLedgerRecord> = {}) => record({
        id: "rb-original", origin: "api:rollback", release_id: "release-1", previous_release_id: "release-2",
        base_observed_hash: "b".repeat(64), expected_hash: "a".repeat(64), idempotency_key: "rollback-owner-1",
        requested_by: "member-1", ...overrides,
      });
      const raceOnCreate = (afterRace: DistributionLedgerRecord) => {
        // 1: replay lookup sees the row; 2: in-transaction read misses; create loses the race; 3: recovery read.
        skillDistribution.findUnique.mockResolvedValueOnce(stored()).mockResolvedValueOnce(null).mockResolvedValueOnce(afterRace);
        skillDistribution.findFirst.mockResolvedValue(ownerRow());
        skillDistribution.create.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
        auditLog.findFirst.mockResolvedValue(rollbackAudit());
      };

      it("returns the original row for the replaying actor, re-running the rollback checks with the stored owner and never resolving the owner again", async () => {
        raceOnCreate(stored());
        skillDistribution.findMany.mockResolvedValue([{ requested_by: "member-1" }, { requested_by: "member-2" }]);

        const result = await repository.requestRollback(rollbackInput({ requestedBy: undefined }));

        expect(result).toMatchObject({ outcome: "pending", distribution: { id: "rb-original", requested_by: "member-1" }, audit: { actorId: "admin-1", reason: "restore" } });
        expect(skillDistribution.findMany).not.toHaveBeenCalled();
        expect(transaction.$queryRaw.mock.calls[0][1]).toBe("skill-1:codex:member-1:workspace:/repo");
      });

      it("answers the idempotency conflict when the recovered row belongs to another ledger owner", async () => {
        raceOnCreate(stored({ requested_by: "member-2" }));

        const error = await repository.requestRollback(rollbackInput({ requestedBy: undefined })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain("Idempotency key");
      });

      it("answers the idempotency conflict when the recovered row has a different fingerprint", async () => {
        raceOnCreate(stored({ base_observed_hash: "c".repeat(64) }));

        const error = await repository.requestRollback(rollbackInput({ requestedBy: undefined })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain("Idempotency key");
      });
    });

    describe("resolveRollbackOwner", () => {
      const lookup = { skillId: "skill-1", runtime: "codex", target: "workspace:/repo", callerId: "admin-1" };

      it("uses a named requestedBy without reading the ledger", async () => {
        await expect(repository.resolveRollbackOwner({ ...lookup, requestedBy: "member-2" })).resolves.toEqual({ outcome: "owner", ownerId: "member-2" });
        expect(skillDistribution.findFirst).not.toHaveBeenCalled();
      });

      it("uses the requested_by of a distributionId that is an applied row on skill, runtime and target", async () => {
        skillDistribution.findFirst.mockResolvedValue({ requested_by: "member-2" });

        await expect(repository.resolveRollbackOwner({ ...lookup, distributionId: "row-9" })).resolves.toEqual({ outcome: "owner", ownerId: "member-2" });
        expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
          where: { id: "row-9", skill_id: "skill-1", runtime: "codex", target: "workspace:/repo", status: "applied" },
        }));
      });

      it("reports an invalid distributionId that is not an applied row on the target", async () => {
        skillDistribution.findFirst.mockResolvedValue(null);

        await expect(repository.resolveRollbackOwner({ ...lookup, distributionId: "row-9" })).resolves.toEqual({ outcome: "invalid_distribution" });
      });

      it("prefers the caller when the caller holds an applied row, even if another user's row is the latest", async () => {
        skillDistribution.findFirst.mockResolvedValue({ requested_by: "admin-1" });

        await expect(repository.resolveRollbackOwner(lookup)).resolves.toEqual({ outcome: "owner", ownerId: "admin-1" });
        expect(skillDistribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ requested_by: "admin-1", status: "applied" }),
        }));
      });

      it("picks the only user holding an applied row when the caller has none", async () => {
        skillDistribution.findFirst.mockResolvedValue(null);
        skillDistribution.findMany.mockResolvedValue([{ requested_by: "member-1" }]);

        await expect(repository.resolveRollbackOwner(lookup)).resolves.toEqual({ outcome: "owner", ownerId: "member-1" });
      });

      it("reports an ambiguous ledger when several users hold applied rows and the caller none", async () => {
        skillDistribution.findFirst.mockResolvedValue(null);
        skillDistribution.findMany.mockResolvedValue([{ requested_by: "member-1" }, { requested_by: "member-2" }]);

        await expect(repository.resolveRollbackOwner(lookup)).resolves.toEqual({ outcome: "ambiguous" });
      });

      it("falls back to the caller's own (empty) ledger when nobody holds an applied row", async () => {
        skillDistribution.findFirst.mockResolvedValue(null);
        skillDistribution.findMany.mockResolvedValue([]);

        await expect(repository.resolveRollbackOwner(lookup)).resolves.toEqual({ outcome: "owner", ownerId: "admin-1" });
      });
    });
  });

  describe("reinstall atomicity with a rolling-back fake transaction (AC-07, D-14)", () => {
    type FakeState = { rows: DistributionLedgerRecord[]; audits: Array<Record<string, any>> };
    const fakeDatabase = (seed: DistributionLedgerRecord[], failAudit: boolean) => {
      const state: FakeState = { rows: [...seed], audits: [] };
      const attempts: Array<{ client: "tx" | "root"; action: string }> = [];
      const client = (target: FakeState, kind: "tx" | "root") => ({
        skillDistribution: {
          findUnique: async ({ where }: any) => target.rows.find((row) =>
            row.skill_id === where.skill_id_idempotency_key.skill_id
            && row.idempotency_key === where.skill_id_idempotency_key.idempotency_key) ?? null,
          findFirst: async ({ where }: any) => target.rows
            .filter((row) => Object.entries(where).every(([key, value]) => typeof value === "object" || (row as any)[key] === value))
            .sort((a, b) => (b.applied_at?.getTime() ?? 0) - (a.applied_at?.getTime() ?? 0))[0] ?? null,
          create: async ({ data }: any) => {
            const row = record({ id: `new-${target.rows.length}`, ...data });
            target.rows.push(row);
            return row;
          },
        },
        auditLog: {
          create: async ({ data }: any) => {
            attempts.push({ client: kind, action: data.action });
            if (failAudit) throw new Error("audit store down");
            target.audits.push(data);
            return data;
          },
        },
        skill: { findUnique: async () => ({ tenant_id: "tenant-1", tenant: { type: "enterprise" } }) },
        $queryRaw: async () => [{ locked: true }],
      });
      const fakePrisma = {
        ...client(state, "root"),
        $transaction: async (callback: (tx: ReturnType<typeof client>) => Promise<unknown>) => {
          // Buffer every write; discard the buffer when the callback rejects.
          const staged: FakeState = { rows: [...state.rows], audits: [...state.audits] };
          const result = await callback(client(staged, "tx"));
          state.rows = staged.rows;
          state.audits = staged.audits;
          return result;
        },
      };
      return { state, attempts, repo: new SkillDistributionRepository(fakePrisma as unknown as PrismaService) };
    };
    const appliedR = record({
      id: "row-r", status: "applied", release_id: "release-2", previous_release_id: "release-1",
      observed_hash: "b".repeat(64), idempotency_key: "old-key", applied_at: new Date("2026-08-18T12:01:00.000Z"),
    });
    const modifiedHash = "e".repeat(64);
    const input = (overrides: Record<string, unknown> = {}) => ({
      runtimeVersion: "1.0.0",
      skillId: "skill-1", releaseId: "release-2", runtime: "codex", target: "workspace:/repo",
      baseReleaseId: null, baseObservedHash: "b".repeat(64), expectedHash: "b".repeat(64),
      idempotencyKey: "reinstall-atomic", actorId: "actor-1", origin: "api",
      reinstall: { observedLocalState: "missing" as const }, ...overrides,
    });

    it("commits the row and the audit together, the audit on the transaction client (positive control)", async () => {
      const { state, attempts, repo } = fakeDatabase([appliedR], false);

      await repo.request(input());

      expect(state.rows.map((row) => row.origin)).toEqual(["api", "api:reinstall"]);
      expect(state.audits.map((audit) => audit.action)).toEqual(["SKILL_DISTRIBUTION_REINSTALL_REQUESTED"]);
      expect(attempts).toEqual([{ client: "tx", action: "SKILL_DISTRIBUTION_REINSTALL_REQUESTED" }]);
    });

    it("leaves no api:reinstall row when the audit write fails, and R is untouched", async () => {
      const { state, attempts, repo } = fakeDatabase([appliedR], true);

      await expect(repo.request(input())).rejects.toThrow("audit store down");

      expect(state.rows).toEqual([appliedR]);
      expect(state.audits).toEqual([]);
      expect(attempts).toEqual([{ client: "tx", action: "SKILL_DISTRIBUTION_REINSTALL_REQUESTED" }]);
      // The row key is free again: a retry is not an idempotent replay of a ghost row.
      await expect(fakeDatabase([appliedR], false).repo.request(input())).resolves.toMatchObject({ outcome: "pending" });
    });

    it("leaves no ordinary fallback row when the modified reinstall audit write fails", async () => {
      const { state, attempts, repo } = fakeDatabase([], true);

      await expect(repo.request(input({
        reinstall: { observedLocalState: "modified", observedLocalHash: modifiedHash },
        baseObservedHash: modifiedHash,
      }))).rejects.toThrow("audit store down");

      expect(state.rows).toEqual([]);
      expect(state.audits).toEqual([]);
      expect(attempts).toEqual([{ client: "tx", action: "SKILL_DISTRIBUTION_REINSTALL_REQUESTED" }]);
    });

    it("keeps the fallback row for a missing reinstall, which writes no audit at all", async () => {
      const { state, attempts, repo } = fakeDatabase([], true);

      await expect(repo.request(input())).resolves.toMatchObject({ outcome: "pending", reinstallFallback: true });

      expect(state.rows).toHaveLength(1);
      expect(attempts).toEqual([]);
    });
  });
  describe("runtime_version on new rows and rollback replay (ALY-33.6, AC-25, AC-27, BR-10)", () => {
    type Row = DistributionLedgerRecord;
    const H1 = "a".repeat(64);
    const H2 = "b".repeat(64);
    const store = (seed: Row[] = []) => {
      const rows: Row[] = [...seed];
      const audits: Array<Record<string, any>> = [];
      let counter = 0;
      const matches = (row: any, where: Record<string, any> = {}) =>
        Object.entries(where).every(([key, value]) => {
          if (key === "skill_id_idempotency_key") return row.skill_id === value.skill_id && row.idempotency_key === value.idempotency_key;
          if (value && typeof value === "object") return true;
          return row[key] === value;
        });
      const byApplied = (a: Row, b: Row) => (b.applied_at?.getTime() ?? 0) - (a.applied_at?.getTime() ?? 0);
      const client: any = {
        skillDistribution: {
          findUnique: async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null,
          findFirst: async ({ where }: any) => rows.filter((row) => matches(row, where)).sort(byApplied)[0] ?? null,
          findMany: async ({ where, distinct, take }: any) => {
            let found = rows.filter((row) => matches(row, where));
            if (distinct?.includes("requested_by")) {
              found = [...new Map(found.map((row) => [row.requested_by, row])).values()].sort((a, b) => (a.requested_by < b.requested_by ? -1 : 1));
            }
            return take ? found.slice(0, take) : found;
          },
          create: async ({ data }: any) => {
            const row = record({ id: `new-${++counter}`, runtime_version: null, ...data });
            rows.push(row);
            return row;
          },
        },
        auditLog: {
          create: async ({ data }: any) => {
            audits.push({ ...data, created_at: new Date() });
            return data;
          },
          findFirst: async ({ where }: any) => audits.filter((entry) => matches(entry, where))[0] ?? null,
        },
        skill: { findUnique: async () => ({ tenant_id: "tenant-1", tenant: { type: "enterprise" } }) },
        $queryRaw: async () => [{ locked: true }],
      };
      client.$transaction = async (callback: (tx: any) => Promise<unknown>) => callback(client);
      return { rows, audits, repo: new SkillDistributionRepository(client as unknown as PrismaService) };
    };
    const appliedRow = (overrides: Partial<Row> = {}) => record({
      id: "applied-1",
      status: "applied",
      release_id: "release-2",
      previous_release_id: "release-1",
      expected_hash: H2,
      base_observed_hash: H1,
      observed_hash: H2,
      applied_at: new Date("2026-08-18T12:01:00.000Z"),
      idempotency_key: "old-key",
      requested_by: "actor-1",
      ...overrides,
    });
    const requestInput = (overrides: Record<string, unknown> = {}) => ({
      skillId: "skill-1", releaseId: "release-2", runtime: "codex", target: "workspace:/repo",
      baseReleaseId: null, baseObservedHash: H2, expectedHash: H2,
      idempotencyKey: "rv-key", actorId: "actor-1", origin: "api", runtimeVersion: "1.1.0", ...overrides,
    });

    describe("each row create stores runtime_version", () => {
      it("stores it on the initial request", async () => {
        const { rows, repo } = store();
        await repo.request(requestInput());
        expect(rows.map((row) => row.runtime_version)).toEqual(["1.1.0"]);
      });

      it("stores it on an update", async () => {
        const { rows, repo } = store([appliedRow({ release_id: "release-1", previous_release_id: null, expected_hash: H1, observed_hash: H1 })]);
        await repo.request(requestInput({ releaseId: "release-2", baseReleaseId: "release-1", baseObservedHash: H1, expectedHash: H2 }));
        expect(rows).toHaveLength(2);
        expect(rows[1]).toMatchObject({ status: "pending", runtime_version: "1.1.0" });
      });

      it("stores it on an export", async () => {
        const { rows, repo } = store();
        await repo.request(requestInput({ origin: "api:export", runtime: "claude", target: "claude:global" }));
        expect(rows[0]).toMatchObject({ origin: "api:export", runtime_version: "1.1.0" });
      });

      it("stores it on a reinstall over an active row", async () => {
        const { rows, repo } = store([appliedRow()]);
        await repo.request(requestInput({ reinstall: { observedLocalState: "missing" } }));
        expect(rows[1]).toMatchObject({ origin: "api:reinstall", runtime_version: "1.1.0" });
      });

      it("stores it on the reinstall fallback row", async () => {
        const { rows, repo } = store();
        await repo.request(requestInput({ reinstall: { observedLocalState: "missing" } }));
        expect(rows[0]).toMatchObject({ origin: "api", runtime_version: "1.1.0" });
      });

      it("stores it on a rollback row", async () => {
        const { rows, repo } = store([appliedRow({ requested_by: "member-1" })]);
        await repo.requestRollback({
          skillId: "skill-1", releaseId: "release-1", runtime: "codex", target: "workspace:/repo",
          baseObservedHash: H2, expectedHash: H1, idempotencyKey: "rb-rv", actorId: "admin-1", requestedBy: "member-1",
          origin: "api:rollback", reason: "restore", runtimeVersion: "1.1.0",
        } as any);
        expect(rows[1]).toMatchObject({ origin: "api:rollback", requested_by: "member-1", runtime_version: "1.1.0" });
      });
    });

    describe("runtime_version never takes part in idempotency matching (BR-10, AC-19)", () => {
      it.each(["1.0.0", null])("recognises a request row created under %p when the same caller replays under 1.1.0", async (created) => {
        const { rows, repo } = store();
        const first = await repo.request(requestInput({ runtimeVersion: "1.0.0" }));
        rows[0].runtime_version = created;
        const replay = await repo.request(requestInput({ runtimeVersion: "1.1.0" }));
        expect(replay).toMatchObject({ outcome: "pending", distribution: { id: (first as any).distribution.id } });
        expect(rows).toHaveLength(1);
      });

      it("recognises a rollback row created under 1.0.0 when the same caller replays under 1.1.0", async () => {
        const { rows, repo } = store([appliedRow({ requested_by: "admin-1" })]);
        const rollback = (runtimeVersion: string) => repo.requestRollback({
          skillId: "skill-1", releaseId: "release-1", runtime: "codex", target: "workspace:/repo",
          baseObservedHash: H2, expectedHash: H1, idempotencyKey: "rb-fp", actorId: "admin-1",
          origin: "api:rollback", reason: "restore", runtimeVersion,
        } as any);
        const first = await rollback("1.0.0");
        const replay = await rollback("1.1.0");
        expect(replay).toMatchObject({ outcome: "pending", distribution: { id: (first as any).distribution.id } });
        expect(rows).toHaveLength(2);
      });
    });

    describe("rollback replay finds the stored row before re-resolving the owner (AC-25, D-33)", () => {
      const rb = (overrides: Record<string, unknown> = {}) => ({
        skillId: "skill-1", releaseId: "release-1", runtime: "codex", target: "workspace:/repo",
        baseObservedHash: H2, expectedHash: H1, idempotencyKey: "K", actorId: "admin-1",
        origin: "api:rollback" as const, reason: "restore", runtimeVersion: "1.0.0", ...overrides,
      });
      const ownerRequired = (error: unknown) => {
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toMatchObject({ code: "LEDGER_OWNER_REQUIRED" });
      };
      const ambiguousAfterFirst = async () => {
        const fixture = store([appliedRow({ id: "m-applied", requested_by: "member-1" })]);
        const first = await fixture.repo.requestRollback(rb() as any);
        expect(first).toMatchObject({ outcome: "pending", distribution: { requested_by: "member-1" } });
        fixture.rows.push(appliedRow({ id: "n-applied", requested_by: "user-n", idempotency_key: "n-key" }));
        return { ...fixture, first: first as any };
      };

      it("returns the original row for the audit actor's owner-less replay once another user holds an applied row", async () => {
        const { rows, repo, first } = await ambiguousAfterFirst();
        const before = rows.length;

        const replay = await repo.requestRollback(rb() as any);

        expect(replay).toMatchObject({ outcome: "pending", distribution: { id: first.distribution.id, requested_by: "member-1" } });
        expect(rows).toHaveLength(before);
      });

      it("still raises LEDGER_OWNER_REQUIRED for a fresh owner-less key in that ledger (control)", async () => {
        const { repo } = await ambiguousAfterFirst();
        ownerRequired(await repo.requestRollback(rb({ idempotencyKey: "fresh" }) as any).catch((e: unknown) => e));
      });

      it.each([
        ["observed hash", { baseObservedHash: "c".repeat(64) }],
        ["target release", { releaseId: "release-9" }],
        ["reason", { reason: "another reason" }],
        ["runtime", { runtime: "claude" }],
        ["target", { target: "workspace:/other" }],
        ["expected hash", { expectedHash: "d".repeat(64) }],
      ])("answers a replay with a different %s with the idempotency conflict, not LEDGER_OWNER_REQUIRED", async (_name, overrides) => {
        const { repo } = await ambiguousAfterFirst();
        const error = await repo.requestRollback(rb(overrides) as any).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain("Idempotency key");
      });

      it("answers a replay naming a disagreeing requestedBy with the idempotency conflict", async () => {
        const { repo } = await ambiguousAfterFirst();
        const error = await repo.requestRollback(rb({ requestedBy: "user-n" }) as any).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain("Idempotency key");
      });

      it("accepts a replay naming the stored owner", async () => {
        const { repo, first } = await ambiguousAfterFirst();
        await expect(repo.requestRollback(rb({ requestedBy: "member-1" }) as any)).resolves.toMatchObject({ distribution: { id: first.distribution.id } });
      });

      it("answers a replay naming a distributionId owned by someone else with the idempotency conflict", async () => {
        const { repo } = await ambiguousAfterFirst();
        const error = await repo.requestRollback(rb({ distributionId: "n-applied" }) as any).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain("Idempotency key");
      });

      it.each([
        ["a named distributionId", { distributionId: "m-applied" }],
        ["an owner-less request", {}],
      ])("returns the original row when the replay names a distributionId that is no longer an applied row (first request: %s)", async (_name, firstSelector) => {
        const fixture = store([appliedRow({ id: "m-applied", requested_by: "member-1" })]);
        const first = (await fixture.repo.requestRollback(rb(firstSelector) as any)) as any;
        fixture.rows.push(appliedRow({ id: "n-applied", requested_by: "user-n", idempotency_key: "n-key" }));
        // The named row is superseded: it is no longer an applied row of the target.
        fixture.rows.find((row) => row.id === "m-applied")!.status = "failed";
        const before = fixture.rows.length;

        const replay = await fixture.repo.requestRollback(rb({ distributionId: "m-applied" }) as any);

        expect(replay).toMatchObject({ outcome: "pending", distribution: { id: first.distribution.id, requested_by: "member-1" } });
        expect(fixture.rows).toHaveLength(before);
      });

      it("keeps today's outcome for a user who is not the audit actor replaying an unscoped key: no row, no replay", async () => {
        const { rows, repo, first } = await ambiguousAfterFirst();
        const before = rows.length;

        const error = await repo.requestRollback(rb({ actorId: "admin-2" }) as any).catch((e: unknown) => e);

        ownerRequired(error);
        expect(rows).toHaveLength(before);
        expect(rows.find((row) => row.id === first.distribution.id)).toBeDefined();
      });
    });
  });
});
