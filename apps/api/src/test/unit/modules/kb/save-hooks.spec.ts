import {
  KB_SUBTREE_MAX_DEPTH,
  KbSaveHookRegistry,
  markPageDirty,
  markPageDirtyPreservingBackoff,
  markSpaceDirty,
  markSubtreeDirty,
} from "../../../../modules/kb/pages/save-hooks.js";
import type { KbSaveEvent } from "../../../../modules/kb/pages/save-hooks.js";
import { migrationSourceContext } from "../../../../modules/kb/context/source-context.js";

function event(overrides: Partial<KbSaveEvent> = {}): KbSaveEvent {
  return {
    pageId: "page-1",
    spaceId: "space-1",
    tenantId: "tenant-1",
    contentMd: "# x",
    title: "T",
    revision: 2,
    version: 1,
    sessionClosed: false,
    source: migrationSourceContext({ tenantId: "tenant-1", actorUserId: "user-1", teamIds: [] }),
    kind: "save",
    ...overrides,
  };
}

/** Fake transaction client recording every raw statement. */
function fakeTx() {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const tx = {
    $executeRaw: jest.fn(async (strings: TemplateStringsArray | { sql: string; values: unknown[] }, ...values: unknown[]) => {
      if ("sql" in (strings as object)) {
        const q = strings as { sql: string; values: unknown[] };
        calls.push({ sql: q.sql, values: q.values });
      } else {
        calls.push({ sql: (strings as TemplateStringsArray).join("?"), values });
      }
      return 3;
    }),
  };
  return { tx, calls };
}

describe("KbSaveHookRegistry (D-121)", () => {
  it("runs hooks in registration order with the same tx and event", async () => {
    const registry = new KbSaveHookRegistry();
    const order: string[] = [];
    registry.register({ name: "a", run: async (tx, ev) => void order.push(`a:${tx === sharedTx}:${ev.pageId}`) });
    registry.register({ name: "b", run: async () => void order.push("b") });
    const sharedTx = {} as never;
    await registry.run(sharedTx, event());
    expect(order).toEqual(["a:true:page-1", "b"]);
  });

  it("a throwing hook aborts the save: later hooks do not run and the error propagates", async () => {
    const registry = new KbSaveHookRegistry();
    const later = jest.fn();
    registry.register({
      name: "guard",
      run: async () => {
        throw new Error("denied");
      },
    });
    registry.register({ name: "after", run: later });
    await expect(registry.run({} as never, event())).rejects.toThrow("denied");
    expect(later).not.toHaveBeenCalled();
  });

  it("hooks are awaited one at a time (never concurrent)", async () => {
    const registry = new KbSaveHookRegistry();
    let active = 0;
    let maxActive = 0;
    for (const name of ["a", "b", "c"]) {
      registry.register({
        name,
        run: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setImmediate(r));
          active--;
        },
      });
    }
    await registry.run({} as never, event());
    expect(maxActive).toBe(1);
  });

  it("rejects an empty or duplicate name", () => {
    const registry = new KbSaveHookRegistry();
    registry.register({ name: "x", run: jest.fn() });
    expect(() => registry.register({ name: "x", run: jest.fn() })).toThrow(/already registered/);
    expect(() => registry.register({ name: "  ", run: jest.fn() })).toThrow();
  });

  it("is sealed on application bootstrap: a later register throws and earlier hooks keep running", async () => {
    const registry = new KbSaveHookRegistry();
    const hook = jest.fn();
    registry.register({ name: "early", run: hook });
    registry.onApplicationBootstrap();
    expect(() => registry.register({ name: "late", run: jest.fn() })).toThrow(/after application bootstrap/);
    await registry.run({} as never, event());
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("freezes a clone of event.source inside run(), even when the caller passed a mutable one", async () => {
    const registry = new KbSaveHookRegistry();
    const mutable = {
      source: "human" as const, actorUserId: "u", actorClient: null, missionRef: null, tenantId: "t", teamIds: ["a"],
    };
    registry.register({
      name: "tamper",
      run: async (_tx, e) => {
        expect(() => {
          (e.source as { source: string }).source = "migration";
        }).toThrow(TypeError);
      },
    });
    await registry.run({} as never, event({ source: mutable }));
    expect(mutable.source).toBe("human");
  });

  it("hands each hook an event whose source cannot be replaced by a hook", async () => {
    const registry = new KbSaveHookRegistry();
    const ev = event();
    registry.register({
      name: "tamper",
      run: async (_tx, e) => {
        expect(() => {
          (e as { source: unknown }).source = null;
        }).toThrow();
      },
    });
    await registry.run({} as never, ev);
  });
});

