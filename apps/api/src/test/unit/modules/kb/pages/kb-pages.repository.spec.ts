import { KbPagesRepository } from "../../../../../modules/kb/pages/kb-pages.repository.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();

describe("KbPagesRepository (SQL contract of the kb_core README)", () => {
  let prisma: { $queryRaw: jest.Mock; $executeRaw: jest.Mock; $transaction: jest.Mock };
  let repository: KbPagesRepository;

  beforeEach(() => {
    prisma = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(1), $transaction: jest.fn() };
    repository = new KbPagesRepository(prisma as any);
  });

  it("takes the space-tree lock as the transaction advisory lock on hashtextextended(space_id, 0)", async () => {
    const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn().mockResolvedValue(1) };
    await repository.lockSpaceTree(tx as any, "space-1");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(flat(tx.$executeRaw.mock.calls[0][0])).toBe("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))");
    expect(tx.$executeRaw.mock.calls[0][0].values).toEqual(["space-1"]);
  });

  it("bounds every later lock wait with a transaction-local lock_timeout", async () => {
    const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn().mockResolvedValue(1) };
    await repository.setLockTimeout(tx as any);
    expect(flat(tx.$executeRaw.mock.calls[0][0])).toBe("SELECT set_config('lock_timeout', $1, true)");
    expect(tx.$executeRaw.mock.calls[0][0].values).toEqual(["2s"]);
  });

  it("reads the personal space row without the readable filter and ensures through the caller's client", async () => {
    await repository.findPersonalSpace("t1", "u1");
    const sql = flat(prisma.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("s.kind = 'personal'");
    expect(sql).toContain("s.owner_user_id = $");
    expect(sql).not.toContain("orphaned_at IS NULL");
  });

  it("looks a page up in ONE tenant scoped query, exact match by id or by short id", async () => {
    await repository.findPage("t1", { id: "p1" });
    await repository.findPage("t1", { shortId: "k7Xp3mQ9ab" }, { includeContent: true });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    const [byId, byShort] = prisma.$queryRaw.mock.calls.map((c) => c[0]);
    expect(flat(byId)).toContain("pg.tenant_id = $");
    expect(flat(byId)).toContain("pg.id = $");
    expect(flat(byId)).not.toContain("pg.content_md,");
    expect(byId.values).toEqual(["t1", "p1"]);
    expect(flat(byShort)).toContain("pg.short_id = $");
    expect(flat(byShort)).toContain("pg.content_md");
    expect(flat(byShort)).not.toMatch(/lower\(|ilike/i);
    expect(byShort.values).toEqual(["t1", "k7Xp3mQ9ab"]);
  });

  describe("copy source of a page read (ALY-54 AC-06)", () => {
    const reader = { userId: "u9", tenantId: "t1", teamIds: ["team-7"], permissions: new Set(["documentation_items:select"]), active: true };
    const joinRow = (over: Record<string, unknown> = {}) => ({
      id: "p1", tenant_id: "t1", space_id: "s1", parent_id: null, position: "a0", short_id: "k7Xp3mQ9ab", title: "Copy",
      content_md: "x", version: 1, revision: 1, deleted_at: null, created_by: "u1", created_at: new Date(), updated_by: "u1",
      updated_at: new Date(), space_kind: "company", space_project_id: null, space_owner_user_id: null, space_orphaned_at: null,
      space_deleted_at: null, project_key: null, project_name: null, project_team_id: null, project_status: null,
      project_deleted: false, team_deleted: false, ...over,
    });

    it("reads the latest copied_from source in the SAME statement, live and readable by the reader in SQL", async () => {
      await repository.findPage("t1", { id: "p1" }, { includeContent: true, copiedFromReadableBy: reader });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const query = prisma.$queryRaw.mock.calls[0][0];
      const sql = flat(query);
      expect(sql).toContain("LEFT JOIN LATERAL");
      expect(sql).toMatch(/e\.page_id = pg\.id AND e\.type = 'copied_from' ORDER BY e\.at DESC, e\.id DESC LIMIT 1/);
      expect(sql).toContain("src.tenant_id = pg.tenant_id");
      expect(sql).toContain("src.deleted_at IS NULL");
      // The reader's predicate (readableSpacesWhere) is bound here: owner, membership, tenant.
      expect(sql).toContain("-- rule:owner");
      expect(sql).toContain("-- rule:member");
      expect(query.values).toEqual(expect.arrayContaining(["t1", "p1", "u9", ["team-7"]]));
      // Only the addressing of the source is selected, never its id.
      expect(sql).toContain("cf.short_id AS copied_from_short_id");
      expect(sql).not.toMatch(/src\.id\s*(AS|,)/);
    });

    it("maps the source, null when none was found for the reader, and leaves the key out when not asked", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        joinRow({ copied_from_short_id: "Src2345678", copied_from_title: "Runbook", copied_from_space_kind: "project", copied_from_project_key: "ALY" }),
      ]);
      const copy = await repository.findPage("t1", { id: "p1" }, { copiedFromReadableBy: reader });
      expect(copy?.copiedFrom).toEqual({ shortId: "Src2345678", title: "Runbook", spaceKind: "project", projectKey: "ALY" });

      prisma.$queryRaw.mockResolvedValueOnce([
        joinRow({ copied_from_short_id: null, copied_from_title: null, copied_from_space_kind: null, copied_from_project_key: null }),
      ]);
      const hidden = await repository.findPage("t1", { id: "p1" }, { copiedFromReadableBy: reader });
      expect(hidden?.copiedFrom).toBeNull();

      prisma.$queryRaw.mockResolvedValueOnce([joinRow()]);
      const other = await repository.findPage("t1", { id: "p1" });
      expect(other && "copiedFrom" in other).toBe(false);
      expect(flat(prisma.$queryRaw.mock.calls[2][0])).not.toContain("kb_page_events");
    });
  });

  it("inserts with a bare ON CONFLICT DO NOTHING and tells a short id collision from another conflict", async () => {
    const page = {
      id: "p1", tenantId: "t1", spaceId: "s1", parentId: null, position: "a0", shortId: "k7Xp3mQ9ab", title: "T", contentMd: "", actorId: "u1",
    };
    const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
    tx.$queryRaw.mockResolvedValueOnce([{ created_at: new Date(), updated_at: new Date() }]);
    await expect(repository.insertPage(tx as any, page)).resolves.toMatchObject({ createdAt: expect.any(Date) });
    const insert = flat(tx.$queryRaw.mock.calls[0][0]);
    expect(insert).toContain("ON CONFLICT DO NOTHING RETURNING");
    expect(insert).not.toMatch(/ON CONFLICT \(/);

    tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ one: 1 }]);
    await expect(repository.insertPage(tx as any, page)).resolves.toBeNull();
    tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(repository.insertPage(tx as any, page)).rejects.toThrow("kb page insert conflict");
  });

  it("lists the tree with one recursive statement, tenant and space scoped, bytewise ordered, no content column", async () => {
    await repository.listTree(prisma as any, { tenantId: "t1", spaceId: "s1", parentId: null, depth: 8 });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = flat(prisma.$queryRaw.mock.calls[0][0]);
    expect(sql).toContain("WITH RECURSIVE tree");
    expect(sql).toContain('ORDER BY t.lvl, t.parent_id NULLS FIRST, t.position COLLATE "C", t.id');
    expect(sql).not.toContain("content_md");
    expect(sql).toContain("deleted_at IS NULL");
    expect((sql.match(/tenant_id = \$/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("walks ancestors with a bounded recursive CTE", async () => {
    await repository.depthOf(prisma as any, "t1", "p1");
    const call = prisma.$queryRaw.mock.calls[0][0];
    expect(flat(call)).toContain("WITH RECURSIVE chain");
    expect(call.values).toContain(64);
  });
  describe("move and rebalance SQL (ALY-42.8)", () => {
    const txOf = () => ({ $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(2) });

    it("a move writes parent and position only: never updated_at, updated_by, version or revision", async () => {
      const tx = txOf();
      tx.$executeRaw.mockResolvedValue(1);
      await expect(repository.setParentAndPosition(tx as any, { tenantId: "t1", pageId: "p1", parentId: null, position: "a1" })).resolves.toBe(true);
      const sql = flat(tx.$executeRaw.mock.calls[0][0]);
      expect(sql).toBe("UPDATE kb_pages SET parent_id = $1, position = $2 WHERE tenant_id = $3 AND id = $4 AND deleted_at IS NULL");
    });

    it("a rebalance runs two UPDATEs (temporary then final values), tenant and space scoped, never touching updated_at", async () => {
      const tx = txOf();
      const steps = [
        { id: "x", temporary: "!00000000", final: "a0" },
        { id: "y", temporary: "!00000001", final: "a1" },
      ];
      await repository.renumberSiblings(tx as any, { tenantId: "t1", spaceId: "s1", steps });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      const [phase1, phase2] = tx.$executeRaw.mock.calls.map((c) => c[0]);
      for (const call of [phase1, phase2]) {
        const sql = flat(call);
        expect(sql).toContain("UPDATE kb_pages p SET position = v.pos");
        expect(sql).toContain("p.tenant_id = $");
        expect(sql).toContain("p.space_id = $");
        expect(sql).not.toContain("updated_at");
      }
      expect(phase1.values).toContainEqual(["!00000000", "!00000001"]);
      expect(phase2.values).toContainEqual(["a0", "a1"]);
    });

    it("a rebalance whose row count differs from the plan is thrown for the transaction retry", async () => {
      const tx = txOf();
      tx.$executeRaw.mockResolvedValue(1);
      await expect(
        repository.renumberSiblings(tx as any, {
          tenantId: "t1",
          spaceId: "s1",
          steps: [
            { id: "x", temporary: "!0", final: "a0" },
            { id: "y", temporary: "!1", final: "a1" },
          ],
        }),
      ).rejects.toThrow("kb page insert conflict");
    });

    it("locks the page row FOR NO KEY UPDATE and orders siblings bytewise", async () => {
      const tx = txOf();
      await repository.lockPageForMove(tx as any, "t1", "p1");
      expect(flat(tx.$queryRaw.mock.calls[0][0])).toMatch(/WHERE tenant_id = \$1 AND id = \$2 FOR NO KEY UPDATE$/);
      await repository.listSiblingIds(tx as any, "t1", "s1", "parent");
      const siblings = flat(tx.$queryRaw.mock.calls[1][0]);
      expect(siblings).toContain('ORDER BY position COLLATE "C", id');
      expect(siblings).toContain("deleted_at IS NULL");
    });

    it("walks the ancestors and the subtree height with bounded recursive CTEs", async () => {
      const tx = txOf();
      tx.$queryRaw.mockResolvedValueOnce([{ depth: 3, contains: true }]).mockResolvedValueOnce([{ height: 4 }]);
      await expect(repository.ancestry(tx as any, "t1", "parent", "moved")).resolves.toEqual({ depth: 3, contains: true });
      await expect(repository.subtreeHeight(tx as any, "t1", "s1", "moved")).resolves.toBe(4);
      const [chain, subtree] = tx.$queryRaw.mock.calls.map((c) => c[0]);
      expect(flat(chain)).toContain("WITH RECURSIVE chain");
      expect(chain.values).toContain(64);
      expect(flat(subtree)).toContain("WITH RECURSIVE subtree");
      expect(flat(subtree)).toContain("c.deleted_at IS NULL");
      expect(subtree.values).toContain(64);
    });

    it("leaves the moved page out of a neighbour query", async () => {
      const tx = txOf();
      await repository.neighborPosition(tx as any, "t1", "s1", null, "a1", "above", "moved");
      const call = tx.$queryRaw.mock.calls[0][0];
      expect(flat(call)).toContain("id <> $");
      expect(call.values).toContain("moved");
    });

    it("an event of a move carries the parent the page left", async () => {
      const tx = txOf();
      await repository.insertEvent(tx as any, {
        id: "e1", tenantId: "t1", pageId: "p1", type: "moved", actorId: "u1", source: "human", fromParentId: "a", toParentId: "b", version: 1,
      });
      const call = tx.$executeRaw.mock.calls[0][0];
      expect(flat(call)).toContain("from_parent_id, to_parent_id");
      expect(call.values).toEqual(expect.arrayContaining(["a", "b"]));
    });
  });
});
