import { HttpException } from "@nestjs/common";
import { LoggerService } from "../../../../../common/logging/logger.service.js";
import { AuditService } from "../../../../../modules/audit/audit.service.js";
import { AuditAction, AuditEntity } from "../../../../../modules/audit/types/audit.types.js";
import { buildSourceContext } from "../../../../../modules/kb/context/source-context.js";
import { KB_DEFAULT_LIMITS, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { PurgeContributorRegistry } from "../../../../../modules/kb/purge/purge-contributor.js";
import { KB_PURGE_MAX_SLICES_PER_REQUEST, KbPurgeNowService } from "../../../../../modules/kb/trash/purge-now.service.js";
import type { KbPurgeNowOptions } from "../../../../../modules/kb/trash/purge-now.service.js";
import { KbTrashService } from "../../../../../modules/kb/trash/trash.service.js";

const SPACE = "a1b2c3d4-0000-4000-8000-000000000001";
const BATCH = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const OTHER_BATCH = "7c9d0e1f-2a3b-4c5d-8e6f-0a1b2c3d4e5f";
const id = (n: number) => `0c6d2a7e-8c35-4b0e-8a0e-4b8f7b1c9d${String(n).padStart(2, "0")}`;
const SHORT = (n: number) => `k7Xp3mQ9a${"ABCDEFGHJKLMNPQRSTUVWXYZ"[n]}`;
/** Markers in the places that must never reach a log line or the audit entry. */
const TITLE = "TITLEMARKER9f1c";
const CONTENT = "CONTENTMARKER4b2e";

/** The five capability sets of AC-03 in a company space (policy: kb-policy.ts). */
const CAPS = {
  noAccess: [] as string[],
  readOnly: ["documentation_items:select"],
  /** Write, no delete. */
  writer: ["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:manage"],
  /** A tenant admin whose role has delete but neither insert nor update. */
  deleteWithoutWrite: ["documentation_items:select", "documentation_items:delete", "projects:manage"],
  writerWithDelete: ["documentation_items:manage"],
};
type CapSet = keyof typeof CAPS;

const principal = (p: string[] = CAPS.writerWithDelete, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: [],
  permissions: new Set(p),
  active: true,
  ...over,
});
const human = () => buildSourceContext({ user: { userId: "u1", tenantId: "t1", teamIds: [] } });
const descriptor = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "company",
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

interface Row {
  id: string;
  spaceId: string;
  parentId: string | null;
  deletedAt: Date | null;
  batch: string | null;
}

/**
 * In-memory model of the rows and of the SQL the repositories run (same semantics as the statements:
 * batch walk through rows of ONE batch, the trash-list root predicate, re-parenting of other-batch
 * trashed children, delete of trashed rows only, the NO ACTION parent key checked at the end of the
 * delete statement). The service only sees the repository interfaces.
 */
