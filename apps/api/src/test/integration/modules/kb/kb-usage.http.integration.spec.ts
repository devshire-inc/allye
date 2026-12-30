import { INestApplication } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbUsageController } from "../../../../modules/kb/usage/kb-usage.controller.js";
import { KbUsageRepository } from "../../../../modules/kb/usage/kb-usage.repository.js";
import { KbUsageService } from "../../../../modules/kb/usage/kb-usage.service.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

describe("GET /api/kb/usage (KbUsageController)", () => {
  let app: INestApplication;
  let permissions: { getPermissionsAsStrings: jest.Mock };
  let prisma: { tenantUser: { findFirst: jest.Mock } };
  let repo: { aggregate: jest.Mock };

  beforeEach(async () => {
    permissions = { getPermissionsAsStrings: jest.fn(async () => ["documentation_items:manage"]) };
    prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) } };
    repo = {
      aggregate: jest.fn(async () => [
        { space_id: "s-1", space_kind: "personal", project_key: null, owner_user_id: "u-2", orphaned: true, page_count: 4, trashed_page_count: 1, attachment_count: 2, attachment_bytes: 2048 },
      ]),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbUsageController],
      providers: [
        KbPrincipalService,
        KbUsageService,
        { provide: KbUsageRepository, useValue: repo },
        { provide: PermissionsService, useValue: permissions },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns the content-free aggregate to a tenant admin, scoped to the token tenant", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/kb/usage?tenantId=other")
      .set("Authorization", "Bearer t")
      .set("x-tenant-id", "other");
    expect(res.status).toBe(200);
    expect(repo.aggregate).toHaveBeenCalledWith("tenant-1");
    expect(res.body.data).toEqual({
      spaces: [
        { space_id: "s-1", space_kind: "personal", key: "~me", owner_user_id: "u-2", orphaned: true, page_count: 4, attachment_bytes: 2048, attachment_count: 2, trashed_page_count: 1 },
      ],
      total_pages: 4,
      total_attachment_bytes: 2048,
    });
    expect(res.body.path).toBe("/api/kb/usage?tenantId=other");
  });

  it("answers 403 KB_FORBIDDEN (not 404) to a member without admin permissions", async () => {
    permissions.getPermissionsAsStrings.mockResolvedValue(["documentation_items:select"]);
    const res = await request(app.getHttpServer()).get("/api/kb/usage").set("Authorization", "Bearer t");
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain("KB_FORBIDDEN");
    expect(repo.aggregate).not.toHaveBeenCalled();
  });

  it("answers 403 KB_FORBIDDEN to a removed member with a valid token", async () => {
    prisma.tenantUser.findFirst.mockResolvedValue(null);
    const res = await request(app.getHttpServer()).get("/api/kb/usage").set("Authorization", "Bearer t");
    expect(res.status).toBe(403);
    expect(repo.aggregate).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    const res = await request(app.getHttpServer()).get("/api/kb/usage");
    expect(res.status).toBe(401);
  });

  it("uses the business guard stack, the single-string path, the route table entry and is not delegated", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, KbUsageController)).toEqual([
      AuthGuard,
      TenantSecurityGuard,
      PermissionsGuard,
      TeamScopeGuard,
    ]);
    expect(Reflect.getMetadata(PATH_METADATA, KbUsageController)).toBe("kb");
    expect(Reflect.getMetadata(PATH_METADATA, KbUsageController.prototype.get)).toBe(KB_ROUTES.usage.path);
    expect(Reflect.getMetadata(METHOD_METADATA, KbUsageController.prototype.get)).toBe(0);
    expect(KB_ROUTES.usage.delegated).toBe(false);
  });
});
