import { evaluateQuota, KbAttachmentQuota } from "../../../../../modules/kb/attachments/attachment-quota.js";
import { attachmentQuotaLockKey, KbAttachmentsRepository } from "../../../../../modules/kb/attachments/attachments.repository.js";
import { pageLockKey } from "../../../../../modules/kb/trash/kb-trash.repository.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const CAPS = { tenantCap: 5 * GIB, personalCap: 500 * MIB };

describe("quota decision (D-126)", () => {
  it("tenant cap is inclusive, personal cap applies to personal pages only", () => {
    expect(evaluateQuota({ ...CAPS, tenantBytes: 5 * GIB - 10, personalBytes: null, additionalBytes: 10 })).toBeNull();
    expect(evaluateQuota({ ...CAPS, tenantBytes: 5 * GIB - 10, personalBytes: null, additionalBytes: 11 })).toBe("tenant");
    expect(evaluateQuota({ ...CAPS, tenantBytes: 0, personalBytes: 500 * MIB - 1, additionalBytes: 1 })).toBeNull();
    expect(evaluateQuota({ ...CAPS, tenantBytes: 0, personalBytes: 500 * MIB - 1, additionalBytes: 2 })).toBe("personal");
    expect(evaluateQuota({ ...CAPS, tenantBytes: 0, personalBytes: null, additionalBytes: 600 * MIB })).toBeNull();
  });
});

