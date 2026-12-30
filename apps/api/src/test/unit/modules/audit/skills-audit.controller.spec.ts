import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuditController } from "../../../../modules/audit/audit.controller.js";
import { AuditService } from "../../../../modules/audit/audit.service.js";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";

describe("AuditController Skill query", () => {
  it("cannot widen tenant scope and forwards only server-authorized teams", async () => {
    const auditService = {
      getSkillAuditEvents: jest
        .fn()
        .mockResolvedValue({ data: [], total: 0, limit: 50, offset: 0 }),
    };
    const controller = new AuditController(auditService as any);
    await controller.getSkillAuditEvents(
      { teamId: "team-1", limit: 50, offset: 0 } as any,
      {
        user: { userId: "actor-1", tenantId: "tenant-1", teamIds: ["team-1"] },
      },
    );
    expect(auditService.getSkillAuditEvents).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: "team-1" }),
      {
        tenantId: "tenant-1",
        userId: "actor-1",
        authorizedTeamIds: ["team-1"],
      },
    );
    expect(
      auditService.getSkillAuditEvents.mock.calls[0][0].tenantId,
    ).toBeUndefined();
  });

  it("uses the AuthGuard server projection teamIds in the real controller pipeline", async () => {
    const auditService = {
      getSkillAuditEvents: jest.fn().mockResolvedValue({
        data: [{ resourceId: "team-event" }],
        total: 1,
        limit: 50,
        offset: 0,
      }),
    };
    const module = await Test.createTestingModule({
      controllers: [AuditController],
      providers: [{ provide: AuditService, useValue: auditService }],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (context: any) => {
          const req = context.switchToHttp().getRequest();
          req.user = {
            userId: "actor-1",
            tenantId: "tenant-1",
            teamIds: ["team-1"],
            teamId: "team-1",
          };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = module.createNestApplication();
    await app.init();
    await request(app.getHttpServer())
      .get("/audit/skills")
      .query({ scope: "team" })
      .expect(200);
    expect(auditService.getSkillAuditEvents).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "team" }),
      {
        tenantId: "tenant-1",
        userId: "actor-1",
        authorizedTeamIds: ["team-1"],
      },
    );
    await app.close();
  });

  it("preserves a limited result for an unauthorized team/ID query", async () => {
    const auditService = {
      getSkillAuditEvents: jest
        .fn()
        .mockResolvedValue({ data: [], total: 0, limit: 50, offset: 0 }),
    };
    const controller = new AuditController(auditService as any);
    const result = await controller.getSkillAuditEvents(
      {
        teamId: "other-team",
        resourceId: "foreign-id",
        limit: 50,
        offset: 0,
      } as any,
      {
        user: { userId: "actor-1", tenantId: "tenant-1", teamId: "team-1" },
      },
    );
    expect(result).toEqual({ data: [], total: 0, limit: 50, offset: 0 });
  });
});
