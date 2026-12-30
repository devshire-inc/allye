import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbMoveService } from "../../../../modules/kb/move/move.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { describeKbDb as describeDb, failIfKbObjectMissing, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * Move and reorder on a real PostgreSQL (CI only, skipped without OAUTH_DATABASE_URL). The CI
 * database may come from `prisma db push`, so the partial unique indexes and triggers of the
 * kb_core migration can be absent: assertions that need them check first.
 */
describeDb("kb page move and rebalance on PostgreSQL (BR-06, AC-18, AC-19)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let repository: KbPagesRepository;
  let pages: KbPagesService;
  let moves: KbMoveService;
  const tenant = randomUUID();
  const actor = randomUUID();
  const spaceId = randomUUID();
  const otherSpaceId = randomUUID();
  const principalOf = (userId: string): KbPrincipal => ({
    userId,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  });
  const sourceOf = (userId: string) => buildSourceContext({ user: { userId, tenantId: tenant, teamIds: [] } });

  const create = (over: Record<string, unknown> = {}, space = spaceId) =>
    pages.create(principalOf(actor), sourceOf(actor), { space, title: "Page", ...over } as never);
  const move = (id: string, body: Record<string, unknown>, userId = actor) =>
    moves.move(principalOf(userId), sourceOf(userId), id, body as never);
  const row = (id: string) => prisma.kbPage.findUniqueOrThrow({ where: { id } });
  const childrenOf = async (parentId: string | null) =>
    (
      await prisma.kbPage.findMany({
        where: { tenant_id: tenant, space_id: spaceId, parent_id: parentId, deleted_at: null },
        select: { id: true, position: true },
      })
    )
      .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0))
      .map((r) => r.id);
  async function indexExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = ${name}`;
    return (rows[0]?.n ?? 0) > 0;
  }
  /**
   * The kb-db harness (ALY-42.16) applies the partial indexes and triggers of the kb_core migration to the
   * `prisma db push` database before the suite runs, so a missing object is a failure in CI.
   */
  function notApplicable(reason: string): void {
    failIfKbObjectMissing(reason);
  }
  async function triggerExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = ${name}`;
    return (rows[0]?.n ?? 0) > 0;
  }
  const code = (error: unknown) => (error as { getResponse?: () => { code?: string; details?: { rule?: string } } }).getResponse?.();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    repository = new KbPagesRepository(prisma);
    const resolver = new KbPageResolver(repository);
    const hooks = new KbSaveHookRegistry();
    const missionRefs = { withMissionRef: async (source: unknown) => source } as never;
    pages = new KbPagesService(repository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    moves = new KbMoveService(repository, resolver, hooks, missionRefs, relaxedRateLimiter(), relaxedLimitsConfig());
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    // a second space of the same tenant would break the one-company-space index: use a project-less
    // personal space of another owner instead
    await prisma.kbSpace.create({ data: { id: otherSpaceId, tenant_id: tenant, kind: "personal", owner_user_id: actor } });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
    });
    await moduleRef?.close();
  }, 120_000);

  it("moves under a parent, reorders among siblings, and leaves updated_at, revision and version alone", async () => {
    const parent = await create({ title: "P" });
    const a = await create({ title: "a", parent: parent.id });
    const b = await create({ title: "b", parent: parent.id });
    const c = await create({ title: "c", parent: parent.id });
    const loose = await create({ title: "loose" });
    const before = await row(loose.id);
    await new Promise((r) => setTimeout(r, 15));

    const result = await move(loose.id, { parent: parent.id, after: a.id });
    expect(result).toEqual({ id: loose.id, revision: 1, version: 1, updated_at: before.updated_at.toISOString() });
    expect(await childrenOf(parent.id)).toEqual([a.id, loose.id, b.id, c.id]);
    const after = await row(loose.id);
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
    expect(after.updated_by).toBe(before.updated_by);
    expect(after.short_id).toBe(before.short_id);
    expect(after.index_dirty_at).not.toBeNull();

    await move(c.id, { parent: parent.id, before: a.id });
    expect(await childrenOf(parent.id)).toEqual([c.id, a.id, loose.id, b.id]);
    const events = await prisma.kbPageEvent.findMany({ where: { page_id: loose.id, type: "moved" } });
    expect(events).toMatchObject([{ from_parent_id: null, to_parent_id: parent.id, actor_id: actor, source: "human" }]);
    await move(loose.id, { parent: null });
    expect((await row(loose.id)).parent_id).toBeNull();
  });

  it("rejects self-parent, descendant, other space, trashed parent and non-sibling anchors with KB_INVALID_CONTENT", async () => {
    const top = await create({ title: "top" });
    const mid = await create({ title: "mid", parent: top.id });
    const leaf = await create({ title: "leaf", parent: mid.id });
    const foreign = await create({ title: "foreign" }, otherSpaceId);
    const trashed = await create({ title: "trashed" });
    await prisma.kbPage.update({ where: { id: trashed.id }, data: { deleted_at: new Date(), deleted_by: actor, delete_batch_id: randomUUID() } });
    const stranger = await create({ title: "stranger" });

    const cases: Array<[string, Record<string, unknown>, string]> = [
      [top.id, { parent: top.id }, "page.parent_self"],
      [top.id, { parent: leaf.id }, "page.parent_cycle"],
      [top.id, { parent: mid.id }, "page.parent_cycle"],
      [leaf.id, { parent: foreign.id }, "page.parent_other_space"],
      [leaf.id, { parent: trashed.id }, "page.parent_trashed"],
      [leaf.id, { parent: top.id, after: stranger.id }, "page.position_not_sibling"],
      [leaf.id, { parent: top.id, before: mid.id, after: mid.id }, "page.position_before_and_after"],
    ];
    for (const [id, body, rule] of cases) {
      const error = await move(id, body).then(
        () => null,
        (e) => e,
      );
      expect({ rule, body: code(error) }).toEqual({ rule, body: { code: "KB_INVALID_CONTENT", message: expect.any(String), details: { rule } } });
    }
    expect(await childrenOf(top.id)).toEqual([mid.id]);
  });

  it("counts the moved subtree's height against the depth cap", async () => {
    // chain of 8 levels, a second chain of 2 levels: moving the pair under level 7 gives depth 9
    let parent: string | undefined;
    const chain: string[] = [];
    for (let i = 0; i < 8; i++) {
      const created = await create({ title: `d${i}`, parent });
      chain.push(created.id);
      parent = created.id;
    }
    const top = await create({ title: "pair-top" });
    await create({ title: "pair-leaf", parent: top.id });
    const error = await move(top.id, { parent: chain[6] }).then(
      () => null,
      (e) => e,
    );
    expect(code(error)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.move_depth" } });
    await expect(move(top.id, { parent: chain[5] })).resolves.toBeDefined(); // 6 + 2 = 8
  });

  it("two concurrent opposite moves cannot form a cycle: exactly one wins (space-tree lock)", async () => {
    for (let round = 0; round < 5; round++) {
      const a = await create({ title: `A${round}` });
      const b = await create({ title: `B${round}` });
      const results = await Promise.allSettled([
        move(a.id, { parent: b.id }, randomUUID()),
        move(b.id, { parent: a.id }, randomUUID()),
      ]);
      const ok = results.filter((r) => r.status === "fulfilled");
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(code(failed[0].reason)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.parent_cycle" } });
      const [ra, rb] = await Promise.all([row(a.id), row(b.id)]);
      expect([ra.parent_id, rb.parent_id].filter((p) => p !== null)).toHaveLength(1);
    }
  }, 120_000);

  it("the database cycle trigger is a backstop even when the application check is bypassed", async () => {
    if (!(await triggerExists("kb_pages_no_cycle"))) {
      notApplicable("kb_pages_no_cycle trigger missing");
      return;
    }
    const x = await create({ title: "x" });
    const y = await create({ title: "y", parent: x.id });
    await expect(
      prisma.$executeRaw`UPDATE kb_pages SET parent_id = ${y.id} WHERE id = ${x.id}`,
    ).rejects.toThrow();
  });

  it("concurrent moves into one parent keep positions unique and total (needs the sibling index)", async () => {
    if (!(await indexExists("kb_pages_sibling_position_idx"))) {
      notApplicable("kb_pages_sibling_position_idx missing");
      return;
    }
    const holder = await create({ title: "bucket" });
    // sequential: one caller may have only `createsInFlightPerUser` (2) creates in flight (429 concurrent_writes);
    // the concurrency under test is the MOVES, which use one principal each
    const movers: Array<{ id: string }> = [];
    for (let i = 0; i < 12; i++) movers.push(await create({ title: `m${i}` }));
    await Promise.all(movers.map((m) => move(m.id, { parent: holder.id }, randomUUID())));
    const rows = await prisma.kbPage.findMany({ where: { parent_id: holder.id }, select: { position: true } });
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((r) => r.position)).size).toBe(12);
  }, 120_000);

  it("two concurrent moves, one forcing a rebalance of the siblings the other one moves into, both succeed (space lock first)", async () => {
    if (!(await indexExists("kb_pages_sibling_position_idx"))) {
      notApplicable("kb_pages_sibling_position_idx missing");
      return;
    }
    for (let round = 0; round < 4; round++) {
      const holder = await create({ title: `rb-${round}` });
      const left = await create({ title: "left", parent: holder.id });
      const right = await create({ title: "right", parent: holder.id });
      await prisma.$executeRaw`UPDATE kb_pages SET position = 'a0' WHERE id = ${left.id}`;
      await prisma.$executeRaw`UPDATE kb_pages SET position = ${`a0${"0".repeat(61)}1`} WHERE id = ${right.id}`;
      const forcing = await create({ title: "forcing" });
      const other = await create({ title: "other" });
      const results = await Promise.allSettled([
        move(forcing.id, { parent: holder.id, after: left.id }, randomUUID()), // no room: renumbers the siblings
        move(other.id, { parent: holder.id }, randomUUID()), // appends, touching the same sibling set
        move(right.id, { parent: null }, randomUUID()), // a sibling that is renumbered leaves the set
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      const positions = (await prisma.kbPage.findMany({ where: { parent_id: holder.id, deleted_at: null }, select: { position: true } })).map(
        (r) => r.position,
      );
      expect(new Set(positions).size).toBe(positions.length);
      expect(positions.every((p) => !p.startsWith("!") && p.length <= 64)).toBe(true);
    }
  }, 180_000);

  it("rebalances a gap with no room under the real indexes, without touching updated_at, then places the page", async () => {
    if (!(await indexExists("kb_pages_sibling_position_idx"))) {
      notApplicable("kb_pages_sibling_position_idx missing");
      return;
    }
    const holder = await create({ title: "rebalance" });
    const left = await create({ title: "left", parent: holder.id });
    const right = await create({ title: "right", parent: holder.id });
    const filler = await create({ title: "filler", parent: holder.id });
    // neighbours so close that no key fits between them within the 64-character cap
    const closeRight = `a0${"0".repeat(61)}1`;
    await prisma.$executeRaw`UPDATE kb_pages SET position = 'a0' WHERE id = ${left.id}`;
    await prisma.$executeRaw`UPDATE kb_pages SET position = ${closeRight} WHERE id = ${right.id}`;
    await prisma.$executeRaw`UPDATE kb_pages SET position = 'a2' WHERE id = ${filler.id}`;
    const stamps = async () =>
      (await prisma.kbPage.findMany({ where: { parent_id: holder.id }, select: { id: true, updated_at: true } })).map((r) => [r.id, r.updated_at.getTime()]);
    const before = await stamps();
    const mover = await create({ title: "mover" });
    await move(mover.id, { parent: holder.id, after: left.id });
    expect(await childrenOf(holder.id)).toEqual([left.id, mover.id, right.id, filler.id]);
    const positions = (await prisma.kbPage.findMany({ where: { parent_id: holder.id }, select: { position: true } })).map((r) => r.position);
    expect(new Set(positions).size).toBe(4);
    expect(positions.every((p) => p.length <= 64 && !p.startsWith("!"))).toBe(true);
    expect(await stamps()).toEqual(expect.arrayContaining(before));
  });

  it("450 inserts at one gap (the parent holds at most 500 children) stay unique, ordered and within the key cap", async () => {
    // The 1,000 inserts at one gap property is proven on the pure placement code (move/positions.spec.ts).
    const holder = await create({ title: "gap-450" });
    const first = await create({ title: "first", parent: holder.id });
    await create({ title: "last", parent: holder.id });
    const ids: string[] = [];
    for (let i = 0; i < 450; i++) {
      ids.push((await create({ title: `g${i}`, parent: holder.id, after: first.id })).id);
    }
    const order = await childrenOf(holder.id);
    expect(order[0]).toBe(first.id);
    expect(order.slice(1, 451)).toEqual([...ids].reverse());
    const positions = (await prisma.kbPage.findMany({ where: { parent_id: holder.id }, select: { position: true } })).map((r) => r.position);
    expect(new Set(positions).size).toBe(positions.length);
    expect(positions.every((p) => p.length <= 64)).toBe(true);
  }, 300_000);
});
