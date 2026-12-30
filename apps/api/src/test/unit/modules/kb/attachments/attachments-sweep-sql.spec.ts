import { KbAttachmentsRepository } from "../../../../../modules/kb/attachments/attachments.repository.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();

describe("KbAttachmentsRepository sweeper and download SQL contract (AC-32, AC-33, AC-55)", () => {
  let tx: { $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let repo: KbAttachmentsRepository;
  beforeEach(() => {
    tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
    repo = new KbAttachmentsRepository({ $queryRaw: tx.$queryRaw, $executeRaw: tx.$executeRaw } as never);
  });

  it("orphan candidates: a PREFILTER only (no content scan in SQL), live page not edited within the age, no recent version, keyset", async () => {
    await repo.pickOrphanCandidates(tx as never, { after: { createdAt: "2026-01-01 00:00:00.123456", id: "x" }, limit: 100, ageSeconds: 30 * 86400 });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).not.toMatch(/\bLIKE\b|\bILIKE\b|strpos|lower\(|position\(|content_md/i);
    expect(sql).toContain("a.status = 'ready'");
    expect(sql).toContain("p.deleted_at IS NULL");
    expect(sql).toContain("p.updated_at <=");
    expect(sql).toContain("NOT EXISTS ( SELECT 1 FROM kb_page_versions v WHERE v.page_id = a.page_id AND v.tenant_id = a.tenant_id AND v.last_save_at >");
    expect(sql).toContain("(a.created_at, a.id) > ($");
    expect(sql).toContain("a.created_at::text AS created_at_text");
    expect(sql).toContain("ORDER BY a.created_at, a.id LIMIT $");
    expect(sql).not.toMatch(/DELETE|UPDATE|FOR UPDATE/);
    expect(q.values).toContain("2026-01-01 00:00:00.123456");
    expect(tx.$executeRaw.mock.calls[0][0].values).toEqual(["15s"]); // statement_timeout first
  });

  it("orphan candidates tenant restriction is a bound array on the row's own tenant column", async () => {
    await repo.pickOrphanCandidates(tx as never, { after: null, limit: 5, ageSeconds: 10, tenantIds: ["t1"] });
    const q = tx.$queryRaw.mock.calls[0][0];
    expect(flat(q)).toContain("AND a.tenant_id = ANY($");
    expect(flat(q)).not.toContain("(a.created_at, a.id) >");
    expect(q.values).toContainEqual(["t1"]);
  });

  it("orphan delete re-checks the prefilter, pairs id with tenant, locks rows and skips held ones; empty input is a no-op", async () => {
    await repo.deleteOrphanRows(tx as never, { rows: [{ id: "a", tenantId: "t1" }], ageSeconds: 30 * 86400 });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("unnest($1::text[]) AS id, unnest($2::text[]) AS tenant_id");
    expect(sql).toContain("c.id = a.id AND c.tenant_id = a.tenant_id");
    expect(sql).toContain("p.deleted_at IS NULL");
    expect(sql).toContain("p.updated_at <=");
    expect(sql).toContain("v.last_save_at >");
    expect(sql).toContain("FOR UPDATE OF a SKIP LOCKED FOR SHARE OF p SKIP LOCKED");
    expect(sql).toContain("DELETE FROM kb_attachments a USING cand WHERE a.id = cand.id AND a.tenant_id = cand.tenant_id");
    tx.$queryRaw.mockClear();
    await repo.deleteOrphanRows(tx as never, { rows: [], ageSeconds: 1 });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("content loaders are tenant and page scoped; versions are read by version order in chunks", async () => {
    await repo.loadPageContent("t1", "p1");
    let q = tx.$queryRaw.mock.calls[0][0];
    expect(flat(q)).toBe("SELECT content_md FROM kb_pages WHERE id = $1 AND tenant_id = $2");
    expect(q.values).toEqual(["p1", "t1"]);
    await repo.listVersionContents("t1", "p1", { afterVersion: 3, limit: 20 });
    q = tx.$queryRaw.mock.calls[1][0];
    expect(flat(q)).toContain("WHERE tenant_id = $1 AND page_id = $2 AND version > $3 ORDER BY version LIMIT $4");
    expect(q.values).toEqual(["t1", "p1", 3, 20]);
  });

  it("pending pick: pending only, aged, keyset by id, bounded, rows held by others skipped", async () => {
    await repo.pickPendingForSweep(tx as never, { after: "", limit: 200, objectAgeSeconds: 3600, rowAgeSeconds: 7200 });
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("id > $");
    expect(sql).toContain("ORDER BY id LIMIT $");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("AS row_expired");
  });

  it("expired pending delete re-checks status and age in the statement, pairs id with its tenant", async () => {
    await repo.deleteExpiredPending(tx as never, { rows: [{ id: "a", tenantId: "t1" }, { id: "b", tenantId: "t2" }], rowAgeSeconds: 7200 });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("unnest($1::text[]) AS id, unnest($2::text[]) AS tenant_id");
    expect(sql).toContain("c.id = a.id AND c.tenant_id = a.tenant_id");
    expect(sql).toContain("a.status = 'pending'");
    expect(sql).toContain("FOR UPDATE OF a SKIP LOCKED");
    expect(q.values.slice(0, 2)).toEqual([["a", "b"], ["t1", "t2"]]);
    tx.$queryRaw.mockClear();
    await repo.deleteExpiredPending(tx as never, { rows: [], rowAgeSeconds: 7200 });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("ready staging pick: ready only, window of ages, no write", async () => {
    await repo.pickReadyForStagingSweep(tx as never, { after: "", limit: 10, minAgeSeconds: 3600, maxAgeSeconds: 10800 });
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("status = 'ready'");
    expect(sql).toContain("created_at <=");
    expect(sql).toContain("created_at > ");
    expect(sql).not.toMatch(/DELETE|UPDATE/);
  });

  it("batch lookup is tenant and page scoped; delete of a ready row never touches a pending one", async () => {
    await repo.findOfPage("t1", "p1", ["a", "b"]);
    const q = tx.$queryRaw.mock.calls[0][0];
    expect(flat(q)).toContain("WHERE tenant_id = $");
    expect(flat(q)).toContain("page_id = $");
    expect(flat(q)).toContain("id = ANY($");
    expect(q.values).toEqual(["t1", "p1", ["a", "b"]]);
    tx.$queryRaw.mockClear();
    expect(await repo.findOfPage("t1", "p1", [])).toEqual([]);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    await repo.deleteReady("t1", "a");
    expect(flat(tx.$queryRaw.mock.calls[0][0])).toContain("status = 'ready'");
  });
});
