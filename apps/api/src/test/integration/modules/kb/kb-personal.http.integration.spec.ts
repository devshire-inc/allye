import { INestApplication } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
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
import { KbAttachmentCopier } from "../../../../modules/kb/attachments/attachment-copy.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { KbObjectStorage, KbStorageObjectMissing } from "../../../../modules/kb/attachments/kb-object-storage.js";
import * as guard from "../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbLinkTargetsService } from "../../../../modules/kb/links/kb-link-targets.service.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KbCopyController } from "../../../../modules/kb/pages/copy.controller.js";
import { KbCopyService } from "../../../../modules/kb/pages/copy.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbCaptureController } from "../../../../modules/kb/personal/capture.controller.js";
import { KbCaptureService } from "../../../../modules/kb/personal/capture.service.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

jest.mock("../../../../modules/kb/content-guard/index.js", () => {
  const actual = jest.requireActual("../../../../modules/kb/content-guard/index.js");
  return {
    ...actual,
    validateContentIsolated: jest.fn(async () => null),
    extractAttachmentIdsIsolated: jest.fn(async (md: string) => ({ attachmentIds: actual.extractAttachmentIds(md) })),
  };
});

const SOURCE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const TARGET_ID = "a1b2c3d4-0000-4000-8000-000000000002";
const ATT = "11111111-1111-4111-8111-111111111111";
const PERSONAL_ID = "a1b2c3d4-0000-4000-8000-0000000000ff";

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
const space = (id = SPACE_ID, over: Record<string, unknown> = {}) => ({
  id,
  projectKey: over.kind === "project" ? "ALY" : null,
  projectName: null,
  descriptor: descriptor(over),
});
const found = (contentMd = "# Source\n") => ({
  page: {
    id: SOURCE_ID,
    tenantId: "tenant-1",
    spaceId: SPACE_ID,
    parentId: null,
    position: "a0",
    shortId: SHORT,
    title: "Source page",
    contentMd,
    version: 2,
    revision: 5,
    deletedAt: null,
    createdBy: "user-1",
    createdAt: new Date("2026-10-11T10:00:00.000Z"),
    updatedBy: "user-1",
    updatedAt: new Date("2026-10-11T11:00:00.000Z"),
  },
  space: space(),
});