function buildWorld(options?: KbPurgeNowOptions) {
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  const state = {
    space: descriptor() as KbSpaceDescriptor | null,
    pageTenant: "t1",
    deleteShort: false,
  };
  const TX = { __tx: true };

  const add = (n: number, over: Partial<Row> = {}): Row => {
    const row: Row = { id: id(n), spaceId: SPACE, parentId: null, deletedAt: null, batch: null, ...over };
    rows.set(row.id, row);
    return row;
  };
  const trashed = (batch: string = BATCH, over: Partial<Row> = {}): Partial<Row> => ({
    deletedAt: new Date("2026-10-01T00:00:00.000Z"),
    batch,
    ...over,
  });
  const space = () => (state.space ? { id: SPACE, projectKey: null, projectName: null, descriptor: state.space } : null);
  const toLookup = (r: Row) => ({
    page: {
      id: r.id,
      tenantId: state.pageTenant,
      spaceId: r.spaceId,
      parentId: r.parentId,
      position: "a0",
      shortId: SHORT(Number(r.id.slice(-2))),
      title: TITLE,
      contentMd: null,
      version: 3,
      revision: 7,
      deletedAt: r.deletedAt,
      createdBy: "u1",
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
      updatedBy: "u1",
      updatedAt: new Date("2026-09-02T00:00:00.000Z"),
    },
    space: space(),
  });

  const pages = {
    client: {},
    transaction: jest.fn(async (fn: (tx: unknown) => unknown, _options?: { timeout?: number }) => {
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
    }),
    findSpaceById: jest.fn(async () => {
      calls.push("findSpace");
      return space();
    }),
    insertEvent: jest.fn(async () => undefined),
  };

  /** The batch walk of the SQL: the root (lvl 1) and, below it, only trashed rows of the same batch. */
  const batchRows = (rootId: string, batchId: string) => {
    const out: Array<{ id: string; lvl: number }> = [{ id: rootId, lvl: 1 }];
    const walk = (pageId: string, lvl: number) => {
      for (const c of rows.values()) {
        if (c.parentId === pageId && c.deletedAt !== null && c.batch === batchId) {
          out.push({ id: c.id, lvl: lvl + 1 });
          walk(c.id, lvl + 1);
        }
      }
    };
    walk(rootId, 1);
    return out;
  };
  const isRoot = (r: Row) => {
    const parent = r.parentId ? rows.get(r.parentId) : undefined;
    return !(parent && parent.deletedAt !== null && parent.batch === r.batch);
  };
  const trash = {
    client: {},
    lockPage: jest.fn(async () => {
      calls.push("lockPage");
    }),
    lockPageRow: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
      calls.push("lockRow");
      const r = rows.get(pageId);
      return r
        ? {
            id: r.id,
            spaceId: r.spaceId,
            parentId: r.parentId,
            position: "a0",
            title: TITLE,
            contentMd: CONTENT,
            version: 3,
            revision: 7,
            updatedAt: new Date("2026-09-02T00:00:00.000Z"),
            deletedAt: r.deletedAt,
            deleteBatchId: r.batch,
          }
        : null;
    }),
    isBatchRoot: jest.fn(async (_tx: unknown, a: { pageId: string; batchId: string }) => {
      calls.push("isBatchRoot");
      const r = rows.get(a.pageId);
      return !!r && r.deletedAt !== null && r.batch === a.batchId && isRoot(r);
    }),
    collectBatch: jest.fn(async (_tx: unknown, a: { rootId: string; batchId: string }) => {
      calls.push("collectBatch");
      // the real statement orders by lvl, id: shallowest first
      return batchRows(a.rootId, a.batchId).sort((x, y) => x.lvl - y.lvl || x.id.localeCompare(y.id));
    }),
    collectBatchSlice: jest.fn(async (_tx: unknown, a: { rootId: string; batchId: string; limit: number }) => {
      calls.push("collectBatchSlice");
      // ORDER BY lvl DESC, id LIMIT: deepest first, the root (lvl 1) last
      return batchRows(a.rootId, a.batchId)
        .sort((x, y) => y.lvl - x.lvl || x.id.localeCompare(y.id))
        .slice(0, a.limit);
    }),
    reparentOtherBatchChildren: jest.fn(
      async (_tx: unknown, a: { batchId: string; parentIds: readonly string[]; newParentId: string | null }) => {
        calls.push("reparent");
        let n = 0;
        for (const r of rows.values()) {
          if (r.parentId !== null && a.parentIds.includes(r.parentId) && r.deletedAt !== null && r.batch !== a.batchId) {
            r.parentId = a.newParentId;
            n += 1;
          }
        }
        return n;
      },
    ),
    enablePurgeFlag: jest.fn(async () => {
      calls.push("purgeFlag");
    }),
    deletePages: jest.fn(async (_tx: unknown, a: { ids: readonly string[]; trashedOnly: boolean }) => {
      calls.push("deletePages");
      if (state.deleteShort) return a.ids.length - 1;
      const doomed = new Set(a.ids.filter((pageId) => {
        const r = rows.get(pageId);
        return !!r && (!a.trashedOnly || r.deletedAt !== null);
      }));
      // the parent key is NO ACTION, checked at the end of the statement: a row left pointing at a
      // deleted parent fails the whole statement
      for (const r of rows.values()) {
        if (!doomed.has(r.id) && r.parentId !== null && doomed.has(r.parentId)) throw new Error("kb_pages parent key violated");
      }
      for (const pageId of doomed) rows.delete(pageId);
      return doomed.size;
    }),
    softDeleteSubtree: jest.fn(async () => 1),
  };

  const contributorCalls: Array<{ name: string; tx: unknown; ids: string[] }> = [];
  const registry = new PurgeContributorRegistry();
  registry.register({
    name: "versions",
    purge: async (tx, ids) => {
      calls.push("contrib:versions");
      contributorCalls.push({ name: "versions", tx, ids: [...ids] });
    },
  });
  registry.register({
    name: "attachments",
    purge: async (tx, ids) => {
      calls.push("contrib:attachments");
      contributorCalls.push({ name: "attachments", tx, ids: [...ids] });
    },
    afterCommit: async (ids) => {
      calls.push("after:attachments");
      contributorCalls.push({ name: "attachments:after", tx: null, ids: [...ids] });
    },
  });

  const principals = { refresh: jest.fn(async (p: KbPrincipal) => p) };
  const audit = { createAuditLog: jest.fn(async () => ({})) };
  const moduleRef = { get: jest.fn(() => audit) };
  const limits = new KbLimitsConfig();
  const rates = new KbRateLimiter(new InMemoryKbRateStore(), limits);
  const consume = jest.spyOn(rates, "consume");
  const resolver = new KbPageResolver(pages as never);
  const trashService = new KbTrashService(pages as never, trash as never, resolver, new KbSaveHookRegistry(), rates, limits);
  const withSlot = jest.spyOn(trashService, "withSlot");
  const service = new KbPurgeNowService(
    pages as never,
    trash as never,
    resolver,
    trashService,
    registry,
    principals as never,
    moduleRef as never,
    rates,
    options,
  );

  return {
    rows,
    calls,
    state,
    tx: TX,
    pages,
    trash,
    registry,
    contributorCalls,
    principals,
    audit,
    moduleRef,
    rates,
    consume,
    trashService,
    withSlot,
    service,
    add,
    trashed,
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
/** Status and serialized body: the global filter adds the envelope (timestamp, request id) around this body. */
const answer = async (promise: Promise<unknown>) => {
  const e = await rejection(promise);
  return { status: e.getStatus(), body: JSON.stringify(e.getResponse()) };
};
const code = async (promise: Promise<unknown>) => ((await rejection(promise)).getResponse() as { code: string }).code;

describe("KbPurgeNowService.purge: the fixed check order (ALY-158 BR-02, AC-03)", () => {
  const LIVE = id(1);
  const TRASHED = id(2);
  const world = () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed());
    return w;
  };

  it.each([
    ["noAccess", "KB_NOT_FOUND", "KB_NOT_FOUND"],
    ["readOnly", "KB_NOT_FOUND", "KB_NOT_FOUND"],
    ["writer", "KB_FORBIDDEN", "KB_FORBIDDEN"],
    ["deleteWithoutWrite", "KB_NOT_FOUND", "KB_NOT_FOUND"],
  ] as Array<[CapSet, string, string]>)("%s: live page %s, trashed page %s, nothing deleted, no budget spent", async (caps, live, trashedAnswer) => {
    const w = world();
    expect(await code(w.service.purge(principal(CAPS[caps]), human(), LIVE, BATCH))).toBe(live);
    expect(await code(w.service.purge(principal(CAPS[caps]), human(), TRASHED, BATCH))).toBe(trashedAnswer);
    expect(w.consume).not.toHaveBeenCalled();
    expect(w.pages.transaction).not.toHaveBeenCalled();
    expect(w.trash.deletePages).not.toHaveBeenCalled();
    expect(w.rows.size).toBe(2);
  });

  it("writer with delete on a LIVE page: the state check answers KB_NOT_FOUND before any budget or lock", async () => {
    const w = world();
    expect(await answer(w.service.purge(principal(CAPS.writerWithDelete), human(), LIVE, BATCH))).toEqual({
      status: 404,
      body: JSON.stringify({ code: "KB_NOT_FOUND", message: "The requested knowledge base resource was not found." }),
    });
    expect(w.consume).not.toHaveBeenCalled();
    expect(w.pages.transaction).not.toHaveBeenCalled();
    expect(w.rows.has(LIVE)).toBe(true);
  });

  it("no delete gives the plain KB_FORBIDDEN body (403), never the page or the batch", async () => {
    const w = world();
    const e = await rejection(w.service.purge(principal(CAPS.writer), human(), TRASHED, BATCH));
    expect(e.getStatus()).toBe(403);
    expect(JSON.stringify(e.getResponse())).not.toContain(TRASHED);
    expect(JSON.stringify(e.getResponse())).not.toContain(BATCH);
  });
});

