import { HttpException } from "@nestjs/common";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KB_LIMITS } from "../../../../modules/kb/limits/kb-limits.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPageInsertConflict } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import {
  KbTrashService,
  RESTORE_HOOK_CHUNK,
  RESTORE_LARGE_BATCH_PAGES,
  RESTORE_TIME_BUDGET_MS,
} from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import {
  KB_TRASH_RETENTION_DEFAULT_DAYS,
  parseTrashRetentionDays,
} from "../../../../modules/kb/trash/trash-config.js";

const SPACE = "a1b2c3d4-0000-4000-8000-000000000001";
const id = (n: number) => `0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d${String(n).padStart(2, "0")}`;
const SHORT = (n: number) => `k7Xp3mQ9a${"ABCDEFGHJKLMNPQRSTUVWXYZ"[n]}`;

interface Row {
  id: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  title: string;
  contentMd: string;
  deletedAt: Date | null;
  deletedBy: string | null;
  batch: string | null;
  version: number;
  revision: number;
  /** `index_attempts` of the row (the soft delete resets it with its dirty mark, ALY-54 AC-05). */
  indexAttempts: number;
}

const perms = {
  admin: ["documentation_items:manage"],
  /** A tenant admin whose role lacks delete: write yes, delete no. */
  editor: ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"],
  reader: ["documentation_items:select"],
  none: [] as string[],
};
const principal = (p: string[] = perms.admin, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: [],
  permissions: new Set(p),
  active: true,
  ...over,
});
const human = () => buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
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

/**
 * In-memory model of the tree and of the SQL the two repositories run (same semantics as the
 * statements: batch stamping of live rows only, with the dirty mark of the same rows, batch walk
 * through rows of ONE batch, live sibling positions). The service under test only sees the
 * repository interfaces.
 */