describe("kb personal capture and copy over HTTP (guards, validation pipe, filter, envelope)", () => {
  let app: INestApplication;
  let repository: Record<string, jest.Mock> & { client: unknown };
  let attachments: Record<string, jest.Mock>;
  let storage: { copy: jest.Mock; contentTypeOf: jest.Mock; remove: jest.Mock };
  let perms: string[];
  let sourcePage: ReturnType<typeof found>;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    sourcePage = found();
    repository = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === SOURCE_ID || by.shortId === SHORT ? sourcePage : null,
      ),
      findSpaceById: jest.fn(async (_db: unknown, tenantId: string, id: string) => {
        if (tenantId !== "tenant-1") return null;
        if (id === PERSONAL_ID) return space(id, { kind: "personal", ownerUserId: "user-1" });
        return space(id, id === TARGET_ID ? { kind: "project", projectId: "p1", projectTeamId: "team-1" } : {});
      }),
      findPersonalSpace: jest.fn(async () => null),
      ensureCompany: jest.fn(async () => SPACE_ID),
      ensurePersonal: jest.fn(async () => PERSONAL_ID),
      findSpaceByKey: jest.fn(async () => null),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      setLockTimeout: jest.fn(),
      lockSpaceTree: jest.fn(),
      findPageRow: jest.fn(async (_tx: unknown, _t: string, id: string) => ({
        id,
        spaceId: PERSONAL_ID,
        parentId: null,
        position: "a0",
        deletedAt: null,
      })),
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
      findInboxPageId: jest.fn(async () => null),
      setInboxPageId: jest.fn(),
      listTree: jest.fn(async () => []),
    } as any;
    attachments = {
      findByIds: jest.fn(async () => []),
      insertReadyCopy: jest.fn(),
      peekTenantBytes: jest.fn(async () => 0),
      peekPersonalBytes: jest.fn(async () => 0),
      lockTenantQuota: jest.fn(),
      sumTenantBytes: jest.fn(async () => 0),
      sumPersonalBytes: jest.fn(async () => 0),
    };
    storage = { copy: jest.fn(), contentTypeOf: jest.fn(async () => "image/png"), remove: jest.fn() };
    const permissions = { getPermissionsAsStrings: jest.fn(async () => perms) };
    const prisma = {
      tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) },
      team: { findMany: jest.fn(async () => []) },
    };
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);

    const moduleRef = await Test.createTestingModule({
      controllers: [KbCaptureController, KbCopyController],
      providers: [
        KbPrincipalService,
        KbPagesService,
        KbCopyService,
        KbCaptureService,
        KbAttachmentCopier,
        KbAttachmentQuota,
        KbContentValidationGate,
        KbLinkTargetsService,
        { provide: KbLinksRepository, useValue: { resolvePageIds: jest.fn(async () => []), resolveSpecIds: jest.fn(async () => []) } },
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: KbPagesRepository, useValue: repository },
        { provide: KbAttachmentsRepository, useValue: attachments },
        { provide: KbObjectStorage, useValue: storage },
        { provide: KbRateLimiter, useValue: { consume: jest.fn(async () => undefined) } },
        { provide: KbLimitsConfig, useValue: new KbLimitsConfig() },
        { provide: MissionRefResolver, useValue: { withMissionRef: jest.fn(async (s: unknown) => s) } },
        { provide: PermissionsService, useValue: permissions },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn(), resolveLimit: jest.fn(async () => null) } },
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

  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  describe("POST /api/kb/personal/capture", () => {
    it("creates the Inbox and the note: 201 with the KbCreateResult shape, personal space kind", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ title: "Idea", content_md: "a thought" });
      expect(res.status).toBe(201);
      assertMatchesExample("KbCreateResult", res.body.data);
      expect(res.body.data).toMatchObject({ revision: 1, version: 1, space_kind: "personal" });
      expect(res.body.data.url_path).toMatch(new RegExp(`^/kb/~me/idea-${res.body.data.short_id}$`));
      // the Inbox page and the note: two inserts, the Inbox referenced by the space, the note under it
      expect(repository.insertPage).toHaveBeenCalledTimes(2);
      const [inbox, note] = repository.insertPage.mock.calls.map((c) => c[1]);
      expect(inbox).toMatchObject({ title: "Inbox", parentId: null, tenantId: "tenant-1" });
      expect(note).toMatchObject({ title: "Idea", contentMd: "a thought", parentId: inbox.id });
      expect(repository.setInboxPageId).toHaveBeenCalledWith(tx, expect.objectContaining({ expected: null, pageId: inbox.id }));
      expect(repository.insertVersion.mock.calls.at(-1)?.[1]).toMatchObject({ source: "human", actorId: "user-1" });
    });

    it("works without a title and for a member whose role has no module permission", async () => {
      perms = [];
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ content_md: "x" });
      expect(res.status).toBe(201);
    });

    it("rejects a missing or non-string content_md and unknown fields with 400, creating nothing", async () => {
      for (const body of [{}, { content_md: 5 }, { content_md: "x", source: "agent" }, { content_md: "x", short_id: "AAAAAAAAAA" }, { content_md: "x", title: 3 }]) {
        const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send(body);
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
      }
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("ignores a tenant_id in the body (AC-37)", async () => {
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ content_md: "x", tenant_id: "other" });
      expect(res.status).toBe(201);
      expect(repository.insertPage.mock.calls[0][1]).toMatchObject({ tenantId: "tenant-1" });
    });

    it("answers KB_NOT_FOUND (404) for an orphaned personal space and creates nothing", async () => {
      repository.findPersonalSpace.mockResolvedValue({
        id: PERSONAL_ID,
        projectKey: null,
        projectName: null,
        descriptor: descriptor({ kind: "personal", ownerUserId: "user-1", orphanedAt: new Date() }),
      });
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ content_md: "x" });
      expect(res.status).toBe(404);
      expect(res.body.error.message).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("tells to file notes out of a full Inbox (KB_LIMIT_EXCEEDED 422)", async () => {
      const inboxId = "a1b2c3d4-0000-4000-8000-0000000000aa";
      repository.findPersonalSpace.mockResolvedValue({
        id: PERSONAL_ID,
        projectKey: null,
        projectName: null,
        descriptor: descriptor({ kind: "personal", ownerUserId: "user-1" }),
      });
      repository.findInboxPageId.mockResolvedValue(inboxId);
      repository.findPageRow.mockResolvedValue({ id: inboxId, spaceId: PERSONAL_ID, parentId: null, position: "a0", deletedAt: null });
      repository.findSpaceById.mockImplementation(async (_db: unknown, _t: string, id: string) => ({
        id,
        projectKey: null,
        projectName: null,
        descriptor: descriptor({ kind: "personal", ownerUserId: "user-1" }),
      }));
      repository.countLiveChildren.mockResolvedValue(500);
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ content_md: "x" });
      expect(res.status).toBe(422);
      expect(res.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "children_per_parent" } });
      expect(res.body.error.message.message).toContain("File notes out of the Inbox");
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("rejects content that breaks the content rules with the rule name and stores nothing", async () => {
      (guard.validateContentIsolated as jest.Mock).mockResolvedValueOnce({ rule: "content.html_block" });
      const res = await auth(request(app.getHttpServer()).post("/api/kb/personal/capture")).send({ content_md: "<script>x</script>" });
      expect(res.status).toBe(422);
      expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("requires authentication", async () => {
      const res = await request(app.getHttpServer()).post("/api/kb/personal/capture").send({ content_md: "x" });
      expect(res.status).toBe(401);
    });
  });

  describe("POST /api/kb/pages/:page/copy", () => {
    it("copies by UUID or short id: 201, KbCreateResult shape, version 1 and the copied_from event", async () => {
      const byId = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(byId.status).toBe(201);
      assertMatchesExample("KbCreateResult", byId.body.data);
      expect(byId.body.data).toMatchObject({ version: 1, revision: 1, space_kind: "project" });
      expect(byId.body.data.id).not.toBe(SOURCE_ID);
      const inserted = repository.insertPage.mock.calls[0][1];
      expect(inserted).toMatchObject({ id: byId.body.data.id, title: "Source page", contentMd: "# Source\n", spaceId: TARGET_ID });
      const events = repository.insertEvent.mock.calls.map((c) => c[1]);
      expect(events.map((e) => e.type)).toEqual(["created", "copied_from"]);
      expect(events[1]).toMatchObject({ pageId: byId.body.data.id, relatedPageId: SOURCE_ID });
      const byShort = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SHORT}/copy`)).send({ space: TARGET_ID });
      expect(byShort.status).toBe(201);
    });

    it("duplicates an attachment: object copied under the new page, row inserted, id rewritten", async () => {
      sourcePage = found(`![img](kb-attachment:${ATT})`);
      attachments.findByIds.mockResolvedValue([
        {
          id: ATT,
          tenantId: "tenant-1",
          pageId: SOURCE_ID,
          status: "ready",
          mimeType: "image/png",
          sizeBytes: 1234,
          width: 5,
          height: 5,
          sha256: "a".repeat(64),
          stagingKey: null,
          storageKey: `kb/tenant-1/${SOURCE_ID}/ready/${ATT}`,
          filename: "a.png",
          createdBy: "user-1",
        },
      ]);
      const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(res.status).toBe(201);
      const newPage = res.body.data.id;
      const row = attachments.insertReadyCopy.mock.calls[0][1];
      expect(row).toMatchObject({ pageId: newPage, mimeType: "image/png", sizeBytes: 1234, createdBy: "user-1" });
      expect(row.id).not.toBe(ATT);
      expect(storage.copy).toHaveBeenCalledWith(
        { scope: { tenantId: "tenant-1", pageId: SOURCE_ID }, key: `kb/tenant-1/${SOURCE_ID}/ready/${ATT}` },
        { scope: { tenantId: "tenant-1", pageId: newPage }, key: `kb/tenant-1/${newPage}/ready/${row.id}` },
      );
      expect(repository.insertPage.mock.calls[0][1].contentMd).toBe(`![img](kb-attachment:${row.id})`);
    });

    it("answers KB_INVALID_CONTENT naming the rule when a referenced attachment is not available, copying nothing", async () => {
      sourcePage = found(`![img](kb-attachment:${ATT})`);
      const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(res.status).toBe(422);
      expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unavailable" } });
      expect(storage.copy).not.toHaveBeenCalled();
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("answers 422 attachment.copy_unavailable when the source object vanished, and 503 on a storage outage; nothing is created", async () => {
      sourcePage = found(`![img](kb-attachment:${ATT})`);
      attachments.findByIds.mockResolvedValue([
        {
          id: ATT, tenantId: "tenant-1", pageId: SOURCE_ID, status: "ready", mimeType: "image/png", sizeBytes: 10, width: 1, height: 1,
          sha256: "a".repeat(64), stagingKey: null, storageKey: `kb/tenant-1/${SOURCE_ID}/ready/${ATT}`, filename: "a.png", createdBy: "user-1",
        },
      ]);
      storage.copy.mockRejectedValueOnce(new KbStorageObjectMissing());
      const gone = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(gone.status).toBe(422);
      expect(gone.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.copy_unavailable" } });
      storage.copy.mockRejectedValueOnce(new Error("outage"));
      const down = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(down.status).toBe(503);
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("uniform 404 for an unknown source, a source of another tenant, a missing and a foreign target; 403 for a read-only target", async () => {
      const unknown = await auth(request(app.getHttpServer()).post(`/api/kb/pages/5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a99/copy`)).send({ space: TARGET_ID });
      const malformed = await auth(request(app.getHttpServer()).post("/api/kb/pages/not-a-page/copy")).send({ space: TARGET_ID });
      repository.findSpaceById.mockImplementation(async (_db: unknown, tenantId: string, id: string) => (id === TARGET_ID ? null : tenantId === "tenant-1" ? space(id) : null));
      const noTarget = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID, tenant_id: "other" });
      for (const res of [unknown, malformed, noTarget]) {
        expect(res.status).toBe(404);
        expect(res.body.error.message).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
      }
      repository.findSpaceById.mockImplementation(async (_db: unknown, _t: string, id: string) => space(id));
      perms = ["documentation_items:select"];
      const forbidden = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send({ space: TARGET_ID });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("rejects a missing space and unknown fields with 400", async () => {
      for (const body of [{}, { space: 5 }, { space: TARGET_ID, source: "agent" }, { space: TARGET_ID, title: "x" }]) {
        const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SOURCE_ID}/copy`)).send(body);
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
      }
    });
  });

  it("uses the business guard stack and exactly the route table rows (neither route is delegated)", () => {
    for (const controller of [KbCaptureController, KbCopyController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
      expect(Reflect.getMetadata(PATH_METADATA, controller)).toBe("kb");
    }
    const verbs: Record<string, number> = { GET: 0, POST: 1 };
    expect(Reflect.getMetadata(PATH_METADATA, KbCaptureController.prototype.create)).toBe(KB_ROUTES.capture.path);
    expect(Reflect.getMetadata(METHOD_METADATA, KbCaptureController.prototype.create)).toBe(verbs[KB_ROUTES.capture.method]);
    expect(Reflect.getMetadata(PATH_METADATA, KbCopyController.prototype.copy)).toBe(KB_ROUTES.copyPage.path);
    expect(Reflect.getMetadata(METHOD_METADATA, KbCopyController.prototype.copy)).toBe(verbs[KB_ROUTES.copyPage.method]);
    expect(KB_ROUTES.capture.delegated).toBe(false);
    expect(KB_ROUTES.copyPage.delegated).toBe(false);
  });
});
