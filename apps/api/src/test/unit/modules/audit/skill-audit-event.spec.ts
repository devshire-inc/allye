import {
  SKILL_AUDIT_ACTIONS,
  sanitizeSkillAuditEvent,
  toCreateAuditLogDto,
  type SkillAuditEvent,
} from "../../../../modules/audit/types/skill-audit-event.js";
import { AuditService } from "../../../../modules/audit/audit.service.js";
import { AuditLogsRepository } from "../../../../modules/audit/infrastructure/audit-logs.repository.js";
import { AuditCleanupService } from "../../../../modules/audit/services/audit-cleanup.service.js";
import { AuditConfigRepository } from "../../../../modules/audit/infrastructure/audit-config.repository.js";

describe("SkillAuditEvent contract", () => {
  const event: SkillAuditEvent = {
    actorId: "actor-1",
    resourceType: "skill_revision",
    resourceId: "revision-1",
    action: "approve",
    timestamp: "2026-08-27T12:00:00.000Z",
    scope: "team",
    result: "success",
    channel: "api",
    correlationId: "corr-1",
    requestId: "req-1",
    justification: "Approved after administrative review",
    releaseId: "revision-1",
    digest: "a".repeat(64),
  };

  it("exposes the complete canonical Skill audit action set", () => {
    expect(SKILL_AUDIT_ACTIONS).toEqual([
      "create",
      "update",
      "submit",
      "approve",
      "reject",
      "publish",
      "revoke",
      "distribute",
      "block",
      "trash",
    ]);
  });

  it("preserves the minimum event fields and decision metadata", () => {
    const sanitized = sanitizeSkillAuditEvent(event);
    expect(sanitized).toMatchObject({
      actorId: "actor-1",
      resourceType: "skill_revision",
      resourceId: "revision-1",
      action: "approve",
      timestamp: "2026-08-27T12:00:00.000Z",
      scope: "team",
      result: "success",
      channel: "api",
      correlationId: "corr-1",
      requestId: "req-1",
      justification: "Approved after administrative review",
      releaseId: "revision-1",
      digest: "a".repeat(64),
    });
  });

  it("drops content and secret-like fields before producing the AuditLog DTO", () => {
    const unsafe = {
      ...event,
      metadata: {
        content: "entire skill package",
        token: "bearer-secret",
        secret: "private-value",
        reason: "safe reason",
      },
      content: "entire skill package",
    } as SkillAuditEvent & Record<string, unknown>;

    const dto = toCreateAuditLogDto(unsafe);
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain("entire skill package");
    expect(serialized).not.toContain("bearer-secret");
    expect(serialized).not.toContain("private-value");
    expect(serialized).not.toMatch(/(?:content|token|secret)/i);
    expect(dto.metadata).toContain("safe reason");
  });

  it("redacts sensitive values in reason and justification, not only sensitive keys", () => {
    const sanitized = sanitizeSkillAuditEvent({
      ...event,
      reason: "Bearer super-secret-token token=abc123",
      justification: "secret=private-value",
    });
    expect(JSON.stringify(sanitized)).not.toContain("super-secret-token");
    expect(JSON.stringify(sanitized)).not.toContain("abc123");
    expect(JSON.stringify(sanitized)).not.toContain("private-value");
    expect(sanitized.reason).toContain("[REDACTED]");
    expect(sanitized.justification).toContain("[REDACTED]");
  });

  it("rejects timestamps that are not strict ISO-8601 values", () => {
    expect(() =>
      sanitizeSkillAuditEvent({ ...event, timestamp: "2026-08-27" }),
    ).toThrow("strict ISO-8601");
    expect(() =>
      sanitizeSkillAuditEvent({ ...event, timestamp: "not-a-timestamp" }),
    ).toThrow("strict ISO-8601");
  });

  it("rejects teamId outside team scope and preserves ownerId in the canonical projection", () => {
    expect(() =>
      sanitizeSkillAuditEvent({
        ...event,
        scope: "personal",
        teamId: "team-1",
      }),
    ).toThrow("teamId is only valid");
    expect(
      sanitizeSkillAuditEvent({ ...event, ownerId: "team-1" }).ownerId,
    ).toBe("team-1");
  });

  it("round-trips record -> AuditLog repository -> Skill event without losing metadata", async () => {
    const db = {
      auditLog: {
        create: jest.fn(async ({ data }: any) => ({
          id: "log-1",
          ...data,
          created_at: new Date(event.timestamp),
        })),
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    const repository = new AuditLogsRepository(db as any);
    const service = new AuditService(
      repository,
      {
        findByTenant: jest.fn().mockResolvedValue(null),
      } as unknown as AuditConfigRepository,
      { cleanupLogsForTenant: jest.fn() } as unknown as AuditCleanupService,
    );

    await service.recordSkillAuditEvent({
      ...event,
      tenantId: "tenant-1",
      teamId: "team-1",
      ownerId: "team-1",
    });
    const stored = db.auditLog.create.mock.calls[0][0].data;
    expect(typeof stored.metadata).toBe("string");
    db.auditLog.findMany.mockResolvedValue([
      { id: "log-1", ...stored, created_at: new Date(event.timestamp) },
    ]);
    const [roundTripped] = await repository.findSkillEvents({
      tenantId: "tenant-1",
      personalOwnerId: "actor-1",
      authorizedTeamIds: ["team-1"],
      scope: "team",
      teamId: "team-1",
      releaseId: "revision-1",
      limit: 10,
      offset: 0,
    });
    expect(roundTripped).toMatchObject({
      scope: "team",
      result: "success",
      justification: "Approved after administrative review",
      channel: "api",
      correlationId: "corr-1",
      requestId: "req-1",
      releaseId: "revision-1",
      digest: "a".repeat(64),
      ownerId: "team-1",
      teamId: "team-1",
      timestamp: event.timestamp,
    });
  });

  it("maps the shared event into the existing AuditService shape", () => {
    expect(toCreateAuditLogDto(event)).toMatchObject({
      action: "SKILL_APPROVE",
      entity: "skill_revision",
      entity_id: "revision-1",
      resource: "skill_revision/revision-1",
      user_id: "actor-1",
      metadata: expect.stringContaining("corr-1"),
    });
  });
});