describe("KbPurgeNowService.purge: one slice (ALY-158 BR-01, BR-10, AC-01, AC-07, AC-12, D-06)", () => {
  /** Live parent 1; trashed root 2 (BATCH) > 3 (BATCH) > 4 (BATCH); 5 trashed EARLIER under 3 (OTHER_BATCH) > 6 (OTHER_BATCH). */
  const world = (batch = BATCH) => {
    const w = buildWorld();
    w.add(1);
    w.add(2, { parentId: id(1), ...w.trashed(batch) });
    w.add(3, { parentId: id(2), ...w.trashed(batch) });
    w.add(4, { parentId: id(3), ...w.trashed(batch) });
    w.add(5, { parentId: id(3), ...w.trashed(OTHER_BATCH) });
    w.add(6, { parentId: id(5), ...w.trashed(OTHER_BATCH) });
    return w;
  };

  it("writer with delete purges the root and the rows of ITS batch: 200 with purged_count and remaining false", async () => {
    const w = world();
    const result = await w.service.purge(principal(), human(), id(2), BATCH);
    expect(result).toEqual({ id: id(2), delete_batch_id: BATCH, purged_count: 3, remaining: false });
    expect([...w.rows.keys()].sort()).toEqual([id(1), id(5), id(6)]);
  });

  it("other-batch rows below a purged row stay in the trash as their own root, re-parented to the purged root's parent BEFORE the delete", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.rows.get(id(5))).toMatchObject({ parentId: id(1), batch: OTHER_BATCH });
    expect(w.rows.get(id(6))).toMatchObject({ parentId: id(5), batch: OTHER_BATCH });
    expect(w.trash.reparentOtherBatchChildren).toHaveBeenCalledTimes(1);
    expect(w.trash.reparentOtherBatchChildren).toHaveBeenCalledWith(w.tx, {
      tenantId: "t1",
      spaceId: SPACE,
      batchId: BATCH,
      parentIds: [id(4), id(3), id(2)],
      newParentId: id(1),
    });
    expect(w.calls.indexOf("reparent")).toBeLessThan(w.calls.indexOf("deletePages"));
  });

  it("a root at the space root re-parents the other-batch rows to the space root (null)", async () => {
    const w = buildWorld();
    w.add(2, w.trashed());
    w.add(5, { parentId: id(2), ...w.trashed(OTHER_BATCH) });
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.rows.get(id(5))).toMatchObject({ parentId: null });
    expect(w.trash.reparentOtherBatchChildren).toHaveBeenCalledWith(w.tx, expect.objectContaining({ parentIds: [id(2)], newParentId: null }));
  });

  it("takes the locks in the documented order, re-checks under them, then flag, contributors and delete in ONE transaction of 30 s, afterCommit after the commit", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.calls).toEqual([
      "tx:begin",
      "lockTimeout",
      "lockSpace",
      "lockPage",
      "lockRow",
      "findSpace",
      "isBatchRoot",
      "collectBatchSlice",
      "reparent",
      "purgeFlag",
      "contrib:versions",
      "contrib:attachments",
      "deletePages",
      "tx:commit",
      "after:attachments",
    ]);
    expect(w.pages.transaction).toHaveBeenCalledTimes(1);
    expect(w.pages.transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
  });

  it("every contributor gets exactly the purged ids (deepest first, root last) on the purge transaction; afterCommit gets the same ids", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    const purged = [id(4), id(3), id(2)];
    expect(w.contributorCalls).toEqual([
      { name: "versions", tx: w.tx, ids: purged },
      { name: "attachments", tx: w.tx, ids: purged },
      { name: "attachments:after", tx: null, ids: purged },
    ]);
    expect(w.trash.deletePages).toHaveBeenCalledWith(w.tx, { tenantId: "t1", spaceId: SPACE, ids: purged, trashedOnly: true });
  });

  it("spends weight 4 of the deletes bucket, once, after authorization", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.consume).toHaveBeenCalledTimes(1);
    expect(w.consume).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", tenantId: "t1" }), "deletes", expect.objectContaining({ weight: 4, source: "human" }));
  });

  it("compares the batch id case-insensitively and answers it lowercased", async () => {
    const upperRequest = world();
    await expect(upperRequest.service.purge(principal(), human(), id(2), BATCH.toUpperCase())).resolves.toMatchObject({
      delete_batch_id: BATCH,
      purged_count: 3,
    });
    const upperStored = world(BATCH.toUpperCase());
    await expect(upperStored.service.purge(principal(), human(), SHORT(2), BATCH)).resolves.toMatchObject({
      id: id(2),
      delete_batch_id: BATCH,
      purged_count: 3,
    });
    expect(upperStored.trash.isBatchRoot).toHaveBeenCalledWith(upperStored.tx, expect.objectContaining({ batchId: BATCH.toUpperCase() }));
  });
});

describe("KbPurgeNowService.purge: every 'not yours or not there' case is the same KB_NOT_FOUND (ALY-158 BR-02, BR-03, AC-02)", () => {
  /** Live 1; trashed root 2 (BATCH) > 3 (BATCH): 3 is a batch member, not a root. */
  const world = () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed());
    w.add(3, { parentId: id(2), ...w.trashed() });
    return w;
  };

  it("unknown, malformed, other tenant, unreadable, live, non-root, batch mismatch and a non-UUID batch: equal status and body, nothing deleted", async () => {
    const answers: Record<string, { status: number; body: string }> = {};
    const worlds: Array<ReturnType<typeof world>> = [];
    const run = async (name: string, act: (w: ReturnType<typeof world>) => Promise<unknown>, setup?: (w: ReturnType<typeof world>) => void) => {
      const w = world();
      setup?.(w);
      worlds.push(w);
      answers[name] = await answer(act(w));
    };
    await run("unknown", (w) => w.service.purge(principal(), human(), id(99), BATCH));
    await run("malformed", (w) => w.service.purge(principal(), human(), "not-a-page", BATCH));
    await run("other tenant", (w) => w.service.purge(principal(), human(), id(2), BATCH), (w) => (w.state.pageTenant = "t2"));
    await run("unreadable", (w) => w.service.purge(principal(CAPS.noAccess), human(), id(2), BATCH));
    await run("live", (w) => w.service.purge(principal(), human(), id(1), BATCH));
    await run("not a batch root", (w) => w.service.purge(principal(), human(), id(3), BATCH));
    await run("batch mismatch", (w) => w.service.purge(principal(), human(), id(2), OTHER_BATCH));
    await run("batch not a uuid", (w) => w.service.purge(principal(), human(), id(2), "batch-1"));

    const expected = { status: 404, body: JSON.stringify({ code: "KB_NOT_FOUND", message: "The requested knowledge base resource was not found." }) };
    for (const [name, got] of Object.entries(answers)) expect({ name, got }).toEqual({ name, got: expected });
    for (const w of worlds) {
      expect(w.trash.deletePages).not.toHaveBeenCalled();
      expect(w.trash.enablePurgeFlag).not.toHaveBeenCalled();
      expect(w.trash.reparentOtherBatchChildren).not.toHaveBeenCalled();
      expect(w.rows.size).toBe(3);
    }
  });

  it("the state is re-read under the locks: restored, restored and deleted again (new batch) or gone since the snapshot is KB_NOT_FOUND, nothing deleted", async () => {
    const restored = world();
    restored.trash.lockPageRow.mockImplementationOnce(async () => ({ ...(await restored.trash.lockPageRow.getMockImplementation()!({}, "t1", id(2)))!, deletedAt: null, deleteBatchId: null }));
    const rebatched = world();
    rebatched.trash.lockPageRow.mockImplementationOnce(async () => ({ ...(await rebatched.trash.lockPageRow.getMockImplementation()!({}, "t1", id(2)))!, deleteBatchId: OTHER_BATCH }));
    const gone = world();
    gone.trash.lockPageRow.mockResolvedValueOnce(null);
    const moved = world();
    moved.trash.lockPageRow.mockImplementationOnce(async () => ({ ...(await moved.trash.lockPageRow.getMockImplementation()!({}, "t1", id(2)))!, spaceId: "another-space" }));
    for (const w of [restored, rebatched, gone, moved]) {
      expect(await answer(w.service.purge(principal(), human(), id(2), BATCH))).toEqual({
        status: 404,
        body: JSON.stringify({ code: "KB_NOT_FOUND", message: "The requested knowledge base resource was not found." }),
      });
      expect(w.trash.deletePages).not.toHaveBeenCalled();
      expect(w.trash.reparentOtherBatchChildren).not.toHaveBeenCalled();
    }
  });
});

