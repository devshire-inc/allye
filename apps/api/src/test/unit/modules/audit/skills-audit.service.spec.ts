import { AuditService } from "../../../../modules/audit/audit.service.js";
import { AuditLogsRepository } from "../../../../modules/audit/infrastructure/audit-logs.repository.js";
import { AuditConfigRepository } from "../../../../modules/audit/infrastructure/audit-config.repository.js";
import { AuditCleanupService } from "../../../../modules/audit/services/audit-cleanup.service.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";

describe("AuditService Skill events", () => {
  const event = {
    actorId: "actor-1",
    resourceType: "skill_revision" as const,
    resourceId: "rev-1",
    action: "reject" as const,
    timestamp: "2026-08-27T12:00:00.000Z",
    scope: "team" as const,
    result: "failure" as const,
    channel: "api" as const,
    correlationId: "corr-1",
    requestId: "req-1",
    justification: "Missing review evidence",
    releaseId: "rev-1",
    digest: "a".repeat(64),
    tenantId: "tenant-1",
  };

  function service(repository: Record<string, jest.Mock>) {
    return new AuditService(
      repository as unknown as AuditLogsRepository,
      {
        findByTenant: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      } as unknown as AuditConfigRepository,
      { cleanupLogsForTenant: jest.fn() } as unknown as AuditCleanupService,
    );
  }

  it("persists a redacted canonical event through the existing AuditLog writer", async () => {
    const repository = { create: jest.fn().mockResolvedValue({ id: "log-1" }) };
    const result = await service(repository).recordSkillAuditEvent(event);
    expect(result).toEqual({ id: "log-1" });
    expect(repository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SKILL_REJECT",
        entity: "skill_revision",
        entity_id: "rev-1",
        user_id: "actor-1",
        metadata: expect.stringContaining("Missing review evidence"),
      }),
    );
    const dto = repository.create.mock.calls[0][0];
    expect(dto.new_values).toBeUndefined();
    expect(dto.old_values).toBeUndefined();
  });

  it("swallows audit persistence failures and never changes operation semantics", async () => {
    const repository = {
      create: jest.fn().mockRejectedValue(new Error("audit unavailable")),
    };
    jest.spyOn(LoggerService, "logError").mockImplementation(() => {});
    await expect(
      service(repository).recordSkillAuditEvent({
        ...event,
        result: "blocked",
        action: "block",
      }),
    ).resolves.toBeUndefined();
    expect(LoggerService.logError).toHaveBeenCalledWith(
      "Failed to record Skill audit event",
      expect.any(Object),
    );
  });
});
