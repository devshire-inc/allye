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
import { KbSectionsController } from "../../../../modules/kb/sections/kb-sections.controller.js";
import { KbSectionsService } from "../../../../modules/kb/sections/kb-sections.service.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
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

const PAGE = "# Guide\n\nintro\n\n## Setup\n\nsetup text\n\n## Usage\n\nusage text\n\n## Setup\n\nsecond\n\n# Appendix\n\nend\n";

describe("kb sections over HTTP (guards, validation pipe, filter, envelope)", () => {
  let app: INestApplication;
  let repo: FakeVersionsRepo;
  let perms: string[];
  const tx = { $executeRaw: jest.fn(async () => 1) };

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, tenantId: "tenant-1", version: 2, revision: 4, title: "Deploy guide", contentMd: PAGE });
    repo.revisions.push({ pageId: PAGE_ID, revision: 4, contentSha256: contentSha256(PAGE) });
    (repo as unknown as Record<string, unknown>).client = {};
    const pagesRepo = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => {
        const p = repo.pages.get(PAGE_ID)!;
        return by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: p.title, contentMd: p.contentMd, version: p.version, revision: p.revision, deletedAt: p.deletedAt,
                createdBy: "user-1", createdAt: new Date(), updatedBy: "user-1", updatedAt: new Date(),
              },
              space,
            }
          : null;
      }),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    const prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) }, team: { findMany: jest.fn(async () => []) } };
    (guard.validateContentIsolated as jest.Mock).mockReset().mockResolvedValue(null);

    const moduleRef = await Test.createTestingModule({
      controllers: [KbSectionsController],
      providers: [
        KbPrincipalService,
        KbSectionsService,
        KbVersionsService,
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

  it("handlers match the KB_ROUTES rows exactly, under the controller path kb, with the standard guard stack", () => {
    expect(Reflect.getMetadata(PATH_METADATA, KbSectionsController)).toBe("kb");
    const proto = KbSectionsController.prototype as unknown as Record<string, object>;
    const handled = Object.getOwnPropertyNames(proto)
      .filter((n) => Reflect.getMetadata(METHOD_METADATA, proto[n]) !== undefined)
      .map((n) => `${Reflect.getMetadata(METHOD_METADATA, proto[n])}:${Reflect.getMetadata(PATH_METADATA, proto[n])}`)
      .sort();
    const verb: Record<string, number> = { GET: 0, POST: 1, PUT: 2 };
    const rows = [KB_ROUTES.outline, KB_ROUTES.readSection, KB_ROUTES.writeSection].map((r) => `${verb[r.method]}:${r.path}`).sort();
    expect(handled).toEqual(rows);
    expect(Reflect.getMetadata(GUARDS_METADATA, KbSectionsController)).toEqual([
      AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard,
    ]);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.outline)).toBe(30);
    for (const name of ["read", "write"]) {
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto[name])).toBe(60);
    }
  });

  it("GET outline answers the contract shape, by UUID or short id", async () => {
    const res = await auth(http().get(`/api/kb/pages/${SHORT}/outline`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbOutline", res.body.data);
    expect(res.body.data.revision).toBe(4);
    expect(res.body.data.headings).toEqual([
      { path: ["Guide"], level: 1, index: 0 },
      { path: ["Guide", "Setup"], level: 2, index: 0 },
      { path: ["Guide", "Usage"], level: 2, index: 0 },
      { path: ["Guide", "Setup"], level: 2, index: 1 },
      { path: ["Appendix"], level: 1, index: 0 },
    ]);
  });

  it("GET section reads by repeated path parameters and index, with section_sha256", async () => {
    const res = await auth(http().get(`/api/kb/pages/${PAGE_ID}/section?path=Guide&path=Setup&index=1`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbSection", res.body.data);
    expect(res.body.data).toMatchObject({ index: 1, level: 2, text: "## Setup\n\nsecond\n\n", revision: 4 });
    expect(res.body.data.section_sha256).toBe(contentSha256("## Setup\n\nsecond\n\n"));
    const single = await auth(http().get(`/api/kb/pages/${PAGE_ID}/section?path=Appendix`));
    expect(single.body.data.text).toBe("# Appendix\n\nend\n");
  });

  it("GET section: missing or ambiguous path is 422 KB_INVALID_CONTENT naming the rule; unreadable is 404", async () => {
    const missing = await auth(http().get(`/api/kb/pages/${PAGE_ID}/section?path=Nope`));
    expect(missing.status).toBe(422);
    expect(missing.body.error.message).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "section.not_found" } });
    const ambiguous = await auth(http().get(`/api/kb/pages/${PAGE_ID}/section?path=Guide&path=Setup`));
    expect(ambiguous.body.error.message.details).toEqual({ rule: "section.ambiguous" });
    const none = await auth(http().get(`/api/kb/pages/${PAGE_ID}/section`));
    expect(none.body.error.message.details).toEqual({ rule: "section.invalid_input" });
    perms = [];
    expect((await auth(http().get(`/api/kb/pages/${PAGE_ID}/section?path=Appendix`))).status).toBe(404);
    expect((await auth(http().get(`/api/kb/pages/${PAGE_ID}/outline`))).status).toBe(404);
  });

  describe("PUT pages/:page/section", () => {
    const put = (payload: unknown) => auth(http().put(`/api/kb/pages/${PAGE_ID}/section`)).send(payload as object);
    const APPENDIX = "# Appendix\n\nend\n";

    it("replaces, appends and prepends with the mutation shape", async () => {
      const replace = await put({
        path: ["Appendix"], mode: "replace", text: "new\n", base_revision: 4, base_section_sha256: contentSha256(APPENDIX),
      });
      expect(replace.status).toBe(200);
      assertMatchesExample("KbMutationResult", replace.body.data);
      expect(replace.body.data).toMatchObject({ id: PAGE_ID, revision: 5 });
      expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(PAGE.replace(APPENDIX, "# Appendix\n\nnew\n"));
      const append = await put({ path: ["Appendix"], mode: "append", text: "more", base_revision: 5 });
      expect(append.status).toBe(200);
      const prepend = await put({ path: ["Appendix"], mode: "prepend", text: "top", base_revision: 6 });
      expect(prepend.status).toBe(200);
      expect(repo.pages.get(PAGE_ID)!.contentMd.endsWith("# Appendix\n\ntop\n\nnew\n\nmore\n")).toBe(true);
    });

    it("answers 409 KB_STALE_REVISION with the current content for a stale base and a stale section hash", async () => {
      const stale = await put({ path: ["Appendix"], mode: "append", text: "x", base_revision: 3 });
      expect(stale.status).toBe(409);
      assertMatchesExample("KB_STALE_REVISION", stale.body.error.message);
      expect(stale.body.error.message.details).toMatchObject({ revision: 4, content_md: PAGE });
      const hash = await put({ path: ["Appendix"], mode: "replace", text: "x", base_revision: 4, base_section_sha256: "0".repeat(64) });
      expect(hash.status).toBe(409);
      expect(repo.updatePage).not.toHaveBeenCalled();
    });

    it("422 for a replace without the hash, an unknown path, a body heading of the same level", async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ path: ["Appendix"], mode: "replace", text: "x", base_revision: 4 }, "section.base_section_sha256_required"],
        [{ path: ["Nope"], mode: "append", text: "x", base_revision: 4 }, "section.not_found"],
        [{ path: ["Guide", "Setup"], mode: "append", text: "x", base_revision: 4 }, "section.ambiguous"],
        [{ path: ["Guide", "Usage"], mode: "append", text: "## again\n", base_revision: 4 }, "section.body_heading_level"],
        [{ path: ["Appendix"], mode: "sideways", text: "x", base_revision: 4 }, "section.invalid_input"],
      ];
      for (const [payload, rule] of cases) {
        const res = await put(payload);
        expect({ rule, status: res.status, code: res.body.error?.message?.code, got: res.body.error?.message?.details?.rule }).toEqual({
          rule, status: 422, code: "KB_INVALID_CONTENT", got: rule,
        });
      }
      expect(repo.updatePage).not.toHaveBeenCalled();
    });

    it("validates the body types: base_revision and text required, unknown fields 400, tenant_id ignored", async () => {
      expect((await put({ path: ["Appendix"], mode: "append", text: "x" })).status).toBe(400);
      expect((await put({ path: ["Appendix"], mode: "append", base_revision: 4 })).status).toBe(400);
      expect((await put({ path: ["Appendix"], mode: "append", text: "x", base_revision: 4, source: "agent" })).status).toBe(400);
      expect((await put({ path: ["Appendix"], mode: "append", text: "x", base_revision: 4, tenant_id: "other" })).status).toBe(200);
    });

    it("a reader gets 403, an unreadable page 404, no token 401; a trashed page is page.trashed", async () => {
      perms = ["documentation_items:select"];
      const payload = { path: ["Appendix"], mode: "append", text: "x", base_revision: 4 };
      const forbidden = await put(payload);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
      perms = [];
      expect((await put(payload)).status).toBe(404);
      expect((await http().put(`/api/kb/pages/${PAGE_ID}/section`).send(payload)).status).toBe(401);
      perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
      repo.pages.get(PAGE_ID)!.deletedAt = new Date();
      const trashed = await put(payload);
      expect(trashed.status).toBe(422);
      expect(trashed.body.error.message.details).toEqual({ rule: "page.trashed" });
      expect(repo.updatePage).not.toHaveBeenCalled();
    });
  });

  it("requires authentication on the read routes", async () => {
    expect((await http().get(`/api/kb/pages/${PAGE_ID}/outline`)).status).toBe(401);
    expect((await http().get(`/api/kb/pages/${PAGE_ID}/section?path=Guide`)).status).toBe(401);
  });
});
