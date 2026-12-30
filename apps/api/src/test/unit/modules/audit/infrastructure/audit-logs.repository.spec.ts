import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../../../../../database/prisma.service.js";
import { AuditLogsRepository } from "../../../../../modules/audit/infrastructure/audit-logs.repository.js";
import { LoggerService } from "../../../../../common/logging/logger.service.js";

const mockDb = {
  auditLog: {
    create: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    deleteMany: jest.fn(),
  },
};

describe("AuditLogsRepository", () => {
  let repository: AuditLogsRepository;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(LoggerService, "logInfo").mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditLogsRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<AuditLogsRepository>(AuditLogsRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe("create()", () => {
    it("should create an audit log, stringify JSON fields, and format the result", async () => {
      const dto = {
        action: "update",
        entity: "task",
        entity_id: "wi-1",
        resource: "/api/work-items/wi-1",
        old_values: { status: "todo" },
        new_values: { status: "done" },
        metadata: { source: "ui" },
        user_id: "user-1",
        user_type: "member",
        tenant_id: "tenant-1",
        tenant_type: "organization",
        ip_address: "127.0.0.1",
        user_agent: "Mozilla/5.0",
      };

      const dbRow = {
        id: "log-1",
        action: "update",
        entity: "task",
        entity_id: "wi-1",
        resource: "/api/work-items/wi-1",
        old_values: JSON.stringify({ status: "todo" }),
        new_values: JSON.stringify({ status: "done" }),
        metadata: JSON.stringify({ source: "ui" }),
        user_id: "user-1",
        user_type: "member",
        tenant_id: "tenant-1",
        tenant_type: "organization",
        ip_address: "127.0.0.1",
        user_agent: "Mozilla/5.0",
        created_at: new Date("2026-01-15T10:00:00Z"),
      };

      mockDb.auditLog.create.mockResolvedValue(dbRow);

      const result = await repository.create(dto as any);

      expect(mockDb.auditLog.create).toHaveBeenCalledWith({
        data: {
          action: "update",
          entity: "task",
          entity_id: "wi-1",
          resource: "/api/work-items/wi-1",
          old_values: JSON.stringify({ status: "todo" }),
          new_values: JSON.stringify({ status: "done" }),
          metadata: JSON.stringify({ source: "ui" }),
          user_id: "user-1",
          user_type: "member",
          tenant_id: "tenant-1",
          tenant_type: "organization",
          ip_address: "127.0.0.1",
          user_agent: "Mozilla/5.0",
        },
      });

      // Verify the result has parsed JSON fields
      expect(result.old_values).toEqual({ status: "todo" });
      expect(result.new_values).toEqual({ status: "done" });
      expect(result.metadata).toEqual({ source: "ui" });
      expect(result.id).toBe("log-1");

      expect(LoggerService.logInfo).toHaveBeenCalledTimes(2);
    });

    it("should handle null old_values and new_values gracefully", async () => {
      const dto = {
        action: "create",
        entity: "document",
        entity_id: "doc-1",
        resource: "/api/documents/doc-1",
        old_values: null,
        new_values: null,
        metadata: null,
        user_id: "user-1",
        user_type: "member",
        tenant_id: "tenant-1",
        tenant_type: "organization",
        ip_address: null,
        user_agent: null,
      };

      const dbRow = {
        id: "log-2",
        action: "create",
        entity: "document",
        entity_id: "doc-1",
        resource: "/api/documents/doc-1",
        old_values: null,
        new_values: null,
        metadata: "{}",
        user_id: "user-1",
        user_type: "member",
        tenant_id: "tenant-1",
        tenant_type: "organization",
        ip_address: null,
        user_agent: null,
        created_at: new Date("2026-01-15T10:00:00Z"),
      };

      mockDb.auditLog.create.mockResolvedValue(dbRow);

      const result = await repository.create(dto as any);

      expect(result.old_values).toBeUndefined();
      expect(result.new_values).toBeUndefined();
      expect(result.metadata).toEqual({});
    });
  });

  // ─── findMany() ────────────────────────────────────────────────────────

  describe("findMany()", () => {
    it("should build where clause from filter and return formatted logs", async () => {
      const dbRow = {
        id: "log-1",
        action: "update",
        entity: "task",
        entity_id: "wi-1",
        resource: "/api/work-items/wi-1",
        old_values: JSON.stringify({ status: "todo" }),
        new_values: JSON.stringify({ status: "done" }),
        metadata: "{}",
        user_id: "user-1",
        user_type: "member",
        tenant_id: "tenant-1",
        tenant_type: "organization",
        ip_address: "127.0.0.1",
        user_agent: "Mozilla/5.0",
        created_at: new Date("2026-01-15T10:00:00Z"),
      };

      mockDb.auditLog.findMany.mockResolvedValue([dbRow]);

      const filter = {
        tenant_id: "tenant-1",
        user_id: "user-1",
        entity: "task",
        action: "update",
        limit: 10,
        offset: 5,
      };

      const result = await repository.findMany(filter);

      expect(mockDb.auditLog.findMany).toHaveBeenCalledWith({
        where: {
          tenant_id: "tenant-1",
          user_id: "user-1",
          entity: "task",
          action: "update",
        },
        orderBy: { created_at: "desc" },
        take: 10,
        skip: 5,
      });

      expect(result).toHaveLength(1);
      expect(result[0].old_values).toEqual({ status: "todo" });
    });
  });

  // ─── Skill audit query ────────────────────────────────────────────────

  describe("findSkillEvents()", () => {
    it("skips malformed metadata rows without crashing a bounded query", async () => {
      jest.spyOn(LoggerService, "logWarn").mockImplementation();
      mockDb.auditLog.findMany.mockResolvedValue([
        {
          id: "bad-1",
          action: "SKILL_APPROVE",
          entity: "skill_revision",
          entity_id: "rev-1",
          metadata: "{bad json",
          user_id: "actor-1",
          tenant_id: "tenant-1",
          created_at: new Date(),
        },
      ]);
      await expect(
        repository.findSkillEvents({
          tenantId: "tenant-1",
          personalOwnerId: "actor-1",
          authorizedTeamIds: [],
          limit: 10,
          offset: 0,
        }),
      ).resolves.toEqual([]);
      expect(LoggerService.logWarn).toHaveBeenCalledWith(
        "Skipping malformed Skill audit row",
        expect.any(Object),
      );
    });

    it("keeps total aligned with the projected page when malformed rows are skipped", async () => {
      const valid = {
        id: "good-1",
        action: "SKILL_CREATE",
        entity: "skill",
        entity_id: "skill-1",
        metadata: JSON.stringify({
          scope: "personal",
          ownerId: "owner-1",
          result: "success",
          channel: "api",
          correlationId: "corr-1",
          requestId: "req-1",
          timestamp: "2026-08-27T12:00:00.000Z",
        }),
        user_id: "owner-1",
        tenant_id: "tenant-1",
        created_at: new Date(),
      };
      const malformed = {
        id: "bad-1",
        action: "SKILL_CREATE",
        entity: "skill",
        entity_id: "skill-2",
        metadata: "{bad",
        user_id: "owner-1",
        tenant_id: "tenant-1",
        created_at: new Date(),
      };
      mockDb.auditLog.findMany.mockResolvedValue([malformed, valid]);
      const filter = {
        tenantId: "tenant-1",
        personalOwnerId: "owner-1",
        authorizedTeamIds: [],
        limit: 1,
        offset: 0,
      };
      const page = await repository.findSkillEvents(filter);
      const total = await repository.countSkillEvents(filter);
      expect(page).toHaveLength(1);
      expect(total).toBe(page.length);
      expect(page[0].resourceId).toBe("skill-1");
    });

    it("requires the authenticated personal owner for scope and resource-ID queries", async () => {
      mockDb.auditLog.findMany.mockResolvedValue([]);
      await repository.findSkillEvents({
        tenantId: "tenant-1",
        personalOwnerId: "owner-1",
        authorizedTeamIds: ["team-1"],
        scope: "personal",
        resourceId: "personal-resource",
        limit: 10,
        offset: 0,
      });
      expect(mockDb.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenant_id: "tenant-1",
            entity_id: "personal-resource",
            AND: expect.arrayContaining([
              expect.objectContaining({
                metadata: expect.objectContaining({
                  contains: '\"scope\":\"personal\"',
                }),
              }),
              expect.objectContaining({
                metadata: expect.objectContaining({
                  contains: '\"ownerId\":\"owner-1\"',
                }),
              }),
            ]),
          }),
        }),
      );
    });

    it("applies tenant/team isolation and returns the canonical event without content fields", async () => {
      mockDb.auditLog.findMany.mockResolvedValue([
        {
          id: "log-1",
          action: "SKILL_APPROVE",
          entity: "skill_revision",
          entity_id: "release-1",
          metadata: JSON.stringify({
            scope: "team",
            teamId: "team-1",
            result: "success",
            channel: "api",
            correlationId: "corr-1",
            requestId: "req-1",
            timestamp: "2026-08-27T12:00:00.000Z",
            justification: "reviewed",
            releaseId: "release-1",
            digest: "a".repeat(64),
            content: "must not project",
          }),
          user_id: "actor-1",
          tenant_id: "tenant-1",
          created_at: new Date("2026-08-27T12:00:00.000Z"),
        },
      ]);
      const result = await repository.findSkillEvents({
        tenantId: "tenant-1",
        personalOwnerId: "actor-1",
        authorizedTeamIds: ["team-1"],
        scope: "team",
        teamId: "team-1",
        releaseId: "release-1",
        limit: 25,
        offset: 0,
      });
      expect(result[0]).toMatchObject({
        actorId: "actor-1",
        resourceId: "release-1",
        action: "approve",
        scope: "team",
        teamId: "team-1",
        releaseId: "release-1",
        justification: "reviewed",
        channel: "api",
      });
      expect(JSON.stringify(result[0])).not.toContain("must not project");
      expect(mockDb.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenant_id: "tenant-1",
            action: expect.objectContaining({
              in: expect.arrayContaining(["SKILL_APPROVE"]),
            }),
            AND: expect.arrayContaining([
              expect.objectContaining({
                metadata: expect.objectContaining({
                  contains: '"scope":"team"',
                }),
              }),
              expect.objectContaining({
                metadata: expect.objectContaining({
                  contains: '"teamId":"team-1"',
                }),
              }),
            ]),
          }),
          take: 10000,
          skip: 0,
        }),
      );
    });
  });

  // ─── count() ───────────────────────────────────────────────────────────

  describe("count()", () => {
    it("should count with the same where clause built from filter", async () => {
      mockDb.auditLog.count.mockResolvedValue(42);

      const filter = {
        tenant_id: "tenant-1",
        date_from: new Date("2026-01-01T00:00:00Z"),
        date_to: new Date("2026-01-31T23:59:59Z"),
      };

      const result = await repository.count(filter);

      expect(result).toBe(42);
      expect(mockDb.auditLog.count).toHaveBeenCalledWith({
        where: {
          tenant_id: "tenant-1",
          created_at: {
            gte: expect.any(Date),
            lte: expect.any(Date),
          },
        },
      });
    });
  });

  // ─── deleteOlderThan() ─────────────────────────────────────────────────

  describe("deleteOlderThan()", () => {
    it("should delete logs older than cutoff date and return the count", async () => {
      mockDb.auditLog.deleteMany.mockResolvedValue({ count: 15 });

      const cutoff = new Date("2025-12-01T00:00:00Z");
      const result = await repository.deleteOlderThan("tenant-1", cutoff);

      expect(result).toBe(15);
      expect(mockDb.auditLog.deleteMany).toHaveBeenCalledWith({
        where: {
          tenant_id: "tenant-1",
          created_at: { lt: cutoff },
        },
      });

      expect(LoggerService.logInfo).toHaveBeenCalledTimes(2);
    });
  });
});
