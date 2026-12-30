import { INestApplication } from "@nestjs/common";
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
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter, KbRateStore } from "../../../../modules/kb/limits/kb-rate-limiter.js";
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

describe("kb per-user rate over HTTP (AC-34, BR-12): the capped route answers 429 KB_LIMIT_EXCEEDED naming the limit", () => {
  let app: INestApplication;
  let perms: string[];
  let clock: { now: number };
  const tx = { $executeRaw: jest.fn(async () => 1) };
  const url = (id = PAGE_ID) => `/api/kb/pages/${id}/move`;
  const auth = (req: request.Test) => req.set("Authorization", "Bearer t");

  beforeEach(async () => {
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    clock = { now: 1_800_000_000_000 };
    const known: Record<string, ReturnType<typeof page>> = {
      [PAGE_ID]: page(PAGE_ID, { parentId: SIBLING_ID, position: "a7" }),
      [PARENT_ID]: page(PARENT_ID),
      [SIBLING_ID]: page(SIBLING_ID, { parentId: PARENT_ID, position: "a2" }),
    };
    const repository = {
      client: {},
      findPage: jest.fn(async (_t: string, by: { id?: string }) => known[by.id as string] ?? null),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      setLockTimeout: jest.fn(),
      lockPageForMove: jest.fn(async () => ({
        id: PAGE_ID, spaceId: SPACE_ID, parentId: SIBLING_ID, position: "a7", title: "Page", contentMd: "# Page\n",
        version: 2, revision: 5, deletedAt: null, updatedAt: new Date("2026-10-11T11:00:00.000Z"),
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
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.movesPerMinute ? "2" : undefined) } as never);
    const moduleRef = await Test.createTestingModule({
      controllers: [KbMoveController],
      providers: [
        KbPrincipalService,
        KbMoveService,
        KbPageResolver,
        KbSaveHookRegistry,
        KbRateLimiter,
        { provide: KbLimitsConfig, useValue: limits },
        { provide: KbRateStore, useFactory: () => new InMemoryKbRateStore(() => clock.now) },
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

  it("two moves pass, the third is 429 with the limit name and a numeric Retry-After, and the window slides", async () => {
    for (let i = 0; i < 2; i += 1) {
      const ok = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
      expect(ok.status).toBe(200);
    }
    const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
    expect(res.status).toBe(429);
    expect(res.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "moves_per_minute" } });
    expect(res.headers["retry-after"]).toMatch(/^[1-9][0-9]?$/);
    expect(JSON.stringify(res.body.error)).not.toContain(PAGE_ID);
    clock.now += 61_000;
    const again = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
    expect(again.status).toBe(200);
  });

  it("a reader is 403 and never spends the budget (the rate is charged after authorization)", async () => {
    perms = ["documentation_items:select"];
    for (let i = 0; i < 5; i += 1) {
      const res = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
      expect(res.status).toBe(403);
    }
    perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
    const ok = await auth(request(app.getHttpServer()).post(url())).send({ parent: PARENT_ID });
    expect(ok.status).toBe(200);
  });
});