describe("KbAttachmentsRepository SQL contract (AC-30, D-126)", () => {
  let tx: { $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let repo: KbAttachmentsRepository;
  beforeEach(() => {
    tx = { $queryRaw: jest.fn().mockResolvedValue([{ bytes: 0, n: 0 }]), $executeRaw: jest.fn().mockResolvedValue(1) };
    repo = new KbAttachmentsRepository({} as never);
  });

  it("the quota lock is a per-tenant transaction advisory lock in its own key family", async () => {
    await repo.lockTenantQuota(tx as never, "t1");
    const q = tx.$executeRaw.mock.calls[0][0];
    expect(flat(q)).toBe("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))");
    expect(q.values).toEqual(["kb:attachment-quota:t1"]);
    expect(attachmentQuotaLockKey("t1")).not.toBe(pageLockKey("t1"));
    expect(attachmentQuotaLockKey("t1").startsWith("kb:attachment-quota:")).toBe(true);
    await repo.setLockTimeout(tx as never, "2s");
    expect(flat(tx.$executeRaw.mock.calls[1][0])).toBe("SELECT set_config('lock_timeout', $1, true)");
  });

  it("tenant bytes: SUM(size_bytes) over every row of the tenant (pending and ready, personal included), no status filter", async () => {
    await repo.sumTenantBytes(tx as never, "t1");
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("SUM(size_bytes)");
    expect(sql).toContain("FROM kb_attachments WHERE tenant_id = $1");
    expect(sql).not.toMatch(/status|kind|deleted_at/);
    expect(q.values).toEqual(["t1"]);
  });

  it("personal bytes: the member's personal space only, tenant scoped, no status or trash filter", async () => {
    await repo.sumPersonalBytes(tx as never, "t1", "u1");
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("s.kind = 'personal' AND s.owner_user_id = $2");
    expect(sql).toContain("a.tenant_id = $1");
    expect(sql).not.toMatch(/a\.status|deleted_at/);
    expect(q.values).toEqual(["t1", "u1"]);
  });

  it("the quota helper locks first, then sums, passing the personal owner only when given", async () => {
    const order: string[] = [];
    const fake = {
      lockTenantQuota: jest.fn(async () => void order.push("lock")),
      sumTenantBytes: jest.fn(async () => (order.push("tenant"), 0)),
      sumPersonalBytes: jest.fn(async () => (order.push("personal"), 0)),
    };
    const quota = new KbAttachmentQuota(fake as never, { values: { tenantAttachmentBytes: 5 * GIB, personalAttachmentBytes: 500 * MIB } } as never);
    await quota.assertWithinQuota({} as never, { tenantId: "t", additionalBytes: 1, personalOwnerUserId: "u" });
    await quota.assertWithinQuota({} as never, { tenantId: "t", additionalBytes: 1, personalOwnerUserId: null });
    expect(order).toEqual(["lock", "tenant", "personal", "lock", "tenant"]);
  });

  it("insert is a pending row with a database-clock expiry; mark ready and delete are conditional on pending, tenant scoped", async () => {
    tx.$queryRaw.mockResolvedValue([
      { id: "a", tenant_id: "t", page_id: "p", status: "pending", mime_type: "image/png", size_bytes: 1, width: null, height: null,
        sha256: null, staging_key: "s", storage_key: null, token_expires_at: new Date(), expired: false, created_by: "u" },
    ]);
    await repo.insertPending(tx as never, {
      id: "a", tenantId: "t", pageId: "p", stagingKey: "s", filename: "f", mimeType: "image/png", sizeBytes: 1, createdBy: "u", tokenTtlSeconds: 900,
    });
    const ins = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(ins).toContain("'pending'::\"KbAttachmentStatus\"");
    expect(ins).toContain("clock_timestamp() AT TIME ZONE 'UTC'");
    expect(ins).toContain("interval '1 second'");

    const prisma = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
    const r = new KbAttachmentsRepository(prisma as never);
    await expect(r.markReady("t", "a", { storageKey: "k", sha256: "h", width: null, height: null })).resolves.toBeNull();
    const upd = flat(prisma.$queryRaw.mock.calls[0][0]);
    expect(upd).toContain("WHERE id = $");
    expect(upd).toContain("AND tenant_id = $");
    expect(upd).toContain("AND status = 'pending'::\"KbAttachmentStatus\"");
    expect(upd).toContain("AND token_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')");
    await expect(r.deletePending("t", "a")).resolves.toBe(false);
    const del = flat(prisma.$executeRaw.mock.calls[0][0]);
    expect(del).toContain("DELETE FROM kb_attachments WHERE id = $1 AND tenant_id = $2 AND status = 'pending'");
  });

  it("page count: ready rows and live pending rows only (tombstones do not count toward the page cap)", async () => {
    await repo.countPageAttachments(tx as never, "t1", "p1");
    const sql = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("status = 'ready'::\"KbAttachmentStatus\" OR token_expires_at > (clock_timestamp()");
  });

  it("creator pending bytes: pending rows of the creator younger than the token lifetime, tombstones included", async () => {
    await repo.sumCreatorPendingBytes(tx as never, "t1", "u1", 7200);
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("created_by = $2 AND status = 'pending'");
    expect(sql).toContain("created_at > (clock_timestamp() AT TIME ZONE 'UTC') - ($3::int * interval '1 second')");
    expect(sql).not.toContain("token_expires_at");
    expect(q.values).toEqual(["t1", "u1", 7200]);
  });

  it("stale cleanup: tenant wide (page first), pending only, older than the token lifetime, bounded, skipping locked rows, tenant scoped", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "a", page_id: "p9" }]);
    await expect(repo.deleteStalePending(tx as never, { tenantId: "t1", pageId: "p1", olderThanSeconds: 7200, limit: 20 })).resolves.toEqual([
      { id: "a", pageId: "p9" },
    ]);
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("WHERE tenant_id = $1 AND status = 'pending'");
    expect(sql).not.toMatch(/WHERE tenant_id = \$1 AND page_id/);
    expect(sql).toContain("created_at <= (clock_timestamp() AT TIME ZONE 'UTC') - ($2::int * interval '1 second')");
    expect(sql).toContain("ORDER BY (page_id = $3) DESC, created_at LIMIT $4 FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("DELETE FROM kb_attachments a USING doomed WHERE a.id = doomed.id AND a.tenant_id = $5");
    expect(sql).toContain("RETURNING a.id, a.page_id");
    expect(q.values).toEqual(["t1", 7200, "p1", 20, "t1"]);
  });

  it("tombstone: updates only the token of a pending row", async () => {
    const prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await new KbAttachmentsRepository(prisma as never).tombstonePending("t1", "a");
    const sql = flat(prisma.$executeRaw.mock.calls[0][0]);
    expect(sql).toContain("UPDATE kb_attachments SET token_expires_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1 AND tenant_id = $2 AND status = 'pending'");
    expect(sql).not.toContain("DELETE");
  });
});