function buildWorld() {
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const hookEvents: Array<{ pageId: string; kind: string }> = [];
  const hookLinks: unknown[] = [];
  /** Pages marked for reindexing, one entry per marking statement (the soft delete itself, markPageDirty). */
  const dirty: string[][] = [];
  let spaceDescriptor = descriptor();
  const state = { lockError: null as unknown, deleteMiss: false };

  const add = (n: number, over: Partial<Row> = {}): Row => {
    const row: Row = {
      id: id(n),
      spaceId: SPACE,
      parentId: null,
      position: "a0",
      title: `Page ${n}`,
      contentMd: `# Page ${n}\n`,
      deletedAt: null,
      deletedBy: null,
      batch: null,
      version: 3,
      revision: 7,
      indexAttempts: 0,
      ...over,
    };
    rows.set(row.id, row);
    return row;
  };
  const trashed = (batch: string, over: Partial<Row> = {}): Partial<Row> => ({
    deletedAt: new Date("2026-10-01T00:00:00.000Z"),
    deletedBy: "u9",
    batch,
    ...over,
  });
  const live = (parentId: string | null) =>
    [...rows.values()].filter((r) => r.spaceId === SPACE && r.deletedAt === null && r.parentId === parentId);
  const space = () => ({ id: SPACE, projectKey: null, projectName: null, descriptor: spaceDescriptor });
  const toLookup = (r: Row) => ({
    page: {
      id: r.id,
      tenantId: "t1",
      spaceId: r.spaceId,
      parentId: r.parentId,
      position: r.position,
      shortId: SHORT(Number(r.id.slice(-2))),
      title: r.title,
      contentMd: null,
      version: r.version,
      revision: r.revision,
      deletedAt: r.deletedAt,
      createdBy: "u1",
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
      updatedBy: "u1",
      updatedAt: new Date("2026-09-02T00:00:00.000Z"),
    },
    space: space(),
  });
  const TX = { __tx: true, $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []) };

  const pages: Record<string, unknown> = {
    client: {},
    transaction: jest.fn(async (fn: (tx: unknown) => unknown) => {
      calls.push("tx:begin");
      const out = await fn(TX);
      calls.push("tx:commit");
      return out;
    }),
    findPage: jest.fn(async (_t: string, by: { id?: string; shortId?: string }) => {
      const r = by.id ? rows.get(by.id) : [...rows.values()].find((x) => SHORT(Number(x.id.slice(-2))) === by.shortId);
      return r ? toLookup(r) : null;
    }),
    setLockTimeout: jest.fn(async () => {
      calls.push("lockTimeout");
    }),
    lockSpaceTree: jest.fn(async () => {
      calls.push("lockSpace");
      if (state.lockError) throw state.lockError;
    }),
    findSpaceById: jest.fn(async () => space()),
    findPersonalSpace: jest.fn(async () => null),
    findSpaceByKey: jest.fn(async (_t: string, key: string) => (key === "_company" ? space() : null)),
    findPageRow: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
      const r = rows.get(pageId);
      return r ? { id: r.id, spaceId: r.spaceId, parentId: r.parentId, position: r.position, deletedAt: r.deletedAt } : null;
    }),
    depthOf: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
      let depth = 0;
      for (let cur = rows.get(pageId); cur; cur = cur.parentId ? rows.get(cur.parentId) : undefined) depth += 1;
      return depth || null;
    }),
    countLiveChildren: jest.fn(async (_tx: unknown, _t: string, _s: string, parentId: string) => live(parentId).length),
    countLivePages: jest.fn(async () => [...rows.values()].filter((r) => r.deletedAt === null).length),
    lastPosition: jest.fn(async (_tx: unknown, _t: string, _s: string, parentId: string | null) => {
      const positions = live(parentId).map((r) => r.position).sort();
      return positions[positions.length - 1] ?? null;
    }),
    neighborPosition: jest.fn(async () => null),
    listSiblingIds: jest.fn(async (_tx: unknown, _t: string, _s: string, parentId: string | null) => live(parentId).map((r) => r.id)),
    renumberSiblings: jest.fn(),
    insertEvent: jest.fn(async (_tx: unknown, row: Record<string, unknown>) => {
      calls.push("event");
      events.push(row);
    }),
  };

  const trash: Record<string, unknown> = {
    client: {},
    lockPage: jest.fn(async () => {
      calls.push("lockPageAdvisory");
    }),
    lockPageRow: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
      calls.push("lockRow");
      const r = rows.get(pageId);
      return r
        ? {
            id: r.id,
            spaceId: r.spaceId,
            parentId: r.parentId,
            position: r.position,
            title: r.title,
            contentMd: r.contentMd,
            version: r.version,
            revision: r.revision,
            updatedAt: new Date("2026-09-02T00:00:00.000Z"),
            deletedAt: r.deletedAt,
            deleteBatchId: r.batch,
          }
        : null;
    }),
    softDeleteSubtree: jest.fn(async (_tx: unknown, a: { rootId: string; actorId: string; batchId: string }) => {
      calls.push("softDelete");
      if (state.deleteMiss) return 0;
      const stamped: string[] = [];
      const walk = (pageId: string) => {
        const r = rows.get(pageId);
        if (!r || r.deletedAt !== null) return;
        r.deletedAt = new Date("2026-10-12T00:00:00.000Z");
        r.deletedBy = a.actorId;
        r.batch = a.batchId;
        // the same UPDATE marks the row for reindexing (index_dirty_at set, index_attempts = 0)
        r.indexAttempts = 0;
        stamped.push(r.id);
        for (const c of [...rows.values()].filter((x) => x.parentId === pageId)) walk(c.id);
      };
      walk(a.rootId);
      if (stamped.length > 0) dirty.push(stamped);
      return stamped.length;
    }),
    collectBatch: jest.fn(async (_tx: unknown, a: { rootId: string; batchId: string }) => {
      const out: Array<{ id: string; lvl: number }> = [{ id: a.rootId, lvl: 1 }];
      const walk = (pageId: string, lvl: number) => {
        for (const c of rows.values()) {
          if (c.parentId === pageId && c.deletedAt !== null && c.batch === a.batchId) {
            out.push({ id: c.id, lvl: lvl + 1 });
            walk(c.id, lvl + 1);
          }
        }
      };
      walk(a.rootId, 1);
      return out;
    }),
    positionTaken: jest.fn(async (_tx: unknown, a: { parentId: string | null; position: string }) =>
      live(a.parentId).some((r) => r.position === a.position),
    ),
    restoreRoot: jest.fn(async (_tx: unknown, a: { pageId: string; parentId: string | null; position: string }) => {
      calls.push("restoreRoot");
      const r = rows.get(a.pageId);
      if (!r || r.deletedAt === null) return false;
      r.deletedAt = null;
      r.deletedBy = null;
      r.batch = null;
      r.parentId = a.parentId;
      r.position = a.position;
      return true;
    }),
    restoreDescendants: jest.fn(async (_tx: unknown, a: { ids: string[]; batchId: string }) => {
      calls.push("restoreDescendants");
      let n = 0;
      for (const pageId of a.ids) {
        const r = rows.get(pageId);
        if (r && r.deletedAt !== null && r.batch === a.batchId) {
          r.deletedAt = null;
          r.deletedBy = null;
          r.batch = null;
          n += 1;
        }
      }
      return n;
    }),
    loadForHooks: jest.fn(async (_tx: unknown, _t: string, ids: string[]) =>
      ids.map((pageId) => {
        const r = rows.get(pageId)!;
        return { id: r.id, title: r.title, contentMd: r.contentMd, version: r.version, revision: r.revision };
      }),
    ),
    listTrashRoots: jest.fn(async () => {
      const trashedRows = [...rows.values()].filter((r) => r.deletedAt !== null && r.spaceId === SPACE);
      return trashedRows
        .filter((r) => {
          const parent = r.parentId ? rows.get(r.parentId) : undefined;
          return !(parent && parent.deletedAt !== null && parent.batch === r.batch);
        })
        .sort((a, b) => b.deletedAt!.getTime() - a.deletedAt!.getTime())
        .map((r) => ({
          id: r.id,
          shortId: SHORT(Number(r.id.slice(-2))),
          parentId: r.parentId,
          title: r.title,
          deletedAt: r.deletedAt!,
          deletedBy: r.deletedBy ?? "",
          deleteBatchId: r.batch ?? "",
        }));
    }),
  };

  const hooks = new KbSaveHookRegistry();
  jest.spyOn(hooks, "run").mockImplementation(async (_tx, event) => {
    calls.push("hook");
    hookEvents.push({ pageId: event.pageId, kind: event.kind });
    hookLinks.push(event.links);
  });
  const service = new KbTrashService(pages as never, trash as never, new KbPageResolver(pages as never), hooks);
  // markPageDirty is a set-based UPDATE through tx.$executeRaw: observed as one call with the ids
  TX.$executeRaw.mockImplementation(async (...args: unknown[]) => {
    const sql = args[0] as { values?: unknown[] };
    const ids = (sql.values ?? []).find((v) => Array.isArray(v)) as string[] | undefined;
    if (ids) dirty.push(ids);
    return 1;
  });

  return {
    rows,
    calls,
    events,
    hookEvents,
    hookLinks,
    dirty,
    pages,
    trash,
    tx: TX,
    service,
    add,
    trashed,
    state,
    setSpace: (over: Record<string, unknown>) => {
      spaceDescriptor = descriptor(over);
    },
  };
}

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (e) {
    return e as HttpException;
  }
  throw new Error("expected a rejection");
};
const codeOf = async (p: Promise<unknown>) =>
  (await rejection(p)).getResponse() as { code: string; message: string; details?: Record<string, unknown> };

