import { INestApplication } from "@nestjs/common";
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../../access/permissions/guards/tenant-security.guard.js";
import { TeamRequiredInterceptor } from "../../../../access/permissions/interceptors/team-required.interceptor.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbMoveController } from "../../../../modules/kb/move/move.controller.js";
import { KbMoveService } from "../../../../modules/kb/move/move.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const PARENT_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02";
const SIBLING_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a03";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";

const descriptor = {
  kind: "company" as const,
  tenantId: "tenant-1",
  projectId: null,
  projectTeamId: null,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ownerUserId: null,
  orphanedAt: null,
  deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const page = (id: string, over: Record<string, unknown> = {}) => ({
  page: {
    id,
    tenantId: "tenant-1",
    spaceId: SPACE_ID,
    parentId: null,
    position: "a0",
    shortId: "k7Xp3mQ9ab",
    title: "Page",
    contentMd: null,
    version: 2,
    revision: 5,
    deletedAt: null,
    createdBy: "user-1",
    createdAt: new Date("2026-10-11T10:00:00.000Z"),
    updatedBy: "user-1",
    updatedAt: new Date("2026-10-11T11:00:00.000Z"),
    ...over,
  },
  space,
});

describe("kb move over HTTP (guards, validation pipe, filter, envelope)", () => {
  let app: INestApplication;
  let repository: Record<string, jest.Mock> & { client: unknown };
  let perms: string[];
  const tx = { $executeRaw: jest.fn(async () => 1) };
  const url = (id = PAGE_ID) => `/api/kb/pages/${id}/move`;
  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    const known: Record<string, ReturnType<typeof page>> = {
      [PAGE_ID]: page(PAGE_ID, { parentId: SIBLING_ID, position: "a7" }),
      [PARENT_ID]: page(PARENT_ID),
      [SIBLING_ID]: page(SIBLING_ID, { parentId: PARENT_ID, position: "a2" }),
    };
    repository = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string }) => known[by.id as string] ?? null),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      setLockTimeout: jest.fn(),
      lockPageForMove: jest.fn(async () => ({
        id: PAGE_ID,
        spaceId: SPACE_ID,
        parentId: SIBLING_ID,
        position: "a7",
        title: "Page",
        contentMd: "# Page\n",
        version: 2,
        revision: 5,
        deletedAt: null,
        updatedAt: new Date("2026-10-11T11:00:00.000Z"),
      })),
      lockSpaceTree: jest.fn(),
      findSpaceById: jest.fn(async () => space),
      findPageRow: jest.fn(async (_tx: unknown, _t: string, id: string) => {
        const k = known[id];
        return k ? { id, spaceId: k.page.spaceId, parentId: k.page.parentId, position: k.page.position, deletedAt: k.page.deletedAt } : null;
      }),
      ancestry: jest.fn(async () => ({ depth: 1, contains: false })),
      subtreeHeight: jest.fn(async () => 1),
      countLiveChildren: jest.fn(async () => 0),
      lastPosition: jest.fn(async () => "a3"),
      neighborPosition: jest.fn(async () => null),
      setParentAndPosition: jest.fn(async () => true),
      insertEvent: jest.fn(),
    } as any;
    const prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      team: { findMany: jest.fn(async () => []) },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbMoveController],
      providers: [
        KbPrincipalService,
        KbMoveService,
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: KbPagesRepository, useValue: repository },
        { provide: MissionRefResolver, useValue: { withMissionRef: jest.fn(async (s: unknown) => s) } },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn(async () => perms) } },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService), new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("is the movePage row of the route table: POST pages/:page/move under the guard stack, answering 200", () => {
    expect(KB_ROUTES.movePage).toMatchObject({ method: "POST", path: "pages/:page/move", delegated: true });
    expect(Reflect.getMetadata(PATH_METADATA, KbMoveController)).toBe("kb");
    expect(Reflect.getMetadata(GUARDS_METADATA, KbMoveController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    const handler = (KbMoveController.prototype as unknown as Record<string, object>).move;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("pages/:page/move");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it("moves a page and returns the mutation shape of the contract (unchanged revision, version, updated_at)", async () => {
    const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID, after: SIBLING_ID });
    expect(res.status).toBe(200);
    assertMatchesExample("KbMutationResult", res.body.data);
    expect(res.body.data).toEqual({ id: PAGE_ID, revision: 5, version: 2, updated_at: "2026-10-11T11:00:00.000Z" });
    expect(repository.setParentAndPosition).toHaveBeenCalledTimes(1);
    expect(repository.insertEvent.mock.calls[0][1]).toMatchObject({ type: "moved", toParentId: PARENT_ID });
  });

  it("moves to the root with parent null", async () => {
    const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: null });
    expect(res.status).toBe(200);
    expect(repository.setParentAndPosition.mock.calls[0][1]).toMatchObject({ parentId: null });
  });

  it("an unknown page or parent is a byte-identical KB_NOT_FOUND, never 400 or 422", async () => {
    const a = await auth(request(app.getHttpServer()).post(url("5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a99"))).send({ parent: null });
    const b = await auth(request(app.getHttpServer()).post(url())).send({ parent: "not-a-uuid" });
    const c = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID, before: 42 });
    for (const res of [a, b, c]) {
      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatchObject({ code: "KB_NOT_FOUND" });
    }
    expect(JSON.stringify(a.body.error.message)).toEqual(JSON.stringify(b.body.error.message));
  });

  it("a reader is KB_FORBIDDEN (403)", async () => {
    perms = ["documentation_items:select"];
    const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
    expect(res.status).toBe(403);
    expect(res.body.error.message.code).toBe("KB_FORBIDDEN");
  });

  it("a cycle is a 422 KB_INVALID_CONTENT naming the rule without echoing any id", async () => {
    repository.ancestry.mockResolvedValue({ depth: 2, contains: true });
    const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.parent_cycle" } });
    expect(JSON.stringify(res.body.error)).not.toContain(PARENT_ID);
  });

  it("a body without parent is a validation error; a tenant_id in the body is ignored; unknown fields are refused", async () => {
    const missing = await auth(request(app.getHttpServer()).post(url())).send({});
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(missing.status).toBeLessThan(500);
    const ignored = await auth(request(app.getHttpServer()).post(url())).send({ parent: null, tenant_id: "other-tenant" });
    expect(ignored.status).toBe(200);
    expect(repository.findPage.mock.calls.every((c) => c[0] === "tenant-1")).toBe(true);
    const extra = await auth(request(app.getHttpServer()).post(url())).send({ parent: null, position: "a1" });
    expect(extra.status).toBe(400);
  });

  it("requires authentication", async () => {
    const res = await request(app.getHttpServer()).post(url()).send({ parent: null });
    expect(res.status).toBe(401);
  });
});
