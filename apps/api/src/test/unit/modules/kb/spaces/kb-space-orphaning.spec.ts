import { orphanPersonalSpacesInTx } from "../../../../../modules/kb/spaces/kb-space-orphaning.js";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function fakeTx(count = 1) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const tx = {
    $executeRaw: jest.fn(async (sql: any) => {
      calls.push({ text: squash(sql.text), values: sql.values });
      return count;
    }),
    $queryRaw: jest.fn(),
  };
  return { tx: tx as any, calls };
}

describe("orphanPersonalSpacesInTx (BR-15, AC-57)", () => {
  it("issues one set-based UPDATE filtered by tenant, owner and kind personal, never by id", async () => {
    const { tx, calls } = fakeTx(2);
    const n = await orphanPersonalSpacesInTx(tx, { tenantId: "t-1", userId: "u-1" });
    expect(n).toBe(2);
    expect(calls).toHaveLength(1);
    const { text, values } = calls[0];
    expect(text).toMatch(/^UPDATE "?kb_spaces"? SET/);
    expect(text).toMatch(/tenant_id = \$1/);
    expect(text).toMatch(/owner_user_id = \$2/);
    expect(text).toMatch(/kind = 'personal'/);
    expect(text).toMatch(/orphaned_at IS NULL/);
    expect(values).toEqual(["t-1", "u-1"]);
    expect(text).not.toMatch(/\bid\s*=/);
  });

  it("is idempotent: keeps an earlier orphaned_at and never clears or touches content", async () => {
    const { tx, calls } = fakeTx();
    await orphanPersonalSpacesInTx(tx, { tenantId: "t-1", userId: "u-1" });
    const { text } = calls[0];
    expect(text).toMatch(/orphaned_at = COALESCE\(orphaned_at, \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)\)/);
    expect(text).not.toMatch(/orphaned_at = NULL/i);
    expect(text).not.toMatch(/DELETE|deleted_at|kb_pages|kb_attachments/i);
  });

  it("refuses an empty tenant or user without issuing SQL (fail closed against a wide update)", async () => {
    const { tx } = fakeTx();
    await expect(orphanPersonalSpacesInTx(tx, { tenantId: "", userId: "u" })).rejects.toThrow();
    await expect(orphanPersonalSpacesInTx(tx, { tenantId: "t", userId: "" })).rejects.toThrow();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});