describe("KbPurgeNowService.purge: the space policy is read again under the locks with a fresh principal (ALY-158 BR-02, R2)", () => {
  const world = () => {
    const w = buildWorld();
    w.add(2, w.trashed());
    return w;
  };
  const refusedUnderLock = async (w: ReturnType<typeof world>) => {
    const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect(w.calls).toContain("lockRow"); // refused under the locks, not by the snapshot
    expect(w.trash.deletePages).not.toHaveBeenCalled();
    expect(w.trash.enablePurgeFlag).not.toHaveBeenCalled();
    expect(w.rows.has(id(2))).toBe(true);
    return { status: e.getStatus(), code: (e.getResponse() as { code: string }).code };
  };

  it("re-reads the identity of the request principal (never the memoized one) once per slice", async () => {
    const w = world();
    const caller = principal();
    await w.service.purge(caller, human(), id(2), BATCH);
    expect(w.principals.refresh).toHaveBeenCalledTimes(1);
    expect(w.principals.refresh).toHaveBeenCalledWith(caller);
    expect(w.calls.indexOf("lockRow")).toBeLessThan(w.calls.indexOf("findSpace"));
  });

  it("delete revoked since the snapshot: KB_FORBIDDEN (403)", async () => {
    const w = world();
    w.principals.refresh.mockImplementationOnce(async (p) => ({ ...p, permissions: new Set(CAPS.writer) }));
    expect(await refusedUnderLock(w)).toEqual({ status: 403, code: "KB_FORBIDDEN" });
  });

  it("write revoked (delete kept) or read revoked: KB_NOT_FOUND, as the first check answers", async () => {
    const noWrite = world();
    noWrite.principals.refresh.mockImplementationOnce(async (p) => ({ ...p, permissions: new Set(CAPS.deleteWithoutWrite) }));
    expect(await refusedUnderLock(noWrite)).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    const noRead = world();
    noRead.principals.refresh.mockImplementationOnce(async (p) => ({ ...p, permissions: new Set(CAPS.noAccess) }));
    expect(await refusedUnderLock(noRead)).toEqual({ status: 404, code: "KB_NOT_FOUND" });
  });

  it("membership removed since the snapshot (inactive principal): KB_NOT_FOUND", async () => {
    const w = world();
    w.principals.refresh.mockImplementationOnce(async (p) => ({ ...p, active: false }));
    expect(await refusedUnderLock(w)).toEqual({ status: 404, code: "KB_NOT_FOUND" });
  });

  it("space gone or soft-deleted since the snapshot: KB_NOT_FOUND", async () => {
    const gone = world();
    gone.pages.findSpaceById.mockResolvedValueOnce(null);
    expect(await refusedUnderLock(gone)).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    const deleted = world();
    const real = deleted.pages.findSpaceById.getMockImplementation()!;
    deleted.pages.findSpaceById.mockImplementationOnce(async () => {
      const s = (await real())!;
      return { ...s, descriptor: { ...s.descriptor, deletedAt: new Date("2026-10-10T00:00:00.000Z") } };
    });
    expect(await refusedUnderLock(deleted)).toEqual({ status: 404, code: "KB_NOT_FOUND" });
  });

  it("a project space archived since the snapshot loses write: KB_NOT_FOUND", async () => {
    const w = world();
    w.state.space = descriptor({ kind: "project", projectId: "p1", projectTeamId: "team-1" });
    // project admin by membership (projects:delete) with the full documentation action table
    const admin = principal([...CAPS.writerWithDelete, "projects:delete"], { teamIds: ["team-1"] });
    const real = w.pages.findSpaceById.getMockImplementation()!;
    let reads = 0;
    w.pages.findSpaceById.mockImplementation(async () => {
      reads += 1;
      const s = (await real())!;
      return { ...s, descriptor: { ...s.descriptor, projectArchived: true } };
    });
    const e = await rejection(w.service.purge(admin, human(), id(2), BATCH));
    expect({ status: e.getStatus(), code: (e.getResponse() as { code: string }).code }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    expect(reads).toBe(1);
    expect(w.trash.deletePages).not.toHaveBeenCalled();
  });
});

describe("KbPurgeNowService.purge: contention and the shared trash slot (ALY-158 AC-12, R4, R5)", () => {
  it("a short delete count under the locks rolls the slice back: 429 space_write_contention with Retry-After, never a 500, no afterCommit", async () => {
    const w = buildWorld();
    w.add(2, w.trashed());
    w.add(3, { parentId: id(2), ...w.trashed() });
    w.state.deleteShort = true;
    const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toEqual({
      code: "KB_LIMIT_EXCEEDED",
      message: expect.any(String),
      details: { limit: "space_write_contention" },
    });
    expect((e as unknown as { headers: Record<string, string> }).headers).toEqual({ "Retry-After": "2" });
    expect(w.calls).not.toContain("tx:commit");
    expect(w.calls).not.toContain("after:attachments");
    expect(w.audit.createAuditLog).not.toHaveBeenCalled();
  });

  it("a spent deletes budget answers 429 deletes_per_minute with Retry-After before the slot or any transaction: nothing deleted, nothing audited or logged", async () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, { parentId: id(1), ...w.trashed() });
    w.add(3, { parentId: id(2), ...w.trashed() });
    const before = JSON.stringify([...w.rows.values()]);
    // the caller's whole deletes budget of the window is already spent (default 30 per minute)
    await w.rates.consume(principal(), "deletes", { weight: KB_DEFAULT_LIMITS.deletesPerMinute });
    w.consume.mockClear();
    const logs = [
      jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined),
      jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined),
      jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined),
    ];
    try {
      const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
      expect(e.getStatus()).toBe(429);
      expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "deletes_per_minute" } });
      const retryAfter = (e as unknown as { headers: Record<string, string> }).headers["Retry-After"];
      expect(retryAfter).toMatch(/^\d+$/);
      expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
      // refused by the budget itself (weight 4 on deletes), before the slot and any lock or write
      expect(w.consume).toHaveBeenCalledTimes(1);
      expect(w.consume).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), "deletes", expect.objectContaining({ weight: 4 }));
      expect(w.withSlot).not.toHaveBeenCalled();
      expect(w.pages.transaction).not.toHaveBeenCalled();
      expect(w.trash.deletePages).not.toHaveBeenCalled();
      expect(JSON.stringify([...w.rows.values()])).toBe(before);
      expect(w.moduleRef.get).not.toHaveBeenCalled();
      expect(w.audit.createAuditLog).not.toHaveBeenCalled();
      const purgedLines = logs.flatMap((spy) => spy.mock.calls).filter(([message]) => message === "kb page purged");
      expect(purgedLines).toEqual([]);
    } finally {
      for (const spy of logs) spy.mockRestore();
    }
  });

  it("shares the per-user slot with delete and restore: a delete and a purge in flight make the next purge a 429 concurrent_writes (Retry-After 1) that deletes nothing", async () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, w.trashed());
    w.add(3, w.trashed(OTHER_BATCH));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = w.pages.transaction.getMockImplementation()!;
    w.pages.transaction.mockImplementation(async (fn, options) => {
      await gate;
      return real(fn, options);
    });

    const running = [w.trashService.delete(principal(), human(), id(1)), w.service.purge(principal(), human(), id(2), BATCH)];
    await new Promise((r) => setImmediate(r));
    const over = await rejection(w.service.purge(principal(), human(), id(3), OTHER_BATCH));
    expect(over.getStatus()).toBe(429);
    expect(over.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "concurrent_writes" } });
    expect((over as unknown as { headers: Record<string, string> }).headers).toEqual({ "Retry-After": "1" });

    release();
    await Promise.all(running);
    expect(w.trash.deletePages).toHaveBeenCalledTimes(1);
    expect(w.rows.has(id(3))).toBe(true);
    // the slots are released: the same purge goes through now
    await expect(w.service.purge(principal(), human(), id(3), OTHER_BATCH)).resolves.toMatchObject({ id: id(3), purged_count: 1 });
  });
});