describe("KbTrashService.delete (BR-07, AC-22, D-124)", () => {
  it("soft-deletes the live subtree with ONE batch id, keeps a separately trashed child in its own batch, records the event", async () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, { parentId: id(1), indexAttempts: 5 });
    w.add(3, { parentId: id(2) });
    w.add(4, { parentId: id(1), position: "a1", indexAttempts: 5, ...w.trashed("old-batch") });
    w.add(5, { parentId: id(4), indexAttempts: 5, ...w.trashed("old-batch") });

    const result = await w.service.delete(principal(), human(), id(1));

    expect(result.id).toBe(id(1));
    expect(result.deleted_count).toBe(3);
    expect(result.delete_batch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(w.rows.get(id(1))!.batch).toBe(result.delete_batch_id);
    expect(w.rows.get(id(2))!.batch).toBe(result.delete_batch_id);
    expect(w.rows.get(id(3))!.batch).toBe(result.delete_batch_id);
    expect(w.rows.get(id(4))!.batch).toBe("old-batch");
    expect(w.rows.get(id(5))!.batch).toBe("old-batch");
    expect(w.rows.get(id(1))!.deletedBy).toBe("u1");
    expect(w.trash.softDeleteSubtree).toHaveBeenCalledTimes(1);
    expect(w.events).toEqual([
      expect.objectContaining({ type: "deleted", pageId: id(1), actorId: "u1", source: "human", fromParentId: null, toParentId: null }),
    ]);
    // no revision-producing write: no hooks
    expect(w.hookEvents).toEqual([]);
    // ALY-54 AC-05: the soft delete marks exactly the rows it trashed (attempts back to 0) so the sweeper
    // drops their chunks; the separately trashed batch is not touched again
    expect(w.dirty).toEqual([[id(1), id(2), id(3)]]);
    expect([1, 2, 3, 4, 5].map((n) => w.rows.get(id(n))!.indexAttempts)).toEqual([0, 0, 0, 5, 5]);
  });

  it("marks the trashed pages for reindexing inside the delete transaction: the ONE soft delete statement, run after the space and row locks, sets index_dirty_at and index_attempts = 0 (ALY-54 AC-05)", async () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, { parentId: id(1) });
    // the REAL repository statement, executed on the transaction client the delete transaction hands out
    const real = new KbTrashRepository({} as never);
    (w.trash.softDeleteSubtree as jest.Mock).mockImplementation(async (tx: unknown, args: unknown) => {
      w.calls.push("softDelete");
      return real.softDeleteSubtree(tx as never, args as never);
    });
    const onTx: Array<{ sql: string; values: unknown[] }> = [];
    w.tx.$executeRaw.mockImplementation(async (...args: unknown[]) => {
      const q = args[0] as { text?: string; sql?: string; values?: unknown[] };
      onTx.push({ sql: String(q.text ?? q.sql).replace(/\s+/g, " ").trim(), values: q.values ?? [] });
      return 2;
    });

    const result = await w.service.delete(principal(), human(), id(1));

    expect(result.deleted_count).toBe(2);
    expect(w.calls).toEqual(["tx:begin", "lockTimeout", "lockSpace", "lockRow", "softDelete", "event", "tx:commit"]);
    // one write statement on the transaction: it trashes the subtree AND marks the same rows dirty
    expect(onTx).toHaveLength(1);
    expect(onTx[0].sql).toContain("UPDATE kb_pages SET deleted_at = (SELECT ts FROM stamp)");
    expect(onTx[0].sql).toContain("index_dirty_at = (SELECT ts FROM stamp), index_attempts = 0");
    expect(onTx[0].values).toEqual(expect.arrayContaining(["t1", SPACE, id(1), "u1", result.delete_batch_id]));
  });

  it("takes the locks in order: lock_timeout, space tree, page row, then writes", async () => {
    const w = buildWorld();
    w.add(1);
    await w.service.delete(principal(), human(), id(1));
    expect(w.calls).toEqual(["tx:begin", "lockTimeout", "lockSpace", "lockRow", "softDelete", "event", "tx:commit"]);
  });

  it("answers by the authorization order: unknown or unreadable 404, no delete right 403, then state", async () => {
    const w = buildWorld();
    w.add(1);
    const unknown = await codeOf(w.service.delete(principal(), human(), id(99)));
    const malformed = await codeOf(w.service.delete(principal(), human(), "not-a-page"));
    const noRead = await codeOf(w.service.delete(principal(perms.none), human(), id(1)));
    expect(unknown).toEqual({ code: "KB_NOT_FOUND", message: expect.any(String) });
    expect(malformed).toEqual(unknown);
    expect(noRead).toEqual(unknown);
    expect((await codeOf(w.service.delete(principal(perms.reader), human(), id(1)))).code).toBe("KB_FORBIDDEN");
    // editor: write but no delete
    expect((await codeOf(w.service.delete(principal(perms.editor), human(), id(1)))).code).toBe("KB_FORBIDDEN");
    expect(w.trash.softDeleteSubtree).not.toHaveBeenCalled();
    expect(w.calls).not.toContain("lockSpace");
  });

  it("a trashed page is KB_NOT_FOUND for a reader (never 403, never an existence oracle)", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("b1"));
    expect((await codeOf(w.service.delete(principal(perms.reader), human(), id(1)))).code).toBe("KB_NOT_FOUND");
  });

  it("an archived project refuses the delete (no delete capability) even for an admin", async () => {
    const w = buildWorld();
    w.add(1);
    w.setSpace({ kind: "project", projectId: "p1", projectTeamId: "team", projectArchived: true });
    const caller = principal(["documentation_items:manage", "projects:manage"]);
    expect((await codeOf(w.service.delete(caller, human(), id(1)))).code).toBe("KB_FORBIDDEN");
  });

  it("re-reads the policy under the lock: an archive that lands after the snapshot wins", async () => {
    const w = buildWorld();
    w.add(1);
    (w.pages.findSpaceById as jest.Mock).mockImplementation(async () => ({
      id: SPACE,
      projectKey: "ALY",
      projectName: "P",
      descriptor: descriptor({ kind: "project", projectId: "p1", projectTeamId: "team", projectArchived: true }),
    }));
    const caller = principal(["documentation_items:manage", "projects:manage"]);
    expect((await codeOf(w.service.delete(caller, human(), id(1)))).code).toBe("KB_FORBIDDEN");
    expect(w.trash.softDeleteSubtree).not.toHaveBeenCalled();
  });

  it("is idempotent for a page already in the trash: deleted_count 0 and the existing batch id", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("b1"));
    await expect(w.service.delete(principal(), human(), id(1))).resolves.toEqual({
      id: id(1),
      deleted_count: 0,
      delete_batch_id: "b1",
    });
    expect(w.trash.softDeleteSubtree).not.toHaveBeenCalled();
    expect(w.events).toEqual([]);
  });

  it("a lock timeout is 429 space_write_contention with Retry-After", async () => {
    const w = buildWorld();
    w.add(1);
    w.state.lockError = Object.assign(new Error("canceling statement due to lock timeout"), { code: "P2010", meta: { code: "55P03" } });
    const error = await rejection(w.service.delete(principal(), human(), id(1)));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
  });

  it("an unexpected zero-row stamp is retried as contention and ends as 429, never a raw 500", async () => {
    const w = buildWorld();
    w.add(1);
    w.state.deleteMiss = true;
    const error = await rejection(w.service.delete(principal(), human(), id(1)));
    expect(error.getStatus()).toBe(429);
    expect(w.pages.transaction).toHaveBeenCalledTimes(3);
    expect(KbPageInsertConflict).toBeDefined();
  });

  it("limits a caller to trashOpsInFlightPerUser concurrent deletes and releases the slot", async () => {
    const w = buildWorld();
    w.add(1);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (w.pages.transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => {
      await gate;
      return fn({ $executeRaw: jest.fn(async () => 1) });
    });
    const running = Array.from({ length: KB_LIMITS.trashOpsInFlightPerUser }, () =>
      w.service.delete(principal(), human(), id(1)),
    );
    await new Promise((r) => setImmediate(r));
    const over = await rejection(w.service.delete(principal(), human(), id(1)));
    expect(over.getStatus()).toBe(429);
    expect(over.getResponse()).toMatchObject({ details: { limit: "concurrent_writes" } });
    // another caller is not affected
    release();
    await Promise.all(running);
    await expect(w.service.delete(principal(), human(), id(1))).resolves.toBeDefined();
  });
});

