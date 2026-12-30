import { INestApplication } from "@nestjs/common";
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { APP_FILTER, APP_INTERCEPTOR } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { inspect } from "node:util";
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
import { ErrorLoggingFilter } from "../../../../common/logging/error-logging.filter.js";
import { LoggingInterceptor } from "../../../../common/logging/logging.interceptor.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbLinkTargetsService } from "../../../../modules/kb/links/kb-link-targets.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbVersionsController } from "../../../../modules/kb/versions/kb-versions.controller.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { KbRedactRepository } from "../../../../modules/kb/versions/redact.repository.js";
import { KbRedactService, REDACTION_PLACEHOLDER } from "../../../../modules/kb/versions/redact.service.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeVersionsRepo } from "../../../unit/modules/kb/versions/fake-versions-repo.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
/** Alphanumeric so it survives URL and JSON encoding; must never reach a log line or an error body. */
const SECRET = "KBREDACTx9f3c1d7secret";
const descriptor = {
  kind: "company" as const, tenantId: "tenant-1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };

describe("kb redact over HTTP (guards, validation, content-free errors and logs)", () => {
  let app: INestApplication;
  let repo: FakeVersionsRepo;
  let perms: string[];
  let lines: string[];
  let restoreOutput: () => void;
  const tx = { $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []) };
  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  beforeEach(async () => {
    perms = ["documentation_items:manage"];
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, tenantId: "tenant-1", version: 2, revision: 4, title: "Guide", contentMd: `token ${SECRET} end\n` });
    const at = Date.parse("2026-10-11T10:00:00Z");
    for (const [version, closed] of [[1, true], [2, false]] as const) {
      repo.versions.push({
        id: `v${version}`, tenantId: "tenant-1", pageId: PAGE_ID, version, title: "Guide", contentMd: `token ${SECRET} end\n`,
        source: "human", actorId: "user-1", actorClient: null, missionRef: null, startedAt: at + version,
        lastSaveAt: at + version, closedAt: closed ? at + version : null, restoredFrom: null, redactedAt: null,
      });
    }
    (repo as unknown as Record<string, unknown>).client = {};
    (repo as unknown as Record<string, unknown>).redactVersionRows = jest.fn(
      async (_t: unknown, a: { needle: string; replacement: string }) => {
        const ids: string[] = [];
        for (const v of repo.versions) {
          if (v.closedAt === null || !v.contentMd.includes(a.needle)) continue;
          v.contentMd = v.contentMd.split(a.needle).join(a.replacement);
          v.redactedAt = repo.clock;
          ids.push(v.id);
        }
        return { ids, complete: true };
      },
    );
    const pagesRepo = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: "Guide", contentMd: repo.pages.get(PAGE_ID)!.contentMd, version: 2,
                revision: repo.pages.get(PAGE_ID)!.revision, deletedAt: null, createdBy: "user-1",
                createdAt: new Date(), updatedBy: "user-1", updatedAt: new Date(),
              },
              space,
            }
          : null,
      ),
      findSpaceById: jest.fn(async () => space),
      setLockTimeout: jest.fn(),
      insertEvent: jest.fn(),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    const redactRepo = {
      deleteRevisionLog: jest.fn(async () => 1),
      deleteChunks: jest.fn(async () => 1),
      deleteSubtreeChunks: jest.fn(async () => 1),
      setStatementTimeout: jest.fn(async () => undefined),
      listReadableCopies: jest.fn(async () => [{ id: "c0c0c0c0-0000-4000-8000-000000000001", shortId: "k7Xp3mQ9ac" }]),
    };
    const prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) }, team: { findMany: jest.fn(async () => []) } };

    const out: string[] = [];
    lines = out;
    const push = (args: unknown[]) => out.push(args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 8 }))).join(" "));
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation((...args: unknown[]) => push(args)),
    );
    const stdout = jest.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => {
      push([String(c)]);
      return true;
    }) as never);
    restoreOutput = () => [...spies, stdout].forEach((s) => s.mockRestore());

    const moduleRef = await Test.createTestingModule({
      controllers: [KbVersionsController],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
        { provide: APP_FILTER, useClass: ErrorLoggingFilter },
        KbPrincipalService,
        KbVersionsService,
        KbContentValidationGate,
        KbRedactService,
        KbPageResolver,
        KbSaveHookRegistry,
        { provide: KbRedactRepository, useValue: redactRepo },
        { provide: KbLinkTargetsService, useValue: { prepare: jest.fn(async (author: unknown) => ({ pageIds: [], specIds: [], author })) } },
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
    restoreOutput();
    await app.close();
  });

  it("is the redact row of the route table, behind the guard stack, not delegated", () => {
    expect(KB_ROUTES.redact).toMatchObject({ method: "POST", path: "pages/:page/redact", delegated: false });
    expect(Reflect.getMetadata(GUARDS_METADATA, KbVersionsController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    const handler = (KbVersionsController.prototype as unknown as Record<string, object>).redact;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("pages/:page/redact");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it("answers the KbRedactionResult of the contract and logs and echoes nothing of the string", async () => {
    const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${SHORT}/redact`).send({ text: SECRET, tenant_id: "other" }));
    expect(res.status).toBe(200);
    assertMatchesExample("KbRedactionResult", res.body.data);
    expect(res.body.data).toMatchObject({ versions_changed: 2, page_changed: true });
    expect(res.body.data.copies).toEqual([{ id: "c0c0c0c0-0000-4000-8000-000000000001", short_id: "k7Xp3mQ9ac" }]);
    expect(repo.pages.get(PAGE_ID)!.contentMd).toBe(`token ${REDACTION_PLACEHOLDER} end\n`);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("422 KB_INVALID_CONTENT for a missing, non-string, short or NUL string, never echoed or logged", async () => {
    for (const body of [{}, { text: 12345678 }, { text: `${SECRET.slice(0, 6)}` }, { text: `${SECRET}\u0000` }]) {
      const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/redact`).send(body));
      expect(res.status).toBe(422);
      expect(res.body.error.message.code).toBe("KB_INVALID_CONTENT");
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    }
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("an unknown field is a 400 that names the property, never its value", async () => {
    const res = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/redact`).send({ text: SECRET, extra: SECRET }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("403 for a reader, 404 for a stranger and an unknown page (same body), no write happens", async () => {
    perms = ["documentation_items:select"];
    const reader = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/redact`).send({ text: SECRET }));
    expect(reader.status).toBe(403);
    expect(reader.body.error.message.code).toBe("KB_FORBIDDEN");
    perms = [];
    const none = await auth(request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/redact`).send({ text: SECRET }));
    const unknown = await auth(request(app.getHttpServer()).post("/api/kb/pages/not-a-page/redact").send({ text: SECRET }));
    expect(none.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(JSON.stringify(none.body.error.message)).toEqual(JSON.stringify(unknown.body.error.message));
    expect(repo.pages.get(PAGE_ID)!.contentMd).toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
  });
});
