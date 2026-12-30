import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KbPagesRepository } from "../../../../../modules/kb/pages/kb-pages.repository.js";
import { KbTrashRepository, pageLockKey } from "../../../../../modules/kb/trash/kb-trash.repository.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();

describe("KbTrashRepository SQL contract (AC-22, AC-23, AC-24, kb_core README)", () => {
  let tx: { $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let repo: KbTrashRepository;
  beforeEach(() => {
    tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(1) };
    repo = new KbTrashRepository({} as never);
  });

  it("soft delete is ONE recursive statement, live rows only, depth bounded at 64, one batch id, tenant and space scoped", async () => {
    await repo.softDeleteSubtree(tx as never, { tenantId: "t1", spaceId: "s1", rootId: "r1", actorId: "u1", batchId: "b1" });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const q = tx.$executeRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("WITH RECURSIVE stamp(ts) AS ( SELECT (clock_timestamp() AT TIME ZONE 'UTC') ), subtree(id, lvl)");
    // one timestamp per statement: the volatile clock appears ONCE (in the CTE), the rows read it back
    expect(sql.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    expect(sql).toContain("UPDATE kb_pages SET deleted_at = (SELECT ts FROM stamp), deleted_by = $");
    expect(sql).toContain("delete_batch_id = $");
    expect(sql).toMatch(/c\.deleted_at IS NULL AND s\.lvl < \$\d+/);
    expect(sql).toContain("AND deleted_at IS NULL AND id IN (SELECT id FROM subtree)");
    expect(sql).not.toContain("updated_at");
    expect(q.values).toEqual(expect.arrayContaining(["t1", "s1", "r1", "u1", "b1", 64]));
  });

  it("the soft delete marks the SAME rows for reindexing: index_dirty_at = the statement's UTC stamp, index_attempts = 0 (ALY-54 AC-05)", async () => {
    await repo.softDeleteSubtree(tx as never, { tenantId: "t1", spaceId: "s1", rootId: "r1", actorId: "u1", batchId: "b1" });
    // still ONE statement: the mark is part of the UPDATE that trashes the rows, so it covers exactly them
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = flat(tx.$executeRaw.mock.calls[0][0]);
    expect(sql).toMatch(
      /^WITH RECURSIVE .* UPDATE kb_pages SET deleted_at = \(SELECT ts FROM stamp\), deleted_by = \$\d+, delete_batch_id = \$\d+, index_dirty_at = \(SELECT ts FROM stamp\), index_attempts = 0 WHERE tenant_id = \$\d+ AND space_id = \$\d+ AND deleted_at IS NULL AND id IN \(SELECT id FROM subtree\)$/,
    );
    // the dirty mark reads the same once-evaluated UTC clock as deleted_at (no second clock read)
    expect(sql.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    // indexing state is not an edit
    expect(sql).not.toContain("updated_at");
  });

  it("the batch walk follows only rows of the same delete batch", async () => {
    await repo.collectBatch(tx as never, { tenantId: "t1", spaceId: "s1", rootId: "r1", batchId: "b1" });
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("c.deleted_at IS NOT NULL AND c.delete_batch_id = $");
    expect(sql).toContain("c.tenant_id = $");
  });

  it("restore clears the three stamps and sets parent and position in the same statement as the un-trash", async () => {
    await repo.restoreRoot(tx as never, { tenantId: "t1", spaceId: "s1", pageId: "p1", parentId: null, position: "a5" });
    const sql = flat(tx.$executeRaw.mock.calls[0][0]);
    expect(sql).toContain("SET deleted_at = NULL, deleted_by = NULL, delete_batch_id = NULL, parent_id = $");
    expect(sql).toContain("deleted_at IS NOT NULL");
    await repo.restoreDescendants(tx as never, { tenantId: "t1", spaceId: "s1", ids: ["a"], batchId: "b1" });
    const desc = flat(tx.$executeRaw.mock.calls[1][0]);
    expect(desc).toContain("delete_batch_id = $");
    expect(desc).toContain("id = ANY($");
    await expect(repo.restoreDescendants(tx as never, { tenantId: "t1", spaceId: "s1", ids: [], batchId: "b1" })).resolves.toBe(0);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("the trash list reads batch roots only, newest first, bounded, no content column", async () => {
    await repo.listTrashRoots(tx as never, { tenantId: "t1", spaceId: "s1", limit: 1000 });
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("p.deleted_at IS NOT NULL");
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain("q.delete_batch_id IS NOT DISTINCT FROM p.delete_batch_id");
    expect(sql).toContain("ORDER BY p.deleted_at DESC");
    expect(sql).toContain("LIMIT $");
    expect(sql).not.toContain("content_md");
  });

  it("the page lock key is namespaced and the space try-lock uses the exact key of lockSpaceTree", async () => {
    expect(pageLockKey("p1")).toBe("kb:page:p1");
    await repo.tryLockPage(tx as never, "p1");
    expect(flat(tx.$queryRaw.mock.calls[0][0])).toBe("SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS acquired");
    expect(tx.$queryRaw.mock.calls[0][0].values).toEqual(["kb:page:p1"]);
    await repo.tryLockSpaceTree(tx as never, "s1");
    const tryKey = flat(tx.$queryRaw.mock.calls[1][0]);
    expect(tx.$queryRaw.mock.calls[1][0].values).toEqual(["s1"]);

    const pagesTx = { $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn() };
    await new KbPagesRepository({} as never).lockSpaceTree(pagesTx as never, "s1");
    const blocking = flat(pagesTx.$executeRaw.mock.calls[0][0]);
    expect(tryKey.replace("pg_try_advisory_xact_lock", "").replace(" AS acquired", "")).toContain("hashtextextended($1, 0)");
    expect(blocking).toContain("pg_advisory_xact_lock(hashtextextended($1, 0))");
  });

  it("enables kb.purge as a transaction-local setting (set_config ..., true) and nowhere else in the module", async () => {
    await repo.enablePurgeFlag(tx as never);
    const q = tx.$executeRaw.mock.calls[0][0];
    expect(flat(q)).toBe("SELECT set_config('kb.purge', 'on', true)");

    const root = join(__dirname, "..", "..", "..", "..", "..", "modules", "kb");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith(".ts")) files.push(full);
      }
    };
    walk(root);
    const setters = files.filter((f) => /set_config\(\s*'kb\.purge'/.test(readFileSync(f, "utf8")));
    expect(setters.map((f) => f.slice(root.length + 1))).toEqual(["trash/kb-trash.repository.ts"]);
    // the pages repository contract: never set here
    expect(readFileSync(join(root, "pages", "kb-pages.repository.ts"), "utf8")).not.toMatch(/set_config\('kb\.purge'/);
  });

  it("purge candidate reads: expired and top-most only, retention in bound days, skip list bound, project spaces only", async () => {
    await repo.nextExpiredRoot(tx as never, { retentionDays: 30, skip: ["x"] });
    const root = tx.$queryRaw.mock.calls[0][0];
    const rootSql = flat(root);
    expect(rootSql).toContain("p.deleted_at IS NOT NULL AND p.deleted_at <= ((clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => $1::int))");
    expect(rootSql).toContain("p.id <> ALL($2::text[])");
    expect(rootSql).toContain("NOT EXISTS");
    expect(rootSql).toContain("LIMIT 1");
    expect(root.values).toEqual(expect.arrayContaining([30, ["x"]]));

    await repo.nextExpiredSpace(tx as never, { retentionDays: 30, skip: [] });
    const spaceSql = flat(tx.$queryRaw.mock.calls[1][0]);
    expect(spaceSql).toContain("s.kind = 'project'::\"KbSpaceKind\"");
    expect(spaceSql).toContain("p.deleted_at <=");
    expect(spaceSql).toContain("t.deleted_at <=");
  });

  it("the optional scope and space skip add clauses only when given (production SQL is unchanged)", async () => {
    await repo.nextExpiredRoot(tx as never, { retentionDays: 30, skip: [] });
    const plain = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(plain).not.toContain("p.tenant_id = ANY");
    expect(plain).not.toContain("p.space_id <> ALL");
    await repo.nextExpiredRoot(tx as never, { retentionDays: 30, skip: [], tenantIds: ["t1", "t2"], skipSpaces: ["s1"] });
    const scoped = tx.$queryRaw.mock.calls[1][0];
    expect(flat(scoped)).toContain("AND p.tenant_id = ANY($3::text[]) AND p.space_id <> ALL($4::text[])");
    expect(scoped.values).toEqual(expect.arrayContaining([["t1", "t2"], ["s1"]]));
    await repo.nextExpiredSpace(tx as never, { retentionDays: 30, skip: [] });
    expect(flat(tx.$queryRaw.mock.calls[2][0])).not.toContain("s.tenant_id = ANY");
    await repo.nextExpiredSpace(tx as never, { retentionDays: 30, skip: [], tenantIds: ["t1"] });
    const spaceScoped = tx.$queryRaw.mock.calls[3][0];
    expect(flat(spaceScoped)).toContain("s.tenant_id = ANY($");
    expect(spaceScoped.values).toEqual(expect.arrayContaining([["t1"]]));
  });

  it("the batch-root check of a purge is the trash-list predicate on ONE trashed row of the batch, tenant and space scoped (ALY-158 BR-01)", async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ one: 1 }]).mockResolvedValueOnce([]);
    const args = { tenantId: "t1", spaceId: "s1", pageId: "p1", batchId: "b1" };
    await expect(repo.isBatchRoot(tx as never, args)).resolves.toBe(true);
    await expect(repo.isBatchRoot(tx as never, args)).resolves.toBe(false);
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("WHERE p.tenant_id = $1 AND p.space_id = $2 AND p.id = $3 AND p.deleted_at IS NOT NULL AND p.delete_batch_id = $4");
    // same predicate as listTrashRoots: no trashed parent of the SAME batch
    expect(sql).toContain(
      "AND NOT EXISTS ( SELECT 1 FROM kb_pages q WHERE q.tenant_id = p.tenant_id AND q.id = p.parent_id AND q.deleted_at IS NOT NULL AND q.delete_batch_id IS NOT DISTINCT FROM p.delete_batch_id)",
    );
    expect(sql).not.toContain("content_md");
    expect(q.values).toEqual(["t1", "s1", "p1", "b1"]);
  });

  it("re-parents only TRASHED children of ANOTHER batch whose parent is purged, tenant and space scoped, in one statement (ALY-158 BR-01, D-09)", async () => {
    tx.$executeRaw.mockResolvedValueOnce(2);
    await expect(
      repo.reparentOtherBatchChildren(tx as never, { tenantId: "t1", spaceId: "s1", batchId: "b1", parentIds: ["a", "b"], newParentId: "up" }),
    ).resolves.toBe(2);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const q = tx.$executeRaw.mock.calls[0][0];
    expect(flat(q)).toBe(
      "UPDATE kb_pages SET parent_id = $1 WHERE tenant_id = $2 AND space_id = $3 AND parent_id = ANY($4::text[]) AND deleted_at IS NOT NULL AND delete_batch_id IS DISTINCT FROM $5",
    );
    expect(q.values).toEqual(["up", "t1", "s1", ["a", "b"], "b1"]);
    // the space root as the new parent is a bound NULL, never live rows, nothing without ids
    await repo.reparentOtherBatchChildren(tx as never, { tenantId: "t1", spaceId: "s1", batchId: "b1", parentIds: ["a"], newParentId: null });
    expect(tx.$executeRaw.mock.calls[1][0].values[0]).toBeNull();
    await expect(
      repo.reparentOtherBatchChildren(tx as never, { tenantId: "t1", spaceId: "s1", batchId: "b1", parentIds: [], newParentId: null }),
    ).resolves.toBe(0);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("a purge-now slice walks rows of ONE batch only, deepest first (the root last), bounded, tenant and space scoped (ALY-158 BR-05)", async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ id: "c", lvl: 2 }, { id: "r", lvl: 1 }]);
    await expect(
      repo.collectBatchSlice(tx as never, { tenantId: "t1", spaceId: "s1", rootId: "r", batchId: "b1", limit: 500 }),
    ).resolves.toEqual([{ id: "c", lvl: 2 }, { id: "r", lvl: 1 }]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("SELECT p.id, 1 FROM kb_pages p WHERE p.tenant_id = $1 AND p.space_id = $2 AND p.id = $3");
    // the walk of collectBatch: trashed rows of the SAME batch only (a child of another batch stops it)
    expect(sql).toContain("WHERE c.tenant_id = $4 AND c.space_id = $5 AND c.deleted_at IS NOT NULL AND c.delete_batch_id = $6 AND b.lvl < $7");
    expect(sql).toMatch(/SELECT id, lvl::int AS lvl FROM batch ORDER BY lvl DESC, id LIMIT \$8$/);
    expect(sql).not.toContain("content_md");
    expect(q.values).toEqual(["t1", "s1", "r", "t1", "s1", "b1", 64, 500]);
  });

  it("purge slices are deepest first, closed under descendants, bounded and tenant scoped; page delete is one statement", async () => {
    await repo.collectSubtreeSlice(tx as never, { tenantId: "t1", spaceId: "s1", rootId: "r", limit: 500 });
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("ORDER BY lvl DESC, id LIMIT $");
    expect(sql).toContain("c.tenant_id = $");
    await repo.deletePages(tx as never, { tenantId: "t1", spaceId: "s1", ids: ["a", "b"], trashedOnly: true });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(flat(tx.$executeRaw.mock.calls[0][0])).toContain("DELETE FROM kb_pages WHERE tenant_id = $1 AND space_id = $2 AND id = ANY($3::text[]) AND deleted_at IS NOT NULL");
    await repo.deletePages(tx as never, { tenantId: "t1", spaceId: "s1", ids: ["a"], trashedOnly: false });
    expect(flat(tx.$executeRaw.mock.calls[1][0])).not.toContain("deleted_at IS NOT NULL");
  });
});