describe("KbTrashService.restore (BR-07, AC-23, D-124, move obligation)", () => {
  it("restores the page and only the rows of ITS batch; a child trashed separately stays in the trash", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    w.add(3, { parentId: id(2), ...w.trashed("B1") });
    w.add(4, { parentId: id(1), position: "a1", ...w.trashed("B0") });
    w.add(5, { parentId: id(4), ...w.trashed("B0") });

    const result = await w.service.restore(principal(), human(), id(1));

    expect(result).toEqual({
      id: id(1),
      revision: 7,
      version: 3,
      updated_at: "2026-09-02T00:00:00.000Z",
      restored_count: 3,
      delete_batch_id: "B1",
    });
    for (const n of [1, 2, 3]) expect(w.rows.get(id(n))).toMatchObject({ deletedAt: null, deletedBy: null, batch: null });
    for (const n of [4, 5]) expect(w.rows.get(id(n))!.batch).toBe("B0");
    expect(w.rows.get(id(4))!.deletedAt).not.toBeNull();
    expect(w.events).toEqual([expect.objectContaining({ type: "restored", pageId: id(1), toParentId: null })]);
  });

  it("runs the save hooks (kind untrash) for every restored page and marks them for reindexing in one statement", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    await w.service.restore(principal(), human(), id(1));
    expect(w.hookEvents).toEqual([
      { pageId: id(1), kind: "untrash" },
      { pageId: id(2), kind: "untrash" },
    ]);
    expect(w.dirty).toEqual([[id(1), id(2)]]);
    // an untrash carries no link targets: the `links` hook runs zero statements for it (rows are retained)
    expect(w.hookLinks).toEqual([undefined, undefined]);
    // hooks and marks happen inside the transaction, after the rows are written
    expect(w.calls.indexOf("restoreDescendants")).toBeLessThan(w.calls.indexOf("hook"));
    expect(w.calls.indexOf("hook")).toBeLessThan(w.calls.indexOf("tx:commit"));
  });

  it("takes the space lock first, then the per-page advisory lock, then the page row", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    await w.service.restore(principal(), human(), id(1));
    expect(w.calls.slice(0, 5)).toEqual(["tx:begin", "lockTimeout", "lockSpace", "lockPageAdvisory", "lockRow"]);
  });

  it("keeps a live parent and the saved position when the slot is free", async () => {
    const w = buildWorld();
    w.add(10);
    w.add(1, { parentId: id(10), position: "a5", ...w.trashed("B1") });
    w.add(11, { parentId: id(10), position: "a2" });
    await w.service.restore(principal(), human(), id(1));
    expect(w.rows.get(id(1))).toMatchObject({ parentId: id(10), position: "a5" });
  });

  it("moves the page to the space root when its parent is trashed", async () => {
    const w = buildWorld();
    w.add(10, w.trashed("B9"));
    w.add(1, { parentId: id(10), position: "a5", ...w.trashed("B1") });
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    const result = await w.service.restore(principal(), human(), id(1));
    expect(w.rows.get(id(1))!.parentId).toBeNull();
    expect(w.rows.get(id(2))!.parentId).toBe(id(1));
    expect(result.restored_count).toBe(2);
    expect(w.events[0]).toMatchObject({ toParentId: null });
    expect(w.rows.get(id(10))!.batch).toBe("B9");
  });

  it("appends the page when its slot is taken among the live siblings", async () => {
    const w = buildWorld();
    w.add(10);
    w.add(11, { parentId: id(10), position: "a5" });
    w.add(12, { parentId: id(10), position: "a8" });
    w.add(1, { parentId: id(10), position: "a5", ...w.trashed("B1") });
    await w.service.restore(principal(), human(), id(1));
    const position = w.rows.get(id(1))!.position;
    expect(position > "a8").toBe(true);
    expect(w.pages.lastPosition).toHaveBeenCalled();
  });

  it("appends at the root when a promoted page's old position is taken there", async () => {
    const w = buildWorld();
    w.add(20, { position: "a5" });
    w.add(10, w.trashed("B9"));
    w.add(1, { parentId: id(10), position: "a5", ...w.trashed("B1") });
    await w.service.restore(principal(), human(), id(1));
    expect(w.rows.get(id(1))!.parentId).toBeNull();
    expect(w.rows.get(id(1))!.position > "a5").toBe(true);
  });

  it("re-checks the depth cap with the restored subtree height included (KB_LIMIT_EXCEEDED depth)", async () => {
    const w = buildWorld();
    // live chain of 6, trashed chain of 3 below its leaf: 6 + 3 > 8
    let parent: string | null = null;
    for (let n = 10; n < 16; n++) {
      w.add(n, { parentId: parent });
      parent = id(n);
    }
    w.add(1, { parentId: id(15), ...w.trashed("B1") });
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    w.add(3, { parentId: id(2), ...w.trashed("B1") });
    const body = await codeOf(w.service.restore(principal(), human(), id(1)));
    expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "depth" } });
    expect(w.trash.restoreRoot).not.toHaveBeenCalled();
    expect(w.rows.get(id(1))!.deletedAt).not.toBeNull();
  });

  it("allows a restore that lands exactly on the depth cap", async () => {
    const w = buildWorld();
    let parent: string | null = null;
    for (let n = 10; n < 15; n++) {
      w.add(n, { parentId: parent });
      parent = id(n);
    }
    w.add(1, { parentId: id(14), ...w.trashed("B1") });
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    w.add(3, { parentId: id(2), ...w.trashed("B1") });
    await expect(w.service.restore(principal(), human(), id(1))).resolves.toMatchObject({ restored_count: 3 });
  });

  it("re-checks the children cap of the parent (children_per_parent)", async () => {
    const w = buildWorld();
    w.add(10);
    w.add(1, { parentId: id(10), ...w.trashed("B1") });
    (w.pages.countLiveChildren as jest.Mock).mockResolvedValue(KB_LIMITS.childrenPerParent);
    expect(await codeOf(w.service.restore(principal(), human(), id(1)))).toMatchObject({
      code: "KB_LIMIT_EXCEEDED",
      details: { limit: "children_per_parent" },
    });
  });

  it("re-checks the 10,000 pages cap with the restored batch size (pages_per_space)", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    (w.pages.countLivePages as jest.Mock).mockResolvedValue(KB_LIMITS.pagesPerSpace - 1);
    expect(await codeOf(w.service.restore(principal(), human(), id(1)))).toMatchObject({
      details: { limit: "pages_per_space" },
    });
    (w.pages.countLivePages as jest.Mock).mockResolvedValue(KB_LIMITS.pagesPerSpace - 2);
    await expect(w.service.restore(principal(), human(), id(1))).resolves.toMatchObject({ restored_count: 2 });
  });

  it("answers by the authorization order: unreadable 404, reader 403, not in the trash 404", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.add(2);
    expect((await codeOf(w.service.restore(principal(perms.none), human(), id(1)))).code).toBe("KB_NOT_FOUND");
    // a reader cannot even see the trashed page
    expect((await codeOf(w.service.restore(principal(perms.reader), human(), id(1)))).code).toBe("KB_NOT_FOUND");
    // a reader of a LIVE page: read ok, no write
    expect((await codeOf(w.service.restore(principal(perms.reader), human(), id(2)))).code).toBe("KB_FORBIDDEN");
    // a writer, page not trashed
    expect((await codeOf(w.service.restore(principal(perms.editor), human(), id(2)))).code).toBe("KB_NOT_FOUND");
    expect(w.trash.restoreRoot).not.toHaveBeenCalled();
    // an editor (write, no delete) may restore
    await expect(w.service.restore(principal(perms.editor), human(), id(1))).resolves.toMatchObject({ id: id(1) });
  });

  it("an archived project refuses the restore: write is closed, so the trashed page is not even visible", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.setSpace({ kind: "project", projectId: "p1", projectTeamId: "team", projectArchived: true });
    const caller = principal(["documentation_items:manage", "projects:manage"]);
    expect((await codeOf(w.service.restore(caller, human(), id(1)))).code).toBe("KB_NOT_FOUND");
    expect(w.trash.restoreRoot).not.toHaveBeenCalled();
  });

  it("a page restored by a concurrent request is KB_NOT_FOUND under the lock (nothing restored twice)", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    (w.trash.lockPageRow as jest.Mock).mockImplementationOnce(async () => ({
      id: id(1),
      spaceId: SPACE,
      parentId: null,
      position: "a0",
      title: "x",
      contentMd: "",
      version: 1,
      revision: 1,
      updatedAt: new Date(),
      deletedAt: null,
      deleteBatchId: null,
    }));
    expect((await codeOf(w.service.restore(principal(), human(), id(1)))).code).toBe("KB_NOT_FOUND");
  });

  it("works from the short id as from the UUID", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    await expect(w.service.restore(principal(), human(), SHORT(1))).resolves.toMatchObject({ id: id(1) });
  });
});