describe("KbPurgeNowService.purge: one audit entry and one log line per purging request (ALY-158 BR-06, AC-07, D-07)", () => {
  const world = () => {
    const w = buildWorld();
    w.add(1);
    w.add(2, { parentId: id(1), ...w.trashed() });
    w.add(3, { parentId: id(2), ...w.trashed() });
    return w;
  };
  let logs: { info: jest.SpyInstance; warn: jest.SpyInstance; error: jest.SpyInstance };
  beforeEach(() => {
    logs = {
      info: jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined),
      warn: jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined),
      error: jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined),
    };
  });
  afterEach(() => jest.restoreAllMocks());
  const allLogs = () => JSON.stringify([logs.info.mock.calls, logs.warn.mock.calls, logs.error.mock.calls]);
  const purgedLines = () =>
    [...logs.info.mock.calls, ...logs.warn.mock.calls, ...logs.error.mock.calls].filter(([message]) => message === "kb page purged");

  it("resolves AuditService lazily (ModuleRef, not strict) and writes ONE KB_PAGE_PURGE entry on kb_page: tenant, actor, root, space, batch and count only", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH.toUpperCase());
    expect(w.moduleRef.get).toHaveBeenCalledWith(AuditService, { strict: false });
    expect(w.audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(w.audit.createAuditLog).toHaveBeenCalledWith({
      action: AuditAction.KB_PAGE_PURGE,
      entity: AuditEntity.KB_PAGE,
      entity_id: id(2),
      resource: "/api/kb/pages/:page/purge",
      user_id: "u1",
      tenant_id: "t1",
      metadata: JSON.stringify({ space_id: SPACE, delete_batch_id: BATCH, purged_count: 2 }),
    });
    expect(AuditAction.KB_PAGE_PURGE).toBe("KB_PAGE_PURGE");
    expect(AuditEntity.KB_PAGE).toBe("kb_page");
    const written = JSON.stringify((w.audit.createAuditLog.mock.calls as unknown[][])[0]);
    expect(written).not.toContain(TITLE);
    expect(written).not.toContain(CONTENT);
  });

  it("writes ONE structured log line with ids, counts and codes only, never a title or content", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(purgedLines()).toEqual([
      [
        "kb page purged",
        {
          service: "KbPurgeNowService",
          method: "purge",
          tenant: { id: "t1" },
          data: { page_id: id(2), space_id: SPACE, delete_batch_id: BATCH, purged_count: 2, slices: 1, remaining: false, codes: [] },
        },
      ],
    ]);
    expect(allLogs()).not.toContain(TITLE);
    expect(allLogs()).not.toContain(CONTENT);
  });

  it("an audit failure never fails the purge: createAuditLog rejecting or ModuleRef not resolving still answers 200, the one log line carries the code", async () => {
    const rejecting = world();
    rejecting.audit.createAuditLog.mockRejectedValueOnce(new Error(`AuditService.createAuditLog failed: ${TITLE}`));
    await expect(rejecting.service.purge(principal(), human(), id(2), BATCH)).resolves.toMatchObject({ purged_count: 2, remaining: false });
    expect(rejecting.rows.has(id(2))).toBe(false);

    const unresolved = world();
    unresolved.moduleRef.get.mockImplementationOnce(() => {
      throw new Error("Nest could not find AuditService element");
    });
    await expect(unresolved.service.purge(principal(), human(), id(2), BATCH)).resolves.toMatchObject({ purged_count: 2 });
    expect(unresolved.audit.createAuditLog).not.toHaveBeenCalled();

    const lines = purgedLines();
    expect(lines).toHaveLength(2);
    for (const [, ctx] of lines) expect((ctx as { data: { codes: string[] } }).data.codes).toEqual(["KB_PURGE_AUDIT_FAILED"]);
    expect(allLogs()).not.toContain(TITLE);
  });

  it("a failing afterCommit hook never fails the purge and lands as a code on the same single line", async () => {
    const w = world();
    w.registry.register({
      name: "storage",
      purge: async () => undefined,
      afterCommit: async () => {
        throw Object.assign(new Error(`storage down for ${TITLE}`), { code: "STORAGE_DOWN" });
      },
    });
    await expect(w.service.purge(principal(), human(), id(2), BATCH)).resolves.toMatchObject({ purged_count: 2 });
    const lines = purgedLines();
    expect(lines).toHaveLength(1);
    expect((lines[0][1] as { data: { codes: string[] } }).data.codes).toEqual(["AFTER_COMMIT_STORAGE_DOWN"]);
    expect(allLogs()).not.toContain(TITLE);
  });

  it("a request that purges nothing (refused, not found, contention) writes no audit entry and no purge line", async () => {
    const w = world();
    await rejection(w.service.purge(principal(CAPS.writer), human(), id(2), BATCH));
    await rejection(w.service.purge(principal(), human(), id(2), OTHER_BATCH));
    w.state.deleteShort = true;
    await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect(w.moduleRef.get).not.toHaveBeenCalled();
    expect(w.audit.createAuditLog).not.toHaveBeenCalled();
    expect(purgedLines()).toEqual([]);
  });
});

