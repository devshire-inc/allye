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
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbTrashController } from "../../../../modules/kb/trash/trash.controller.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const CHILD_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const SHORT = "k7Xp3mQ9ab";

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
const pageRow = (over: Record<string, unknown> = {}) => ({
  id: PAGE_ID,
  tenantId: "tenant-1",
  spaceId: SPACE_ID,
  parentId: null,
  position: "a0",
  shortId: SHORT,
  title: "Page",
  contentMd: null,
  version: 2,
  revision: 5,
  deletedAt: null as Date | null,
  createdBy: "user-1",
  createdAt: new Date("2026-10-11T10:00:00.000Z"),
  updatedBy: "user-1",
  updatedAt: new Date("2026-10-11T11:00:00.000Z"),
  ...over,
});
const locked = (over: Record<string, unknown> = {}) => ({
  id: PAGE_ID,
  spaceId: SPACE_ID,
  parentId: null,
  position: "a0",
  title: "Page",
  contentMd: "# Page\n",
  version: 2,
  revision: 5,
  updatedAt: new Date("2026-10-11T11:00:00.000Z"),
  deletedAt: null as Date | null,
  deleteBatchId: null as string | null,
  ...over,
});

describe("kb trash over HTTP (guards, filter, envelope)", () => {
  let app: INestApplication;
  let pages: Record<string, jest.Mock> & { client: unknown };
  let trash: Record<string, jest.Mock> & { client: unknown };
  let perms: string[];
  let current: ReturnType<typeof pageRow>;
  const tx = { $executeRaw: jest.fn(async () => 1) };
  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  beforeEach(async () => {
    perms = ["documentation_items:manage"];
    current = pageRow();
    pages = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === current.id || by.shortId === current.shortId ? { page: current, space } : null,
      ),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      setLockTimeout: jest.fn(),
      lockSpaceTree: jest.fn(),
      findSpaceById: jest.fn(async () => space),
      findSpaceByKey: jest.fn(async (_t: string, key: string) => (key === "_company" ? space : null)),
      findPersonalSpace: jest.fn(async () => null),
      findPageRow: jest.fn(async () => null),
      depthOf: jest.fn(async () => 1),
      countLiveChildren: jest.fn(async () => 0),
      countLivePages: jest.fn(async () => 3),
      lastPosition: jest.fn(async () => "a3"),
      neighborPosition: jest.fn(async () => null),
      insertEvent: jest.fn(),
    } as never;
    trash = {
      client: {},
      lockPage: jest.fn(),
      lockPageRow: jest.fn(async () => locked()),
      softDeleteSubtree: jest.fn(async () => 4),
      collectBatch: jest.fn(async () => [
        { id: PAGE_ID, lvl: 1 },
        { id: CHILD_ID, lvl: 2 },
      ]),
      positionTaken: jest.fn(async () => false),
      restoreRoot: jest.fn(async () => true),
      restoreDescendants: jest.fn(async () => 1),
      loadForHooks: jest.fn(async (_tx: unknown, _t: string, ids: string[]) =>
        ids.map((id) => ({ id, title: "T", contentMd: "", version: 1, revision: 1 })),
      ),
      listTrashRoots: jest.fn(async () => [
        {
          id: PAGE_ID,
          shortId: SHORT,
          parentId: null,
          title: "Old plan",
          deletedAt: new Date("2026-10-01T00:00:00.000Z"),
          deletedBy: "user-9",
          deleteBatchId: "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a77",
        },
      ]),
    } as never;
    const prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      team: { findMany: jest.fn(async () => []) },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbTrashController],
      providers: [
        KbPrincipalService,
        KbTrashService,
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: KbPagesRepository, useValue: pages },
        { provide: KbTrashRepository, useValue: trash },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn(async () => perms) } },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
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

  it("are the deletePage, restorePage and listTrash rows of the route table, behind the guard stack, none delegated", () => {
    expect(KB_ROUTES.deletePage).toMatchObject({ method: "DELETE", path: "pages/:page", delegated: false });
    expect(KB_ROUTES.restorePage).toMatchObject({ method: "POST", path: "pages/:page/restore", delegated: false });
    expect(KB_ROUTES.listTrash).toMatchObject({ method: "GET", path: "spaces/:space/trash", delegated: false });
    expect(Reflect.getMetadata(PATH_METADATA, KbTrashController)).toBe("kb");
    expect(Reflect.getMetadata(GUARDS_METADATA, KbTrashController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    const proto = KbTrashController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(PATH_METADATA, proto.remove)).toBe("pages/:page");
    expect(Reflect.getMetadata(METHOD_METADATA, proto.remove)).toBe(3); // RequestMethod.DELETE
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.remove)).toBe(200);
    expect(Reflect.getMetadata(PATH_METADATA, proto.restore)).toBe("pages/:page/restore");
    expect(Reflect.getMetadata(PATH_METADATA, proto.list)).toBe("spaces/:space/trash");
  });

  it("DELETE answers the KbDeleteResult of the contract (200)", async () => {
    const res = await auth(request(app.getHttpServer()).delete(`/api/kb/pages/${PAGE_ID}`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbDeleteResult", res.body.data);
    expect(res.body.data).toMatchObject({ id: PAGE_ID, deleted_count: 4 });
    expect(trash.softDeleteSubtree.mock.calls[0][1]).toMatchObject({ tenantId: "tenant-1", spaceId: SPACE_ID, rootId: PAGE_ID, actorId: "user-1" });
    expect(pages.insertEvent.mock.calls[0][1]).toMatchObject({ type: "deleted", source: "human" });
  });

  it("DELETE by short id; a reader gets 403, a stranger and a malformed id the same 404", async () => {
    expect((await auth(request(app.getHttpServer()).delete(`/api/kb/pages/${SHORT}`))).status).toBe(200);
    const a = await auth(request(app.getHttpServer()).delete("/api/kb/pages/5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a99"));
    const b = await auth(request(app.getHttpServer()).delete("/api/kb/pages/not-a-page"));
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(JSON.stringify(a.body.error.message)).toEqual(JSON.stringify(b.body.error.message));
    perms = ["documentation_items:select"];
    const reader = await auth(request(app.getHttpServer()).delete(`/api/kb/pages/${PAGE_ID}`));
    expect(reader.status).toBe(403);
    expect(reader.body.error.message.code).toBe("KB_FORBIDDEN");
  });

  it("DELETE of a trashed page is 404 for a reader (never 403) and idempotent for a deleter", async () => {
    current = pageRow({ deletedAt: new Date("2026-10-01T00:00:00.000Z") });
    trash.lockPageRow.mockResolvedValue(locked({ deletedAt: current.deletedAt, deleteBatchId: "B7" }));
    const again = await auth(request(app.getHttpServer()).delete(`/api/kb/pages/${PAGE_ID}`));
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ id: PAGE_ID, deleted_count: 0, delete_batch_id: "B7" });
    perms = ["documentation_items:select"];
    const reader = await auth(request(app.getHttpServer()).delete(`/api/kb/pages/${PAGE_ID}`));
    expect(reader.status).toBe(404);
  });

  it("POST restore answers the KbRestoreTrashResult of the contract (200) and runs the hooks path", async () => {
    current = pageRow({ deletedAt: new Date("2026-10-01T00:00:00.000Z") });
    trash.lockPageRow.mockResolvedValue(locked({ deletedAt: current.deletedAt, deleteBatchId: "B7" }));
    const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/restore`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbRestoreTrashResult", res.body.data);
    expect(res.body.data).toEqual({
      id: PAGE_ID,
      revision: 5,
      version: 2,
      updated_at: "2026-10-11T11:00:00.000Z",
      restored_count: 2,
      delete_batch_id: "B7",
    });
    expect(trash.restoreRoot.mock.calls[0][1]).toMatchObject({ parentId: null, position: "a0" });
    expect(pages.insertEvent.mock.calls[0][1]).toMatchObject({ type: "restored" });
  });

  it("POST restore: a live page is 404, a cap is 422 KB_LIMIT_EXCEEDED naming the limit without ids", async () => {
    const live = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/restore`));
    expect(live.status).toBe(404);
    current = pageRow({ deletedAt: new Date("2026-10-01T00:00:00.000Z") });
    trash.lockPageRow.mockResolvedValue(locked({ deletedAt: current.deletedAt, deleteBatchId: "B7" }));
    pages.countLivePages.mockResolvedValue(10_000);
    const full = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/restore`));
    expect(full.status).toBe(422);
    expect(full.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "pages_per_space" } });
    expect(JSON.stringify(full.body.error)).not.toContain(PAGE_ID);
  });

  it("GET trash answers the KbTrashList of the contract for a writer, 403 for a reader, 404 for an unknown space", async () => {
    const res = await auth(request(app.getHttpServer()).get("/api/kb/spaces/_company/trash"));
    expect(res.status).toBe(200);
    assertMatchesExample("KbTrashList", res.body.data);
    expect(res.body.data.items[0]).toMatchObject({ id: PAGE_ID, short_id: SHORT, space_kind: "company", url_path: `/kb/_company/old-plan-${SHORT}` });
    const unknown = await auth(request(app.getHttpServer()).get("/api/kb/spaces/NOPE/trash"));
    expect(unknown.status).toBe(404);
    perms = ["documentation_items:select"];
    const reader = await auth(request(app.getHttpServer()).get("/api/kb/spaces/_company/trash"));
    expect(reader.status).toBe(403);
  });

  it("requires authentication on all three routes", async () => {
    expect((await request(app.getHttpServer()).delete(`/api/kb/pages/${PAGE_ID}`)).status).toBe(401);
    expect((await request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/restore`)).status).toBe(401);
    expect((await request(app.getHttpServer()).get("/api/kb/spaces/_company/trash")).status).toBe(401);
  });
});
