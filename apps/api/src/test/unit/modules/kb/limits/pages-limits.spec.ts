import { HttpException } from "@nestjs/common";
import { buildSourceContext, migrationSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesService } from "../../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { linkTargetsStub } from "../links/link-targets-stub.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => ({
  ...jest.requireActual("../../../../../modules/kb/content-guard/index.js"),
  validateContentIsolated: jest.fn(async () => null),
}));

const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const principal = (perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"]): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(perms),
  active: true,
});
const space = {
  id: SPACE_ID,
  projectKey: null,
  projectName: null,
  descriptor: {
    kind: "company" as const,
    tenantId: "t1",
    projectId: null,
    projectTeamId: null,
    projectArchived: false,
    projectDeleted: false,
    teamDeleted: false,
    ownerUserId: null,
    orphanedAt: null,
    deletedAt: null,
  },
};
const human = () => buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: ["team-1"] } });
const migration = () => migrationSourceContext({ tenantId: "t1", actorUserId: "u1", teamIds: ["team-1"] });

function build(env: Record<string, string>, over: { pages?: number; total?: number; depth?: number; children?: number } = {}) {
  const repository = {
    client: {},
    transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: jest.fn(async () => 1) })),
    findPage: jest.fn(async () => null),
    findSpaceById: jest.fn(async () => space),
    findSpaceByKey: jest.fn(async () => space),
    setLockTimeout: jest.fn(),
    lockSpaceTree: jest.fn(),
    findPageRow: jest.fn(async (_tx: unknown, _t: string, id: string) => ({ id, spaceId: SPACE_ID, parentId: null, position: "a0", deletedAt: null })),
    depthOf: jest.fn(async () => over.depth ?? 1),
    countLiveChildren: jest.fn(async () => over.children ?? 0),
    countLivePages: jest.fn(async () => over.pages ?? 3),
    countAllPages: jest.fn(async () => over.total ?? over.pages ?? 3),
    lastPosition: jest.fn(async () => "a2"),
    neighborPosition: jest.fn(async () => null),
    insertPage: jest.fn(async () => ({ createdAt: new Date(), updatedAt: new Date() })),
    insertVersion: jest.fn(),
    insertRevision: jest.fn(),
    insertEvent: jest.fn(),
  } as any;
  const hooks = new KbSaveHookRegistry();
  jest.spyOn(hooks, "run").mockResolvedValue();
  const limits = new KbLimitsConfig({ get: (n: string) => env[n] } as never);
  const clock = { now: 1_800_000_000_000 };
  const rates = new KbRateLimiter(new InMemoryKbRateStore(() => clock.now), limits);
  const missionRefs = { withMissionRef: jest.fn(async (s: unknown) => s) };
  const service = new KbPagesService(repository, new KbPageResolver(repository), hooks, missionRefs as any, undefined, linkTargetsStub, rates, limits);
  return { service, repository, clock };
}

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (e) {
    return e as HttpException;
  }
  throw new Error("expected a rejection");
};
const body = (e: HttpException) => e.getResponse() as { code: string; details?: Record<string, unknown> };