/** Runs `fn` right after the `n`-th slice transaction committed: what lands between two slices. */
const afterSlice = (w: ReturnType<typeof buildWorld>, n: number, fn: () => void) => {
  const real = w.pages.transaction.getMockImplementation()!;
  let committed = 0;
  w.pages.transaction.mockImplementation(async (f, o) => {
    const out = await real(f, o);
    committed += 1;
    if (committed === n) fn();
    return out;
  });
};

describe("KbPurgeNowService.purge: a batch in slices, deepest first, the root last (ALY-158 BR-05, AC-05, D-04, NFR-02)", () => {
  /**
   * Live parent 1; trashed root 2 (BATCH) with 3, 4, 5 below it and 6 below 3, all of BATCH. Deepest first
   * (lvl DESC, id): 6, 3, 4, 5, then the root 2. Slices of 2 cut the second level: [6, 3], [4, 5], [2].
   */
  const world = (options: KbPurgeNowOptions) => {
    const w = buildWorld(options);
    w.add(1);
    w.add(2, { parentId: id(1), ...w.trashed() });
    w.add(3, { parentId: id(2), ...w.trashed() });
    w.add(4, { parentId: id(2), ...w.trashed() });
    w.add(5, { parentId: id(2), ...w.trashed() });
    w.add(6, { parentId: id(3), ...w.trashed() });
    return w;
  };
  const deleted = (w: ReturnType<typeof world>) => w.trash.deletePages.mock.calls.map((c) => [...c[1].ids]);

  it("purges the batch in separate slice transactions of sliceSize rows, deepest first, the root alone in the last one", async () => {
    const w = world({ sliceSize: 2 });
    const result = await w.service.purge(principal(), human(), id(2), BATCH);
    expect(result).toEqual({ id: id(2), delete_batch_id: BATCH, purged_count: 5, remaining: false });
    expect(deleted(w)).toEqual([[id(6), id(3)], [id(4), id(5)], [id(2)]]);
    expect([...w.rows.keys()]).toEqual([id(1)]);
    expect(w.pages.transaction).toHaveBeenCalledTimes(3);
    for (const call of w.pages.transaction.mock.calls) expect(call[1]).toEqual({ timeout: 30_000 });
    expect(w.trash.collectBatchSlice).toHaveBeenCalledTimes(3);
    for (const call of w.trash.collectBatchSlice.mock.calls) {
      expect(call).toEqual([w.tx, { tenantId: "t1", spaceId: SPACE, rootId: id(2), batchId: BATCH, limit: 2 }]);
    }
  });

  it("every slice takes the locks in restore's order and re-reads the policy for a fresh principal before its own delete; afterCommit follows each commit with that slice's ids", async () => {
    const w = world({ sliceSize: 3 });
    const caller = principal();
    await w.service.purge(caller, human(), id(2), BATCH);
    const slice = [
      "tx:begin",
      "lockTimeout",
      "lockSpace",
      "lockPage",
      "lockRow",
      "findSpace",
      "isBatchRoot",
      "collectBatchSlice",
      "reparent",
      "purgeFlag",
      "contrib:versions",
      "contrib:attachments",
      "deletePages",
      "tx:commit",
      "after:attachments",
    ];
    expect(w.calls).toEqual([...slice, ...slice]);
    expect(w.principals.refresh).toHaveBeenCalledTimes(2);
    for (const call of w.principals.refresh.mock.calls) expect(call[0]).toBe(caller);
    const first = [id(6), id(3), id(4)];
    const second = [id(5), id(2)];
    expect(w.contributorCalls).toEqual([
      { name: "versions", tx: w.tx, ids: first },
      { name: "attachments", tx: w.tx, ids: first },
      { name: "attachments:after", tx: null, ids: first },
      { name: "versions", tx: w.tx, ids: second },
      { name: "attachments", tx: w.tx, ids: second },
      { name: "attachments:after", tx: null, ids: second },
    ]);
  });

  it("re-parents the other-batch children of EACH slice's rows to the ROOT's parent before that slice's delete; their own subtrees stay with them", async () => {
    const w = world({ sliceSize: 2 });
    w.add(7, { parentId: id(6), ...w.trashed(OTHER_BATCH) });
    w.add(8, { parentId: id(4), ...w.trashed(OTHER_BATCH) });
    w.add(9, { parentId: id(2), ...w.trashed(OTHER_BATCH) });
    w.add(10, { parentId: id(7), ...w.trashed(OTHER_BATCH) });
    await expect(w.service.purge(principal(), human(), id(2), BATCH)).resolves.toMatchObject({ purged_count: 5, remaining: false });
    expect(w.trash.reparentOtherBatchChildren.mock.calls).toEqual([
      [w.tx, { tenantId: "t1", spaceId: SPACE, batchId: BATCH, parentIds: [id(6), id(3)], newParentId: id(1) }],
      [w.tx, { tenantId: "t1", spaceId: SPACE, batchId: BATCH, parentIds: [id(4), id(5)], newParentId: id(1) }],
      [w.tx, { tenantId: "t1", spaceId: SPACE, batchId: BATCH, parentIds: [id(2)], newParentId: id(1) }],
    ]);
    expect(w.calls.filter((c) => c === "reparent" || c === "deletePages")).toEqual(["reparent", "deletePages", "reparent", "deletePages", "reparent", "deletePages"]);
    expect([...w.rows.keys()].sort()).toEqual([id(1), id(7), id(8), id(9), id(10)]);
    for (const n of [7, 8, 9]) expect(w.rows.get(id(n))).toMatchObject({ parentId: id(1), batch: OTHER_BATCH });
    expect(w.rows.get(id(10))).toMatchObject({ parentId: id(7), batch: OTHER_BATCH });
  });

  it("stops after maxSlices with remaining true and the rows purged so far; the root stays a listed batch root and the next call continues and finishes", async () => {
    const w = world({ sliceSize: 2, maxSlices: 2 });
    const first = await w.service.purge(principal(), human(), id(2), BATCH);
    expect(first).toEqual({ id: id(2), delete_batch_id: BATCH, purged_count: 4, remaining: true });
    expect([...w.rows.keys()].sort()).toEqual([id(1), id(2)]);
    expect(await w.trash.isBatchRoot(w.tx, { pageId: id(2), batchId: BATCH })).toBe(true);
    expect(w.pages.transaction).toHaveBeenCalledTimes(2);

    const second = await w.service.purge(principal(), human(), id(2), BATCH);
    expect(second).toEqual({ id: id(2), delete_batch_id: BATCH, purged_count: 1, remaining: false });
    expect([...w.rows.keys()]).toEqual([id(1)]);
    expect(deleted(w)).toEqual([[id(6), id(3)], [id(4), id(5)], [id(2)]]);
  });

  it("the deletes budget (weight 4) and the trash slot are taken ONCE per request, not per slice", async () => {
    const w = world({ sliceSize: 1 });
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.pages.transaction).toHaveBeenCalledTimes(4);
    expect(w.consume).toHaveBeenCalledTimes(1);
    expect(w.consume).toHaveBeenCalledWith(expect.anything(), "deletes", expect.objectContaining({ weight: 4 }));
    expect(w.withSlot).toHaveBeenCalledTimes(1);
  });

  it("defaults: slices of KB_PURGE_PAGES_PER_BATCH (500) rows and at most KB_PURGE_MAX_SLICES_PER_REQUEST (4) slices per request", async () => {
    expect(KB_PURGE_MAX_SLICES_PER_REQUEST).toBe(4);
    const sized = world({});
    await expect(sized.service.purge(principal(), human(), id(2), BATCH)).resolves.toMatchObject({ purged_count: 5, remaining: false });
    expect(sized.trash.collectBatchSlice).toHaveBeenCalledWith(sized.tx, expect.objectContaining({ limit: 500 }));
    expect(sized.pages.transaction).toHaveBeenCalledTimes(1);

    const capped = world({ sliceSize: 1 });
    await expect(capped.service.purge(principal(), human(), id(2), BATCH)).resolves.toEqual({
      id: id(2),
      delete_batch_id: BATCH,
      purged_count: 4,
      remaining: true,
    });
    expect(capped.pages.transaction).toHaveBeenCalledTimes(4);
    expect(capped.rows.has(id(2))).toBe(true);
  });
});