describe("restore size and time guard, expired transactions", () => {
  const bigBatch = (w: ReturnType<typeof buildWorld>, n: number) => {
    w.add(1, w.trashed("BIG"));
    for (let i = 0; i < n - 1; i++) {
      w.add(100 + i, { parentId: id(1), position: `a${String(i).padStart(5, "0")}`, ...w.trashed("BIG") });
    }
  };

  it("a batch over the threshold that exceeds the time budget aborts with 429 space_write_contention, nothing committed", async () => {
    const w = buildWorld();
    (w.pages.countLivePages as jest.Mock).mockResolvedValue(0);
    (w.pages.countLiveChildren as jest.Mock).mockResolvedValue(0);
    bigBatch(w, RESTORE_LARGE_BATCH_PAGES + 50);
    const now = jest.spyOn(Date, "now");
    now.mockReturnValueOnce(0).mockReturnValue(RESTORE_TIME_BUDGET_MS + 1);
    try {
      const error = await rejection(w.service.restore(principal(), human(), id(1)));
      expect(error.getStatus()).toBe(429);
      expect(error.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
      // aborted after the first chunk, before the commit and before any event beyond the first chunk's hooks
      expect(w.hookEvents.length).toBe(RESTORE_HOOK_CHUNK);
      expect(w.calls).not.toContain("tx:commit");
    } finally {
      now.mockRestore();
    }
  });

  it("the same batch inside the budget completes and runs every hook", async () => {
    const w = buildWorld();
    (w.pages.countLivePages as jest.Mock).mockResolvedValue(0);
    bigBatch(w, RESTORE_LARGE_BATCH_PAGES + 50);
    const result = await w.service.restore(principal(), human(), id(1));
    expect(result.restored_count).toBe(RESTORE_LARGE_BATCH_PAGES + 50);
    expect(w.hookEvents).toHaveLength(RESTORE_LARGE_BATCH_PAGES + 50);
  });

  it("a small batch is never time boxed", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1"));
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    const now = jest.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(10 * RESTORE_TIME_BUDGET_MS);
    try {
      await expect(w.service.restore(principal(), human(), id(1))).resolves.toMatchObject({ restored_count: 2 });
    } finally {
      now.mockRestore();
    }
  });

  it("an expired transaction (P2028) is 429 space_write_contention with Retry-After, for delete and restore", async () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed("B1"));
    (w.pages.transaction as jest.Mock).mockRejectedValue(Object.assign(new Error("Transaction already closed"), { code: "P2028" }));
    for (const call of [() => w.service.delete(principal(), human(), id(1)), () => w.service.restore(principal(), human(), id(2))]) {
      const error = await rejection(call());
      expect(error.getStatus()).toBe(429);
      expect(error.getResponse()).toMatchObject({ details: { limit: "space_write_contention" } });
      expect((error as unknown as { headers?: Record<string, string> }).headers).toEqual({ "Retry-After": "2" });
    }
    expect(w.pages.transaction).toHaveBeenCalledTimes(2); // not retried: nothing committed, answered at once
  });
});

