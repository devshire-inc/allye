import { HttpException } from "@nestjs/common";
import { linkTargetsStub } from "../links/link-targets-stub.js";
import { createHash } from "node:crypto";
import * as guard from "../../../../../modules/kb/content-guard/index.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPageInsertConflict } from "../../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../../modules/kb/pages/kb-pages.service.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { buildSourceContext, migrationSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KB_CONTENT_RULES } from "../../../../../modules/kb/content-guard/index.js";
import { KB_LIMIT_NAMES, KB_LIMITS } from "../../../../../modules/kb/limits/kb-limits.js";
import { KB_LIMIT_NAME_LIST, KB_RULE_NAME_LIST } from "../../../../../modules/kb/kb.contract.js";
import { SHORT_ID_ALPHABET } from "../../../../../modules/kb/domain/short-id.js";
import { assertMatchesExample } from "../contract-examples.source.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => ({
  ...jest.requireActual("../../../../../modules/kb/content-guard/index.js"),
  validateContentIsolated: jest.fn(async () => null),
}));
const validateIsolated = guard.validateContentIsolated as jest.Mock;

const PARENT_ID = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d02";
const SIBLING_ID = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d03";
const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const TX = { __tx: true };

const principal = (perms: string[] = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(perms),
  active: true,
  ...over,
});

const descriptor = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});
const spaceRecord = (over: Record<string, unknown> = {}, key: string | null = null) => ({
  id: SPACE_ID,
  projectKey: key,
  projectName: null,
  descriptor: descriptor(over),
});

const pageRecord = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  tenantId: "t1",
  spaceId: SPACE_ID,
  parentId: null,
  position: "a0",
  shortId: "k7Xp3mQ9ab",
  title: "Parent",
  contentMd: null,
  version: 1,
  revision: 1,
  deletedAt: null,
  createdBy: "u1",
  createdAt: new Date("2026-10-11T10:00:00.000Z"),
  updatedBy: "u1",
  updatedAt: new Date("2026-10-11T10:00:00.000Z"),
  ...over,
});

const human = () => buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: ["team-1"] } });

