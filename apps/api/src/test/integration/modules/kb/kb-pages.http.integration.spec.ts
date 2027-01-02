import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { applyRequestDefaults } from "../../../../config/request-defaults.js";
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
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
import * as guard from "../../../../modules/kb/content-guard/index.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { KbLinkTargetsService } from "../../../../modules/kb/links/kb-link-targets.service.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesController } from "../../../../modules/kb/pages/kb-pages.controller.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

jest.mock("../../../../modules/kb/content-guard/index.js", () => ({
  ...jest.requireActual("../../../../modules/kb/content-guard/index.js"),
  validateContentIsolated: jest.fn(async () => null),
}));

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";

const descriptor = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});
const space = (over: Record<string, unknown> = {}, key: string | null = null) => ({
  id: SPACE_ID,
  projectKey: key,
  projectName: null,
  descriptor: descriptor(over),
});
const found = (pageOver: Record<string, unknown> = {}, spaceOver: Record<string, unknown> = {}) => ({
  page: {
    id: PAGE_ID,
    tenantId: "tenant-1",
    spaceId: SPACE_ID,
    parentId: null,
    position: "a0",
    shortId: SHORT,
    title: "Deploy guide",
    contentMd: "# Deploy\n",
    version: 2,
    revision: 5,
    deletedAt: null,
    createdBy: "user-1",
    createdAt: new Date("2026-10-11T10:00:00.000Z"),
    updatedBy: "user-1",
    updatedAt: new Date("2026-10-11T11:00:00.000Z"),
    ...pageOver,
  },
  space: space(spaceOver),
});