describe("markPageDirty / markSubtreeDirty / markSpaceDirty (AC-56)", () => {
  it("marks the given pages with index_dirty_at = UTC now and index_attempts = 0, tenant scoped", async () => {
    const { tx, calls } = fakeTx();
    await markPageDirty(tx as never, { tenantId: "t1", pageIds: ["p1", "p2"] });
    expect(calls).toHaveLength(1);
    const sql = calls[0].sql;
    expect(sql).toMatch(/UPDATE kb_pages/i);
    expect(sql).toMatch(/index_dirty_at = \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/i);
    expect(sql).toMatch(/index_attempts = 0/i);
    expect(sql).not.toMatch(/updated_at/i);
    expect(calls[0].values).toEqual(expect.arrayContaining(["t1"]));
    expect(calls[0].values.flat()).toEqual(expect.arrayContaining(["p1", "p2"]));
  });

  it("is a no-op for an empty page list", async () => {
    const { tx, calls } = fakeTx();
    await markPageDirty(tx as never, { tenantId: "t1", pageIds: [] });
    expect(calls).toHaveLength(0);
  });

  it("marks a whole subtree with one set-based recursive statement bounded by depth", async () => {
    const { tx, calls } = fakeTx();
    await markSubtreeDirty(tx as never, { tenantId: "t1", spaceId: "s1", rootPageId: "root" });
    expect(calls).toHaveLength(1);
    const sql = calls[0].sql;
    expect(sql).toMatch(/WITH RECURSIVE/i);
    expect(sql).toMatch(/index_attempts = 0/i);
    expect(sql).toMatch(/depth < /i);
    expect(sql).toMatch(/deleted_at IS NULL/i);
    expect(calls[0].values).toEqual(expect.arrayContaining(["t1", "s1", "root", KB_SUBTREE_MAX_DEPTH]));
  });

  it("marks every non-trashed page of a space set-based", async () => {
    const { tx, calls } = fakeTx();
    await markSpaceDirty(tx as never, { tenantId: "t1", spaceId: "s1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/WHERE tenant_id = \? AND space_id = \?/);
    expect(calls[0].sql).toMatch(/deleted_at IS NULL/i);
    expect(calls[0].values).toEqual(["t1", "s1"]);
  });
});

describe("markPageDirtyPreservingBackoff (ALY-54 D-02: the mark of an agent save)", () => {
  it("marks only a clean page (index_dirty_at = UTC now, index_attempts = 0) in one tenant scoped statement", async () => {
    const { tx, calls } = fakeTx();
    await markPageDirtyPreservingBackoff(tx as never, { tenantId: "t1", pageIds: ["p1"] });
    expect(calls).toHaveLength(1);
    const sql = calls[0].sql;
    expect(sql).toMatch(/UPDATE kb_pages/i);
    expect(sql).toMatch(/index_dirty_at = \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/i);
    expect(sql).toMatch(/index_attempts = 0/i);
    expect(sql).not.toMatch(/updated_at/i);
    expect(sql).toMatch(/WHERE tenant_id = \? AND id = ANY\(\?::text\[\]\)/);
    expect(calls[0].values).toEqual(["t1", ["p1"]]);
  });

  it("leaves an already dirty page untouched: its index_dirty_at and index_attempts (backoff, attempts cap) survive", async () => {
    const { tx, calls } = fakeTx();
    await markPageDirtyPreservingBackoff(tx as never, { tenantId: "t1", pageIds: ["p1"] });
    // the only rows the statement may write are clean ones: a dirty row is filtered out, never re-stamped
    expect(calls[0].sql).toMatch(/AND index_dirty_at IS NULL\s*$/i);
    expect(calls[0].sql).not.toMatch(/COALESCE|CASE/i);
  });

  it("is a no-op for an empty page list", async () => {
    const { tx, calls } = fakeTx();
    expect(await markPageDirtyPreservingBackoff(tx as never, { tenantId: "t1", pageIds: [] })).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("keeps markPageDirty resetting (the session close, restore and move marks are unchanged)", async () => {
    const { tx, calls } = fakeTx();
    await markPageDirty(tx as never, { tenantId: "t1", pageIds: ["p1"] });
    expect(calls[0].sql).not.toMatch(/index_dirty_at IS NULL/i);
  });
});
