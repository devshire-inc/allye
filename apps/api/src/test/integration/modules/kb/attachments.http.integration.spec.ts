import { INestApplication, RequestMethod } from "@nestjs/common";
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
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentsController } from "../../../../modules/kb/attachments/attachments.controller.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { KbAttachmentsService } from "../../../../modules/kb/attachments/attachments.service.js";
import { KbAttachmentDownloadService } from "../../../../modules/kb/attachments/download.service.js";
import { KbObjectStorage } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAttachmentsRepo, FakeStorage, Trace } from "../../../unit/modules/kb/attachments/fakes.js";
import { png, SVG } from "../../../unit/modules/kb/attachments/fixtures.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const descriptor = {
  kind: "company" as const, tenantId: "tenant-1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };
const WRITER = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];

describe("kb attachments upload-url and complete over HTTP (AC-30, AC-31, BR-09)", () => {
  let app: INestApplication;
  let repo: FakeAttachmentsRepo;
  let storage: FakeStorage;
  let perms: string[];
  let trashed: Date | null;

  beforeEach(async () => {
    perms = [...WRITER];
    trashed = null;
    const trace: Trace = { events: [], inTx: false };
    repo = new FakeAttachmentsRepo(trace);
    storage = new FakeStorage(trace);
    const pagesRepo = {
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT, title: "Two",
                contentMd: null, version: 2, revision: 4, deletedAt: trashed, createdBy: "user-1", createdAt: new Date(),
                updatedBy: "user-1", updatedAt: new Date(),
              },
              space,
            }
          : null,
      ),
    };
    const prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) }, team: { findMany: jest.fn(async () => []) } };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbAttachmentsController],
      providers: [
        KbPrincipalService,
        KbAttachmentsService,
        KbAttachmentDownloadService,
        KbAttachmentQuota,
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn(), resolveLimit: jest.fn(async () => null) } },
        KbPageResolver,
        { provide: KbPagesRepository, useValue: pagesRepo },
        { provide: KbAttachmentsRepository, useValue: repo },
        { provide: KbObjectStorage, useValue: storage },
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

  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");
  const http = () => request(app.getHttpServer());
  const upload = (page: string, payload: Record<string, unknown> = { filename: "a.png", mime_type: "image/png", size_bytes: png().length }) =>
    auth(http().post(`/api/kb/pages/${page}/attachments/upload-url`)).send(payload);

  it("handlers match the attachment rows of KB_ROUTES, with the kb guard stack, a throttle and not delegated", () => {
    expect(Reflect.getMetadata(PATH_METADATA, KbAttachmentsController)).toBe("kb");
    const proto = KbAttachmentsController.prototype as unknown as Record<string, object>;
    const handlers = Object.getOwnPropertyNames(proto).filter((n) => Reflect.getMetadata(METHOD_METADATA, proto[n]) !== undefined);
    const seen = handlers.map((n) => `${Reflect.getMetadata(METHOD_METADATA, proto[n])}:${Reflect.getMetadata(PATH_METADATA, proto[n])}`).sort();
    const rows = [KB_ROUTES.uploadUrl, KB_ROUTES.completeUpload, KB_ROUTES.attachmentUrl, KB_ROUTES.signAttachments, KB_ROUTES.deleteAttachment];
    expect(seen).toEqual(rows.map((r) => `${RequestMethod[r.method as keyof typeof RequestMethod]}:${r.path}`).sort());
    for (const r of rows) expect(r.delegated).toBe(false);
    expect(Reflect.getMetadata(GUARDS_METADATA, KbAttachmentsController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    for (const n of handlers) expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto[n])).toBeGreaterThan(0);
    expect(KB_ROUTES.uploadUrl.delegated).toBe(false);
    expect(KB_ROUTES.completeUpload.delegated).toBe(false);
  });

  it("upload-url then complete: 200 contract shapes, ready object, no storage key in any body", async () => {
    const reserved = await upload(SHORT);
    expect(reserved.status).toBe(200);
    assertMatchesExample("KbUploadUrl", reserved.body.data);
    const id = reserved.body.data.attachment_id as string;
    const key = repo.rows.get(id)!.stagingKey!;
    storage.put(key, png(10, 20));
    const res = await auth(http().post(`/api/kb/attachments/${id}/complete`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbAttachment", res.body.data);
    expect(res.body.data).toMatchObject({ id, page_id: PAGE_ID, status: "ready", mime_type: "image/png", width: 10, height: 20 });
    for (const body of [reserved.body.data, res.body.data]) expect(JSON.stringify(body)).not.toMatch(/kb\/(?!pages)|staging|ready\//);
    expect(storage.objects.has(key)).toBe(false);
  });

  it("a mismatching object: 422 KB_INVALID_CONTENT naming the rule, object gone, row tombstoned", async () => {
    const reserved = await upload(PAGE_ID, { filename: "a.png", mime_type: "image/png", size_bytes: SVG.length });
    const id = reserved.body.data.attachment_id as string;
    storage.put(repo.rows.get(id)!.stagingKey!, SVG);
    const res = await auth(http().post(`/api/kb/attachments/${id}/complete`));
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.markup_content" } });
    expect(repo.rows.get(id)).toMatchObject({ status: "pending", expired: true }); // tombstone, keeps counting
    expect(storage.objects.size).toBe(0);
  });

  it("authorization matrix: reader 403, no module access / unknown / malformed 404 with one body, trashed 404, anonymous 401", async () => {
    perms = ["documentation_items:select"];
    const reader = await upload(PAGE_ID);
    expect(reader.status).toBe(403);
    expect(reader.body.error.message.code).toBe("KB_FORBIDDEN");
    const unknown = await upload("not-a-page");
    perms = [];
    const none = await upload(PAGE_ID);
    expect([unknown.status, none.status]).toEqual([404, 404]);
    expect(none.body.error.message).toEqual(unknown.body.error.message);
    perms = [...WRITER];
    trashed = new Date();
    expect((await upload(PAGE_ID)).status).toBe(404);
    expect((await http().post(`/api/kb/pages/${PAGE_ID}/attachments/upload-url`)).status).toBe(401);
    expect((await http().post(`/api/kb/attachments/${PAGE_ID}/complete`)).status).toBe(401);
    expect(repo.rows.size).toBe(0);
    expect(storage.signed).toEqual([]);
  });

  it("complete: unknown, malformed and unreadable-page attachment ids are the same 404; a reader is 403", async () => {
    const reserved = await upload(PAGE_ID);
    const id = reserved.body.data.attachment_id as string;
    const unknown = await auth(http().post("/api/kb/attachments/00000000-0000-4000-8000-000000000000/complete"));
    const malformed = await auth(http().post("/api/kb/attachments/nope/complete"));
    expect([unknown.status, malformed.status]).toEqual([404, 404]);
    expect(unknown.body.error.message).toEqual(malformed.body.error.message);
    perms = [];
    const unreadable = await auth(http().post(`/api/kb/attachments/${id}/complete`));
    expect(unreadable.status).toBe(404);
    expect(unreadable.body.error.message).toEqual(unknown.body.error.message);
    perms = ["documentation_items:select"];
    expect((await auth(http().post(`/api/kb/attachments/${id}/complete`))).status).toBe(403);
  });

  it("validation errors are 422 without echoing values; the body tenant id is ignored", async () => {
    const bad = await upload(PAGE_ID, { filename: "secret.svg", mime_type: "image/svg+xml", size_bytes: 10 });
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "attachment.type_not_allowed" } });
    expect(JSON.stringify(bad.body)).not.toMatch(/secret|svg\+xml/);
    const ok = await upload(PAGE_ID, { filename: "a.png", mime_type: "image/png", size_bytes: 5, tenant_id: "other-tenant" });
    expect(ok.status).toBe(200);
    expect(repo.rows.get(ok.body.data.attachment_id)!.tenantId).toBe("tenant-1");
  });

  describe("downloads, batched signing and delete (AC-32, AC-33, AC-55)", () => {
    const readyRow = async (over: { page?: string; mime?: string; filename?: string } = {}) => {
      const reserved = await upload(PAGE_ID, { filename: over.filename ?? "doc.pdf", mime_type: "application/pdf", size_bytes: 12 });
      const id = reserved.body.data.attachment_id as string;
      const row = repo.rows.get(id)!;
      Object.assign(row, { status: "ready", storageKey: `kb/tenant-1/${PAGE_ID}/ready/${id}`, sha256: "a".repeat(64), tokenExpiresAt: null, mimeType: over.mime ?? "application/pdf" });
      return id;
    };
    const url = (id: string) => auth(http().get(`/api/kb/attachments/${id}/url`));

    it("GET url: contract shape, no key in the body, no-store, nosniff and the sandbox CSP on the response", async () => {
      const id = await readyRow({ filename: "re\u202eport.pdf" });
      const res = await url(id);
      expect(res.status).toBe(200);
      assertMatchesExample("KbSignedUrl", res.body.data);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
      expect(JSON.stringify(res.body.data)).not.toMatch(/staging|storage_key/);
      expect(storage.readSigned).toEqual([{ key: `kb/tenant-1/${PAGE_ID}/ready/${id}`, ttl: 60, downloadAs: "report.pdf" }]);
    });

    it("GET url: pending, unknown, malformed, unreadable and trashed are the same 404; anonymous is 401", async () => {
      const reserved = await upload(PAGE_ID);
      const pending = reserved.body.data.attachment_id as string;
      const ready = await readyRow();
      const results = [await url(pending), await url("00000000-0000-4000-8000-000000000000"), await url("nope")];
      perms = [];
      results.push(await url(ready));
      perms = [...WRITER];
      trashed = new Date();
      results.push(await url(ready));
      for (const r of results) {
        expect(r.status).toBe(404);
        expect(r.body.error.message).toEqual(results[0].body.error.message);
      }
      expect((await http().get(`/api/kb/attachments/${ready}/url`)).status).toBe(401);
      expect(storage.readSigned).toEqual([]);
    });

    it("POST sign: items per ready attachment; other-page or unknown ids make the whole call 404; 51 ids are 422", async () => {
      const a = await readyRow();
      const b = await readyRow({ mime: "image/png", filename: "b.png" });
      const ok = await auth(http().post(`/api/kb/pages/${SHORT}/attachments/sign`)).send({ attachment_ids: [a, b, a] });
      expect(ok.status).toBe(200);
      assertMatchesExample("KbSignedUrlBatch", ok.body.data);
      expect(ok.body.data.items.map((i: { id: string }) => i.id)).toEqual([a, b]);
      expect(ok.headers["x-content-type-options"]).toBe("nosniff");
      const bad = await auth(http().post(`/api/kb/pages/${PAGE_ID}/attachments/sign`)).send({ attachment_ids: [a, "00000000-0000-4000-8000-000000000000"] });
      expect(bad.status).toBe(404);
      expect(bad.body.error.message.code).toBe("KB_NOT_FOUND");
      const many = await auth(http().post(`/api/kb/pages/${PAGE_ID}/attachments/sign`)).send({
        attachment_ids: Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`),
      });
      expect(many.status).toBe(422);
      expect(many.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "attachment_sign_batch" } });
      const shape = await auth(http().post(`/api/kb/pages/${PAGE_ID}/attachments/sign`)).send({ attachment_ids: "x" });
      expect(shape.status).toBe(422);
      expect(shape.body.error.message.details.rule).toBe("attachment.invalid_input");
      expect((await http().post(`/api/kb/pages/${PAGE_ID}/attachments/sign`).send({ attachment_ids: [] })).status).toBe(401);
    });

    it("DELETE: a writer deletes a ready attachment (row and objects), a reader is 403, then 404", async () => {
      const id = await readyRow();
      storage.put(`kb/tenant-1/${PAGE_ID}/ready/${id}`, new Uint8Array([1]));
      perms = ["documentation_items:select"];
      const forbidden = await auth(http().delete(`/api/kb/attachments/${id}`));
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
      perms = [...WRITER];
      const res = await auth(http().delete(`/api/kb/attachments/${id}`));
      expect(res.status).toBe(200);
      assertMatchesExample("KbAttachmentDeleteResult", res.body.data);
      expect(res.body.data).toEqual({ id });
      expect(repo.rows.has(id)).toBe(false);
      expect(storage.objects.size).toBe(0);
      expect((await auth(http().delete(`/api/kb/attachments/${id}`))).status).toBe(404);
      expect((await http().delete(`/api/kb/attachments/${id}`)).status).toBe(401);
    });
  });
});
