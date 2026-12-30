import { HttpException } from "@nestjs/common";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { assertMatchesExample } from "../contract-examples.source.js";
import { FakeVersionsRepo } from "./fake-versions-repo.js";

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const SHORT = "k7Xp3mQ9ab";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const RW = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"];
const principal = (userId = "u1", perms: string[] = RW): KbPrincipal => ({
  userId, tenantId: "t1", teamIds: [], permissions: new Set(perms), active: true,
});
const sourceOf = (userId = "u1", agent = false) =>
  buildSourceContext({ user: { userId, tenantId: "t1", teamIds: [], ...(agent ? { isMcpDelegation: true, clientId: "claude" } : {}) } });
const companyDescriptor = {
  kind: "company" as const, tenantId: "t1", projectId: null, projectTeamId: null, projectArchived: false,
  projectDeleted: false, teamDeleted: false, ownerUserId: null, orphanedAt: null, deletedAt: null,
};

describe("KbVersionsService.closeOwnSession (AC-06 owner close, AC-17)", () => {
  let repo: FakeVersionsRepo;
  let deletedAt: Date | null;
  let descriptor: typeof companyDescriptor | Record<string, unknown>;
  let tx: { $executeRaw: jest.Mock };
  let pagesRepo: Record<string, jest.Mock>;
  let service: KbVersionsService;

  const openRow = (over: Record<string, unknown> = {}) =>
    repo.versions.push({
      id: "v3", tenantId: "t1", pageId: PAGE_ID, version: 3, title: "Three", contentMd: "three\n", source: "human",
      actorId: "u1", actorClient: null, missionRef: null, startedAt: repo.clock - 1000, lastSaveAt: repo.clock - 1000,
      closedAt: null, restoredFrom: null, redactedAt: null, ...over,
    } as never);

  beforeEach(() => {
    repo = new FakeVersionsRepo();
    repo.seedPage({ id: PAGE_ID, version: 3, revision: 5, title: "Three", contentMd: "three\n", spaceId: SPACE_ID });
    deletedAt = null;
    descriptor = companyDescriptor;
    tx = { $executeRaw: jest.fn(async () => 1) };
    pagesRepo = {
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) =>
        by.id === PAGE_ID || by.shortId === SHORT
          ? {
              page: {
                id: PAGE_ID, tenantId: "t1", spaceId: SPACE_ID, parentId: null, position: "a0", shortId: SHORT, title: "Three",
                contentMd: null, version: 3, revision: 5, deletedAt, createdBy: "u1", createdAt: new Date(), updatedBy: "u1",
                updatedAt: new Date(),
              },
              space: { id: SPACE_ID, projectKey: null, projectName: null, descriptor },
            }
          : null,
      ),
      findSpaceById: jest.fn(async () => ({ id: SPACE_ID, projectKey: null, projectName: null, descriptor })),
      setLockTimeout: jest.fn(async () => undefined),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    service = new KbVersionsService(
      repo as never,
      pagesRepo as never,
      new KbPageResolver(pagesRepo as never),
      new KbSaveHookRegistry(),
      { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub,
    );
  });

  const close = (p: KbPrincipal, src: ReturnType<typeof sourceOf>, ref: unknown) =>
    service.closeOwnSession({ tenantId: p.tenantId, userId: p.userId }, async () => p, src, ref);

  const status = async (p: Promise<unknown>): Promise<number> => {
    const e = await p.catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    return (e as HttpException).getStatus();
  };

  it("closes the caller's own open row under the page lock, in lock order, and marks the page dirty", async () => {
    openRow();
    const res = await close(principal(), sourceOf(), SHORT);
    expect(res).toEqual({ id: PAGE_ID, closed: true, version: 3 });
    assertMatchesExample("KbSessionCloseResult", res);
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(repo.calls).toEqual(["precheck", "lockPage", "findOpenVersion", "closeVersion"]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // markPageDirty only: no page content write
    expect(repo.updatePage).not.toHaveBeenCalled();
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(repo.pages.get(PAGE_ID)).toMatchObject({ version: 3, revision: 5 });
  });

  it("the next save by the owner starts a new version after the close", async () => {
    openRow();
    await close(principal(), sourceOf(), PAGE_ID);
    const saved = await service.applySave(tx as never, { tenantId: "t1", pageId: PAGE_ID, source: sourceOf(), title: "Three", contentMd: "four\n" });
    expect(saved).toMatchObject({ version: 4, created: true });
  });

  it("is idempotent: nothing open answers closed:false with the current version, no error, no write", async () => {
    const res = await close(principal(), sourceOf(), PAGE_ID);
    expect(res).toEqual({ id: PAGE_ID, closed: false, version: 3 });
    openRow();
    await close(principal(), sourceOf(), PAGE_ID);
    tx.$executeRaw.mockClear();
    await expect(close(principal(), sourceOf(), PAGE_ID)).resolves.toMatchObject({ closed: false });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(repo.closeVersion).toHaveBeenCalledTimes(1);
  });

  it("another user's open session is untouched and the answer equals the no-open-session answer (no enumeration)", async () => {
    const none = await close(principal("u2"), sourceOf("u2"), PAGE_ID);
    openRow({ actorId: "u1" });
    const others = await close(principal("u2"), sourceOf("u2"), PAGE_ID);
    expect(others).toEqual(none);
    expect(others.closed).toBe(false);
    expect(repo.versions[0].closedAt).toBeNull();
    expect(repo.closeVersion).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("the channel must match: a web close does not close the agent's session of the same user, and vice versa", async () => {
    openRow({ source: "agent", actorClient: "claude" });
    expect((await close(principal(), sourceOf("u1", false), PAGE_ID)).closed).toBe(false);
    expect(repo.versions[0].closedAt).toBeNull();
    expect((await close(principal(), sourceOf("u1", true), PAGE_ID)).closed).toBe(true);
    expect(repo.versions[0].closedAt).not.toBeNull();

    repo.versions.length = 0;
    openRow({ source: "human" });
    expect((await close(principal(), sourceOf("u1", true), PAGE_ID)).closed).toBe(false);
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("unknown or unreadable page is 404 and nothing is locked; the 404 body is identical", async () => {
    openRow();
    const unknown = await close(principal(), sourceOf(), "not-a-page").catch((e) => e);
    const none = await close(principal("u1", []), sourceOf(), PAGE_ID).catch((e) => e);
    expect(unknown.getStatus()).toBe(404);
    expect(none.getStatus()).toBe(404);
    expect(none.getResponse()).toEqual(unknown.getResponse());
    expect(repo.lockPage).not.toHaveBeenCalled();
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("needs READ only: a read-only role (downgraded after it started editing) closes its own row and marks the page dirty", async () => {
    openRow();
    const res = await close(principal("u1", ["documentation_items:select"]), sourceOf(), PAGE_ID);
    expect(res).toEqual({ id: PAGE_ID, closed: true, version: 3 });
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("a read-only caller with no open row of its own gets closed:false and nothing changes", async () => {
    openRow({ actorId: "u2" });
    const res = await close(principal("u1", ["documentation_items:select"]), sourceOf(), PAGE_ID);
    expect(res).toEqual({ id: PAGE_ID, closed: false, version: 3 });
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("a personal page of another user is KB_NOT_FOUND even for a tenant admin", async () => {
    descriptor = { ...companyDescriptor, kind: "personal", ownerUserId: "u9" };
    openRow({ actorId: "u1" });
    expect(await status(close(principal(), sourceOf(), PAGE_ID))).toBe(404);
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("a trashed page: a writer can close its own session, a reader gets 404", async () => {
    deletedAt = new Date();
    openRow();
    expect(await status(close(principal("u1", ["documentation_items:select"]), sourceOf(), PAGE_ID))).toBe(404);
    const res = await close(principal(), sourceOf(), PAGE_ID);
    expect(res.closed).toBe(true);
  });

  it("an archived project space: a member closes its own row and the page is marked dirty (AC-04)", async () => {
    descriptor = {
      ...companyDescriptor, kind: "project", projectId: "pr1", projectTeamId: "tm1", projectArchived: true,
    };
    openRow();
    const res = await close({ ...principal(), teamIds: ["tm1"] }, sourceOf(), PAGE_ID);
    expect(res).toEqual({ id: PAGE_ID, closed: true, version: 3 });
    expect(repo.versions[0].closedAt).not.toBeNull();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("a project space: a non-member (not a tenant admin) is KB_NOT_FOUND and the row stays open", async () => {
    descriptor = { ...companyDescriptor, kind: "project", projectId: "pr1", projectTeamId: "tm1" };
    openRow();
    expect(await status(close({ ...principal("u1", RW.slice(0, 3)), teamIds: ["other"] }, sourceOf(), PAGE_ID))).toBe(404);
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("re-checks the policy under the lock: access lost between the read and the lock is 404", async () => {
    openRow();
    pagesRepo.findSpaceById.mockResolvedValueOnce({
      id: SPACE_ID, projectKey: null, projectName: null, descriptor: { ...companyDescriptor, kind: "personal", ownerUserId: "u9" },
    });
    expect(await status(close(principal(), sourceOf(), PAGE_ID))).toBe(404);
    expect(repo.versions[0].closedAt).toBeNull();
  });

  it("lock timeout (55P03) is answered 429 KB_LIMIT_EXCEEDED with Retry-After", async () => {
    openRow();
    repo.failNext.push({ code: "55P03" });
    const e = await close(principal(), sourceOf(), PAGE_ID).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
    expect(e.headers).toEqual({ "Retry-After": "2" });
  });

  it("no own open row: the pre-check answers closed:false and the page lock is never taken (none, foreign, other channel)", async () => {
    const none = await close(principal(), sourceOf(), PAGE_ID);
    expect(none).toEqual({ id: PAGE_ID, closed: false, version: 3 });
    openRow({ actorId: "u2" });
    expect(await close(principal(), sourceOf(), PAGE_ID)).toEqual(none);
    repo.versions.length = 0;
    openRow({ source: "agent" });
    expect(await close(principal(), sourceOf(), PAGE_ID)).toEqual(none);
    expect(repo.lockPage).not.toHaveBeenCalled();
    expect(repo.findOpenVersion).not.toHaveBeenCalled();
    expect(pagesRepo.transaction).not.toHaveBeenCalled();
    expect(repo.hasOwnOpenVersion).toHaveBeenCalledTimes(3);
    expect(repo.hasOwnOpenVersion.mock.calls[2][1]).toEqual({ tenantId: "t1", pageId: PAGE_ID, actorId: "u1", source: "human" });
  });

  it("a row closed between the pre-check and the lock answers closed:false and writes nothing", async () => {
    repo.hasOwnOpenVersion.mockResolvedValueOnce(true); // the pre-check saw an open row, the lock does not
    const res = await close(principal(), sourceOf(), PAGE_ID);
    expect(res).toEqual({ id: PAGE_ID, closed: false, version: 3 });
    expect(repo.lockPage).toHaveBeenCalledTimes(1);
    expect(repo.closeVersion).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("bounds the closes of one user in flight, principal load included: the third is 429 before loadPrincipal runs", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const slow = async () => {
      await hold;
      return principal();
    };
    const caller = { tenantId: "t1", userId: "u1" };
    const a = service.closeOwnSession(caller, slow, sourceOf(), PAGE_ID);
    const b = service.closeOwnSession(caller, slow, sourceOf(), PAGE_ID);
    const load = jest.fn(async () => principal());
    const e = await service.closeOwnSession(caller, load, sourceOf(), PAGE_ID).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "concurrent_writes" } });
    expect(load).not.toHaveBeenCalled();
    release();
    await Promise.all([a, b]);
    await expect(close(principal(), sourceOf(), PAGE_ID)).resolves.toBeDefined();
  });

  it("closes spend the shared sessionOps rate after the read check (429 session_ops_per_minute), also when nothing is open", async () => {
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.sessionOpsPerMinute ? "2" : undefined) } as never);
    service = new KbVersionsService(
      repo as never,
      pagesRepo as never,
      new KbPageResolver(pagesRepo as never),
      new KbSaveHookRegistry(),
      { withMissionRef: async (s: unknown) => s } as never,
      undefined,
      linkTargetsStub,
      new KbRateLimiter(undefined, limits),
      limits,
    );
    await close(principal(), sourceOf(), PAGE_ID);
    await close(principal(), sourceOf(), PAGE_ID);
    const e = await close(principal(), sourceOf(), PAGE_ID).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().details).toMatchObject({ limit: "session_ops_per_minute" });
    // an unreadable page never spends the budget: KB_NOT_FOUND comes first
    const nf = await close(principal("u2"), sourceOf("u2"), "5b0f6f0e-3a4b-4c55-9d52-000000000000").catch((x) => x);
    expect(nf.getResponse().code).toBe("KB_NOT_FOUND");
  });

  it("requires non-empty tenant and user ids before the slot key is built (401, no read)", async () => {
    const load = jest.fn(async () => principal());
    for (const caller of [
      { tenantId: "", userId: "u1" },
      { tenantId: "t1", userId: "" },
      { tenantId: undefined as unknown as string, userId: "u1" },
      { tenantId: "t1", userId: 7 as unknown as string },
    ]) {
      expect(await status(service.closeOwnSession(caller, load, sourceOf(), PAGE_ID))).toBe(401);
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("logs no content, title or page id when a session closes", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LoggerService } = require("../../../../../common/logging/logger.service.js");
    const spy = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    try {
      openRow({ title: "SECRET-TITLE", contentMd: "SECRET-BODY" });
      await close(principal(), sourceOf(), PAGE_ID);
      const text = JSON.stringify(spy.mock.calls);
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain(PAGE_ID);
    } finally {
      spy.mockRestore();
    }
  });
});
