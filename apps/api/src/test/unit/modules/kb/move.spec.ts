import { HttpException } from "@nestjs/common";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KB_LIMITS } from "../../../../modules/kb/limits/kb-limits.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbMoveService } from "../../../../modules/kb/move/move.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPageInsertConflict } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";

const SPACE_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const OTHER_SPACE = "a1b2c3d4-0000-4000-8000-000000000002";
const MOVED = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d01";
const PARENT = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d02";
const OLD_PARENT = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d03";
const ANCHOR = "0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d04";
const TX = { __tx: true, $executeRaw: jest.fn(async () => 1) };

const principal = (perms = ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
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
const spaceRecord = (over: Record<string, unknown> = {}) => ({ id: SPACE_ID, projectKey: null, projectName: null, descriptor: descriptor(over) });
const pageRecord = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  tenantId: "t1",
  spaceId: SPACE_ID,
  parentId: null,
  position: "a0",
  shortId: "k7Xp3mQ9ab",
  title: "Page",
  contentMd: null,
  version: 3,
  revision: 7,
  deletedAt: null,
  createdBy: "u1",
  createdAt: new Date("2026-10-11T10:00:00.000Z"),
  updatedBy: "u2",
  updatedAt: new Date("2026-10-11T11:00:00.000Z"),
  ...over,
});
const human = () => buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: ["team-1"] } });