describe("withSpaceTransactionRetry maps P2028 for every space write (create, move, trash)", () => {
  it("answers 429 space_write_contention at once and is the helper of create, move and trash", async () => {
    const { withSpaceTransactionRetry } = await import("../../../../modules/kb/pages/tx-retry.js");
    const run = jest.fn().mockRejectedValue({ code: "P2028" });
    const error = await rejection(withSpaceTransactionRetry(run));
    expect(error.getStatus()).toBe(429);
    expect(run).toHaveBeenCalledTimes(1);
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const root = path.join(__dirname, "..", "..", "..", "..", "modules", "kb");
    for (const file of ["pages/kb-pages.service.ts", "move/move.service.ts", "trash/trash.service.ts"]) {
      expect(fs.readFileSync(path.join(root, file), "utf8")).toContain("withSpaceTransactionRetry(");
    }
  });
});

describe("KbTrashService.list (AC-22)", () => {
  it("lists the batch roots for writers, newest first, with the AC-50 addressing and no content", async () => {
    const w = buildWorld();
    w.add(1, w.trashed("B1", { deletedAt: new Date("2026-10-02T00:00:00.000Z") }));
    w.add(2, { parentId: id(1), ...w.trashed("B1") });
    w.add(3, w.trashed("B2", { deletedAt: new Date("2026-10-05T00:00:00.000Z"), title: "Newer" }));
    w.add(4, { parentId: id(1), position: "a2", ...w.trashed("B0", { deletedAt: new Date("2026-09-20T00:00:00.000Z") }) });
    w.add(5);

    const list = await w.service.list(principal(), "_company");

    expect(list.space_id).toBe(SPACE);
    expect(list.items.map((i) => i.id)).toEqual([id(3), id(1), id(4)]);
    expect(list.items[0]).toEqual({
      id: id(3),
      short_id: SHORT(3),
      url_path: `/kb/_company/newer-${SHORT(3)}`,
      space_kind: "company",
      title: "Newer",
      parent_id: null,
      deleted_at: "2026-10-05T00:00:00.000Z",
      deleted_by: "u9",
      delete_batch_id: "B2",
    });
    expect(JSON.stringify(list)).not.toContain("content");
    expect(w.trash.listTrashRoots).toHaveBeenCalledWith(expect.anything(), {
      tenantId: "t1",
      spaceId: SPACE,
      limit: KB_LIMITS.trashListMax,
    });
  });

  it("is for writers only: a reader is KB_FORBIDDEN, an unreadable or unknown space KB_NOT_FOUND", async () => {
    const w = buildWorld();
    expect((await codeOf(w.service.list(principal(perms.reader), "_company"))).code).toBe("KB_FORBIDDEN");
    expect((await codeOf(w.service.list(principal(perms.none), "_company"))).code).toBe("KB_NOT_FOUND");
    expect((await codeOf(w.service.list(principal(), "NOPE"))).code).toBe("KB_NOT_FOUND");
    expect((await codeOf(w.service.list(principal(), "not a key!"))).code).toBe("KB_NOT_FOUND");
    expect((await codeOf(w.service.list(principal(), 42))).code).toBe("KB_NOT_FOUND");
    expect((await codeOf(w.service.list(principal(perms.admin, { active: false }), "_company"))).code).toBe("KB_NOT_FOUND");
  });

  it("~me without a personal space row is KB_NOT_FOUND; with one, its owner lists it", async () => {
    const w = buildWorld();
    expect((await codeOf(w.service.list(principal(), "~me"))).code).toBe("KB_NOT_FOUND");
    (w.pages.findPersonalSpace as jest.Mock).mockResolvedValueOnce({
      id: SPACE,
      projectKey: null,
      projectName: null,
      descriptor: descriptor({ kind: "personal", ownerUserId: "u1" }),
    });
    const list = await w.service.list(principal(perms.none), "~me");
    expect(list).toEqual({ space_id: SPACE, items: [] });
  });
});

