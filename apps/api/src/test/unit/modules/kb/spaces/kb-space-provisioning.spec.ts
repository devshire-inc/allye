import {
  ensureCompanySpace,
  ensurePersonalSpace,
  ensureProjectSpace,
  ensureReadableProjectSpaces,
  markProjectSpaceReindex,
} from "../../../../../modules/kb/spaces/kb-space-provisioning.js";

const squash = (s: string) => s.replace(/\s+/g, " ");

type Row = { id: string; orphaned_at: Date | null };

/**
 * Fake client: `$queryRaw` answers from a queue of row sets (the last one repeats); every statement
 * is recorded. Behavior is asserted through what was issued and returned, not through SQL text.
 */
function fakeDb(...answers: Row[][]) {
  const calls: Array<{ kind: "execute" | "query"; text: string; values: unknown[] }> = [];
  let i = 0;
  const db = {
    $executeRaw: jest.fn(async (sql: any) => {
      calls.push({ kind: "execute", text: squash(sql.text), values: sql.values });
      return 1;
    }),
    $queryRaw: jest.fn(async (sql: any) => {
      calls.push({ kind: "query", text: squash(sql.text), values: sql.values });
      const rows = answers[Math.min(i, answers.length - 1)] ?? [];
      i += 1;
      return rows;
    }),
  };
  return { db: db as any, calls };
}

const winner: Row = { id: "space-1", orphaned_at: null };

