import { INestApplication } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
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
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbLinksController } from "../../../../modules/kb/links/kb-links.controller.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KbLinksService } from "../../../../modules/kb/links/kb-links.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SRC_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a11";
const SPEC_ID = "5e5e5e5e-0000-4000-8000-0000000005e5";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const SHORT = "k7Xp3mQ9ab";

const descriptor = {
  kind: "company" as const, tenantId: "tenant-1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const page = {
  id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT, title: "Target",
  contentMd: null, version: 1, revision: 1, deletedAt: null as Date | null, createdBy: "user-1",
  createdAt: new Date("2026-10-11T10:00:00.000Z"), updatedBy: "user-1", updatedAt: new Date("2026-10-11T10:00:00.000Z"),
};
const hit = {
  id: SRC_ID, shortId: "Zq4Rt8Wn2c", title: "Runbook", updatedAt: new Date("2026-10-11T11:00:00.000Z"),
  spaceKind: "project" as const, projectKey: "ALY", snippet: "See the deploy guide for the pipeline steps.",
};

describe("kb links over HTTP (backlinks, spec pages)", () => {
  let app: INestApplication;
  let links: Record<string, jest.Mock>;
  let perms: string[];
  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  beforeEach(async () => {
    perms = ["documentation_items:select", "projects:select"];
    links = {
      listBacklinks: jest.fn(async () => [hit]),
      listSpecPages: jest.fn(async () => [hit]),
      findReadableSpec: jest.fn(async (_p: unknown, ref: { id?: string; key?: string }) =>
        ref.key === "ALY-42" || ref.id === SPEC_ID ? { id: SPEC_ID, key: "ALY-42" } : null,
      ),
    };
    const pages = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT ? { page, space } : null,
      ),
    };
    const prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      team: { findMany: jest.fn(async () => []) },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbLinksController],
      providers: [
        KbPrincipalService,
        KbLinksService,
        KbPageResolver,
        { provide: KbPagesRepository, useValue: pages },
        { provide: KbLinksRepository, useValue: links },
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

  it("are the backlinks and specPages rows of the route table, delegated, behind the guard stack, read only (no write route)", () => {
    expect(KB_ROUTES.backlinks).toMatchObject({ method: "GET", path: "pages/:page/backlinks", delegated: true });
    expect(KB_ROUTES.specPages).toMatchObject({ method: "GET", path: "specs/:spec/pages", delegated: true });
    expect(Reflect.getMetadata(PATH_METADATA, KbLinksController)).toBe("kb");
    expect(Reflect.getMetadata(GUARDS_METADATA, KbLinksController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    const proto = KbLinksController.prototype as unknown as Record<string, object>;
    const handlers = Object.getOwnPropertyNames(KbLinksController.prototype).filter((n) => n !== "constructor");
    expect(handlers.sort()).toEqual(["backlinks", "specPages"]);
    for (const name of handlers) expect(Reflect.getMetadata(METHOD_METADATA, proto[name])).toBe(0); // RequestMethod.GET
  });

  it("GET backlinks answers the KbBacklinkList of the contract with short_id, url_path and space_kind", async () => {
    const res = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbBacklinkList", res.body.data);
    expect(res.body.data).toEqual({
      page_id: PAGE_ID,
      items: [
        {
          id: SRC_ID, short_id: "Zq4Rt8Wn2c", url_path: "/kb/ALY/runbook-Zq4Rt8Wn2c", space_kind: "project",
          title: "Runbook", snippet: "See the deploy guide for the pipeline steps.",
        },
      ],
      next_cursor: null,
    });
    expect(links.listBacklinks.mock.calls[0][1]).toMatchObject({ targetPageId: PAGE_ID, targetShortId: SHORT, after: null, limit: 26 });
  });

  it("GET backlinks accepts the short id and passes limit and cursor as plain query values", async () => {
    const first = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${SHORT}/backlinks?limit=1`));
    expect(first.status).toBe(200);
    links.listBacklinks.mockResolvedValueOnce([hit, { ...hit, id: "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a12" }]);
    const paged = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks?limit=1`));
    expect(paged.body.data.items).toHaveLength(1);
    expect(typeof paged.body.data.next_cursor).toBe("string");
    const next = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks?limit=1&cursor=${paged.body.data.next_cursor}`));
    expect(next.status).toBe(200);
    expect(links.listBacklinks.mock.calls.at(-1)?.[1].after).toEqual({ updatedAt: "2026-10-11T11:00:00.000Z", id: SRC_ID });
  });

  it("GET backlinks: unknown, malformed and unreadable pages and a malformed cursor are the same 404", async () => {
    const unknown = await auth(request(app.getHttpServer()).get("/api/kb/pages/5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a99/backlinks"));
    const malformed = await auth(request(app.getHttpServer()).get("/api/kb/pages/not-a-page/backlinks"));
    const cursor = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks?cursor=%21%21`));
    expect([unknown.status, malformed.status, cursor.status]).toEqual([404, 404, 404]);
    expect(JSON.stringify(unknown.body.error.message)).toEqual(JSON.stringify(malformed.body.error.message));
    perms = [];
    links.listBacklinks.mockClear();
    const unreadable = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks`));
    expect(unreadable.status).toBe(404);
    expect(links.listBacklinks).not.toHaveBeenCalled();
  });

  it("GET spec pages answers the KbSpecPageList of the contract by spec key and by UUID", async () => {
    const byKey = await auth(request(app.getHttpServer()).get("/api/kb/specs/ALY-42/pages"));
    expect(byKey.status).toBe(200);
    assertMatchesExample("KbSpecPageList", byKey.body.data);
    expect(byKey.body.data).toEqual({
      spec_id: SPEC_ID,
      items: [
        {
          id: SRC_ID, short_id: "Zq4Rt8Wn2c", url_path: "/kb/ALY/runbook-Zq4Rt8Wn2c", space_kind: "project",
          title: "Runbook", updated_at: "2026-10-11T11:00:00.000Z", snippet: "See the deploy guide for the pipeline steps.",
        },
      ],
      next_cursor: null,
    });
    expect(links.listSpecPages.mock.calls[0][1]).toMatchObject({ specId: SPEC_ID, specKey: "ALY-42", after: null, limit: 26 });
    const byId = await auth(request(app.getHttpServer()).get(`/api/kb/specs/${SPEC_ID}/pages`));
    expect(byId.status).toBe(200);
    assertMatchesExample("KbSpecPageList", byId.body.data);
    // the UUID route builds the snippet around the spec's key, read from the spec row
    expect(links.listSpecPages.mock.calls[1][1]).toMatchObject({ specId: SPEC_ID, specKey: "ALY-42" });
  });

  it("GET spec pages documents its snippet in Swagger like the backlinks route (ALY-54 AC-08)", () => {
    const handler = KbLinksController.prototype.specPages;
    const operation = Reflect.getMetadata("swagger/apiOperation", handler) as { summary?: string };
    const responses = Reflect.getMetadata("swagger/apiResponse", handler) as Record<string, { description?: string }>;
    expect(operation.summary).toContain("a context snippet of at most 160 characters around the first @KEY mention");
    expect(responses["200"].description).toContain("snippet");
  });

  it("GET spec pages: an unknown or unreadable spec, or a caller without projects read, is 404 and lists nothing", async () => {
    const unknown = await auth(request(app.getHttpServer()).get("/api/kb/specs/ALY-99/pages"));
    expect(unknown.status).toBe(404);
    perms = ["documentation_items:select"];
    const noProjects = await auth(request(app.getHttpServer()).get("/api/kb/specs/ALY-42/pages"));
    expect(noProjects.status).toBe(404);
    expect(links.listSpecPages).not.toHaveBeenCalled();
  });

  it("requires authentication on both routes and has no write route (a POST is not found)", async () => {
    expect((await request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}/backlinks`)).status).toBe(401);
    expect((await request(app.getHttpServer()).get("/api/kb/specs/ALY-42/pages")).status).toBe(401);
    expect((await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/backlinks`).send({}))).status).toBe(404);
  });
});