describe("kb pages and tree over HTTP (guards, validation pipe, filter, envelope)", () => {
  let app: NestExpressApplication;
  let repository: Record<string, jest.Mock> & { client: unknown };
  let permissions: { getPermissionsAsStrings: jest.Mock };
  let perms: string[];
  const tx = { $executeRaw: jest.fn(async () => 1) };

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    repository = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT ? found() : null,
      ),
      findSpaceById: jest.fn(async (_db: unknown, tenantId: string) => (tenantId === "tenant-1" ? space() : null)),
      findPersonalSpace: jest.fn(async () => null),
      ensureCompany: jest.fn(async () => SPACE_ID),
      ensurePersonal: jest.fn(async () => SPACE_ID),
      findSpaceByKey: jest.fn(async () => space({ kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY")),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      setLockTimeout: jest.fn(),
      lockSpaceTree: jest.fn(),
      findPageRow: jest.fn(),
      depthOf: jest.fn(async () => 1),
      countLiveChildren: jest.fn(async () => 0),
      countLivePages: jest.fn(async () => 0),
      countAllPages: jest.fn(async () => 0),
      lastPosition: jest.fn(async () => null),
      neighborPosition: jest.fn(async () => null),
      insertPage: jest.fn(async () => ({ createdAt: new Date("2026-10-11T12:00:00.000Z"), updatedAt: new Date("2026-10-11T12:00:00.000Z") })),
      insertVersion: jest.fn(),
      insertRevision: jest.fn(),
      insertEvent: jest.fn(),
      listTree: jest.fn(async () => []),
    } as any;
    permissions = { getPermissionsAsStrings: jest.fn(async () => perms) };
    const prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      team: { findMany: jest.fn(async () => []) },
    };
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);

    const moduleRef = await Test.createTestingModule({
      controllers: [KbPagesController],
      providers: [
        KbPrincipalService,
        KbPagesService,
        KbContentValidationGate,
        KbLinkTargetsService,
        { provide: KbLinksRepository, useValue: { resolvePageIds: jest.fn(async () => []), resolveSpecIds: jest.fn(async () => []) } },
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: KbPagesRepository, useValue: repository },
        { provide: MissionRefResolver, useValue: { withMissionRef: jest.fn(async (s: unknown) => s) } },
        { provide: PermissionsService, useValue: permissions },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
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
    app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService), new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  describe("GET /api/kb/pages/:page", () => {
    it("returns the page by UUID and by short id, matching the contract example shape", async () => {
      const byId = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}`));
      const byShort = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${SHORT}`));
      expect(byId.status).toBe(200);
      expect(byShort.body.data).toEqual(byId.body.data);
      assertMatchesExample("KbPage", byId.body.data);
      expect(byId.body.data).toMatchObject({
        id: PAGE_ID,
        short_id: SHORT,
        url_path: `/kb/_company/deploy-guide-${SHORT}`,
        space_kind: "company",
        canonical: true,
        revision: 5,
        version: 2,
        capabilities: { read: true, write: true, delete: false },
      });
      expect(byId.body.data.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("answers a byte-identical KB_NOT_FOUND for unknown, malformed, unreadable and trashed-for-reader ids (never 400/422)", async () => {
      repository.findPage.mockImplementation(async (_t: string, by: { id?: string; shortId?: string }) => {
        if (by.id === "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02") return found({}, { kind: "personal", ownerUserId: "someone-else" });
        if (by.id === "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a03") return found({ deletedAt: new Date() });
        return null;
      });
      perms = ["documentation_items:select"];
      const refs = [
        "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a99", // unknown
        "not-a-uuid",
        "%27%3B%20DROP%20TABLE",
        "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02", // personal page of another user
        "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a03", // trashed, reader
        "k7Xp3mQ9a0", // short id with a character outside the alphabet
      ];
      const results = [];
      for (const ref of refs) {
        const res = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${ref}`));
        results.push({ ref, status: res.status, error: res.body.error?.message, code: res.body.error?.statusCode });
      }
      for (const r of results) {
        expect({ status: r.status, error: r.error, code: r.code }).toEqual({
          status: 404,
          error: { code: "KB_NOT_FOUND", message: expect.any(String) },
          code: 404,
        });
        expect(JSON.stringify(r.error)).not.toContain(r.ref);
      }
      expect(new Set(results.map((r) => JSON.stringify(r.error))).size).toBe(1);
    });

    it("requires authentication", async () => {
      const res = await request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}`);
      expect(res.status).toBe(401);
    });

    it("a copy carries copied_from { short_id, url_path } of a readable source; otherwise the key is absent (AC-06, D-03)", async () => {
      // The repository answers the source only when asked for the caller (its SQL holds the read check).
      let source: Record<string, unknown> | null = { shortId: "Src2345678", title: "Release runbook", spaceKind: "project", projectKey: "ALY" };
      repository.findPage.mockImplementation(
        async (_t: string, by: { id?: string; shortId?: string }, options: { copiedFromReadableBy?: { userId: string } } = {}) => {
          if (by.id !== PAGE_ID && by.shortId !== SHORT) return null;
          return options.copiedFromReadableBy?.userId === "user-1" ? { ...found(), copiedFrom: source } : found();
        },
      );
      const copy = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${PAGE_ID}`));
      expect(copy.status).toBe(200);
      expect(copy.body.data.copied_from).toEqual({ short_id: "Src2345678", url_path: "/kb/ALY/release-runbook-Src2345678" });
      assertMatchesExample("KbPage", copy.body.data);
      const resolved = await auth(request(app.getHttpServer()).get("/api/kb/pages/resolve").query({ path: `/kb/_company/x-${SHORT}` }));
      expect(resolved.body.data.copied_from).toEqual(copy.body.data.copied_from);

      source = null;
      const plain = await auth(request(app.getHttpServer()).get(`/api/kb/pages/${SHORT}`));
      expect(plain.status).toBe(200);
      expect(Object.keys(plain.body.data)).not.toContain("copied_from");
      assertMatchesExample("KbPage", plain.body.data);
    });
  });

  describe("GET /api/kb/pages/resolve?path=", () => {
    it("is routed before pages/:page and returns canonical false with the canonical url_path", async () => {
      const res = await auth(
        request(app.getHttpServer()).get("/api/kb/pages/resolve").query({ path: `/kb/ALY/old-title-${SHORT}` }),
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ id: PAGE_ID, canonical: false, url_path: `/kb/_company/deploy-guide-${SHORT}` });
      expect(repository.findPage).toHaveBeenCalledWith("tenant-1", { shortId: SHORT }, {
        includeContent: true,
        copiedFromReadableBy: expect.objectContaining({ userId: "user-1", tenantId: "tenant-1" }),
      });
      assertMatchesExample("KbPage", res.body.data);
    });

    it("exact canonical path is canonical true; missing, repeated or malformed path is KB_NOT_FOUND (not 422)", async () => {
      const exact = await auth(
        request(app.getHttpServer()).get("/api/kb/pages/resolve").query({ path: `/kb/_company/deploy-guide-${SHORT}` }),
      );
      expect(exact.body.data.canonical).toBe(true);
      for (const query of ["", "?path=", "?path=a&path=b", "?path=/kb/x", "?path[x]=1"]) {
        const res = await auth(request(app.getHttpServer()).get(`/api/kb/pages/resolve${query}`));
        expect({ query, status: res.status, code: res.body.error?.message?.code }).toEqual({
          query,
          status: 404,
          code: "KB_NOT_FOUND",
        });
      }
    });
  });

  describe("POST /api/kb/pages", () => {
    it("creates a page, 201 with the mutation shape plus short_id, url_path and space_kind", async () => {
      repository.findSpaceById.mockResolvedValue(space({ kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({
        space: "ALY",
        title: "Runbook",
        content_md: "# Runbook\n",
      });
      expect(res.status).toBe(201);
      assertMatchesExample("KbCreateResult", res.body.data);
      expect(res.body.data).toMatchObject({ revision: 1, version: 1, updated_at: "2026-10-11T12:00:00.000Z", space_kind: "project" });
      expect(res.body.data.url_path).toMatch(new RegExp(`^/kb/ALY/runbook-${res.body.data.short_id}$`));
      const version = repository.insertVersion.mock.calls[0][1];
      expect(version).toMatchObject({ source: "human", actorId: "user-1", closed: false });
    });

    it("passes for a multi-team user without X-Team-Id (the /kb exemption of the team interceptor)", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages"))
        .set("x-test-teams", "team-1,team-2")
        .set("x-test-team", "none")
        .send({ space: SPACE_ID, title: "No team header" });
      expect(res.status).toBe(201);
    });

    it("rejects the channel claims and server-owned fields of the client (400 VALIDATION_FAILED, nothing created)", async () => {
      const extras = [
        { source: "migration" },
        { actor_id: "u2" },
        { short_id: "AAAAAAAAAA" },
        { id: "forced" },
        { position: "a0" },
        { version: 9 },
        { revision: 9 },
        { space_kind: "company" },
      ];
      for (const extra of extras) {
        const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", ...extra });
        expect({ extra, status: res.status }).toEqual({ extra, status: 400 });
      }
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("ignores a tenant_id in the body (AC-37): the page is created in the caller's tenant", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({
        space: SPACE_ID,
        title: "Mine",
        tenant_id: "another-tenant",
      });
      expect(res.status).toBe(201);
      expect(repository.insertPage.mock.calls[0][1]).toMatchObject({ tenantId: "tenant-1" });
      expect(repository.lockSpaceTree).toHaveBeenCalledTimes(1);
    });

    it("an id of another tenant (space or parent) is KB_NOT_FOUND, same as an unknown id", async () => {
      repository.findSpaceById.mockImplementation(async (_db: unknown, tenantId: string) => (tenantId === "tenant-1" ? null : space()));
      const spaceRes = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", tenant_id: "other" });
      expect(spaceRes.status).toBe(404);
      expect(spaceRes.body.error.message.code).toBe("KB_NOT_FOUND");
      repository.findSpaceById.mockImplementation(async () => space());
      repository.findPage.mockResolvedValue(null);
      const parentRes = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", parent: PAGE_ID });
      expect(parentRes.status).toBe(404);
      expect(parentRes.body.error.message).toEqual(spaceRes.body.error.message);
    });

    it("tenant_id of any JSON type is accepted and ignored", async () => {
      for (const tenant_id of [7, {}, null, ["x"], "t"]) {
        const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", tenant_id });
        expect({ tenant_id, status: res.status }).toEqual({ tenant_id, status: 201 });
        expect(repository.insertPage.mock.calls.at(-1)?.[1]).toMatchObject({ tenantId: "tenant-1" });
      }
    });

    it("a space with a NUL answers the same 404 as an unknown space, before any query", async () => {
      repository.findSpaceByKey.mockResolvedValue(null);
      const unknown = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: "NOPE", title: "x" });
      const nul = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: "A\u0000", title: "x" });
      expect(nul.status).toBe(404);
      expect(nul.body.error.message).toEqual(unknown.body.error.message);
      const calls = repository.findSpaceByKey.mock.calls.length;
      await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: "\uD800", title: "x" });
      expect(repository.findSpaceByKey.mock.calls.length).toBe(calls);
    });

    it("a NUL in the title is 422 KB_INVALID_CONTENT, not a database 500", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "a\u0000b" });
      expect(res.status).toBe(422);
      expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "title.unstorable_character" } });
    });

    it("takes the source from the authenticated channel: MCP delegation is agent", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages"))
        .set("x-test-mcp", "1")
        .send({ space: SPACE_ID, title: "From an agent", mission_ref: "ALY-42.18" });
      expect(res.status).toBe(201);
      expect(repository.insertVersion.mock.calls[0][1]).toMatchObject({ source: "agent" });
    });

    it("answers KB_FORBIDDEN for a reader and KB_NOT_FOUND for an unreadable space", async () => {
      perms = ["documentation_items:select"];
      const forbidden = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x" });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
      repository.findSpaceById.mockResolvedValue(space({ kind: "personal", ownerUserId: "someone-else" }));
      const hidden = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x" });
      expect(hidden.status).toBe(404);
      expect(hidden.body.error.message.code).toBe("KB_NOT_FOUND");
    });

    it("maps content rules and limits (KB_LIMIT_EXCEEDED 422) without echoing the content", async () => {
      (guard.validateContentIsolated as jest.Mock).mockResolvedValue({ rule: "content.html_block" });
      const html = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({
        space: SPACE_ID,
        title: "x",
        content_md: "<script>alert(1)</script>",
      });
      expect(html.status).toBe(422);
      expect(html.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
      expect(JSON.stringify(html.body)).not.toContain("alert(1)");
      const long = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "t".repeat(201) });
      expect(long.status).toBe(422);
      expect(long.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "title_length" } });
    });

    it("validates the shape of the body with VALIDATION_FAILED (title and space required)", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ content_md: "x" });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("KB_");
    });

    it("a malformed parent id is KB_NOT_FOUND, not a validation error", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", parent: "../../etc" });
      expect(res.status).toBe(404);
      expect(res.body.error.message.code).toBe("KB_NOT_FOUND");
      const numeric = await auth(request(app.getHttpServer()).post("/api/kb/pages")).send({ space: SPACE_ID, title: "x", parent: 7 });
      expect(numeric.status).toBe(404);
    });
  });

  describe("GET /api/kb/spaces/:space/tree", () => {
    it("lists nodes with identity fields and capabilities, without content", async () => {
      repository.listTree.mockResolvedValue([
        {
          id: PAGE_ID,
          shortId: SHORT,
          parentId: null,
          title: "Deploy guide",
          position: "a0",
          version: 1,
          revision: 1,
          updatedAt: new Date("2026-10-11T12:00:00.000Z"),
          hasChildren: false,
        },
      ]);
      const res = await auth(request(app.getHttpServer()).get("/api/kb/spaces/ALY/tree").query({ depth: 2 }));
      expect(res.status).toBe(200);
      assertMatchesExample("KbTree", res.body.data);
      expect(res.body.data.depth).toBe(2);
      expect(res.body.data.nodes[0]).toMatchObject({ short_id: SHORT, url_path: `/kb/ALY/deploy-guide-${SHORT}`, space_kind: "project" });
      expect(res.body.data.nodes[0]).not.toHaveProperty("content_md");
    });

    it("`~me` without a personal space is an empty 200, never 404", async () => {
      const res = await auth(request(app.getHttpServer()).get("/api/kb/spaces/~me/tree"));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ space_id: null, nodes: [] });
    });

    it("an encoded NUL or odd space segment is the same 404, never a 500", async () => {
      repository.findSpaceByKey.mockResolvedValue(null);
      const unknown = await auth(request(app.getHttpServer()).get("/api/kb/spaces/NOPE/tree"));
      for (const segment of ["%00", "A%00", "a%20b", "A".repeat(40)]) {
        const res = await auth(request(app.getHttpServer()).get(`/api/kb/spaces/${segment}/tree`));
        expect({ segment, status: res.status }).toEqual({ segment, status: 404 });
        expect(res.body.error.message).toEqual(unknown.body.error.message);
      }
    });

    it("`~me` whose space is orphaned is the same 404 as by UUID", async () => {
      repository.findPersonalSpace.mockResolvedValue(space({ kind: "personal", ownerUserId: "user-1", orphanedAt: new Date() }));
      const res = await auth(request(app.getHttpServer()).get("/api/kb/spaces/~me/tree"));
      expect(res.status).toBe(404);
      expect(res.body.error.message.code).toBe("KB_NOT_FOUND");
    });

    it("rejects an out-of-range depth with VALIDATION_FAILED and an unknown space with KB_NOT_FOUND", async () => {
      const bad = await auth(request(app.getHttpServer()).get("/api/kb/spaces/ALY/tree").query({ depth: 99 }));
      expect(bad.status).toBe(400);
      repository.findSpaceByKey.mockResolvedValue(null);
      const unknown = await auth(request(app.getHttpServer()).get("/api/kb/spaces/NOPE/tree"));
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.message.code).toBe("KB_NOT_FOUND");
    });
  });

  it("uses the business guard stack, the single-string path and exactly the route table handlers", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, KbPagesController)).toEqual([
      AuthGuard,
      TenantSecurityGuard,
      PermissionsGuard,
      TeamScopeGuard,
    ]);
    expect(Reflect.getMetadata(PATH_METADATA, KbPagesController)).toBe("kb");
    const proto = KbPagesController.prototype;
    const table: Array<[keyof typeof proto, { path: string; method: string }]> = [
      ["tree", KB_ROUTES.tree],
      ["create", KB_ROUTES.createPage],
      ["resolve", KB_ROUTES.resolvePage],
      ["get", KB_ROUTES.getPage],
    ];
    const verbs: Record<string, number> = { GET: 0, POST: 1 };
    for (const [name, route] of table) {
      expect(Reflect.getMetadata(PATH_METADATA, proto[name])).toBe(route.path);
      expect(Reflect.getMetadata(METHOD_METADATA, proto[name])).toBe(verbs[route.method]);
    }
    const order = Object.getOwnPropertyNames(proto).filter((n) => n !== "constructor");
    expect(order.indexOf("resolve")).toBeLessThan(order.indexOf("get"));
  });
});
