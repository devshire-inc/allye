import { Test, TestingModule } from "@nestjs/testing";
import { NotFoundException } from "@nestjs/common";
import { AuditService } from "../../../../modules/audit/audit.service.js";
import { AuditLogsRepository } from "../../../../modules/audit/infrastructure/audit-logs.repository.js";
import { AuditConfigRepository } from "../../../../modules/audit/infrastructure/audit-config.repository.js";
import { AuditCleanupService } from "../../../../modules/audit/services/audit-cleanup.service.js";
import {
  AuditAction,
  AuditEntity,
  AuditLogLevel,
} from "../../../../modules/audit/types/audit.types.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";

describe("AuditService", () => {
  let service: AuditService;
  let auditLogsRepository: Record<string, jest.Mock>;
  let auditConfigRepository: Record<string, jest.Mock>;
  let auditCleanupService: Record<string, jest.Mock>;

  const TEST_TENANT_ID = "test-tenant-id";

  const createMockDto = (overrides: Record<string, any> = {}) => ({
    action: AuditAction.LOGIN,
    entity: AuditEntity.USER,
    entity_id: "user-1",
    resource: "/api/auth/login",
    tenant_id: TEST_TENANT_ID,
    tenant_type: "individual",
    ...overrides,
  });

  const createMockAuditLog = (overrides: Record<string, any> = {}) => ({
    id: "log-1",
    action: AuditAction.LOGIN,
    entity: AuditEntity.USER,
    entity_id: "user-1",
    resource: "/api/auth/login",
    tenant_id: TEST_TENANT_ID,
    tenant_type: "individual",
    created_at: new Date(),
    ...overrides,
  });

  const createMockConfig = (overrides: Record<string, any> = {}) => ({
    id: "config-1",
    tenant_id: TEST_TENANT_ID,
    tenant_type: "individual",
    is_enabled: true,
    retention_days: 365,
    log_level: AuditLogLevel.INFO,
    created_at: new Date(),
    ...overrides,
  });

  beforeEach(async () => {
    auditLogsRepository = {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findSkillEvents: jest.fn(),
      countSkillEvents: jest.fn(),
    };

    auditConfigRepository = {
      findByTenant: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    };

    auditCleanupService = {
      cleanupLogsForTenant: jest.fn(),
    };

    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => {});

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditService,
        { provide: AuditLogsRepository, useValue: auditLogsRepository },
        { provide: AuditConfigRepository, useValue: auditConfigRepository },
        { provide: AuditCleanupService, useValue: auditCleanupService },
      ],
    }).compile();

    service = module.get<AuditService>(AuditService);
  });

  describe("createAuditLog", () => {
    it("should create audit log when audit is enabled", async () => {
      const dto = createMockDto();
      const mockLog = createMockAuditLog();
      auditConfigRepository.findByTenant.mockResolvedValue(
        createMockConfig({ is_enabled: true }),
      );
      auditLogsRepository.create.mockResolvedValue(mockLog);

      const result = await service.createAuditLog(dto as any);

      expect(result).toEqual(mockLog);
      expect(auditLogsRepository.create).toHaveBeenCalledWith(dto);
    });

    it("should return mock log when audit is disabled for tenant", async () => {
      const dto = createMockDto();
      auditConfigRepository.findByTenant.mockResolvedValue(
        createMockConfig({ is_enabled: false }),
      );

      const result = await service.createAuditLog(dto as any);

      expect(result.action).toBe(dto.action);
      expect(result.id).toContain("mock-");
      expect(auditLogsRepository.create).not.toHaveBeenCalled();
    });

    it("should create log when no tenant_id is provided", async () => {
      const dto = createMockDto({ tenant_id: undefined });
      const mockLog = createMockAuditLog();
      auditLogsRepository.create.mockResolvedValue(mockLog);

      const result = await service.createAuditLog(dto as any);

      expect(result).toEqual(mockLog);
      // No audit config check when no tenant_id
      expect(auditConfigRepository.findByTenant).not.toHaveBeenCalled();
    });

    it("should enrich log with context when provided", async () => {
      const dto = createMockDto({ metadata: undefined });
      auditConfigRepository.findByTenant.mockResolvedValue(createMockConfig());
      auditLogsRepository.create.mockResolvedValue(createMockAuditLog());

      const context = {
        userId: "ctx-user",
        ipAddress: "1.2.3.4",
        correlationId: "corr-1",
        requestId: "req-1",
      };

      await service.createAuditLog(dto as any, context);

      expect(auditLogsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ip_address: "1.2.3.4",
          metadata: expect.stringContaining("corr-1"),
        }),
      );
    });

    it("should not overwrite existing dto fields with context", async () => {
      const dto = createMockDto({
        user_id: "original-user",
        ip_address: "10.0.0.1",
      });
      auditConfigRepository.findByTenant.mockResolvedValue(createMockConfig());
      auditLogsRepository.create.mockResolvedValue(createMockAuditLog());

      const context = { userId: "ctx-user", ipAddress: "1.2.3.4" };

      await service.createAuditLog(dto as any, context);

      expect(auditLogsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: "original-user",
          ip_address: "10.0.0.1",
        }),
      );
    });

    it("should wrap errors with AuditService prefix", async () => {
      const dto = createMockDto();
      auditConfigRepository.findByTenant.mockResolvedValue(createMockConfig());
      auditLogsRepository.create.mockRejectedValue(new Error("DB error"));

      await expect(service.createAuditLog(dto as any)).rejects.toThrow(
        "AuditService.createAuditLog failed: DB error",
      );
    });

    it("should handle unknown error type", async () => {
      const dto = createMockDto();
      auditConfigRepository.findByTenant.mockResolvedValue(createMockConfig());
      auditLogsRepository.create.mockRejectedValue("string error");

      await expect(service.createAuditLog(dto as any)).rejects.toThrow(
        "AuditService.createAuditLog failed with unknown error",
      );
    });

    it("should assume audit enabled when config lookup fails", async () => {
      const dto = createMockDto();
      auditConfigRepository.findByTenant.mockRejectedValue(
        new Error("DB error"),
      );
      auditLogsRepository.create.mockResolvedValue(createMockAuditLog());

      // isAuditEnabled catches errors and returns true
      const result = await service.createAuditLog(dto as any);
      expect(result).toBeDefined();
      expect(auditLogsRepository.create).toHaveBeenCalled();
    });
  });

  describe("getAuditLogs", () => {
    it("should return logs and total count", async () => {
      const logs = [createMockAuditLog()];
      auditLogsRepository.findMany.mockResolvedValue(logs);
      auditLogsRepository.count.mockResolvedValue(1);

      const filter = { tenant_id: TEST_TENANT_ID } as any;
      const result = await service.getAuditLogs(filter);

      expect(result).toEqual({ logs, total: 1 });
    });

    it("should convert date strings to Date objects", async () => {
      auditLogsRepository.findMany.mockResolvedValue([]);
      auditLogsRepository.count.mockResolvedValue(0);

      const filter = {
        date_from: "2025-01-01T00:00:00.000Z",
        date_to: "2025-12-31T23:59:59.999Z",
      } as any;

      await service.getAuditLogs(filter);

      expect(auditLogsRepository.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          date_from: expect.any(Date),
          date_to: expect.any(Date),
        }),
      );
    });

    it("should wrap errors with AuditService prefix", async () => {
      auditLogsRepository.findMany.mockRejectedValue(new Error("fail"));

      await expect(service.getAuditLogs({} as any)).rejects.toThrow(
        "AuditService.getAuditLogs failed: fail",
      );
    });
  });

  describe("getSkillAuditEvents", () => {
    it("queries only authorized tenant and team scopes with bounded pagination", async () => {
      auditLogsRepository.findSkillEvents.mockResolvedValue([]);
      auditLogsRepository.countSkillEvents.mockResolvedValue(0);
      const result = await service.getSkillAuditEvents(
        {
          scope: "team",
          teamId: "team-1",
          releaseId: "release-1",
          limit: 500,
          offset: -4,
        } as any,
        {
          tenantId: "tenant-1",
          userId: "actor-1",
          authorizedTeamIds: ["team-1"],
        },
      );
      expect(result).toMatchObject({
        data: [],
        total: 0,
        limit: 100,
        offset: 0,
      });
      expect(auditLogsRepository.findSkillEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-1",
          teamId: "team-1",
          releaseId: "release-1",
          authorizedTeamIds: ["team-1"],
        }),
      );
    });

    it("passes the authenticated personal owner for scope and resource-ID isolation", async () => {
      auditLogsRepository.findSkillEvents.mockResolvedValue([]);
      auditLogsRepository.countSkillEvents.mockResolvedValue(0);
      await service.getSkillAuditEvents(
        {
          scope: "personal",
          resourceId: "personal-resource",
          limit: 10,
          offset: 0,
        } as any,
        {
          tenantId: "tenant-1",
          userId: "owner-2",
          authorizedTeamIds: ["team-1"],
        },
      );
      expect(auditLogsRepository.findSkillEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-1",
          personalOwnerId: "owner-2",
          scope: "personal",
          resourceId: "personal-resource",
        }),
      );
    });

    it("returns a limited empty result for an unauthorized team filter", async () => {
      const result = await service.getSkillAuditEvents(
        { teamId: "other-team", limit: 50, offset: 0 } as any,
        {
          tenantId: "tenant-1",
          userId: "actor-1",
          authorizedTeamIds: ["team-1"],
        },
      );
      expect(result).toEqual({ data: [], total: 0, limit: 50, offset: 0 });
      expect(auditLogsRepository.findSkillEvents).not.toHaveBeenCalled();
    });
  });

  describe("getAuditConfig", () => {
    it("should return existing config", async () => {
      const config = createMockConfig();
      auditConfigRepository.findByTenant.mockResolvedValue(config);

      const result = await service.getAuditConfig(TEST_TENANT_ID);

      expect(result).toEqual(config);
    });

    it("should create default config if none exists", async () => {
      auditConfigRepository.findByTenant.mockResolvedValue(null);
      const defaultConfig = createMockConfig();
      auditConfigRepository.create.mockResolvedValue(defaultConfig);

      const result = await service.getAuditConfig(TEST_TENANT_ID);

      expect(result).toEqual(defaultConfig);
      expect(auditConfigRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant_id: TEST_TENANT_ID,
          tenant_type: "individual",
          is_enabled: true,
          retention_days: 365,
          log_level: AuditLogLevel.INFO,
        }),
      );
    });

    it("should wrap errors with AuditService prefix", async () => {
      auditConfigRepository.findByTenant.mockRejectedValue(new Error("fail"));

      await expect(service.getAuditConfig(TEST_TENANT_ID)).rejects.toThrow(
        "AuditService.getAuditConfig failed: fail",
      );
    });
  });

  describe("updateAuditConfig", () => {
    it("should update existing config", async () => {
      const existing = createMockConfig();
      auditConfigRepository.findByTenant.mockResolvedValue(existing);
      const updated = createMockConfig({ retention_days: 180 });
      auditConfigRepository.update.mockResolvedValue(updated);

      const result = await service.updateAuditConfig(
        TEST_TENANT_ID,
        "individual",
        { retention_days: 180 },
      );

      expect(result).toEqual(updated);
      expect(auditConfigRepository.update).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        "individual",
        { retention_days: 180 },
      );
    });

    it("should throw when config not found (wrapped in Error)", async () => {
      auditConfigRepository.findByTenant.mockResolvedValue(null);

      await expect(
        service.updateAuditConfig(TEST_TENANT_ID, "individual", {
          is_enabled: false,
        }),
      ).rejects.toThrow("AuditService.updateAuditConfig failed");
    });

    it("should wrap errors with AuditService prefix", async () => {
      auditConfigRepository.findByTenant.mockRejectedValue(new Error("fail"));

      await expect(
        service.updateAuditConfig(TEST_TENANT_ID, "individual", {}),
      ).rejects.toThrow("AuditService.updateAuditConfig failed: fail");
    });
  });

  describe("cleanupOldLogs", () => {
    it("should delegate to cleanup service", async () => {
      auditCleanupService.cleanupLogsForTenant.mockResolvedValue(42);

      const result = await service.cleanupOldLogs(TEST_TENANT_ID, "individual", "admin-1");

      expect(result).toBe(42);
      expect(auditCleanupService.cleanupLogsForTenant).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        "individual",
        "admin-1",
      );
    });

    it("should wrap errors with AuditService prefix", async () => {
      auditCleanupService.cleanupLogsForTenant.mockRejectedValue(
        new Error("fail"),
      );

      await expect(service.cleanupOldLogs(TEST_TENANT_ID)).rejects.toThrow(
        "AuditService.cleanupOldLogs failed: fail",
      );
    });
  });
});
