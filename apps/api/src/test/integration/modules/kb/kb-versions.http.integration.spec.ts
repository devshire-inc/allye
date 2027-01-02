import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { applyRequestDefaults } from "../../../../config/request-defaults.js";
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
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbVersionsController } from "../../../../modules/kb/versions/kb-versions.controller.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { KbRedactService } from "../../../../modules/kb/versions/redact.service.js";
import { FakeVersionsRepo } from "../../../unit/modules/kb/versions/fake-versions-repo.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

jest.mock("../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../modules/kb/content-guard/index.js");
  return {
    ...actual,
    validateContentIsolated: jest.fn(async () => null),
    splitBlocksIsolated: jest.fn(async (md: string) => ({
      blocks: actual.parseMarkdown(md).map((b: { type: string; start: number; end: number }) => ({ type: b.type, start: b.start, end: b.end })),
    })),
  };
});

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const descriptor = {
  kind: "company" as const, tenantId: "tenant-1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };

describe("kb versions over HTTP (guards, validation pipe, filter, envelope)", () => {
  let app: NestExpressApplication;
  let repo: FakeVersionsRepo;
  let perms: string[];
  let trashed: Date | null;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const addRow = (version: number, title: string, contentMd: string, closed = true) =>
    repo.versions.push({
      id: `v${version}`, tenantId: "tenant-1", pageId: PAGE_ID, version, title, contentMd, source: "human",
      actorId: "user-1", actorClient: null, missionRef: null, startedAt: Date.parse("2026-10-11T10:00:00Z") + version,
      lastSaveAt: Date.parse("2026-10-11T10:00:00Z") + version,
      closedAt: closed ? Date.parse("2026-10-11T10:00:00Z") + version : null, restoredFrom: null, redactedAt: null,
    });

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    trashed = null;
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, tenantId: "tenant-1", version: 2, revision: 4, title: "Two", contentMd: "# Two\n\nbody\n" });
    addRow(1, "One", "# One\n\nbody\n");
    addRow(2, "Two", "# Two\n\nbody\n", false);
    (repo as unknown as Record<string, unknown>).client = {};
    (repo as unknown as Record<string, unknown>).listVersions = jest.fn(
      async (_d: unknown, a: { before: number | null; limit: number }) =>
        repo.versions
          .filter((v) => a.before === null || v.version < a.before)
          .sort((x, y) => y.version - x.version)
          .slice(0, a.limit)
          .map((v) => ({
            id: v.id, version: v.version, title: v.title, source: v.source, actorId: v.actorId, actorClient: v.actorClient,
            missionRef: v.missionRef, startedAt: new Date(v.startedAt), lastSaveAt: new Date(v.lastSaveAt),
            closedAt: v.closedAt === null ? null : new Date(v.closedAt), restoredFrom: v.restoredFrom, redactedAt: null,
          })),
    );
    const pagesRepo = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: "Deploy guide", contentMd: repo.pages.get(PAGE_ID)!.contentMd, version: 2, revision: 4, deletedAt: trashed, createdBy: "user-1",
                createdAt: new Date(), updatedBy: "user-1", updatedAt: new Date(),
              },
              space,
            }
          : null,
      ),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    const prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) }, team: { findMany: jest.fn(async () => []) } };
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);

    const moduleRef = await Test.createTestingModule({
      controllers: [KbVersionsController],
      providers: [
        KbPrincipalService,
        KbVersionsService,
        { provide: KbRedactService, useValue: {} }, // the redact route has its own spec (kb-redact.http.integration.spec.ts)
        KbContentValidationGate,
        KbLinkTargetsService,
        { provide: KbLinksRepository, useValue: { resolvePageIds: jest.fn(async () => []), resolveSpecIds: jest.fn(async () => []) } },
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: MissionRefResolver, useValue: { withMissionRef: async (s: unknown) => s } },
        { provide: KbPagesRepository, useValue: pagesRepo },
        { provide: KbVersionsRepository, useValue: repo },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn(async () => perms) } },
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
  const http = () => request(app.getHttpServer());

  it("handlers match the KB_ROUTES rows exactly, under the single-string controller path kb", () => {
    expect(Reflect.getMetadata(PATH_METADATA, KbVersionsController)).toBe("kb");
    const proto = KbVersionsController.prototype as unknown as Record<string, object>;
    const handled = Object.getOwnPropertyNames(proto)
      .filter((n) => Reflect.getMetadata(METHOD_METADATA, proto[n]) !== undefined)
      .map((n) => `${Reflect.getMetadata(METHOD_METADATA, proto[n])}:${Reflect.getMetadata(PATH_METADATA, proto[n])}`)
      .sort();
    const verb: Record<string, number> = { GET: 0, POST: 1, PUT: 2 };
    const rows = [KB_ROUTES.listVersions, KB_ROUTES.getVersion, KB_ROUTES.diffVersions, KB_ROUTES.restoreVersion, KB_ROUTES.savePage, KB_ROUTES.redact]
      .map((r) => `${verb[r.method]}:${r.path}`)
      .sort();
    expect(handled).toEqual(rows);
    const guards = Reflect.getMetadata(GUARDS_METADATA, KbVersionsController) as unknown[];
    expect(guards).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
  });

  it("GET versions lists newest first and matches the contract shape; query is paginated", async () => {
    const res = await auth(http().get(`/api/kb/pages/${SHORT}/versions`).query({ limit: "1" }));
    expect(res.status).toBe(200);
    assertMatchesExample("KbVersionList", res.body.data);
    expect(res.body.data.items.map((i: { version: number }) => i.version)).toEqual([2]);
    expect(res.body.data.next_cursor).toBe("2");
    const next = await auth(http().get(`/api/kb/pages/${PAGE_ID}/versions`).query({ cursor: "2" }));
    expect(next.body.data.items.map((i: { version: number }) => i.version)).toEqual([1]);
    expect(JSON.stringify(res.body)).not.toContain("body");
  });

  it("GET version returns title and content; a missing or malformed one is the same KB_NOT_FOUND", async () => {
    const ok = await auth(http().get(`/api/kb/pages/${PAGE_ID}/versions/1`));
    expect(ok.status).toBe(200);
    assertMatchesExample("KbVersion", ok.body.data);
    expect(ok.body.data).toMatchObject({ title: "One", content_md: "# One\n\nbody\n" });
    const bodies = new Set<string>();
    for (const v of ["99", "abc", "0", "99999999999", "1.5"]) {
      const res = await auth(http().get(`/api/kb/pages/${PAGE_ID}/versions/${v}`));
      expect({ v, status: res.status, code: res.body.error?.message?.code }).toEqual({ v, status: 404, code: "KB_NOT_FOUND" });
      bodies.add(JSON.stringify(res.body.error.message));
    }
    const page = await auth(http().get("/api/kb/pages/not-a-page/versions/1"));
    bodies.add(JSON.stringify(page.body.error.message));
    expect(bodies.size).toBe(1);
  });

  it("GET diff compares two versions and rejects missing or malformed ids with KB_NOT_FOUND (never 400)", async () => {
    const ok = await auth(http().get(`/api/kb/pages/${PAGE_ID}/diff`).query({ from: "1", to: "2" }));
    expect(ok.status).toBe(200);
    assertMatchesExample("KbDiff", ok.body.data);
    expect(ok.body.data.items.map((i: { type: string }) => i.type)).toContain("changed");
    for (const query of ["", "?from=1", "?from=1&to=zz", "?from=1&to=1&to=2", "?from[a]=1&to=2"]) {
      const res = await auth(http().get(`/api/kb/pages/${PAGE_ID}/diff${query}`));
      expect({ query, status: res.status, code: res.body.error?.message?.code }).toEqual({ query, status: 404, code: "KB_NOT_FOUND" });
    }
  });

  it("restore: 200 mutation shape, closes the session, closed version with restored_from", async () => {
    const res = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbRestoreVersionResult", res.body.data);
    expect(res.body.data).toMatchObject({ created: true, restored_from: 1, version: 3 });
    expect(repo.versions.filter((v) => v.closedAt === null)).toHaveLength(0);
    expect(repo.versions.find((v) => v.version === 3)).toMatchObject({ restoredFrom: 1, source: "human", actorId: "user-1" });
  });

  it("restore of the current content answers created false and writes nothing", async () => {
    const res = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/2/restore`));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: false, version: 2, revision: 4, restored_from: 2 });
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(repo.versions.find((v) => v.version === 2)!.closedAt).not.toBeNull(); // the session is still closed
  });

  it("restore accepts an optional base_revision body: a mismatch is 409 KB_STALE_REVISION, a bad type is 400", async () => {
    const stale = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).send({ base_revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 4 } });
    const ok = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).send({ base_revision: 4 });
    expect(ok.status).toBe(200);
    const nul = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).send({ base_revision: null });
    expect(nul.status).toBe(200); // null is absent, not a mismatch
    const bad = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).send({ base_revision: "x" });
    expect(bad.status).toBe(400);
    const extra = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).send({ source: "migration" });
    expect(extra.status).toBe(400);
  });

  it("throttles diff (20/min) and restore (10/min) per the route decorators", () => {
    const proto = KbVersionsController.prototype as unknown as Record<string, object>;
    const limit = (name: string) => Reflect.getMetadata("THROTTLER:LIMITdefault", proto[name]);
    const ttl = (name: string) => Reflect.getMetadata("THROTTLER:TTLdefault", proto[name]);
    expect([limit("diff"), ttl("diff")]).toEqual([20, 60000]);
    expect([limit("restore"), ttl("restore")]).toEqual([10, 60000]);
  });

  describe("PUT pages/:page (savePage)", () => {
    const BASE = "# Two\n\nbody\n\nfoot\n";
    const CURRENT = "# Two\n\nbody edited\n\nfoot\n";
    beforeEach(() => {
      repo.pages.get(PAGE_ID)!.contentMd = CURRENT;
      repo.revisions.push({ pageId: PAGE_ID, revision: 3, contentSha256: contentSha256(BASE) });
    });
    const put = (payload: unknown) => auth(http().put(`/api/kb/pages/${PAGE_ID}`)).send(payload as object);

    it("overwrites the current revision and answers the mutation shape", async () => {
      const res = await put({ base_revision: 4, title: "New", content_md: "# New\n" });
      expect(res.status).toBe(200);
      assertMatchesExample("KbMutationResult", res.body.data);
      expect(res.body.data).toMatchObject({ id: PAGE_ID, revision: 5 });
      expect(res.body.data).not.toHaveProperty("merged");
      expect(repo.revisions.find((r) => r.revision === 5)!.contentSha256).toBe(contentSha256("# New\n"));
    });

    it("merges a stale save and answers merged: true", async () => {
      const res = await put({ base_revision: 3, base_md: BASE, content_md: "# Two\n\nbody\n\nfoot edited\n" });
      expect(res.status).toBe(200);
      assertMatchesExample("KbMergeResult", res.body.data);
      expect(res.body.data).toMatchObject({ merged: true, revision: 5 });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe("# Two\n\nbody edited\n\nfoot edited\n");
    });

    it("answers 409 KB_BLOCK_CONFLICT with the current content and revision, nothing saved", async () => {
      const res = await put({ base_revision: 3, base_md: BASE, content_md: "# Two\n\nbody mine\n\nfoot\n" });
      expect(res.status).toBe(409);
      assertMatchesExample("KB_BLOCK_CONFLICT", res.body.error.message);
      expect(res.body.error.message.details).toMatchObject({ revision: 4, content_md: CURRENT });
      expect(res.body.error.message.details.conflicts).toHaveLength(1);
      expect(repo.updatePage).not.toHaveBeenCalled();
    });

    it("answers 409 KB_STALE_REVISION for a stale save without base_md and for a forged base", async () => {
      const none = await put({ base_revision: 3, content_md: "x\n" });
      expect(none.status).toBe(409);
      assertMatchesExample("KB_STALE_REVISION", none.body.error.message);
      const forged = await put({ base_revision: 3, base_md: "forged\n", content_md: "x\n" });
      expect(forged.body.error.message).toMatchObject({ code: "KB_STALE_REVISION", details: { revision: 4 } });
      expect(repo.updatePage).not.toHaveBeenCalled();
    });

    it("validates the body: base_revision is required, unknown fields are 400, tenant_id is ignored", async () => {
      expect((await put({ content_md: "x" })).status).toBe(400);
      expect((await put({ base_revision: 4, content_md: "x", source: "agent" })).status).toBe(400);
      expect((await put({ base_revision: 4 })).body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "save.invalid_input" } });
      expect((await put({ base_revision: 4, content_md: "x\n", tenant_id: "other" })).status).toBe(200);
    });

    it("a reader gets 403 and requires authentication; the route is throttled", async () => {
      perms = ["documentation_items:select"];
      const forbidden = await put({ base_revision: 4, content_md: "x" });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
      expect((await http().put(`/api/kb/pages/${PAGE_ID}`).send({ base_revision: 4, content_md: "x" })).status).toBe(401);
      const proto = KbVersionsController.prototype as unknown as Record<string, object>;
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.save)).toBe(120);
    });
  });

  it("authorization order: reader gets 404 for unknown, 403 for a write, no row is written", async () => {
    perms = ["documentation_items:select"];
    const forbidden = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`));
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
    const missing = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/77/restore`));
    expect(missing.status).toBe(404);
    perms = [];
    const none = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`));
    expect(none.status).toBe(404);
    expect(repo.insertVersion).not.toHaveBeenCalled();
  });

  it("a trashed page is visible to writers only; restore into the trash is KB_INVALID_CONTENT", async () => {
    trashed = new Date();
    repo.pages.get(PAGE_ID)!.deletedAt = trashed;
    const writer = await auth(http().get(`/api/kb/pages/${PAGE_ID}/versions`));
    expect(writer.status).toBe(200);
    const restore = await auth(http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`));
    expect(restore.status).toBe(422);
    expect(restore.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
    perms = ["documentation_items:select"];
    const reader = await auth(http().get(`/api/kb/pages/${PAGE_ID}/versions`));
    expect(reader.status).toBe(404);
  });

  it("requires authentication on every route", async () => {
    for (const path of [`/versions`, `/versions/1`, `/diff?from=1&to=2`]) {
      expect((await http().get(`/api/kb/pages/${PAGE_ID}${path}`)).status).toBe(401);
    }
    expect((await http().post(`/api/kb/pages/${PAGE_ID}/versions/1/restore`)).status).toBe(401);
  });
});