describe("page create honours the effective limits and the per-user rate (AC-34)", () => {
  const input = (over: Record<string, unknown> = {}) => ({ space: SPACE_ID, title: "T", content_md: "# Hi\n", ...over }) as any;

  it("the create rate is a 429 naming creates_per_minute with Retry-After, and recovers after the window", async () => {
    const { service, clock } = build({ [KB_LIMIT_ENV.createsPerMinute]: "2" });
    await service.create(principal(), human(), input());
    await service.create(principal(), human(), input());
    const e = await rejection(service.create(principal(), human(), input()));
    expect(e.getStatus()).toBe(429);
    expect(body(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "creates_per_minute" } });
    expect((e as any).headers["Retry-After"]).toMatch(/^[1-9][0-9]?$/);
    clock.now += 61_000;
    await expect(service.create(principal(), human(), input())).resolves.toBeDefined();
  });

  it("the rate is charged AFTER authorization: a reader gets 403 and spends nothing", async () => {
    const { service } = build({ [KB_LIMIT_ENV.createsPerMinute]: "1" });
    for (let i = 0; i < 5; i += 1) {
      const e = await rejection(service.create(principal(["documentation_items:select"]), human(), input()));
      expect(body(e).code).toBe("KB_FORBIDDEN");
    }
    await expect(service.create(principal(), human(), input())).resolves.toBeDefined();
  });

  it("two users do not share a per-user budget, a tenant budget is the user rate times the factor", async () => {
    const { service } = build({ [KB_LIMIT_ENV.createsPerMinute]: "1", [KB_LIMIT_ENV.tenantRateFactor]: "2" });
    const user = (id: string) => ({ ...principal(), userId: id });
    const as = (id: string) => buildSourceContext({ user: { userId: id, tenantId: "t1", teamIds: ["team-1"] } });
    await service.create(user("a"), as("a"), input());
    await service.create(user("b"), as("b"), input());
    const e = await rejection(service.create(user("c"), as("c"), input())); // tenant budget 1 x 2 spent
    expect(body(e)).toMatchObject({ details: { limit: "creates_per_minute", scope: "tenant" } });
  });

  it("the migration source is exempt from the rate but not from the size, depth and count caps", async () => {
    const env = {
      [KB_LIMIT_ENV.createsPerMinute]: "1",
      [KB_LIMIT_ENV.contentChars]: "10",
      [KB_LIMIT_ENV.titleChars]: "5",
    };
    const { service } = build(env);
    for (let i = 0; i < 5; i += 1) await service.create(principal(), migration(), input({ title: "T", content_md: "# a\n" }));
    let e = await rejection(service.create(principal(), migration(), input({ title: "T", content_md: "x".repeat(11) })));
    expect(body(e).details).toMatchObject({ limit: "content_size" });
    e = await rejection(service.create(principal(), migration(), input({ title: "123456", content_md: "a" })));
    expect(body(e).details).toMatchObject({ limit: "title_length" });
  });

  it("count caps: exactly the cap is accepted, cap + 1 is refused with the limit name (configured values)", async () => {
    const parent = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d02";
    const pageLookup = (service: any) =>
      service.repository.findPage.mockImplementation(async () => ({
        page: {
          id: parent,
          tenantId: "t1",
          spaceId: SPACE_ID,
          parentId: null,
          position: "a0",
          shortId: "k7Xp3mQ9ab",
          title: "P",
          contentMd: null,
          version: 1,
          revision: 1,
          deletedAt: null,
          createdBy: "u1",
          createdAt: new Date(),
          updatedBy: "u1",
          updatedAt: new Date(),
        },
        space,
      }));
    // pages per space: 9 live pages and a cap of 10 accepts one more; 10 live pages refuse it
    let ctx = build({ [KB_LIMIT_ENV.pagesPerSpace]: "10" }, { pages: 9 });
    await expect(ctx.service.create(principal(), human(), input())).resolves.toBeDefined();
    ctx = build({ [KB_LIMIT_ENV.pagesPerSpace]: "10" }, { pages: 10 });
    expect(body(await rejection(ctx.service.create(principal(), human(), input()))).details).toMatchObject({ limit: "pages_per_space" });
    // children: 4 of 5 accepted, 5 of 5 refused
    ctx = build({ [KB_LIMIT_ENV.childrenPerParent]: "5" }, { children: 4 });
    pageLookup(ctx.service as any);
    await expect(ctx.service.create(principal(), human(), input({ parent }))).resolves.toBeDefined();
    ctx = build({ [KB_LIMIT_ENV.childrenPerParent]: "5" }, { children: 5 });
    pageLookup(ctx.service as any);
    expect(body(await rejection(ctx.service.create(principal(), human(), input({ parent })))).details).toMatchObject({ limit: "children_per_parent" });
    // depth: parent depth 2 + 1 = 3 <= 3 accepted; depth 3 + 1 = 4 refused
    ctx = build({ [KB_LIMIT_ENV.depth]: "3" }, { depth: 2 });
    pageLookup(ctx.service as any);
    await expect(ctx.service.create(principal(), human(), input({ parent }))).resolves.toBeDefined();
    ctx = build({ [KB_LIMIT_ENV.depth]: "3" }, { depth: 3 });
    pageLookup(ctx.service as any);
    expect(body(await rejection(ctx.service.create(principal(), human(), input({ parent })))).details).toMatchObject({ limit: "depth" });
  });

  it("total-rows backstop: live + trashed rows of a space are bounded at twice the live cap (create-delete cycles)", async () => {
    // live 3 of 10, but 19 rows in the table (16 trashed): accepted; 20 rows: refused with the same limit name
    let ctx = build({ [KB_LIMIT_ENV.pagesPerSpace]: "10" }, { pages: 3, total: 19 });
    await expect(ctx.service.create(principal(), human(), input())).resolves.toBeDefined();
    ctx = build({ [KB_LIMIT_ENV.pagesPerSpace]: "10" }, { pages: 3, total: 20 });
    const e = await rejection(ctx.service.create(principal(), human(), input()));
    expect(body(e).details).toMatchObject({ limit: "pages_per_space", scope: "total_rows" });
    expect(ctx.repository.insertPage).not.toHaveBeenCalled();
  });

  it("content and title: exactly the cap is accepted, cap + 1 is refused", async () => {
    const { service } = build({ [KB_LIMIT_ENV.contentChars]: "20", [KB_LIMIT_ENV.titleChars]: "8" });
    await expect(service.create(principal(), human(), input({ title: "12345678", content_md: "a".repeat(20) }))).resolves.toBeDefined();
    expect(body(await rejection(service.create(principal(), human(), input({ content_md: "a".repeat(21) })))).details).toMatchObject({ limit: "content_size" });
    expect(body(await rejection(service.create(principal(), human(), input({ title: "123456789" })))).details).toMatchObject({ limit: "title_length" });
  });
});
