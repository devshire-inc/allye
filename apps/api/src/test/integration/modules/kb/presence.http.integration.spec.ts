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
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { KbLinkTargetsService } from "../../../../modules/kb/links/kb-link-targets.service.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KB_ROUTES } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { KbPresenceController } from "../../../../modules/kb/presence/presence.controller.js";
import { KbPresenceService } from "../../../../modules/kb/presence/presence.service.js";
import { KbPresenceStore } from "../../../../modules/kb/presence/presence-store.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { FakeVersionsRepo } from "../../../unit/modules/kb/versions/fake-versions-repo.js";
import { assertMatchesExample } from "../../../unit/modules/kb/contract-examples.source.js";
import { FakeAuthGuard } from "../projects/projects-http.harness.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const descriptor = {
  kind: "company" as const, tenantId: "tenant-1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};
const space = { id: SPACE_ID, projectKey: null, projectName: null, descriptor };

describe("kb presence and session close over HTTP (AC-17, D-24)", () => {
  let app: INestApplication;
  let repo: FakeVersionsRepo;
  let store: KbPresenceStore;
  let perms: string[];
  let trashed: Date | null;
  const tx = { $executeRaw: jest.fn(async () => 1) };

  const addOpen = (over: Record<string, unknown> = {}) =>
    repo.versions.push({
      id: "v2", tenantId: "tenant-1", pageId: PAGE_ID, version: 2, title: "Two", contentMd: "# Two\n", source: "human",
      actorId: "user-1", actorClient: null, missionRef: null, startedAt: repo.clock - 1000, lastSaveAt: repo.clock - 1000,
      closedAt: null, restoredFrom: null, redactedAt: null, ...over,
    } as never);

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    trashed = null;
    tx.$executeRaw.mockClear();
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, tenantId: "tenant-1", version: 2, revision: 4, title: "Two", contentMd: "# Two\n" });
    const pagesRepo = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "tenant-1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT,
                title: "Two", contentMd: null, version: 2, revision: 4, deletedAt: trashed, createdBy: "user-1",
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
    const moduleRef = await Test.createTestingModule({
      controllers: [KbPresenceController],
      providers: [
        KbPrincipalService,
        KbVersionsService,
        KbPresenceService,
        KbPresenceStore,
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
    store = moduleRef.get(KbPresenceStore);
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

  it("handlers match the presence and closeSession rows exactly, with the kb guard stack and a throttle", () => {
    expect(Reflect.getMetadata(PATH_METADATA, KbPresenceController)).toBe("kb");
    const proto = KbPresenceController.prototype as unknown as Record<string, object>;
    const handlers = Object.getOwnPropertyNames(proto).filter((n) => Reflect.getMetadata(METHOD_METADATA, proto[n]) !== undefined);
    const seen = handlers.map((n) => `${Reflect.getMetadata(METHOD_METADATA, proto[n])}:${Reflect.getMetadata(PATH_METADATA, proto[n])}`).sort();
    expect(seen).toEqual([KB_ROUTES.presence, KB_ROUTES.closeSession].map((r) => `1:${r.path}`).sort());
    expect(Reflect.getMetadata(GUARDS_METADATA, KbPresenceController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.heartbeat)).toBe(120);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.closeSession)).toBe(30);
    for (const n of handlers) expect(Reflect.getMetadata("THROTTLER:TTLdefault", proto[n])).toBe(60000);
  });

  it("presence: 200 with the contract shape, without the caller, others from the same tenant and page only", async () => {
    store.beat("tenant-1", PAGE_ID, "user-2");
    store.beat("tenant-2", PAGE_ID, "user-3");
    store.beat("tenant-1", "other-page", "user-4");
    const res = await auth(http().post(`/api/kb/pages/${SHORT}/presence`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbPresence", res.body.data);
    expect(res.body.data.page_id).toBe(PAGE_ID);
    expect(res.body.data.editors.map((e: { user_id: string }) => e.user_id)).toEqual(["user-2"]);
    expect(res.body.data.ttl_seconds).toBe(45);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(repo.calls).toEqual([]); // no database write of any kind
  });

  it("presence: the actor comes from the token and a body cannot name another one", async () => {
    const res = await auth(http().post(`/api/kb/pages/${PAGE_ID}/presence`)).send({ user_id: "user-9" });
    expect(res.status).toBe(200);
    expect(store.size).toBe(1);
    const viewer = store.beat("tenant-1", PAGE_ID, "viewer").map((e) => e.user_id);
    expect(viewer).toEqual(["user-1"]);
  });

  it("presence: a reader is 403, unknown page and no access are the same 404, a trashed page is 404; nothing is stored", async () => {
    perms = ["documentation_items:select"];
    const forbidden = await auth(http().post(`/api/kb/pages/${PAGE_ID}/presence`));
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.message.code).toBe("KB_FORBIDDEN");
    const unknown = await auth(http().post("/api/kb/pages/not-a-page/presence"));
    perms = [];
    const noAccess = await auth(http().post(`/api/kb/pages/${PAGE_ID}/presence`));
    expect(unknown.status).toBe(404);
    expect(noAccess.status).toBe(404);
    expect(noAccess.body.error.message).toEqual(unknown.body.error.message);
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    trashed = new Date();
    expect((await auth(http().post(`/api/kb/pages/${PAGE_ID}/presence`))).status).toBe(404);
    expect(store.size).toBe(0);
  });

  it("close: owner closes the open row (200 contract shape), second call is idempotent", async () => {
    addOpen();
    const res = await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`));
    expect(res.status).toBe(200);
    assertMatchesExample("KbSessionCloseResult", res.body.data);
    expect(res.body.data).toEqual({ id: PAGE_ID, closed: true, version: 2 });
    expect(repo.versions[0].closedAt).not.toBeNull();
    const again = await auth(http().post(`/api/kb/pages/${SHORT}/session/close`));
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ id: PAGE_ID, closed: false, version: 2 });
  });

  it("close: another user's session and the other channel are untouched with the same answer as nothing open", async () => {
    addOpen({ actorId: "user-2" });
    const others = await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`));
    expect(others.status).toBe(200);
    expect(others.body.data).toEqual({ id: PAGE_ID, closed: false, version: 2 });
    expect(repo.versions[0].closedAt).toBeNull();

    repo.versions.length = 0;
    addOpen({ source: "agent", actorClient: "claude" });
    const web = await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`));
    expect(web.body.data.closed).toBe(false);
    const agent = await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`)).set("x-test-mcp", "1");
    expect(agent.body.data.closed).toBe(true);
  });

  it("close: a reader with its own open row closes it (200), no access is 404, a trashed page is 404 for a reader, auth is required", async () => {
    addOpen();
    perms = ["documentation_items:select"];
    const reader = await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`));
    expect(reader.status).toBe(200);
    expect(reader.body.data.closed).toBe(true);
    repo.versions[0].closedAt = null;
    perms = [];
    expect((await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`))).status).toBe(404);
    perms = ["documentation_items:select"];
    trashed = new Date();
    expect((await auth(http().post(`/api/kb/pages/${PAGE_ID}/session/close`))).status).toBe(404);
    expect(repo.versions[0].closedAt).toBeNull();
    expect((await http().post(`/api/kb/pages/${PAGE_ID}/session/close`)).status).toBe(401);
    expect((await http().post(`/api/kb/pages/${PAGE_ID}/presence`)).status).toBe(401);
  });
});