describe("trashed-guard save hook (D-121, AC-22)", () => {
  const hook = new KbTrashedGuardHook();
  const event = (kind: string) =>
    ({ pageId: id(1), spaceId: SPACE, tenantId: "t1", contentMd: "", title: "", revision: 1, version: 1, sessionClosed: false, source: {}, kind }) as never;
  const txWith = (deletedAt: Date | null | "missing") => ({
    $queryRaw: jest.fn(async () => (deletedAt === "missing" ? [] : [{ deleted_at: deletedAt }])),
  });

  it("is named trashed-guard and refuses a write to a trashed page with page.trashed", async () => {
    expect(hook.name).toBe("trashed-guard");
    for (const kind of ["save", "section", "restore", "move", "rename", "create", "copy", "migration"]) {
      const error = await rejection(hook.run(txWith(new Date()) as never, event(kind)));
      expect(error.getResponse()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
    }
  });

  it("lets a live page, a redaction and the restore itself through", async () => {
    await expect(hook.run(txWith(null) as never, event("save"))).resolves.toBeUndefined();
    const trashedTx = txWith(new Date());
    await expect(hook.run(trashedTx as never, event("redact"))).resolves.toBeUndefined();
    await expect(hook.run(trashedTx as never, event("untrash"))).resolves.toBeUndefined();
    expect(trashedTx.$queryRaw).not.toHaveBeenCalled();
    await expect(hook.run(txWith("missing") as never, event("save"))).resolves.toBeUndefined();
  });

  it("is scoped by tenant and page in one read", async () => {
    const tx = txWith(null);
    await hook.run(tx as never, event("save"));
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = (tx.$queryRaw.mock.calls[0] as unknown[])[0] as { text: string; values: unknown[] };
    expect(sql.text.replace(/\s+/g, " ")).toContain("WHERE tenant_id = $1 AND id = $2");
    expect(sql.values).toEqual(["t1", id(1)]);
  });
});

describe("trash retention config (D-15)", () => {
  it("defaults to 30 days and accepts integers from 1 to 3650", () => {
    expect(KB_TRASH_RETENTION_DEFAULT_DAYS).toBe(30);
    expect(parseTrashRetentionDays(undefined)).toBe(30);
    expect(parseTrashRetentionDays(null)).toBe(30);
    expect(parseTrashRetentionDays("45")).toBe(45);
    expect(parseTrashRetentionDays(" 7 ")).toBe(7);
    expect(parseTrashRetentionDays(90)).toBe(90);
    expect(parseTrashRetentionDays("3650")).toBe(3650);
  });

  it("ignores an invalid value instead of shortening the retention (never 0, never negative)", () => {
    for (const bad of ["0", "-1", "3651", "1.5", "abc", "", "1e3", "30 days", {}, [], NaN, 0, -5]) {
      expect(parseTrashRetentionDays(bad)).toBe(30);
    }
  });
});

describe("rates of delete and restore (ALY-42.14, AC-34; obligation recorded by ALY-42.10)", () => {
  it("a delete spends its own bucket with weight 2, a restore the restores bucket with weight 4", async () => {
    const spy = jest.spyOn(KbRateLimiter.prototype, "consume");
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed("B1"));
    await w.service.delete(principal(), human(), id(1));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "u1" }), "deletes", expect.objectContaining({ weight: KB_RATE_WEIGHTS.trashDelete }));
    await w.service.restore(principal(), human(), id(2));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "u1" }), "restores", expect.objectContaining({ weight: KB_RATE_WEIGHTS.trashRestore }));
    expect(KB_RATE_WEIGHTS.trashRestore).toBeGreaterThan(KB_RATE_WEIGHTS.save);
    expect(KB_RATE_WEIGHTS.trashDelete).toBeGreaterThan(KB_RATE_WEIGHTS.save);
    spy.mockRestore();
  });

  it("a reader who cannot restore or delete spends nothing", async () => {
    const spy = jest.spyOn(KbRateLimiter.prototype, "consume");
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed("B1"));
    const reader = principal(["documentation_items:select"]);
    await rejection(w.service.delete(reader, human(), id(1)));
    await rejection(w.service.restore(reader, human(), id(2)));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
