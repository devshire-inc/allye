import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { applyRequestDefaults } from "../../../../config/request-defaults.js";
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
import { KbSpacesController } from "../../../../modules/kb/spaces/kb-spaces.controller.js";
import { KbSpacesRepository } from "../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbSpacesService } from "../../../../modules/kb/spaces/kb-spaces.service.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";
import { assertMatchesExample, KB_INVALID_INPUT_EXAMPLES } from "../../../unit/modules/kb/contract-examples.source.js";

const SPACE = {
  id: "space-1",
  space_kind: "personal" as const,
  key: "~me",
  name: null,
  project_id: null,
  project_key: null,
  archived: false,
  capabilities: { read: true, write: true, delete: true },
};

describe("GET /api/kb/spaces (KbSpacesController)", () => {
  let app: NestExpressApplication;
  let spaces: { list: jest.Mock };
  let permissions: { getPermissionsAsStrings: jest.Mock };
  let prisma: { tenantUser: { findFirst: jest.Mock } };

  beforeEach(async () => {
    spaces = { list: jest.fn(async () => [SPACE]) };
    permissions = { getPermissionsAsStrings: jest.fn(async () => []) };
    prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) } };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbSpacesController],
      providers: [
        KbPrincipalService,
        { provide: KbSpacesService, useValue: spaces },
        { provide: PermissionsService, useValue: permissions },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(app);
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("lists the spaces of the policy for a member with no module permission (D-18)", async () => {
    const res = await request(app.getHttpServer()).get("/api/kb/spaces").set("Authorization", "Bearer t");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ items: [SPACE] });
    assertMatchesExample("KbSpaceList", res.body.data);
    expect(res.body.path).toBe("/api/kb/spaces");
    const principal = spaces.list.mock.calls[0][0];
    expect(principal).toMatchObject({ userId: "user-1", tenantId: "tenant-1", active: true });
    expect(principal.permissions.size).toBe(0);
  });

  it("passes the caller's permissions to the policy, never decides itself", async () => {
    permissions.getPermissionsAsStrings.mockResolvedValue(["documentation_items:select"]);
    await request(app.getHttpServer()).get("/api/kb/spaces").set("Authorization", "Bearer t").expect(200);
    expect(spaces.list.mock.calls[0][0].permissions.has("documentation_items:select")).toBe(true);
  });

  it("requires authentication", async () => {
    const res = await request(app.getHttpServer()).get("/api/kb/spaces");
    expect(res.status).toBe(401);
    expect(spaces.list).not.toHaveBeenCalled();
  });

  it("ignores source, tenant and mission inputs of the query and headers", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/kb/spaces?tenantId=other&source=migration")
      .set("Authorization", "Bearer t")
      .set("x-tenant-id", "other");
    expect(res.status).toBe(200);
    expect(spaces.list.mock.calls[0][0].tenantId).toBe("tenant-1");
  });

  it("AC-02: without team_id the active team header never narrows: the principal carries every team and no filter is passed (BR-09, D-05)", async () => {
    await request(app.getHttpServer())
      .get("/api/kb/spaces")
      .set("Authorization", "Bearer t")
      .set("x-test-teams", "A,B")
      .set("x-test-team", "A")
      .expect(200);
    expect(spaces.list).toHaveBeenCalledTimes(1);
    const [principal, options] = spaces.list.mock.calls[0] as unknown as [{ teamIds: string[] }, { teamId?: unknown }];
    expect(principal.teamIds).toEqual(["A", "B"]);
    expect(options.teamId).toBeUndefined();
  });

  it("passes team_id to the service as received, for the service to validate (BR-01)", async () => {
    const team = "AAAAAAAA-0000-4000-8000-00000000000A";
    await request(app.getHttpServer()).get(`/api/kb/spaces?team_id=${team}`).set("Authorization", "Bearer t").expect(200);
    expect((spaces.list.mock.calls[0] as unknown as [unknown, { teamId?: unknown }])[1].teamId).toBe(team);
  });

  it("documents team_id as an optional UUID query and the 422 answer", () => {
    const params = Reflect.getMetadata("swagger/apiParameters", KbSpacesController.prototype.list) as Array<Record<string, unknown>>;
    expect(params).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "team_id", in: "query", required: false })]),
    );
    const responses = Reflect.getMetadata("swagger/apiResponse", KbSpacesController.prototype.list) as Record<string, unknown>;
    expect(Object.keys(responses)).toEqual(expect.arrayContaining(["200", "422"]));
  });

  it("uses the business guard stack, the single-string path and the route table entry", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, KbSpacesController)).toEqual([
      AuthGuard,
      TenantSecurityGuard,
      PermissionsGuard,
      TeamScopeGuard,
    ]);
    expect(Reflect.getMetadata(PATH_METADATA, KbSpacesController)).toBe("kb");
    const handler = KbSpacesController.prototype.list;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(KB_ROUTES.listSpaces.path);
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(0); // RequestMethod.GET
    expect(KB_ROUTES.listSpaces.method).toBe("GET");
  });
});

describe("GET /api/kb/spaces team_id validation through the real service (ALY-155 AC-06, BR-04)", () => {
  let app: NestExpressApplication;
  let prisma: { tenantUser: { findFirst: jest.Mock }; $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let repository: { listReadable: jest.Mock };

  beforeEach(async () => {
    prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      $queryRaw: jest.fn(async () => []),
      $executeRaw: jest.fn(async () => 0),
    };
    repository = { listReadable: jest.fn(async () => []) };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbSpacesController],
      providers: [
        KbPrincipalService,
        { provide: KbSpacesService, useFactory: () => new KbSpacesService(prisma as never, repository as unknown as KbSpacesRepository) },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn(async () => ["documentation_items:select"]) } },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(app);
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each([
    ["not a UUID", "team_id=nope"],
    ["a repeated parameter", "team_id=a&team_id=b"],
    ["a repeated UUID", "team_id=aaaaaaaa-0000-4000-8000-00000000000a&team_id=aaaaaaaa-0000-4000-8000-00000000000a"],
    ["an object", "team_id[id]=aaaaaaaa-0000-4000-8000-00000000000a"],
  ])("a malformed team_id (%s) answers 422 with the contract example and touches nothing", async (_name, query) => {
    const res = await request(app.getHttpServer()).get(`/api/kb/spaces?${query}`).set("Authorization", "Bearer t");
    expect(res.status).toBe(422);
    expect(res.body.error.message).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.listSpaces.team_id);
    expect(repository.listReadable).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("a well-formed team_id of another team answers 200, never 403 (BR-02)", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/kb/spaces?team_id=cccccccc-0000-4000-8000-00000000000c")
      .set("Authorization", "Bearer t");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ items: [] });
    expect(repository.listReadable.mock.calls[0][1]).toStrictEqual({ projectTeamIds: [] });
  });

  it("without team_id the repository is called with the principal only (BR-09)", async () => {
    await request(app.getHttpServer()).get("/api/kb/spaces").set("Authorization", "Bearer t").expect(200);
    expect(repository.listReadable).toHaveBeenCalledTimes(1);
    expect(repository.listReadable.mock.calls[0]).toHaveLength(1);
  });
});
