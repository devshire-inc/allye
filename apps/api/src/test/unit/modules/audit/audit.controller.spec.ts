import { Test, TestingModule } from "@nestjs/testing";
import { AuditController } from "../../../../modules/audit/audit.controller.js";
import { AuditService } from "../../../../modules/audit/audit.service.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";

describe("AuditController", () => {
  let controller: AuditController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: "user-1", tenantId: "tenant-1" },
  };

  beforeEach(async () => {
    service = {
      getAuditLogs: jest.fn(),
      getAuditConfig: jest.fn(),
      updateAuditConfig: jest.fn(),
      cleanupOldLogs: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuditController],
      providers: [{ provide: AuditService, useValue: service }],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AuditController>(AuditController);
  });

  describe("getAuditLogs", () => {
    it("should get audit logs with tenant filter injected", async () => {
      const filter = { action: "create" } as any;
      const expected = { data: [{ id: "log-1" }], total: 1 };
      service.getAuditLogs.mockResolvedValue(expected);

      const result = await controller.getAuditLogs(filter, mockReq);

      expect(filter.tenant_id).toBe("tenant-1");
      expect(service.getAuditLogs).toHaveBeenCalledWith(filter);
      expect(result).toEqual(expected);
    });
  });

  describe("getAuditConfig", () => {
    it("should get audit configuration", async () => {
      const expected = { retentionDays: 90 };
      service.getAuditConfig.mockResolvedValue(expected);

      const result = await controller.getAuditConfig(mockReq);

      expect(service.getAuditConfig).toHaveBeenCalledWith(
        "tenant-1",
        "individual",
      );
      expect(result).toEqual(expected);
    });
  });

  describe("updateAuditConfig", () => {
    it("should update audit configuration", async () => {
      const dto = { retentionDays: 180 };
      const expected = { retentionDays: 180 };
      service.updateAuditConfig.mockResolvedValue(expected);

      const result = await controller.updateAuditConfig(dto as any, mockReq);

      expect(service.updateAuditConfig).toHaveBeenCalledWith(
        "tenant-1",
        "individual",
        dto,
        mockReq.user.userId,
      );
      expect(result).toEqual(expected);
    });
  });

  describe("cleanupOldLogs", () => {
    it("should cleanup old logs and return count", async () => {
      service.cleanupOldLogs.mockResolvedValue(42);

      const result = await controller.cleanupOldLogs(mockReq);

      expect(service.cleanupOldLogs).toHaveBeenCalledWith(
        "tenant-1",
        "individual",
        mockReq.user.userId,
      );
      expect(result).toEqual({
        message: "Cleanup completed successfully",
        deletedCount: 42,
        tenant_id: "tenant-1",
      });
    });
  });

  describe("getAuditStats", () => {
    it("should return stats placeholder", async () => {
      const result = await controller.getAuditStats(mockReq);

      expect(result).toEqual(
        expect.objectContaining({
          message: "Statistics endpoint - Coming soon",
          tenant_id: "tenant-1",
        }),
      );
    });
  });
});