describe("KbPagesService", () => {
  let calls: string[];
  let repository: Record<string, jest.Mock> & { client: unknown };
  let hooks: KbSaveHookRegistry;
  let missionRefs: { withMissionRef: jest.Mock };
  let resolver: KbPageResolver;
  let service: KbPagesService;
  let pageLookup: Record<string, { page: ReturnType<typeof pageRecord>; space: ReturnType<typeof spaceRecord> }>;

  beforeEach(() => {
    calls = [];
    pageLookup = {};
    const track = (name: string, value: unknown = undefined) =>
      jest.fn(async (...args: unknown[]) => {
        calls.push(name);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown)(...args) : value;
      });
    repository = {
      client: { __client: true },
      transaction: jest.fn(async (fn: (tx: unknown) => unknown) => {
        calls.push("tx:begin");
        const out = await fn(TX);
        calls.push("tx:commit");
        return out;
      }),
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => pageLookup[(by.id ?? by.shortId) as string] ?? null),
      findSpaceById: track("findSpaceById", () => spaceRecord()),
      findSpaceByKey: track("findSpaceByKey", () => spaceRecord()),
      findPersonalSpace: track("findPersonalSpace", null),
      ensureCompany: track("ensureCompany", SPACE_ID),
      ensurePersonal: track("ensurePersonal", SPACE_ID),
      setLockTimeout: track("lockTimeout"),
      lockSpaceTree: track("lock"),
      findPageRow: track("findPageRow", (_tx: unknown, _t: string, id: string) => ({
        id,
        spaceId: SPACE_ID,
        parentId: id === SIBLING_ID ? PARENT_ID : null,
        position: id === SIBLING_ID ? "a5" : "a0",
        deletedAt: null,
      })),
      depthOf: track("depthOf", 1),
      countLiveChildren: track("countLiveChildren", 0),
      countLivePages: track("countLivePages", 3),
      countAllPages: track("countAllPages", 3),
      lastPosition: track("lastPosition", "a2"),
      neighborPosition: track("neighborPosition", null),
      insertPage: track("insertPage", () => ({ createdAt: new Date("2026-10-11T12:00:00.000Z"), updatedAt: new Date("2026-10-11T12:00:00.000Z") })),
      insertVersion: track("insertVersion"),
      insertRevision: track("insertRevision"),
      insertEvent: track("insertEvent"),
      listSiblingIds: track("listSiblingIds", ["s-1", "s-2"]),
      renumberSiblings: track("renumberSiblings"),
      listTree: track("listTree", []),
    } as any;
    hooks = new KbSaveHookRegistry();
    jest.spyOn(hooks, "run").mockImplementation(async () => {
      calls.push("hooks");
    });
    missionRefs = { withMissionRef: jest.fn(async (source) => source) };
    resolver = new KbPageResolver(repository as any);
    service = new KbPagesService(repository as any, resolver, hooks, missionRefs as any, undefined, linkTargetsStub);
    validateIsolated.mockReset().mockResolvedValue(null);
  });

  const create = (over: Record<string, unknown> = {}, p = principal(), source = human()) =>
    service.create(p, source, { space: SPACE_ID, title: "My page", content_md: "# Hi\n", ...over } as any);

  const rejection = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (e) {
      return e as HttpException;
    }
    throw new Error("expected a rejection");
  };
  const bodyOf = (e: HttpException) => e.getResponse() as { code: string; message: string; details?: Record<string, unknown> };

  describe("create: order of the checks (D-04)", () => {
    it("answers KB_NOT_FOUND for an unreadable space before anything else runs", async () => {
      repository.findSpaceById.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "someone-else" }));
      const e = await rejection(create());
      expect(e.getStatus()).toBe(404);
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      expect(validateIsolated).not.toHaveBeenCalled();
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("resolves ids of the body first: an unknown parent is KB_NOT_FOUND even for an invalid title", async () => {
      const e = await rejection(create({ parent: "nope", title: "x".repeat(5000) }));
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
    });

    it("answers KB_FORBIDDEN for a reader, before validating content", async () => {
      const e = await rejection(create({}, principal(["documentation_items:select"], {}), human()));
      expect(e.getStatus()).toBe(403);
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(validateIsolated).not.toHaveBeenCalled();
    });

    it("refuses a write in an archived project space with KB_FORBIDDEN", async () => {
      repository.findSpaceById.mockResolvedValue(
        spaceRecord({ kind: "project", projectId: "p1", projectTeamId: "team-1", projectArchived: true }, "ALY"),
      );
      const e = await rejection(create());
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("re-checks the write right under the lock (an archive between the check and the lock wins)", async () => {
      repository.findSpaceById
        .mockResolvedValueOnce(spaceRecord())
        .mockResolvedValueOnce(
          spaceRecord({ kind: "project", projectId: "p1", projectTeamId: "team-1", projectArchived: true }, "ALY"),
        );
      const e = await rejection(create());
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(repository.insertPage).not.toHaveBeenCalled();
    });
  });

  describe("create: link targets (ALY-42.11)", () => {
    it("resolves the targets of the text before the transaction and puts them on the create event", async () => {
      const prepare = jest.fn(async () => {
        calls.push("prepare");
        return { pageIds: ["target-1"], specIds: ["spec-1"] };
      });
      service = new KbPagesService(repository as any, resolver, hooks, missionRefs as any, undefined, { prepare } as any);
      await create({ content_md: "[a](kb-page:Zq4Rt8Wn2c) @ALY-42" });
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), "[a](kb-page:Zq4Rt8Wn2c) @ALY-42", { source: "human" });
      expect(calls.indexOf("prepare")).toBeLessThan(calls.indexOf("tx:begin"));
      expect((hooks.run as jest.Mock).mock.calls[0][1]).toMatchObject({
        kind: "create",
        links: { pageIds: ["target-1"], specIds: ["spec-1"] },
      });
    });

    it("the migration create carries them too", async () => {
      const prepare = jest.fn(async () => ({ pageIds: [], specIds: [] }));
      service = new KbPagesService(repository as any, resolver, hooks, missionRefs as any, undefined, { prepare } as any);
      repository.transaction.mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn({ ...TX, $executeRaw: jest.fn(async () => 1) }));
      await service.create(principal(), migrationSourceContext({ tenantId: "t1", actorUserId: "u1", teamIds: [] }), {
        space: SPACE_ID, title: "Imported", content_md: "text",
      } as any);
      expect((hooks.run as jest.Mock).mock.calls[0][1]).toMatchObject({ kind: "migration", links: { pageIds: [], specIds: [] } });
    });
  });

  describe("create: validation", () => {
    it("rejects a title over 200 characters and content over 500,000 characters with KB_LIMIT_EXCEEDED naming the limit", async () => {
      const title = await rejection(create({ title: "t".repeat(KB_LIMITS.titleChars + 1) }));
      expect(title.getStatus()).toBe(422);
      expect(bodyOf(title)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "title_length" } });
      const content = await rejection(create({ content_md: "x".repeat(KB_LIMITS.contentChars + 1) }));
      expect(bodyOf(content)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "content_size" } });
      expect(validateIsolated).not.toHaveBeenCalled();
      expect(JSON.stringify(bodyOf(content))).not.toContain("xxxx");
    });

    it("accepts exactly the caps", async () => {
      await expect(create({ title: "t".repeat(200), content_md: "x".repeat(500_000) })).resolves.toBeDefined();
    });

    it("maps a content guard violation (isolated entry point) to KB_INVALID_CONTENT naming the rule, saving nothing", async () => {
      validateIsolated.mockResolvedValue({ rule: "content.html_block" });
      const e = await rejection(create({ content_md: "<div>x</div>" }));
      expect(e.getStatus()).toBe(422);
      expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "content.html_block" } });
      expect(repository.transaction).not.toHaveBeenCalled();
      expect(JSON.stringify(bodyOf(e))).not.toContain("<div>");
    });

    it("validates the title with the guard and never with the isolated worker", async () => {
      const e = await rejection(create({ title: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }));
      expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
      expect(bodyOf(e).details?.rule).toMatch(/^secret\./);
    });

    it("answers 429 when the pool is busy and caps validations in flight per caller", async () => {
      validateIsolated.mockResolvedValue({ rule: "limit.content_busy" });
      const e = await rejection(create());
      expect(e.getStatus()).toBe(429);
      expect((e as any).headers).toEqual({ "Retry-After": "2" });

      validateIsolated.mockReset();
      const releases: Array<() => void> = [];
      validateIsolated.mockImplementation(() => new Promise((resolve) => releases.push(() => resolve(null))));
      const first = create();
      const second = create();
      await new Promise((r) => setImmediate(r));
      const third = await rejection(create());
      expect(third.getStatus()).toBe(429);
      releases.forEach((release) => release());
      validateIsolated.mockResolvedValue(null);
      await Promise.allSettled([first, second]);
    });

    it("skips the worker for an empty page", async () => {
      await create({ content_md: undefined });
      expect(validateIsolated).not.toHaveBeenCalled();
    });
  });

  describe("create: limits under the lock", () => {
    it("takes the space-tree lock before reading or writing any page", async () => {
      await create();
      expect(calls.slice(0, 4)).toEqual(["findSpaceById", "tx:begin", "lockTimeout", "lock"]);
      const firstPageTouch = calls.findIndex((c) => ["countLivePages", "lastPosition", "insertPage"].includes(c));
      expect(calls.indexOf("lock")).toBeLessThan(firstPageTouch);
      expect(calls.indexOf("insertPage")).toBeLessThan(calls.indexOf("insertVersion"));
      expect(calls.indexOf("insertRevision")).toBeLessThan(calls.indexOf("hooks"));
      expect(calls.indexOf("hooks")).toBeLessThan(calls.indexOf("tx:commit"));
    });

    it("refuses the 10,001st page of a space", async () => {
      repository.countLivePages.mockResolvedValue(10_000);
      const e = await rejection(create());
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "pages_per_space" } });
      expect(repository.insertPage).not.toHaveBeenCalled();
      repository.countLivePages.mockResolvedValue(9_999);
      await expect(create()).resolves.toBeDefined();
    });

    describe("with a parent", () => {
      beforeEach(() => {
        pageLookup[PARENT_ID] = { page: pageRecord(PARENT_ID), space: spaceRecord() };
        pageLookup[SIBLING_ID] = { page: pageRecord(SIBLING_ID, { parentId: PARENT_ID, position: "a5" }), space: spaceRecord() };
        repository.findPageRow.mockImplementation(async (_tx: unknown, _t: string, id: string) => ({
          id,
          spaceId: SPACE_ID,
          parentId: id === SIBLING_ID ? PARENT_ID : null,
          position: id === SIBLING_ID ? "a5" : "a0",
          deletedAt: null,
        }));
      });

      it("refuses the 501st child (the Inbox included) and accepts the 500th", async () => {
        repository.countLiveChildren.mockResolvedValue(500);
        const e = await rejection(create({ parent: PARENT_ID }));
        expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "children_per_parent" } });
        repository.countLiveChildren.mockResolvedValue(499);
        await expect(create({ parent: PARENT_ID })).resolves.toBeDefined();
      });

      it("refuses a child below a parent at depth 8 (a root page is depth 1) and accepts depth 7", async () => {
        repository.depthOf.mockResolvedValue(8);
        const e = await rejection(create({ parent: PARENT_ID }));
        expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "depth" } });
        repository.depthOf.mockResolvedValue(7);
        await expect(create({ parent: PARENT_ID })).resolves.toBeDefined();
      });

      it("accepts the parent as a short id and stores only the UUID", async () => {
        pageLookup["k7Xp3mQ9ab"] = pageLookup[PARENT_ID];
        await create({ parent: "k7Xp3mQ9ab" });
        expect(repository.insertPage.mock.calls[0][1]).toMatchObject({ parentId: PARENT_ID });
        expect(repository.insertEvent.mock.calls[0][1]).toMatchObject({ toParentId: PARENT_ID });
      });

      it("a parent of another space or a trashed parent is KB_INVALID_CONTENT after the write check", async () => {
        pageLookup[PARENT_ID].page = pageRecord(PARENT_ID, { spaceId: "other-space" });
        const other = await rejection(create({ parent: PARENT_ID }));
        expect(bodyOf(other)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.parent_other_space" } });
        pageLookup[PARENT_ID].page = pageRecord(PARENT_ID, { deletedAt: new Date() });
        const trashed = await rejection(create({ parent: PARENT_ID }));
        expect(bodyOf(trashed)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.parent_trashed" } });
      });

      it("a parent trashed between the check and the lock is KB_INVALID_CONTENT", async () => {
        repository.findPageRow.mockResolvedValueOnce({ id: PARENT_ID, spaceId: SPACE_ID, parentId: null, position: "a0", deletedAt: new Date() });
        const e = await rejection(create({ parent: PARENT_ID }));
        expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
      });

      it("positions: append by default, between a sibling and its next one for `after`, before it for `before`", async () => {
        await create({ parent: PARENT_ID });
        expect(repository.lastPosition).toHaveBeenCalled();
        expect(repository.insertPage.mock.calls[0][1].position).toBe("a3");

        repository.neighborPosition.mockResolvedValueOnce("a6");
        await create({ parent: PARENT_ID, after: SIBLING_ID });
        expect(repository.neighborPosition).toHaveBeenLastCalledWith(TX, "t1", SPACE_ID, PARENT_ID, "a5", "above");
        const afterPos = repository.insertPage.mock.calls[1][1].position;
        expect(afterPos > "a5" && afterPos < "a6").toBe(true);

        repository.neighborPosition.mockResolvedValueOnce("a4");
        await create({ parent: PARENT_ID, before: SIBLING_ID });
        expect(repository.neighborPosition).toHaveBeenLastCalledWith(TX, "t1", SPACE_ID, PARENT_ID, "a5", "below");
        const beforePos = repository.insertPage.mock.calls[2][1].position;
        expect(beforePos > "a4" && beforePos < "a5").toBe(true);
      });

      it("before/after that is not a sibling (other parent, other space, trashed) or both at once is KB_INVALID_CONTENT", async () => {
        // sibling record lists another parent
        const e1 = await rejection(create({ after: SIBLING_ID })); // root create, sibling has a parent
        expect(bodyOf(e1)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.position_not_sibling" } });
        pageLookup[SIBLING_ID].page = pageRecord(SIBLING_ID, { parentId: PARENT_ID, deletedAt: new Date() });
        const e2 = await rejection(create({ parent: PARENT_ID, before: SIBLING_ID }));
        expect(bodyOf(e2).code).toBe("KB_INVALID_CONTENT");
        pageLookup[SIBLING_ID].page = pageRecord(SIBLING_ID, { parentId: PARENT_ID });
        const e3 = await rejection(create({ parent: PARENT_ID, before: SIBLING_ID, after: SIBLING_ID }));
        expect(bodyOf(e3).details?.rule).toBe("page.position_before_and_after");
      });

      it("an unreadable sibling id is KB_NOT_FOUND (step 1 of the order)", async () => {
        const e = await rejection(create({ parent: PARENT_ID, after: "unknown-id" }));
        expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      });
    });

    it("rebalances the siblings (two phases) and places the page when the gap has no room (AC-18)", async () => {
      pageLookup[SIBLING_ID] = { page: pageRecord(SIBLING_ID, { parentId: null, position: "a5" }), space: spaceRecord() };
      repository.findPageRow.mockResolvedValue({ id: SIBLING_ID, spaceId: SPACE_ID, parentId: null, position: "a5", deletedAt: null });
      repository.neighborPosition.mockResolvedValueOnce("a5" + "0".repeat(61) + "1").mockResolvedValue(null);
      await create({ after: SIBLING_ID });
      expect(repository.renumberSiblings).toHaveBeenCalledTimes(1);
      const steps = repository.renumberSiblings.mock.calls[0][1].steps as Array<{ id: string; temporary: string; final: string }>;
      expect(steps.map((s) => s.id)).toEqual(["s-1", "s-2"]);
      expect(steps.every((s) => s.temporary.startsWith("!") && /^[0-9A-Za-z]+$/.test(s.final))).toBe(true);
      expect(calls.indexOf("lock")).toBeLessThan(calls.indexOf("listSiblingIds"));
      expect(repository.insertPage).toHaveBeenCalledTimes(1);
    });

    it("answers KB_LIMIT_EXCEEDED naming position_length when there is still no room after one rebalance", async () => {
      pageLookup[SIBLING_ID] = { page: pageRecord(SIBLING_ID, { parentId: null, position: "a5" }), space: spaceRecord() };
      repository.findPageRow.mockResolvedValue({ id: SIBLING_ID, spaceId: SPACE_ID, parentId: null, position: "a5", deletedAt: null });
      repository.neighborPosition.mockResolvedValue("a5" + "0".repeat(61) + "1"); // 64 characters
      const e = await rejection(create({ after: SIBLING_ID }));
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "position_length" } });
      expect(repository.renumberSiblings).toHaveBeenCalledTimes(1);
    });
  });

  describe("create: short id (AC-46)", () => {
    it("generates 10 characters of the D-29 alphabet server side", async () => {
      await create();
      const { shortId } = repository.insertPage.mock.calls[0][1];
      expect(shortId).toHaveLength(10);
      expect([...shortId].every((c: string) => SHORT_ID_ALPHABET.includes(c))).toBe(true);
    });

    it("never takes the value from the request (extra input is ignored)", async () => {
      await create({ short_id: "AAAAAAAAAA", id: "forced" });
      expect(repository.insertPage.mock.calls[0][1].shortId).not.toBe("AAAAAAAAAA");
      expect(repository.insertPage.mock.calls[0][1].id).not.toBe("forced");
    });

    it("retries with a new value after 4 collisions and then succeeds", async () => {
      let n = 0;
      repository.insertPage.mockImplementation(async () => (++n <= 4 ? null : { createdAt: new Date(), updatedAt: new Date("2026-10-11T12:00:00.000Z") }));
      const result = await create();
      expect(repository.insertPage).toHaveBeenCalledTimes(5);
      const ids = repository.insertPage.mock.calls.map((c) => c[1].shortId);
      expect(new Set(ids).size).toBe(5);
      expect(result.short_id).toBe(ids[4]);
    });

    it("answers a logged 500 after 5 collisions", async () => {
      repository.insertPage.mockResolvedValue(null);
      const e = await rejection(create());
      expect(e.getStatus()).toBe(500);
      expect(repository.insertPage).toHaveBeenCalledTimes(5);
      expect(repository.insertVersion).not.toHaveBeenCalled();
    });

    it("keeps one page id for all attempts", async () => {
      let n = 0;
      repository.insertPage.mockImplementation(async () => (++n <= 2 ? null : { createdAt: new Date(), updatedAt: new Date() }));
      await create();
      const pageIds = new Set(repository.insertPage.mock.calls.map((c) => c[1].id));
      expect(pageIds.size).toBe(1);
    });
  });

  describe("create: rows written (AC-05)", () => {
    it("writes the page (version 1, revision 1), the open version-1 session, the revision hash, the event, then runs the hooks", async () => {
      const result = await create({ title: "Deploy guide", content_md: "a \r\nb\r\n" });
      const page = repository.insertPage.mock.calls[0][1];
      expect(page).toMatchObject({ tenantId: "t1", spaceId: SPACE_ID, parentId: null, title: "Deploy guide", actorId: "u1" });
      expect(repository.insertVersion.mock.calls[0][1]).toMatchObject({
        pageId: page.id,
        source: "human",
        actorId: "u1",
        actorClient: null,
        missionRef: null,
        closed: false,
        title: "Deploy guide",
      });
      expect(repository.insertRevision.mock.calls[0][1]).toEqual({
        tenantId: "t1",
        pageId: page.id,
        revision: 1,
        contentSha256: createHash("sha256").update("a\nb\n").digest("hex"),
      });
      expect(repository.insertEvent.mock.calls[0][1]).toMatchObject({ type: "created", version: 1, source: "human", actorId: "u1" });
      const event = (hooks.run as jest.Mock).mock.calls[0];
      expect(event[0]).toBe(TX);
      expect(event[1]).toMatchObject({ pageId: page.id, kind: "create", revision: 1, version: 1, sessionClosed: false, tenantId: "t1" });
      expect(result).toMatchObject({
        id: page.id,
        revision: 1,
        version: 1,
        updated_at: "2026-10-11T12:00:00.000Z",
        short_id: page.shortId,
        space_kind: "company",
        url_path: `/kb/_company/deploy-guide-${page.shortId}`,
      });
      assertMatchesExample("KbCreateResult", result);
    });

    /** The next transaction gets a raw-statement spy (dirty marks); returns it. */
    const rawStatements = () => {
      const executeRaw = jest.fn(async () => {
        calls.push("raw");
        return 1;
      });
      repository.transaction.mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
        calls.push("tx:begin");
        const out = await fn({ ...TX, $executeRaw: executeRaw });
        calls.push("tx:commit");
        return out;
      });
      return executeRaw;
    };
    const sqlOf = (mock: jest.Mock, i: number): string => String((mock.mock.calls[i] as unknown as [{ sql?: string }])[0]?.sql ?? "");

    it("stores the agent source with the delegation client and the validated mission ref", async () => {
      const agent = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [], isMcpDelegation: true, clientId: "claude-code" } });
      missionRefs.withMissionRef.mockImplementation(async (s) => Object.freeze({ ...s, missionRef: "ALY-42.18" }));
      rawStatements();
      await create({ mission_ref: "ALY-42.18", source: "human" }, principal(), agent);
      expect(missionRefs.withMissionRef.mock.calls[0][2]).toBe("ALY-42.18");
      expect(repository.insertVersion.mock.calls[0][1]).toMatchObject({ source: "agent", actorClient: "claude-code", missionRef: "ALY-42.18", closed: false });
    });

    it("an agent create marks the new page dirty in the same transaction, backoff-preserving, with its session open (ALY-54 D-02)", async () => {
      const agent = buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [], isMcpDelegation: true, clientId: "claude-code" } });
      const executeRaw = rawStatements();
      await create({}, principal(), agent);
      expect(repository.insertVersion.mock.calls[0][1]).toMatchObject({ source: "agent", closed: false });
      expect((hooks.run as jest.Mock).mock.calls[0][1]).toMatchObject({ kind: "create", sessionClosed: false });
      expect(executeRaw).toHaveBeenCalledTimes(1);
      expect(sqlOf(executeRaw, 0)).toMatch(/index_dirty_at = \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/);
      expect(sqlOf(executeRaw, 0)).toMatch(/index_dirty_at IS NULL/);
      // after the page rows and the hooks, before the commit
      expect(calls.indexOf("raw")).toBeGreaterThan(calls.indexOf("hooks"));
      expect(calls.indexOf("raw")).toBeLessThan(calls.indexOf("tx:commit"));
    });

    it("the migration source stores version 1 already closed and marks the page for reindexing", async () => {
      const migration = migrationSourceContext({ tenantId: "t1", actorUserId: "u1", teamIds: [] });
      const db = { executeRaw: jest.fn() };
      repository.transaction.mockImplementationOnce(async (fn: (tx: unknown) => unknown) =>
        fn({ ...TX, $executeRaw: db.executeRaw.mockResolvedValue(1) }),
      );
      await create({}, principal(), migration);
      expect(repository.insertVersion.mock.calls[0][1]).toMatchObject({ source: "migration", closed: true });
      expect((hooks.run as jest.Mock).mock.calls[0][1]).toMatchObject({ kind: "migration", sessionClosed: true });
      expect(db.executeRaw).toHaveBeenCalledTimes(1);
      expect(String(db.executeRaw.mock.calls[0][0].text)).toContain("index_dirty_at = (clock_timestamp() AT TIME ZONE 'UTC')");
    });

    it("a human create does not mark the page: the session close does", async () => {
      const executeRaw = rawStatements();
      await create();
      expect((hooks.run as jest.Mock).mock.calls[0][1].sessionClosed).toBe(false);
      expect(executeRaw).not.toHaveBeenCalled();
    });

    it("a hook that throws aborts the create (nothing is committed)", async () => {
      (hooks.run as jest.Mock).mockRejectedValueOnce(new Error("hook"));
      await expect(create()).rejects.toThrow("hook");
      expect(calls).not.toContain("tx:commit");
    });

    it("retries the whole transaction on a unique violation or a deadlock, then gives up", async () => {
      const unique = Object.assign(new Error("dup"), { code: "P2010", meta: { code: "23505" } });
      const deadlock = Object.assign(new Error("dead"), { code: "P2010", meta: { code: "40P01" } });
      repository.lockSpaceTree.mockRejectedValueOnce(unique).mockRejectedValueOnce(deadlock);
      await expect(create()).resolves.toBeDefined();
      expect(repository.transaction).toHaveBeenCalledTimes(3);
      repository.transaction.mockClear();
      repository.lockSpaceTree.mockRejectedValue(unique);
      const exhausted = await rejection(create());
      expect(exhausted.getStatus()).toBe(429);
      expect(bodyOf(exhausted)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
      expect((exhausted as any).headers).toEqual({ "Retry-After": "2" });
      expect(repository.transaction).toHaveBeenCalledTimes(3);
      repository.lockSpaceTree.mockReset().mockRejectedValue(deadlock);
      repository.transaction.mockClear();
      const deadlocked = await rejection(create());
      expect(deadlocked.getStatus()).toBe(429);
      expect(bodyOf(deadlocked).details).toMatchObject({ limit: "space_write_contention" });
      expect(repository.transaction).toHaveBeenCalledTimes(3);
      repository.insertPage.mockReset().mockRejectedValue(new KbPageInsertConflict());
      repository.lockSpaceTree.mockReset();
      repository.transaction.mockClear();
      const conflicted = await rejection(create());
      expect(conflicted.getStatus()).toBe(429);
      expect(repository.transaction).toHaveBeenCalledTimes(3);
      repository.insertPage.mockReset();
      repository.lockSpaceTree.mockReset().mockRejectedValue(new Error("boom"));
      repository.transaction.mockClear();
      await expect(create()).rejects.toThrow("boom");
      expect(repository.transaction).toHaveBeenCalledTimes(1);
    });

    it("retries a position collision under the lock (insert conflict that is not a short id)", async () => {
      repository.insertPage.mockRejectedValueOnce(new KbPageInsertConflict());
      await expect(create()).resolves.toBeDefined();
      expect(repository.transaction).toHaveBeenCalledTimes(2);
    });
  });

  describe("create: spaces", () => {
    it("`~me` ensures the personal space INSIDE the transaction, after validation, with `~me` in the URL", async () => {
      repository.findSpaceById.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "u1" }));
      const result = await create({ space: "~me", title: "Note" }, principal([]));
      expect(repository.ensurePersonal).toHaveBeenCalledWith(TX, "t1", "u1");
      expect(calls.indexOf("tx:begin")).toBeLessThan(calls.indexOf("lockTimeout"));
      expect(calls.indexOf("lockTimeout")).toBeLessThan(calls.indexOf("ensurePersonal"));
      expect(calls.indexOf("ensurePersonal")).toBeLessThan(calls.indexOf("lock"));
      expect(result.url_path).toBe(`/kb/~me/note-${result.short_id}`);
      expect(result.space_kind).toBe("personal");
    });

    it("`~me` creates nothing when validation fails (no space row, no transaction)", async () => {
      validateIsolated.mockResolvedValue({ rule: "content.html_block" });
      await rejection(create({ space: "~me", content_md: "<b>" }, principal([])));
      await rejection(create({ space: "~me", title: "a\u0000b" }, principal([])));
      await rejection(create({ space: "~me", title: "x".repeat(201) }, principal([])));
      expect(repository.ensurePersonal).not.toHaveBeenCalled();
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("`~me` for an inactive principal is KB_NOT_FOUND and ensures nothing", async () => {
      const e = await rejection(create({ space: "~me" }, principal([], { active: false })));
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      expect(repository.ensurePersonal).not.toHaveBeenCalled();
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("`~me` whose row is orphaned is KB_NOT_FOUND (never reopened) and an ensure that finds it orphaned is too", async () => {
      repository.findPersonalSpace.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "u1", orphanedAt: new Date() }));
      const orphaned = await rejection(create({ space: "~me" }, principal([])));
      expect(bodyOf(orphaned).code).toBe("KB_NOT_FOUND");
      expect(repository.transaction).not.toHaveBeenCalled();
      repository.findPersonalSpace.mockResolvedValue(null);
      repository.ensurePersonal.mockResolvedValue(null);
      const raced = await rejection(create({ space: "~me" }, principal([])));
      expect(bodyOf(raced).code).toBe("KB_NOT_FOUND");
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("a missing `_company` row is ensured only for a writer, only after validation, inside the transaction", async () => {
      repository.findSpaceByKey.mockResolvedValue(null);
      const reader = await rejection(create({ space: "_company" }, principal(["documentation_items:select"])));
      expect(bodyOf(reader).code).toBe("KB_FORBIDDEN");
      const none = await rejection(create({ space: "_company" }, principal([])));
      expect(bodyOf(none).code).toBe("KB_NOT_FOUND");
      validateIsolated.mockResolvedValue({ rule: "content.html_block" });
      await rejection(create({ space: "_company", content_md: "<b>" }));
      expect(repository.ensureCompany).not.toHaveBeenCalled();
      validateIsolated.mockResolvedValue(null);
      await create({ space: "_company" });
      expect(repository.ensureCompany).toHaveBeenCalledWith(TX, "t1");
      expect(calls.indexOf("lockTimeout")).toBeLessThan(calls.indexOf("ensureCompany"));
    });

    it("accepts a project key and `_company`, tenant scoped, never a user id", async () => {
      const project = spaceRecord({ kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY");
      repository.findSpaceByKey.mockResolvedValue(project);
      repository.findSpaceById.mockResolvedValue(project);
      const result = await create({ space: "ALY", title: "Plan" });
      expect(repository.findSpaceByKey).toHaveBeenCalledWith("t1", "ALY");
      expect(result.url_path).toBe(`/kb/ALY/plan-${result.short_id}`);
      repository.findSpaceByKey.mockResolvedValueOnce(spaceRecord());
      await create({ space: "_company" });
      expect(repository.findSpaceByKey).toHaveBeenLastCalledWith("t1", "_company");
      repository.findSpaceByKey.mockResolvedValue(null);
      const unknown = await rejection(create({ space: "no-such-key" }));
      expect(bodyOf(unknown).code).toBe("KB_NOT_FOUND");
    });

    it("a malformed space reference is KB_NOT_FOUND, never a 400/422", async () => {
      for (const space of ["", "x".repeat(500), 12, null]) {
        const e = await rejection(create({ space }));
        expect(e.getStatus()).toBe(404);
      }
    });
  });

  describe("get and resolve", () => {
    const SHORT = "k7Xp3mQ9ab";
    beforeEach(() => {
      const record = pageRecord(PARENT_ID, { title: "Deploy guide", contentMd: "# Deploy\r\n", shortId: SHORT, parentId: SIBLING_ID, version: 3, revision: 7 });
      pageLookup[PARENT_ID] = { page: record, space: spaceRecord({}, null) };
      pageLookup[SHORT] = pageLookup[PARENT_ID];
    });

    it("returns the page by UUID or short id with capabilities, sha256 of the normalized content and identity fields", async () => {
      const byId = await service.get(principal(), PARENT_ID);
      const byShort = await service.get(principal(), SHORT);
      expect(byShort).toEqual(byId);
      expect(byId).toMatchObject({
        id: PARENT_ID,
        short_id: SHORT,
        url_path: `/kb/_company/deploy-guide-${SHORT}`,
        space_kind: "company",
        space_id: SPACE_ID,
        parent_id: SIBLING_ID,
        title: "Deploy guide",
        content_md: "# Deploy\r\n",
        content_sha256: createHash("sha256").update("# Deploy\n").digest("hex"),
        position: "a0",
        version: 3,
        revision: 7,
        canonical: true,
        deleted_at: null,
        capabilities: { read: true, write: true, delete: false },
      });
      assertMatchesExample("KbPage", byId);
      expect(repository.findPage).toHaveBeenCalledWith("t1", expect.anything(), {
        includeContent: true,
        copiedFromReadableBy: expect.objectContaining({ userId: "u1", tenantId: "t1" }),
      });
    });

    it("is KB_NOT_FOUND for a trashed page unless the caller can write", async () => {
      pageLookup[PARENT_ID].page = pageRecord(PARENT_ID, { deletedAt: new Date("2026-10-10T00:00:00.000Z"), contentMd: "" });
      const reader = await rejection(service.get(principal(["documentation_items:select"]), PARENT_ID));
      expect(bodyOf(reader).code).toBe("KB_NOT_FOUND");
      const writer = await service.get(principal(), PARENT_ID);
      expect(writer.deleted_at).toBe("2026-10-10T00:00:00.000Z");
    });

    it("resolves a URL path with canonical false for a renamed slug and a different space key", async () => {
      const exact = await service.resolveByPath(principal(), `/kb/_company/deploy-guide-${SHORT}`);
      expect(exact.canonical).toBe(true);
      const old = await service.resolveByPath(principal(), `/kb/_company/old-name-${SHORT}`);
      expect(old.canonical).toBe(false);
      expect(old.url_path).toBe(`/kb/_company/deploy-guide-${SHORT}`);
      const wrongKey = await service.resolveByPath(principal(), `/kb/ALY/${SHORT}`);
      expect(wrongKey.canonical).toBe(false);
      assertMatchesExample("KbPage", old);
    });

    it("never uses the URL's slug or key to look up: an unknown short id is KB_NOT_FOUND", async () => {
      const e = await rejection(service.resolveByPath(principal(), "/kb/_company/deploy-guide-ZZZZZZZZZZ"));
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
    });

    describe("copied_from (ALY-54 AC-06, D-03)", () => {
      // The repository answers the source only for the reader it was given (the read check is its SQL).
      const answerSource = (source: Record<string, unknown> | null) =>
        repository.findPage.mockImplementation(
          async (_t: string, by: { id?: string; shortId?: string }, options: { copiedFromReadableBy?: KbPrincipal } = {}) => {
            const hit = pageLookup[(by.id ?? by.shortId) as string];
            if (!hit) return null;
            return options.copiedFromReadableBy?.userId === "u1" ? { ...hit, copiedFrom: source } : hit;
          },
        );

      it("a read by id, by short id or by URL path carries the source's short_id and url_path, and no id", async () => {
        answerSource({ shortId: "Src2345678", title: "Release runbook", spaceKind: "project", projectKey: "ALY" });
        const caller = principal();
        const reads = [
          await service.get(caller, PARENT_ID),
          await service.get(caller, SHORT),
          await service.resolveByPath(caller, `/kb/_company/old-name-${SHORT}`),
        ];
        for (const read of reads) {
          expect(read.copied_from).toEqual({ short_id: "Src2345678", url_path: "/kb/ALY/release-runbook-Src2345678" });
          expect(Object.keys(read.copied_from!).sort()).toEqual(["short_id", "url_path"]);
          assertMatchesExample("KbPage", read);
        }
        expect(repository.findPage).toHaveBeenCalledWith("t1", { id: PARENT_ID }, { includeContent: true, copiedFromReadableBy: caller });
        expect(repository.findPage).toHaveBeenCalledWith("t1", { shortId: SHORT }, { includeContent: true, copiedFromReadableBy: caller });
      });

      it("a source in the caller's own personal space is addressed with `~me`", async () => {
        answerSource({ shortId: "Src2345679", title: "My notes", spaceKind: "personal", projectKey: null });
        const read = await service.get(principal(), PARENT_ID);
        expect(read.copied_from).toEqual({ short_id: "Src2345679", url_path: "/kb/~me/my-notes-Src2345679" });
      });

      it("omits the key, never null, when the page is not a copy or the caller cannot read the live source", async () => {
        answerSource(null);
        const byId = await service.get(principal(), PARENT_ID);
        const byPath = await service.resolveByPath(principal(), `/kb/_company/deploy-guide-${SHORT}`);
        for (const read of [byId, byPath]) {
          expect("copied_from" in read).toBe(false);
          assertMatchesExample("KbPage", read);
        }
      });
    });
  });

  describe("tree", () => {
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      shortId: "k7Xp3mQ9ab",
      parentId: null,
      title: "Deploy guide",
      position: "a0",
      version: 1,
      revision: 2,
      updatedAt: new Date("2026-10-11T12:00:00.000Z"),
      hasChildren: true,
      ...over,
    });

    it("lists the nodes of one space with identity fields and the space capabilities once, without content", async () => {
      repository.listTree.mockResolvedValue([row(PARENT_ID), row(SIBLING_ID, { parentId: PARENT_ID, hasChildren: false, shortId: "m2Yq4nR8cd" })]);
      const tree = await service.tree(principal(), SPACE_ID, {});
      expect(repository.listTree).toHaveBeenCalledWith(repository.client, { tenantId: "t1", spaceId: SPACE_ID, parentId: null, depth: 8 });
      expect(tree).toMatchObject({ space_id: SPACE_ID, parent_id: null, depth: 8, capabilities: { read: true, write: true, delete: false } });
      expect(tree.nodes).toHaveLength(2);
      expect(tree.nodes[0]).toEqual({
        id: PARENT_ID,
        short_id: "k7Xp3mQ9ab",
        url_path: "/kb/_company/deploy-guide-k7Xp3mQ9ab",
        space_kind: "company",
        parent_id: null,
        title: "Deploy guide",
        position: "a0",
        has_children: true,
        version: 1,
        revision: 2,
        updated_at: "2026-10-11T12:00:00.000Z",
      });
      expect(Object.keys(tree.nodes[0])).not.toContain("content_md");
      assertMatchesExample("KbTree", tree);
    });

    it("passes a resolved parent (short id accepted) of the same space and the requested depth", async () => {
      pageLookup["k7Xp3mQ9ab"] = { page: pageRecord(PARENT_ID), space: spaceRecord() };
      await service.tree(principal(), SPACE_ID, { parent: "k7Xp3mQ9ab", depth: 3 });
      expect(repository.listTree).toHaveBeenLastCalledWith(repository.client, expect.objectContaining({ parentId: PARENT_ID, depth: 3 }));
    });

    it("a parent of another space, unknown or trashed is KB_NOT_FOUND", async () => {
      pageLookup["k7Xp3mQ9ab"] = { page: pageRecord(PARENT_ID, { spaceId: "other" }), space: spaceRecord() };
      for (const parent of ["k7Xp3mQ9ab", "unknown", 5]) {
        const e = await rejection(service.tree(principal(), SPACE_ID, { parent }));
        expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      }
      pageLookup["k7Xp3mQ9ab"] = { page: pageRecord(PARENT_ID, { deletedAt: new Date() }), space: spaceRecord() };
      expect(bodyOf(await rejection(service.tree(principal(), SPACE_ID, { parent: "k7Xp3mQ9ab" }))).code).toBe("KB_NOT_FOUND");
    });

    it("an unreadable space or another user's personal space is KB_NOT_FOUND and lists nothing", async () => {
      repository.findSpaceById.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "someone-else" }));
      const e = await rejection(service.tree(principal(["projects:manage", "documentation_items:manage"]), SPACE_ID, {}));
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      expect(repository.listTree).not.toHaveBeenCalled();
      repository.findSpaceByKey.mockResolvedValue(null);
      const unknown = await rejection(service.tree(principal(), "nope", {}));
      expect(bodyOf(unknown).code).toBe("KB_NOT_FOUND");
    });

    it("`~me` that does not exist yet is an empty tree, never KB_NOT_FOUND, and creates nothing", async () => {
      repository.findPersonalSpace.mockResolvedValue(null);
      const tree = await service.tree(principal([]), "~me", {});
      expect(tree).toEqual({ space_id: null, parent_id: null, depth: 8, capabilities: { read: true, write: true, delete: true }, nodes: [] });
      expect(repository.ensurePersonal).not.toHaveBeenCalled();
      expect(repository.listTree).not.toHaveBeenCalled();
      assertMatchesExample("KbTree", tree);
    });

    it("`~me` whose personal space row is ORPHANED is KB_NOT_FOUND (like its UUID), never an empty 200", async () => {
      repository.findPersonalSpace.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "u1", orphanedAt: new Date() }));
      const e = await rejection(service.tree(principal([]), "~me", {}));
      expect(e.getStatus()).toBe(404);
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      expect(repository.listTree).not.toHaveBeenCalled();
    });

    it("`~me` lists the owner's pages with `~me` urls", async () => {
      repository.findPersonalSpace.mockResolvedValue(spaceRecord({ kind: "personal", ownerUserId: "u1" }));
      repository.listTree.mockResolvedValue([row(PARENT_ID, { title: "Inbox" })]);
      const tree = await service.tree(principal([]), "~me", {});
      expect(tree.nodes[0].url_path).toBe("/kb/~me/inbox-k7Xp3mQ9ab");
      expect(tree.nodes[0].space_kind).toBe("personal");
    });

    it("resolves a project key and `_company` as space references", async () => {
      repository.findSpaceByKey.mockResolvedValue(spaceRecord({ kind: "project", projectId: "p1", projectTeamId: "team-1" }, "ALY"));
      repository.listTree.mockResolvedValue([row(PARENT_ID)]);
      const tree = await service.tree(principal(), "ALY", {});
      expect(tree.nodes[0].url_path).toBe("/kb/ALY/deploy-guide-k7Xp3mQ9ab");
    });
  });

  describe("create: contention, storable text, placement edge cases", () => {
    const rule = (e: HttpException) => bodyOf(e).details?.rule;

    it("a lock timeout (SQLSTATE 55P03) is 429 space_write_contention with Retry-After, never a 500, and is not retried", async () => {
      const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "P2010", meta: { code: "55P03" } });
      repository.lockSpaceTree.mockRejectedValue(timeout);
      const e = await rejection(create());
      expect(e.getStatus()).toBe(429);
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
      expect((e as any).headers).toEqual({ "Retry-After": "2" });
      expect(repository.transaction).toHaveBeenCalledTimes(1);
      expect(repository.insertPage).not.toHaveBeenCalled();
    });

    it("caps concurrent creates per caller at 2 (429 concurrent_writes) and frees the slot afterwards", async () => {
      const releases: Array<() => void> = [];
      repository.transaction.mockImplementation(
        (fn: (tx: unknown) => unknown) => new Promise((resolve) => releases.push(() => resolve(fn(TX)))),
      );
      const first = create();
      const second = create();
      await new Promise((r) => setImmediate(r));
      const third = await rejection(create());
      expect(third.getStatus()).toBe(429);
      expect(bodyOf(third)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "concurrent_writes" } });
      expect((third as any).headers).toEqual({ "Retry-After": "1" });
      // another caller is not affected
      const other = create({}, principal(undefined, { userId: "u2" }));
      await new Promise((r) => setImmediate(r));
      expect(releases).toHaveLength(3);
      releases.forEach((release) => release());
      await Promise.all([first, second, other]);
      repository.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(TX));
      await expect(create()).resolves.toBeDefined();
    });

    it("frees the slot when the transaction fails", async () => {
      repository.lockSpaceTree.mockRejectedValue(new Error("boom"));
      for (let i = 0; i < 4; i++) await rejection(create());
      repository.lockSpaceTree.mockResolvedValue(undefined);
      await expect(create()).resolves.toBeDefined();
    });

    it("rejects NUL and lone surrogates in title and content before the guard and the transaction, never echoing them", async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ title: "a\u0000b" }, "title.unstorable_character"],
        [{ content_md: "a\u0000b" }, "content.unstorable_character"],
        [{ title: "x\uD800y" }, "title.unstorable_character"],
        [{ content_md: "x\uDC00y" }, "content.unstorable_character"],
        [{ content_md: "tail\uD83D" }, "content.unstorable_character"],
      ];
      for (const [over, expected] of cases) {
        const e = await rejection(create(over));
        expect(e.getStatus()).toBe(422);
        expect(bodyOf(e).code).toBe("KB_INVALID_CONTENT");
        expect(rule(e)).toBe(expected);
        expect(JSON.stringify(bodyOf(e))).not.toMatch(/\u0000|\\u0000|[\uD800-\uDFFF]/);
      }
      expect(validateIsolated).not.toHaveBeenCalled();
      expect(repository.transaction).not.toHaveBeenCalled();
      // a valid surrogate pair (emoji) is storable
      await expect(create({ title: "Launch \u{1F680}", content_md: "ok \u{1F680}" })).resolves.toBeDefined();
    });

    it("`after` the last sibling appends after it (no upper neighbour)", async () => {
      pageLookup[PARENT_ID] = { page: pageRecord(PARENT_ID), space: spaceRecord() };
      pageLookup[SIBLING_ID] = { page: pageRecord(SIBLING_ID, { parentId: PARENT_ID, position: "a5" }), space: spaceRecord() };
      repository.findPageRow.mockImplementation(async (_tx: unknown, _t: string, id: string) => ({
        id,
        spaceId: SPACE_ID,
        parentId: id === SIBLING_ID ? PARENT_ID : null,
        position: id === SIBLING_ID ? "a5" : "a0",
        deletedAt: null,
      }));
      repository.neighborPosition.mockResolvedValue(null);
      await create({ parent: PARENT_ID, after: SIBLING_ID });
      expect(repository.insertPage.mock.calls[0][1].position).toBe("a6");
    });

    it("a corrupt neighbour key is a logged 500, not position_length", async () => {
      repository.lastPosition.mockResolvedValue("not a key!");
      const e = await rejection(create());
      expect(e.getStatus()).toBe(500);
      expect(JSON.stringify(e.getResponse())).not.toContain("position_length");
    });

    it("the position_length answer names the limit and tells to reorder or append", async () => {
      pageLookup[SIBLING_ID] = { page: pageRecord(SIBLING_ID, { parentId: null, position: "a5" }), space: spaceRecord() };
      repository.findPageRow.mockResolvedValue({ id: SIBLING_ID, spaceId: SPACE_ID, parentId: null, position: "a5", deletedAt: null });
      repository.neighborPosition.mockResolvedValue("a5" + "0".repeat(61) + "1");
      const e = await rejection(create({ after: SIBLING_ID }));
      expect(e.getStatus()).toBe(422);
      expect(bodyOf(e).message).toMatch(/Reorder the siblings or append/);
    });

    it("keeps drawing short ids while two held values (trashed pages) collide in a row", async () => {
      let n = 0;
      repository.insertPage.mockImplementation(async () =>
        ++n <= 2 ? null : { createdAt: new Date(), updatedAt: new Date("2026-10-11T12:00:00.000Z") },
      );
      const result = await create();
      const ids = repository.insertPage.mock.calls.map((c) => c[1].shortId);
      expect(ids).toHaveLength(3);
      expect(result.short_id).toBe(ids[2]);
    });
  });

  describe("space references are filtered before any query (NUL, surrogates, odd keys)", () => {
    const badRefs = ["a\u0000b", "\u0000", "A\u0000", "\uD800", "A\uDC00", "A".concat("b".repeat(20)), "no-such-key", "a b", "../x", "_other"];
    const noLookups = () => {
      for (const name of ["findSpaceById", "findSpaceByKey", "findPersonalSpace", "transaction", "ensureCompany", "ensurePersonal", "insertPage", "listTree"]) {
        expect({ name, calls: repository[name].mock.calls.length }).toEqual({ name, calls: 0 });
      }
    };

    it.each(badRefs)("create with space %j is KB_NOT_FOUND and touches nothing", async (space) => {
      const e = await rejection(create({ space }));
      expect(e.getStatus()).toBe(404);
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      noLookups();
    });

    it.each(badRefs)("tree of space %j is KB_NOT_FOUND and queries nothing", async (space) => {
      const e = await rejection(service.tree(principal(), space, {}));
      expect(e.getStatus()).toBe(404);
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      noLookups();
    });

    it("still resolves a UUID, `_company` and a valid project key", async () => {
      await service.tree(principal(), SPACE_ID, {});
      expect(repository.findSpaceById).toHaveBeenCalled();
      await service.tree(principal(), "_company", {});
      await service.tree(principal(), "ALY", {});
      expect(repository.findSpaceByKey).toHaveBeenCalledTimes(2);
    });

    it("maps a lock timeout that surfaces only as a message to 429", async () => {
      repository.lockSpaceTree.mockRejectedValue(new Error("Raw query failed. Code: `55P03`. canceling statement due to lock timeout"));
      const e = await rejection(create());
      expect(e.getStatus()).toBe(429);
      repository.lockSpaceTree.mockRejectedValue(new Error("canceling statement due to lock timeout"));
      expect((await rejection(create())).getStatus()).toBe(429);
    });
  });

  describe("registry of rule and limit names (M6)", () => {
    /** Registry entries a later slice will use first; an entry neither used nor listed here fails. */
    const RESERVED_FOR_LATER_SLICES: string[] = [];
    const EXPECTED_RULES = [
      "attachment.copy_unavailable",
      "attachment.copy_unsupported_reference",
      "attachment.dimensions_exceeded",
      "attachment.image_unreadable",
      "attachment.invalid_input",
      "attachment.markup_content",
      "attachment.not_uploaded",
      "attachment.size_mismatch",
      "attachment.text_encoding",
      "attachment.type_mismatch",
      "attachment.type_not_allowed",
      "attachment.upload_expired",
      "attachment.upload_invalid",
      "content.unstorable_character",
      "page.invalid_parent",
      "page.move_depth",
      "page.parent_cycle",
      "page.parent_other_space",
      "page.parent_self",
      "page.parent_trashed",
      "page.position_before_and_after",
      "page.position_not_sibling",
      "page.trashed",
      "save.base_content_sha256_required",
      "save.invalid_input",
      "search.invalid_input",
      "section.ambiguous",
      "section.base_section_sha256_required",
      "section.body_breaks_structure",
      "section.body_heading_level",
      "section.invalid_input",
      "section.not_found",
      "spaces.invalid_input",
      "title.unstorable_character",
      "version.duplicate",
      "version.invalid_input",
      "version.redacted",
    ];

    it("every literal used by a kb service is registered, and every registry entry is used", () => {
      const fs = require("node:fs") as typeof import("node:fs");
      const path = require("node:path") as typeof import("node:path");
      const root = path.join(__dirname, "..", "..", "..", "..", "..", "modules", "kb");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name);
          if (fs.statSync(full).isDirectory()) walk(full);
          else if (full.endsWith(".ts") && !full.endsWith("kb.contract.ts") && !full.includes("content-guard")) files.push(full);
        }
      };
      walk(root);
      const limits = new Set<string>(KB_LIMIT_NAME_LIST);
      const rules = new Set<string>(KB_RULE_NAME_LIST);
      const contentRules = new Set<string>(KB_CONTENT_RULES);
      const usedLimits = new Set<string>();
      const usedRules = new Set<string>();
      const literals = new Set<string>();
      const guardLiterals: string[] = [];
      for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        for (const m of text.matchAll(/kbLimitExceeded\(\s*"([^"]+)"/g)) usedLimits.add(m[1]);
        for (const m of text.matchAll(/kbInvalidContent\(\s*"([^"]+)"/g)) usedRules.add(m[1]);
        for (const m of text.matchAll(/kbInvalidContent\(\s*`\$\{field\}\.([a-z_]+)`/g)) {
          usedRules.add(`title.${m[1]}`);
          usedRules.add(`content.${m[1]}`);
        }
        // the attachment verifier returns its violations as `{ ok: false, rule: "attachment.x" }`
        for (const m of text.matchAll(/rule: "(attachment\.[a-z_]+)"/g)) usedRules.add(m[1]);
        for (const m of text.matchAll(/fromContentViolation\(\s*"([^"]+)"/g)) guardLiterals.push(m[1]);
        for (const m of text.matchAll(/"([a-z_]+)"/g)) literals.add(m[1]);
      }
      for (const value of Object.values(KB_LIMIT_NAMES)) usedLimits.add(value);
      expect([...usedLimits].filter((v) => !limits.has(v))).toEqual([]);
      expect([...usedRules].filter((v) => !rules.has(v))).toEqual([]);
      // content-guard rules passed to fromContentViolation are real guard rules
      expect(guardLiterals.length).toBeGreaterThan(0);
      expect(guardLiterals.filter((v) => !contentRules.has(v))).toEqual([]);
      // a silently broken regex must fail: the exact set of rules the services raise
      expect([...usedRules].sort()).toEqual(EXPECTED_RULES);
      // no dead registry entry
      const unusedLimits = KB_LIMIT_NAME_LIST.filter((n) => !literals.has(n) && !RESERVED_FOR_LATER_SLICES.includes(n));
      const unusedRules = KB_RULE_NAME_LIST.filter((n) => !usedRules.has(n) && !RESERVED_FOR_LATER_SLICES.includes(n));
      expect(unusedLimits).toEqual([]);
      expect(unusedRules).toEqual([]);
      expect([...KB_RULE_NAME_LIST].sort()).toEqual(EXPECTED_RULES);
    });
  });
});
