import { KbUsageRepository } from "../../../../../modules/kb/usage/kb-usage.repository.js";

describe("KbUsageRepository", () => {
  it("converts BigInt aggregates to numbers (JSON serializable), tenant scoped, one statement", async () => {
    const prisma = {
      $queryRaw: jest.fn(async () => [
        {
          space_id: "s-1",
          space_kind: "personal",
          project_key: null,
          owner_user_id: "u-1",
          orphaned: true,
          page_count: 0n,
          trashed_page_count: 0n,
          attachment_count: 2n,
          attachment_bytes: 3_000_000_000n,
        },
      ]),
    };
    const rows = await new KbUsageRepository(prisma as never).aggregate("t-1");
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = (prisma.$queryRaw.mock.calls[0] as any[])[0];
    expect(sql.values.every((v: unknown) => v === "t-1")).toBe(true);
    expect(sql.text).toMatch(/s\.deleted_at IS NULL/);
    expect(rows[0]).toMatchObject({ page_count: 0, trashed_page_count: 0, attachment_count: 2, attachment_bytes: 3_000_000_000 });
    expect(typeof rows[0].attachment_bytes).toBe("number");
    expect(() => JSON.stringify(rows)).not.toThrow();
  });
});