describe("KbPurgeNowService.purge: what lands between two slices (ALY-158 BR-05, BR-06, AC-06, AC-10, R9)", () => {
  /** Same batch as above: slices of 2 are [6, 3], [4, 5], [2]. */
  const world = (options: KbPurgeNowOptions = { sliceSize: 2 }) => {
    const w = buildWorld(options);
    w.add(1);
    w.add(2, { parentId: id(1), ...w.trashed() });
    w.add(3, { parentId: id(2), ...w.trashed() });
    w.add(4, { parentId: id(2), ...w.trashed() });
    w.add(5, { parentId: id(2), ...w.trashed() });
    w.add(6, { parentId: id(3), ...w.trashed() });
    return w;
  };
  let logs: { info: jest.SpyInstance; warn: jest.SpyInstance; error: jest.SpyInstance };
  beforeEach(() => {
    logs = {
      info: jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined),
      warn: jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined),
      error: jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined),
    };
  });
  afterEach(() => jest.restoreAllMocks());
  const purgedLines = () =>
    [...logs.info.mock.calls, ...logs.warn.mock.calls, ...logs.error.mock.calls].filter(([message]) => message === "kb page purged");
  /** The first slice ([6, 3]) went and stays gone; nothing after it was deleted; ONE audit entry and ONE line for it. */
  const expectFirstSliceOnly = (w: ReturnType<typeof world>, line: { remaining: boolean; codes: string[] }) => {
    expect(w.trash.deletePages).toHaveBeenCalledTimes(1);
    expect([...w.rows.keys()].sort()).toEqual([id(1), id(2), id(4), id(5)]);
    expect(w.contributorCalls.filter((c) => c.name === "attachments:after")).toEqual([{ name: "attachments:after", tx: null, ids: [id(6), id(3)] }]);
    expect(w.audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(w.audit.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ entity_id: id(2), metadata: JSON.stringify({ space_id: SPACE, delete_batch_id: BATCH, purged_count: 2 }) }),
    );
    expect(purgedLines()).toEqual([
      [
        "kb page purged",
        expect.objectContaining({
          data: { page_id: id(2), space_id: SPACE, delete_batch_id: BATCH, purged_count: 2, slices: 1, remaining: line.remaining, codes: line.codes },
        }),
      ],
    ]);
  };

  it.each([
    ["delete revoked", 403, "KB_FORBIDDEN", (p: KbPrincipal) => ({ ...p, permissions: new Set(CAPS.writer) })],
    ["write revoked (delete kept)", 404, "KB_NOT_FOUND", (p: KbPrincipal) => ({ ...p, permissions: new Set(CAPS.deleteWithoutWrite) })],
    ["read revoked", 404, "KB_NOT_FOUND", (p: KbPrincipal) => ({ ...p, permissions: new Set(CAPS.noAccess) })],
    ["membership removed (inactive)", 404, "KB_NOT_FOUND", (p: KbPrincipal) => ({ ...p, active: false })],
  ] as Array<[string, number, string, (p: KbPrincipal) => KbPrincipal]>)(
    "%s between two slices: answered as the first check (%i %s) before the next slice deletes; the rows already purged stay purged, audited and logged once",
    async (_name, status, errorCode, revoke) => {
      const w = world();
      afterSlice(w, 1, () => w.principals.refresh.mockImplementation(async (p) => revoke(p)));
      const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
      expect({ status: e.getStatus(), code: (e.getResponse() as { code: string }).code }).toEqual({ status, code: errorCode });
      expect(w.principals.refresh).toHaveBeenCalledTimes(2);
      expect(w.calls.filter((c) => c === "purgeFlag")).toHaveLength(1);
      expectFirstSliceOnly(w, { remaining: true, codes: [`STOPPED_${errorCode}`] });
    },
  );

  it.each([
    ["gone", () => null],
    ["soft-deleted", () => descriptor({ deletedAt: new Date("2026-10-10T00:00:00.000Z") })],
  ] as Array<[string, () => KbSpaceDescriptor | null]>)("space %s between two slices: KB_NOT_FOUND before the next delete, the first slice stays purged", async (_name, next) => {
    const w = world();
    afterSlice(w, 1, () => (w.state.space = next()));
    const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect({ status: e.getStatus(), code: (e.getResponse() as { code: string }).code }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    expectFirstSliceOnly(w, { remaining: true, codes: ["STOPPED_KB_NOT_FOUND"] });
  });

  it("project archived between two slices: the admin loses write, KB_NOT_FOUND, the first slice stays purged", async () => {
    const w = world();
    const project = descriptor({ kind: "project", projectId: "p1", projectTeamId: "team-1" });
    w.state.space = project;
    const admin = principal([...CAPS.writerWithDelete, "projects:delete"], { teamIds: ["team-1"] });
    afterSlice(w, 1, () => (w.state.space = { ...project, projectArchived: true }));
    const e = await rejection(w.service.purge(admin, human(), id(2), BATCH));
    expect({ status: e.getStatus(), code: (e.getResponse() as { code: string }).code }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    expectFirstSliceOnly(w, { remaining: true, codes: ["STOPPED_KB_NOT_FOUND"] });
  });

  it.each([
    [
      "restored (the rows still present come back live)",
      (w: ReturnType<typeof world>) => {
        for (const n of [2, 4, 5]) Object.assign(w.rows.get(id(n))!, { deletedAt: null, batch: null });
      },
    ],
    ["restored and trashed again (another batch)", (w: ReturnType<typeof world>) => Object.assign(w.rows.get(id(2))!, { batch: OTHER_BATCH })],
    ["gone (purged by someone else)", (w: ReturnType<typeof world>) => w.rows.delete(id(2))],
  ] as Array<[string, (w: ReturnType<typeof world>) => void]>)(
    "root %s between two slices: the purge stops and answers 200 with the rows it purged and remaining false",
    async (_name, change) => {
      const w = world();
      afterSlice(w, 1, () => change(w));
      await expect(w.service.purge(principal(), human(), id(2), BATCH)).resolves.toEqual({
        id: id(2),
        delete_batch_id: BATCH,
        purged_count: 2,
        remaining: false,
      });
      expect(w.trash.deletePages).toHaveBeenCalledTimes(1);
      expect(w.trash.reparentOtherBatchChildren).toHaveBeenCalledTimes(1);
      expect(w.audit.createAuditLog).toHaveBeenCalledTimes(1);
      expect(purgedLines()).toHaveLength(1);
      expect((purgedLines()[0][1] as { data: unknown }).data).toEqual({
        page_id: id(2),
        space_id: SPACE,
        delete_batch_id: BATCH,
        purged_count: 2,
        slices: 1,
        remaining: false,
        codes: ["STOPPED_ROOT_CHANGED"],
      });
    },
  );

  it("a short delete count in slice 2 rolls that slice back: 429 space_write_contention, the first slice stays purged, audited and logged once", async () => {
    const w = world();
    afterSlice(w, 1, () => (w.state.deleteShort = true));
    const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
    expect((e as unknown as { headers: Record<string, string> }).headers).toEqual({ "Retry-After": "2" });
    // slice 2 called delete (short) and rolled back: nothing of it was deleted
    expect(w.trash.deletePages).toHaveBeenCalledTimes(2);
    expect([...w.rows.keys()].sort()).toEqual([id(1), id(2), id(4), id(5)]);
    expect(w.calls.filter((c) => c === "tx:commit")).toHaveLength(1);
    expect(w.contributorCalls.filter((c) => c.name === "attachments:after")).toEqual([{ name: "attachments:after", tx: null, ids: [id(6), id(3)] }]);
    expect(w.audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(purgedLines()).toHaveLength(1);
    expect((purgedLines()[0][1] as { data: { purged_count: number; remaining: boolean; codes: string[] } }).data).toMatchObject({
      purged_count: 2,
      remaining: true,
      codes: ["STOPPED_KB_LIMIT_EXCEEDED"],
    });
  });

  it("a lock timeout in slice 2 (55P03, bounded by lock_timeout) answers 429 space_write_contention and keeps the first slice", async () => {
    const w = world();
    afterSlice(w, 1, () =>
      w.pages.lockSpaceTree.mockRejectedValueOnce(Object.assign(new Error("canceling statement due to lock timeout"), { code: "P2010", meta: { code: "55P03" } })),
    );
    const e = await rejection(w.service.purge(principal(), human(), id(2), BATCH));
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
    expectFirstSliceOnly(w, { remaining: true, codes: ["STOPPED_KB_LIMIT_EXCEEDED"] });
  });

  it("an unexpected failure in slice 2 is rethrown unchanged after the audit entry and the line of the rows already purged", async () => {
    const w = world();
    const boom = new Error(`database fell over near ${TITLE}`);
    afterSlice(w, 1, () => w.trash.collectBatchSlice.mockRejectedValueOnce(boom));
    expect(await rejection(w.service.purge(principal(), human(), id(2), BATCH))).toBe(boom);
    expectFirstSliceOnly(w, { remaining: true, codes: ["STOPPED_KB_PURGE_FAILED"] });
    expect(JSON.stringify(purgedLines())).not.toContain(TITLE);
  });

  it("a multi-slice request that finishes writes exactly one audit entry and one line with the total and the slice count", async () => {
    const w = world();
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect(w.audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(w.audit.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ metadata: JSON.stringify({ space_id: SPACE, delete_batch_id: BATCH, purged_count: 5 }) }));
    expect(purgedLines()).toHaveLength(1);
    expect((purgedLines()[0][1] as { data: unknown }).data).toEqual({
      page_id: id(2),
      space_id: SPACE,
      delete_batch_id: BATCH,
      purged_count: 5,
      slices: 3,
      remaining: false,
      codes: [],
    });
  });

  it("a request stopped by maxSlices logs remaining true with the slices it ran", async () => {
    const w = world({ sliceSize: 2, maxSlices: 2 });
    await w.service.purge(principal(), human(), id(2), BATCH);
    expect((purgedLines()[0][1] as { data: unknown }).data).toMatchObject({ purged_count: 4, slices: 2, remaining: true, codes: [] });
  });
});