describe("KbMoveService (BR-06, AC-18, AC-19)", () => {
  let calls: string[];
  let repository: Record<string, jest.Mock> & { client: unknown };
  let hooks: KbSaveHookRegistry;
  let hookRun: jest.SpyInstance;
  let lookup: Record<string, { page: ReturnType<typeof pageRecord>; space: ReturnType<typeof spaceRecord> }>;
  let rows: Record<string, { id: string; spaceId: string; parentId: string | null; position: string; deletedAt: Date | null }>;
  let service: KbMoveService;
  const missionRefs = { withMissionRef: jest.fn(async (source: unknown) => source) };

  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    spaceId: SPACE_ID,
    parentId: null as string | null,
    position: "a0",
    deletedAt: null as Date | null,
    ...over,
  });

  beforeEach(() => {
    calls = [];
    TX.$executeRaw.mockClear();
    lookup = {
      [MOVED]: { page: pageRecord(MOVED, { parentId: OLD_PARENT, position: "a5" }), space: spaceRecord() },
      [PARENT]: { page: pageRecord(PARENT), space: spaceRecord() },
      [OLD_PARENT]: { page: pageRecord(OLD_PARENT), space: spaceRecord() },
      [ANCHOR]: { page: pageRecord(ANCHOR, { parentId: PARENT, position: "a3" }), space: spaceRecord() },
    };
    rows = {
      [MOVED]: row(MOVED, { parentId: OLD_PARENT, position: "a5" }),
      [PARENT]: row(PARENT),
      [OLD_PARENT]: row(OLD_PARENT),
      [ANCHOR]: row(ANCHOR, { parentId: PARENT, position: "a3" }),
    };
    const track = (name: string, value: unknown = undefined) =>
      jest.fn(async (...args: unknown[]) => {
        calls.push(name);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown)(...args) : value;
      });
    repository = {
      client: {},
      transaction: jest.fn(async (fn: (tx: unknown) => unknown) => {
        calls.push("tx:begin");
        const out = await fn(TX);
        calls.push("tx:commit");
        return out;
      }),
      findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => lookup[(by.id ?? by.shortId) as string] ?? null),
      setLockTimeout: track("lockTimeout"),
      lockPageForMove: track("lockPage", (_tx: unknown, _t: string, id: string) => {
        const r = rows[id];
        return r
          ? { ...r, title: "Page", contentMd: "# Page\n", version: 3, revision: 7, updatedAt: new Date("2026-10-11T11:00:00.000Z") }
          : null;
      }),
      lockSpaceTree: track("lockSpace"),
      findSpaceById: track("findSpace", () => spaceRecord()),
      findPageRow: track("findPageRow", (_tx: unknown, _t: string, id: string) => rows[id] ?? null),
      ancestry: track("ancestry", { depth: 1, contains: false }),
      subtreeHeight: track("subtreeHeight", 1),
      countLiveChildren: track("countLiveChildren", 0),
      lastPosition: track("lastPosition", "a9"),
      neighborPosition: track("neighborPosition", null),
      listSiblingIds: track("listSiblingIds", ["x", "y"]),
      renumberSiblings: track("renumber"),
      setParentAndPosition: track("setParent", true),
      insertEvent: track("insertEvent"),
    } as any;
    hooks = new KbSaveHookRegistry();
    hookRun = jest.spyOn(hooks, "run").mockImplementation(async () => {
      calls.push("hooks");
    });
    service = new KbMoveService(repository as any, new KbPageResolver(repository as any), hooks, missionRefs as any);
  });

  const move = (body: Record<string, unknown> = { parent: PARENT }, p = principal(), page: unknown = MOVED) =>
    service.move(p, human(), page, body as any);
  const rejection = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (e) {
      return e as HttpException;
    }
    throw new Error("expected a rejection");
  };
  const bodyOf = (e: HttpException) => e.getResponse() as { code: string; details?: Record<string, unknown> };
  const rule = (e: HttpException) => bodyOf(e).details?.rule;

  describe("authorization order (D-04)", () => {
    it("an unknown page is KB_NOT_FOUND before any lock or write", async () => {
      const e = await rejection(move({ parent: PARENT }, principal(), "nope"));
      expect(e.getStatus()).toBe(404);
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("an unknown parent or sibling is KB_NOT_FOUND even for a reader and for an invalid combination", async () => {
      expect(bodyOf(await rejection(move({ parent: "nope" }, principal(["documentation_items:select"]))))).toMatchObject({ code: "KB_NOT_FOUND" });
      expect(bodyOf(await rejection(move({ parent: PARENT, after: "nope", before: ANCHOR })))).toMatchObject({ code: "KB_NOT_FOUND" });
    });

    it("a reader gets KB_FORBIDDEN, before any rule is checked", async () => {
      const e = await rejection(move({ parent: MOVED }, principal(["documentation_items:select"])));
      expect(e.getStatus()).toBe(403);
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("a caller without read on the page is KB_NOT_FOUND, not KB_FORBIDDEN", async () => {
      const e = await rejection(move({ parent: PARENT }, principal([])));
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
    });

    it("re-checks the policy under the lock: an archive between the check and the lock wins", async () => {
      repository.findSpaceById.mockResolvedValueOnce(
        spaceRecord({ kind: "project", projectId: "p1", projectTeamId: "team-1", projectArchived: true }),
      );
      const e = await rejection(move());
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
    });

    it("takes the locks in order: lock_timeout, the space tree, THEN the page row, then re-reads", async () => {
      await move();
      expect(calls.slice(0, 5)).toEqual(["tx:begin", "lockTimeout", "lockSpace", "lockPage", "findSpace"]);
      expect(calls.indexOf("ancestry")).toBeGreaterThan(calls.indexOf("lockSpace"));
      expect(calls.indexOf("setParent")).toBeGreaterThan(calls.indexOf("ancestry"));
    });
  });

  describe("lock order (space tree first)", () => {
    it("a move that rebalances touches no page row before the space lock, and renumbers under it", async () => {
      repository.neighborPosition.mockResolvedValueOnce("a3" + "0".repeat(61) + "1").mockResolvedValue(null);
      await move({ parent: PARENT, after: ANCHOR });
      const lockOrder = repository.lockSpaceTree.mock.invocationCallOrder[0];
      expect(repository.renumberSiblings).toHaveBeenCalledTimes(1);
      const touched = ["lockPageForMove", "findPageRow", "neighborPosition", "lastPosition", "listSiblingIds", "renumberSiblings", "ancestry", "subtreeHeight", "setParentAndPosition"];
      for (const name of touched) {
        for (const order of repository[name].mock.invocationCallOrder) {
          expect({ name, afterSpaceLock: order > lockOrder }).toEqual({ name, afterSpaceLock: true });
        }
      }
      expect(repository.lockPageForMove.mock.invocationCallOrder[0]).toBeGreaterThan(lockOrder);
    });

    it("a locked row in another space than the snapshot is KB_NOT_FOUND and nothing is written", async () => {
      repository.lockPageForMove.mockImplementation(async (_tx: unknown, _t: string, id: string) => ({
        ...rows[id],
        spaceId: OTHER_SPACE,
        title: "Page",
        contentMd: "",
        version: 3,
        revision: 7,
        updatedAt: new Date(),
      }));
      const e = await rejection(move());
      expect(bodyOf(e).code).toBe("KB_NOT_FOUND");
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
    });

    it("a page that vanished under the lock is KB_NOT_FOUND", async () => {
      repository.lockPageForMove.mockResolvedValue(null);
      expect(bodyOf(await rejection(move())).code).toBe("KB_NOT_FOUND");
    });
  });

  describe("rules (AC-19)", () => {
    it("a page under itself is page.parent_self", async () => {
      expect(rule(await rejection(move({ parent: MOVED })))).toBe("page.parent_self");
    });

    it("a parent in another space is page.parent_other_space", async () => {
      lookup[PARENT].page = pageRecord(PARENT, { spaceId: OTHER_SPACE });
      expect(rule(await rejection(move()))).toBe("page.parent_other_space");
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("a trashed parent is page.parent_trashed and a trashed page is page.trashed", async () => {
      lookup[PARENT].page = pageRecord(PARENT, { deletedAt: new Date() });
      expect(rule(await rejection(move()))).toBe("page.parent_trashed");
      lookup[PARENT].page = pageRecord(PARENT);
      lookup[MOVED].page = pageRecord(MOVED, { deletedAt: new Date() });
      expect(rule(await rejection(move()))).toBe("page.trashed");
    });

    it("a parent trashed or moved to another space after the snapshot is caught under the lock", async () => {
      rows[PARENT] = row(PARENT, { deletedAt: new Date() });
      expect(rule(await rejection(move()))).toBe("page.parent_trashed");
      rows[PARENT] = row(PARENT, { spaceId: OTHER_SPACE });
      expect(rule(await rejection(move()))).toBe("page.parent_other_space");
      delete rows[PARENT];
      expect(rule(await rejection(move()))).toBe("page.invalid_parent");
    });

    it("a cycle (the target parent is a descendant) is page.parent_cycle and nothing is written", async () => {
      repository.ancestry.mockResolvedValue({ depth: 3, contains: true });
      expect(rule(await rejection(move()))).toBe("page.parent_cycle");
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
      expect(repository.insertEvent).not.toHaveBeenCalled();
      expect(repository.ancestry.mock.calls[0].slice(2)).toEqual([PARENT, MOVED]);
    });

    it("depth counts the moved subtree height: 3 + 5 levels is allowed, 3 + 6 is page.move_depth", async () => {
      repository.ancestry.mockResolvedValue({ depth: 3, contains: false });
      repository.subtreeHeight.mockResolvedValue(KB_LIMITS.depth - 3);
      await expect(move()).resolves.toBeDefined();
      repository.subtreeHeight.mockResolvedValue(KB_LIMITS.depth - 3 + 1);
      const e = await rejection(move());
      expect(bodyOf(e)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.move_depth" } });
      expect(e.getStatus()).toBe(422);
    });

    it("a move to the root is allowed: no ancestry walk, the height alone is checked", async () => {
      repository.subtreeHeight.mockResolvedValue(KB_LIMITS.depth);
      const result = await move({ parent: null });
      expect(result.id).toBe(MOVED);
      expect(repository.ancestry).not.toHaveBeenCalled();
      expect(repository.setParentAndPosition.mock.calls[0][1]).toMatchObject({ parentId: null });
      repository.subtreeHeight.mockResolvedValue(KB_LIMITS.depth + 1);
      expect(rule(await rejection(move({ parent: null })))).toBe("page.move_depth");
    });

    it("a full parent is KB_LIMIT_EXCEEDED children_per_parent, but a reorder inside the parent is not counted", async () => {
      repository.countLiveChildren.mockResolvedValue(KB_LIMITS.childrenPerParent);
      expect(bodyOf(await rejection(move()))).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "children_per_parent" } });
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a5" });
      await expect(move({ parent: PARENT })).resolves.toBeDefined();
    });

    it("a missing parent key is refused, before and after together too", async () => {
      expect(rule(await rejection(move({})))).toBe("page.invalid_parent");
      expect(rule(await rejection(move({ parent: PARENT, before: ANCHOR, after: ANCHOR })))).toBe("page.position_before_and_after");
    });

    it("before/after that is not a live sibling of the target parent is page.position_not_sibling", async () => {
      lookup[ANCHOR].page = pageRecord(ANCHOR, { parentId: OLD_PARENT });
      expect(rule(await rejection(move({ parent: PARENT, after: ANCHOR })))).toBe("page.position_not_sibling");
      lookup[ANCHOR].page = pageRecord(ANCHOR, { parentId: PARENT, spaceId: OTHER_SPACE });
      expect(rule(await rejection(move({ parent: PARENT, before: ANCHOR })))).toBe("page.position_not_sibling");
      lookup[ANCHOR].page = pageRecord(ANCHOR, { parentId: PARENT, deletedAt: new Date() });
      expect(rule(await rejection(move({ parent: PARENT, before: ANCHOR })))).toBe("page.position_not_sibling");
      expect(rule(await rejection(move({ parent: OLD_PARENT, after: MOVED })))).toBe("page.position_not_sibling");
      expect(repository.transaction).not.toHaveBeenCalled();
    });

    it("a sibling that stopped being one between the snapshot and the lock is still page.position_not_sibling", async () => {
      rows[ANCHOR] = row(ANCHOR, { parentId: OLD_PARENT, position: "a3" });
      expect(rule(await rejection(move({ parent: PARENT, after: ANCHOR })))).toBe("page.position_not_sibling");
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
    });
  });

  describe("positions and effects", () => {
    it("appends as the last child when neither before nor after is given, leaving the moved page out", async () => {
      repository.lastPosition.mockResolvedValue("a9");
      await move();
      expect(repository.lastPosition).toHaveBeenCalledWith(TX, "t1", SPACE_ID, PARENT, MOVED);
      expect(repository.setParentAndPosition).toHaveBeenCalledWith(TX, { tenantId: "t1", pageId: MOVED, parentId: PARENT, position: "aA" });
    });

    it("places the page after / before a sibling between the neighbours", async () => {
      repository.neighborPosition.mockResolvedValue("a5");
      await move({ parent: PARENT, after: ANCHOR });
      expect(repository.neighborPosition).toHaveBeenCalledWith(TX, "t1", SPACE_ID, PARENT, "a3", "above", MOVED);
      const position = repository.setParentAndPosition.mock.calls[0][1].position as string;
      expect(position > "a3" && position < "a5").toBe(true);
      repository.setParentAndPosition.mockClear();
      repository.neighborPosition.mockResolvedValue("a1");
      await move({ parent: PARENT, before: ANCHOR });
      const before = repository.setParentAndPosition.mock.calls[0][1].position as string;
      expect(before > "a1" && before < "a3").toBe(true);
    });

    it("rebalances transparently under the lock when the gap has no room, then places", async () => {
      repository.neighborPosition.mockResolvedValueOnce("a3" + "0".repeat(61) + "1").mockResolvedValue(null);
      await move({ parent: PARENT, after: ANCHOR });
      expect(repository.listSiblingIds).toHaveBeenCalledWith(TX, "t1", SPACE_ID, PARENT);
      const steps = repository.renumberSiblings.mock.calls[0][1].steps as Array<{ temporary: string; final: string }>;
      expect(steps).toHaveLength(2);
      expect(steps[0].temporary.startsWith("!")).toBe(true);
      expect(calls.indexOf("lockSpace")).toBeLessThan(calls.indexOf("listSiblingIds"));
      expect(calls.indexOf("renumber")).toBeLessThan(calls.indexOf("setParent"));
    });

    it("keeps a stable answer when there is still no room after one rebalance", async () => {
      repository.neighborPosition.mockResolvedValue("a3" + "0".repeat(61) + "1");
      const e = await rejection(move({ parent: PARENT, after: ANCHOR }));
      expect(bodyOf(e)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "position_length" } });
      expect(repository.renumberSiblings).toHaveBeenCalledTimes(1);
    });

    it("a malformed stored neighbour is a logged 500 and is not renumbered", async () => {
      repository.neighborPosition.mockResolvedValue("not a key!");
      const e = await rejection(move({ parent: PARENT, after: ANCHOR }));
      expect(e.getStatus()).toBe(500);
      expect(repository.renumberSiblings).not.toHaveBeenCalled();
    });

    it("answers the unchanged mutation shape: a move touches neither revision, version nor updated_at", async () => {
      const result = await move();
      expect(result).toEqual({ id: MOVED, revision: 7, version: 3, updated_at: "2026-10-11T11:00:00.000Z" });
    });

    it("records one moved event with both parents, runs the hooks with kind move and marks the subtree", async () => {
      await move();
      expect(repository.insertEvent).toHaveBeenCalledTimes(1);
      expect(repository.insertEvent.mock.calls[0][1]).toMatchObject({
        type: "moved",
        pageId: MOVED,
        actorId: "u1",
        source: "human",
        fromParentId: OLD_PARENT,
        toParentId: PARENT,
        version: 3,
      });
      expect(hookRun).toHaveBeenCalledTimes(1);
      expect(hookRun.mock.calls[0][1]).toMatchObject({ kind: "move", pageId: MOVED, spaceId: SPACE_ID, revision: 7, sessionClosed: false });
      // links are by UUID: a move carries no link targets and the `links` hook runs no statement for it
      expect(hookRun.mock.calls[0][1].links).toBeUndefined();
      // markSubtreeDirty runs one set-based statement on the transaction client
      expect(TX.$executeRaw).toHaveBeenCalledTimes(1);
      expect(calls.indexOf("insertEvent")).toBeLessThan(calls.indexOf("hooks"));
    });

    it("a hook that throws rolls the move back (the error propagates before the dirty mark)", async () => {
      hookRun.mockRejectedValueOnce(new Error("hook failed"));
      await expect(move()).rejects.toThrow("hook failed");
      expect(TX.$executeRaw).not.toHaveBeenCalled();
    });

    it("a move that leaves the page where it is writes nothing (no event, no hooks, no reindex mark)", async () => {
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a4" });
      repository.neighborPosition.mockResolvedValue("a6"); // above ANCHOR(a3), moved excluded
      await move({ parent: PARENT, after: ANCHOR });
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a4" });
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
      expect(repository.insertEvent).not.toHaveBeenCalled();
      expect(hookRun).not.toHaveBeenCalled();
      expect(TX.$executeRaw).not.toHaveBeenCalled();
    });

    it("append of the already last child is a no-op; of a middle child is a real move", async () => {
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a9" });
      repository.lastPosition.mockResolvedValue("a7");
      await move({ parent: PARENT });
      expect(repository.setParentAndPosition).not.toHaveBeenCalled();
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a1" });
      await move({ parent: PARENT });
      expect(repository.setParentAndPosition).toHaveBeenCalledTimes(1);
    });

    it("reordering inside the same parent is a move event with equal from and to", async () => {
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a9" });
      repository.neighborPosition.mockResolvedValue(null);
      await move({ parent: PARENT, before: ANCHOR });
      expect(repository.insertEvent.mock.calls[0][1]).toMatchObject({ fromParentId: PARENT, toParentId: PARENT });
    });

    it("a pure reorder marks only the page for reindexing (one statement); a parent change marks the subtree once (AC-56)", async () => {
      rows[MOVED] = row(MOVED, { parentId: PARENT, position: "a9" });
      repository.neighborPosition.mockResolvedValue(null);
      await move({ parent: PARENT, before: ANCHOR });
      expect(repository.setParentAndPosition).toHaveBeenCalledTimes(1);
      expect(TX.$executeRaw).toHaveBeenCalledTimes(1);
      expect(JSON.stringify((TX.$executeRaw.mock.calls as unknown[][])[0][0])).not.toContain("RECURSIVE");
      TX.$executeRaw.mockClear();
      rows[MOVED] = row(MOVED, { parentId: OLD_PARENT, position: "a5" });
      await move({ parent: PARENT, before: ANCHOR });
      expect(TX.$executeRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe("contention and slots", () => {
    it("a lock timeout is a 429 KB_LIMIT_EXCEEDED naming space_write_contention with Retry-After", async () => {
      repository.lockSpaceTree.mockRejectedValue(Object.assign(new Error("canceling statement due to lock timeout"), { code: "P2010", meta: { code: "55P03" } }));
      const e = await rejection(move());
      expect(e.getStatus()).toBe(429);
      expect(bodyOf(e).details).toMatchObject({ limit: "space_write_contention" });
      expect((e as any).headers).toEqual({ "Retry-After": "2" });
    });

    it("retries the transaction on a unique violation or deadlock, at most 3 attempts", async () => {
      repository.setParentAndPosition
        .mockRejectedValueOnce(new KbPageInsertConflict())
        .mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "P2010", meta: { code: "40P01" } }))
        .mockResolvedValue(true);
      await expect(move()).resolves.toBeDefined();
      expect(repository.transaction).toHaveBeenCalledTimes(3);
      repository.transaction.mockClear();
      repository.setParentAndPosition.mockRejectedValue(new KbPageInsertConflict());
      const exhausted = await rejection(move());
      expect(exhausted.getStatus()).toBe(429);
      expect(bodyOf(exhausted).details).toMatchObject({ limit: "space_write_contention" });
      expect((exhausted as any).headers).toEqual({ "Retry-After": "2" });
      expect(repository.transaction).toHaveBeenCalledTimes(3);
    });

    it("a deadlock that persists through every attempt is a 429 space_write_contention, never a raw error", async () => {
      repository.lockSpaceTree.mockRejectedValue(Object.assign(new Error("deadlock"), { code: "P2010", meta: { code: "40P01" } }));
      const e = await rejection(move());
      expect(e.getStatus()).toBe(429);
      expect(bodyOf(e).details).toMatchObject({ limit: "space_write_contention" });
      expect(repository.transaction).toHaveBeenCalledTimes(3);
    });

    it("an unrelated error is not retried and not rewritten", async () => {
      repository.setParentAndPosition.mockRejectedValue(new Error("boom"));
      await expect(move()).rejects.toThrow("boom");
      expect(repository.transaction).toHaveBeenCalledTimes(1);
    });

    it("refuses a third concurrent move of one caller with 429 concurrent_writes and frees the slot afterwards", async () => {
      const gates: Array<() => void> = [];
      repository.setLockTimeout.mockImplementation(() => new Promise<void>((resolve) => gates.push(resolve)));
      const first = move();
      const second = move();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const third = await rejection(move());
      expect(third.getStatus()).toBe(429);
      expect(bodyOf(third).details).toMatchObject({ limit: "concurrent_writes" });
      repository.setLockTimeout.mockResolvedValue(undefined);
      gates.forEach((g) => g());
      await Promise.all([first, second]);
      await expect(move()).resolves.toBeDefined();
    });
  });
  describe("rates and configured caps (ALY-42.14, AC-34)", () => {
    it("spends one unit of the moves bucket AFTER authorization and before the locks; a reader spends nothing", async () => {
      const spy = jest.spyOn(KbRateLimiter.prototype, "consume");
      const e = await rejection(move({ parent: PARENT }, principal(["documentation_items:select"])));
      expect(bodyOf(e).code).toBe("KB_FORBIDDEN");
      expect(spy).not.toHaveBeenCalled();
      await move();
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", tenantId: "t1" }), "moves", expect.objectContaining({ source: "human" }));
      expect(calls.indexOf("tx:begin")).toBeGreaterThan(-1);
      spy.mockRestore();
    });

    it("the sixth move of a limit of 5 per minute is a 429 naming moves_per_minute and takes no lock", async () => {
      const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.movesPerMinute ? "5" : undefined) } as never);
      const limited = new KbMoveService(repository as any, new KbPageResolver(repository as any), hooks, missionRefs as any, new KbRateLimiter(undefined, limits), limits);
      for (let i = 0; i < 5; i += 1) await limited.move(principal(), human(), MOVED, { parent: PARENT } as any);
      repository.lockSpaceTree.mockClear();
      const e = await rejection(limited.move(principal(), human(), MOVED, { parent: PARENT } as any));
      expect(e.getStatus()).toBe(429);
      expect(bodyOf(e).details).toMatchObject({ limit: "moves_per_minute" });
      expect(repository.lockSpaceTree).not.toHaveBeenCalled();
    });

    it("the configured depth and children caps replace the defaults (exactly the cap accepted, cap + 1 refused)", async () => {
      const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.childrenPerParent ? "3" : undefined) } as never);
      const svc = new KbMoveService(repository as any, new KbPageResolver(repository as any), hooks, missionRefs as any, undefined, limits);
      repository.countLiveChildren.mockResolvedValue(2);
      await expect(svc.move(principal(), human(), MOVED, { parent: PARENT } as any)).resolves.toBeDefined();
      repository.countLiveChildren.mockResolvedValue(3);
      const e = await rejection(svc.move(principal(), human(), MOVED, { parent: PARENT } as any));
      expect(bodyOf(e).details).toMatchObject({ limit: "children_per_parent" });
    });
  });
});