describe("ensureCompanySpace", () => {
  it("reads first and inserts nothing when the space exists (no write on a read path)", async () => {
    const { db } = fakeDb([winner]);
    await expect(ensureCompanySpace(db, "tenant-1")).resolves.toEqual({ id: "space-1", orphanedAt: null });
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("creates the missing space once, then returns the row read back (the winner of a race)", async () => {
    const { db, calls } = fakeDb([], [{ id: "space-race-winner", orphaned_at: null }]);
    const ref = await ensureCompanySpace(db, "tenant-1");
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(ref).toEqual({ id: "space-race-winner", orphanedAt: null });
    expect(calls.map((c) => c.kind)).toEqual(["query", "execute", "query"]);
    expect(calls[1].values).toContain("tenant-1");
  });

  it("returns null when the tenant does not exist", async () => {
    const { db } = fakeDb([]);
    await expect(ensureCompanySpace(db, "ghost")).resolves.toBeNull();
  });

  it("the read-back is deterministic and tenant scoped", async () => {
    const { db, calls } = fakeDb([], [winner]);
    await ensureCompanySpace(db, "tenant-1");
    const readBack = calls[2];
    expect(readBack.text).toMatch(/ORDER BY created_at, id LIMIT 1/);
    expect(readBack.values).toContain("tenant-1");
  });
});

describe("ensureProjectSpace", () => {
  it("issues one insert and reads back the row; a conflict is not an error", async () => {
    const { db, calls } = fakeDb([winner]);
    const first = await ensureProjectSpace(db, { tenantId: "tenant-1", projectId: "proj-1" });
    const second = await ensureProjectSpace(db, { tenantId: "tenant-1", projectId: "proj-1" });
    expect(first).toEqual(second);
    expect(calls.filter((c) => c.kind === "execute")).toHaveLength(2);
    expect(calls[0].values).toEqual(expect.arrayContaining(["tenant-1", "proj-1"]));
  });

  it("a conflicting statement never uses an explicit conflict target (db push databases have no partial index)", async () => {
    const { db, calls } = fakeDb([winner]);
    await ensureProjectSpace(db, { tenantId: "tenant-1", projectId: "proj-1" });
    expect(calls[0].text).not.toMatch(/ON CONFLICT \(/);
    expect(calls[0].text).toContain("ON CONFLICT DO NOTHING");
  });

  it("returns null for a project that is not live in the tenant", async () => {
    const { db } = fakeDb([]);
    await expect(ensureProjectSpace(db, { tenantId: "tenant-1", projectId: "gone" })).resolves.toBeNull();
  });
});

describe("ensureReadableProjectSpaces", () => {
  const principal = (over: Record<string, unknown> = {}) => ({
    userId: "u1",
    tenantId: "tenant-1",
    teamIds: ["team-1"],
    permissions: new Set<string>(["projects:manage", "documentation_items:select"]),
    active: true,
    ...over,
  });

  it("issues one tenant-scoped set-based insert for the caller's readable projects", async () => {
    const { db, calls } = fakeDb();
    await ensureReadableProjectSpaces(db, principal() as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].values).toEqual(expect.arrayContaining(["tenant-1", true, ["team-1"]]));
  });

  it("takes unique-index waits in a stable order (ORDER BY p.id)", async () => {
    const { db, calls } = fakeDb();
    await ensureReadableProjectSpaces(db, principal({ permissions: new Set(["documentation_items:select"]) }) as any);
    expect(calls[0].text).toContain("ORDER BY p.id");
  });

  it("skips the query when the role holds neither documentation_items:select nor manage", async () => {
    const { db } = fakeDb();
    await expect(
      ensureReadableProjectSpaces(db, principal({ permissions: new Set(["projects:manage"]) }) as any),
    ).resolves.toBe(0);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("does nothing for an inactive principal", async () => {
    const { db } = fakeDb();
    await expect(ensureReadableProjectSpaces(db, principal({ active: false }) as any)).resolves.toBe(0);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("ensurePersonalSpace", () => {
  it("creates idempotently and returns the single row", async () => {
    const { db, calls } = fakeDb([winner]);
    const ref = await ensurePersonalSpace(db, { tenantId: "tenant-1", ownerUserId: "user-1" });
    expect(ref).toEqual({ id: "space-1", orphanedAt: null });
    expect(calls[0].values).toEqual(expect.arrayContaining(["tenant-1", "user-1"]));
    expect(calls[0].text).not.toMatch(/ON CONFLICT \(/);
  });

  it("surfaces an orphaned space as-is: it is never un-orphaned or recreated", async () => {
    const orphanedAt = new Date("2026-10-01T00:00:00Z");
    const { db, calls } = fakeDb([{ id: "space-9", orphaned_at: orphanedAt }]);
    const ref = await ensurePersonalSpace(db, { tenantId: "tenant-1", ownerUserId: "user-1" });
    expect(ref).toEqual({ id: "space-9", orphanedAt });
    expect(calls.map((c) => c.text).join(" ")).not.toMatch(/UPDATE|DELETE|DO UPDATE/);
  });
});

describe("markProjectSpaceReindex (AC-56)", () => {
  it("locks the space tree (lock_timeout first), then marks the live pages in one set-based statement", async () => {
    const { db, calls } = fakeDb([{ id: "space-1", orphaned_at: null }]);
    await markProjectSpaceReindex(db, { tenantId: "tenant-1", projectId: "proj-1" });
    expect(calls.map((c) => c.kind)).toEqual(["query", "execute", "execute", "execute"]);
    expect(calls[0].text).toContain("FROM kb_spaces");
    expect(calls[0].values).toEqual(expect.arrayContaining(["tenant-1", "proj-1"]));
    expect(calls[1].text).toContain("set_config('lock_timeout'");
    expect(calls[2].text).toContain("pg_advisory_xact_lock(hashtextextended(");
    expect(calls[2].values).toEqual(["space-1"]);
    const update = calls[3];
    expect(update.values).toEqual(expect.arrayContaining(["tenant-1", "proj-1"]));
    expect(update.text).toContain("index_dirty_at = (clock_timestamp() AT TIME ZONE 'UTC'), index_attempts = 0");
    expect(update.text).not.toMatch(/index_dirty_at = now\(\)/);
    expect(update.text).toContain("deleted_at IS NULL");
  });

  it("does nothing (no lock, no update) when the project has no space yet", async () => {
    const { db, calls } = fakeDb([]);
    await expect(markProjectSpaceReindex(db, { tenantId: "tenant-1", projectId: "proj-1" })).resolves.toBe(0);
    expect(calls).toHaveLength(1);
  });

  it.each([["55P03"], ["40P01"]])("a %s from the lock or the update aborts as the content-free 429 contention", async (code) => {
    const { db } = fakeDb([{ id: "space-1", orphaned_at: null }]);
    db.$executeRaw.mockImplementationOnce(async () => 1).mockImplementationOnce(async () => {
      throw { code: "P2010", meta: { code } };
    });
    await expect(markProjectSpaceReindex(db, { tenantId: "tenant-1", projectId: "proj-1" })).rejects.toMatchObject({
      status: 429,
    });
  });

  it("any other database error propagates unchanged", async () => {
    const { db } = fakeDb([{ id: "space-1", orphaned_at: null }]);
    const boom = new Error("boom");
    db.$executeRaw.mockRejectedValueOnce(boom);
    await expect(markProjectSpaceReindex(db, { tenantId: "tenant-1", projectId: "proj-1" })).rejects.toBe(boom);
  });
});
