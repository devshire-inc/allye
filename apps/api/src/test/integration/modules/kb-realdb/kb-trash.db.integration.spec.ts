import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry, markPageDirty } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { PurgeContributorRegistry } from "../../../../modules/kb/purge/purge-contributor.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { REINDEX_LIMITS, ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { builtinPurgeContributors } from "../../../../modules/kb/trash/builtin-purge-contributors.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbPurgeSweeper } from "../../../../modules/kb/trash/purge.sweeper.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";
import { kbCoreMigrationApplied, purgeUntil } from "./kb-purge-test-utils.js";

/** Decided at load (see kb-purge-test-utils.ts): reported as skipped, never as passed, without the migration. */
const itNeedsMigration = kbCoreMigrationApplied() ? it : it.skip;

/**
 * Trash, restore and purge on a real PostgreSQL (CI only, skipped without OAUTH_DATABASE_URL). The CI
 * database may come from `prisma db push`, so triggers of the kb_core migration can be absent:
 * assertions that need them check first and warn instead of passing vacuously.
 */
describeDb("kb trash, restore and purge on PostgreSQL (BR-07, AC-22, AC-23, AC-24)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pages: KbPagesService;
  let trash: KbTrashService;
  let sweeper: KbPurgeSweeper;
  let chunks: KbChunksRepository;
  let reindex: ReindexService;
  const tenant = randomUUID();
  const actor = randomUUID();
  const spaceId = randomUUID();
  /**
   * Tenants with their own company space for the reindex tests (ALY-54 AC-05): the reindex selection
   * takes at most 5 dirty pages per tenant, so each test must see only its own pages, never the pages the
   * other tests of this file leave dirty (a restore marks them).
   */
  const indexTenant = randomUUID();
  const indexSpaceId = randomUUID();
  const rankTenant = randomUUID();
  const rankSpaceId = randomUUID();
  const tenants = [tenant, indexTenant, rankTenant];
  const principal: KbPrincipal = {
    userId: actor,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const source = buildSourceContext({ user: { userId: actor, tenantId: tenant, teamIds: [] } });
  const create = (over: Record<string, unknown> = {}) =>
    pages.create(principal, source, { space: spaceId, title: "Page", ...over } as never);
  const row = (id: string) => prisma.kbPage.findUniqueOrThrow({ where: { id } });
  const ancient = () => new Date(Date.now() - 400 * 24 * 3600 * 1000);
  async function triggerExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = ${name}`;
    return (rows[0]?.n ?? 0) > 0;
  }
  /** Backdates a whole trashed batch beyond any retention so it is the OLDEST expired row of the database. */
  const age = (pageIds: string[]) =>
    prisma.kbPage.updateMany({ where: { id: { in: pageIds }, deleted_at: { not: null } }, data: { deleted_at: ancient() } });
  /** Scoped to this spec's own tenant (parallel workers share the database and the sweeper lock). */
  const drain = (skip: string[] = []) => purgeUntil({ sweeper, tenantIds: [tenant], skip });
  const chunkCount = async (pageId: string): Promise<number> =>
    (await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_chunks WHERE page_id = ${pageId}`)[0].n;
  /**
   * One reindex tick for one tenant: the real selection SQL (at most 5 per tenant, backoff, attempts cap) and
   * the real writer (`processBatch`). The global per-tick cap is widened and the batch filtered to the tenant
   * because parallel suites share the database (same pattern as the fairness test of kb-search.spec.ts).
   */
  const tick = async (tenantId: string) => {
    const batch = (await chunks.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 })).filter((c) => c.tenantId === tenantId);
    return { selected: batch.map((c) => c.pageId).sort(), outcome: await reindex.processBatch(batch) };
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    const repository = new KbPagesRepository(prisma);
    const resolver = new KbPageResolver(repository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pages = new KbPagesService(repository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    const trashRepository = new KbTrashRepository(prisma);
    trash = new KbTrashService(repository, trashRepository, resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    const registry = new PurgeContributorRegistry();
    for (const c of builtinPurgeContributors()) registry.register(c);
    sweeper = new KbPurgeSweeper(new KbSweeperLock(prisma), trashRepository, registry, { get: () => undefined } as never);
    chunks = new KbChunksRepository();
    reindex = new ReindexService(prisma, chunks);
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: indexSpaceId, tenant_id: indexTenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: rankSpaceId, tenant_id: rankTenant, kind: "company" } });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants }, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await shutdownValidationPool();
    await moduleRef?.close();
  }, 120_000);

  it("deletes a subtree with ONE batch id in one statement, keeps a separately trashed child, and restores only the batch", async () => {
    const top = await create({ title: "top" });
    const a = await create({ title: "a", parent: top.id });
    const a1 = await create({ title: "a1", parent: a.id });
    const b = await create({ title: "b", parent: top.id });
    const b1 = await create({ title: "b1", parent: b.id });

    const first = await trash.delete(principal, source, b.id);
    expect(first.deleted_count).toBe(2);
    const markOf = async (ids: string[]) =>
      (await prisma.kbPage.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } })).map((r) => r.index_dirty_at?.getTime() ?? null);
    const firstMarks = await markOf([b.id, b1.id]);
    const second = await trash.delete(principal, source, top.id);
    expect(second.deleted_count).toBe(3);
    expect(second.delete_batch_id).not.toBe(first.delete_batch_id);
    const rows = await prisma.kbPage.findMany({ where: { id: { in: [top.id, a.id, a1.id, b.id, b1.id] } } });
    const batchOf = Object.fromEntries(rows.map((r) => [r.id, r.delete_batch_id]));
    expect(batchOf).toEqual({
      [top.id]: second.delete_batch_id,
      [a.id]: second.delete_batch_id,
      [a1.id]: second.delete_batch_id,
      [b.id]: first.delete_batch_id,
      [b1.id]: first.delete_batch_id,
    });
    expect(rows.every((r) => r.deleted_at !== null && r.deleted_by === actor)).toBe(true);
    // ALY-54 AC-05: every trashed row was marked for reindexing by its delete (attempts back to 0)
    expect(rows.every((r) => r.index_dirty_at !== null && r.index_attempts === 0)).toBe(true);
    // the second delete stamps live rows only: the earlier batch (b, b1) keeps the mark of its own delete
    expect(firstMarks.every((m) => m !== null)).toBe(true);
    expect(await markOf([b.id, b1.id])).toEqual(firstMarks);
    // ONE timestamp per statement: every row of a batch shares the same deleted_at
    const secondBatch = rows.filter((r) => r.delete_batch_id === second.delete_batch_id);
    expect(secondBatch).toHaveLength(3);
    expect(new Set(secondBatch.map((r) => r.deleted_at!.getTime())).size).toBe(1);
    const firstBatch = rows.filter((r) => r.delete_batch_id === first.delete_batch_id);
    expect(new Set(firstBatch.map((r) => r.deleted_at!.getTime())).size).toBe(1);
    const events = await prisma.kbPageEvent.findMany({ where: { page_id: top.id, type: "deleted" } });
    expect(events).toHaveLength(1);

    // the flags a reindex tick clears (the AC-05 test below runs the real tick): the restore must mark again
    await prisma.kbPage.updateMany({ where: { id: { in: [top.id, a.id, a1.id] } }, data: { index_dirty_at: null } });
    const restored = await trash.restore(principal, source, top.id);
    expect(restored).toMatchObject({ restored_count: 3, delete_batch_id: second.delete_batch_id });
    expect((await row(a1.id)).deleted_at).toBeNull();
    expect((await row(b.id)).deleted_at).not.toBeNull();
    expect((await row(b1.id)).delete_batch_id).toBe(first.delete_batch_id);
    expect((await row(top.id)).index_dirty_at).not.toBeNull();
    expect((await row(a1.id)).index_dirty_at).not.toBeNull();
    // a page that is no longer in the trash is KB_NOT_FOUND (404), nothing is restored twice
    const again = await trash.restore(principal, source, top.id).catch((e) => e);
    expect(again.getStatus()).toBe(404);
    expect(again.getResponse()).toMatchObject({ code: "KB_NOT_FOUND" });
    // b (parent live again) is restorable on its own, back under top
    await trash.restore(principal, source, b.id);
    expect((await row(b.id)).parent_id).toBe(top.id);
  });

  it("trashing a subtree marks every trashed page dirty in the delete; one reindex tick drops their chunks; restore marks them again and one tick brings them back (ALY-54 AC-05)", async () => {
    const owner: KbPrincipal = { ...principal, tenantId: indexTenant };
    const ownerSource = buildSourceContext({ user: { userId: actor, tenantId: indexTenant, teamIds: [] } });
    const mk = (title: string, parent?: string) =>
      pages.create(owner, ownerSource, {
        space: indexSpaceId,
        title,
        content_md: `# ${title}\n\n${title} body words for the trash reindex test\n`,
        ...(parent ? { parent } : {}),
      } as never);
    const root = await mk("Root");
    const child = await mk("Child", root.id);
    const grandchild = await mk("Grandchild", child.id);
    const sibling = await mk("Sibling");
    const subtree = [root.id, child.id, grandchild.id].sort();
    const all = [...subtree, sibling.id].sort();
    const read = (ids: string[]) => prisma.kbPage.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } });

    // index everything first (create leaves the page clean while its session is open; the mark is that close)
    await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: indexTenant, pageIds: all }));
    const first = await tick(indexTenant);
    expect(first.selected).toEqual(all);
    expect(first.outcome).toMatchObject({ indexed: 4, failed: 0, busy: 0, deferred: 0 });
    for (const id of all) expect(await chunkCount(id)).toBeGreaterThanOrEqual(1);
    expect((await read(all)).every((r) => r.index_dirty_at === null)).toBe(true);
    // earlier failed attempts of a trashed page: without the reset its backoff (120 s) would skip the next tick
    await prisma.kbPage.update({ where: { id: child.id }, data: { index_attempts: 3, index_last_attempt_at: new Date() } });
    const updatedBefore = (await read([root.id]))[0].updated_at;

    const deleted = await trash.delete(owner, ownerSource, root.id);
    expect(deleted.deleted_count).toBe(3);

    // committed with the delete: every trashed page dirty, attempts 0; the live sibling untouched; not an edit
    const afterDelete = await read(subtree);
    expect(afterDelete.map((r) => ({ id: r.id, trashed: r.deleted_at !== null, dirty: r.index_dirty_at !== null, attempts: r.index_attempts }))).toEqual(
      subtree.map((id) => ({ id, trashed: true, dirty: true, attempts: 0 })),
    );
    expect((await read([sibling.id]))[0].index_dirty_at).toBeNull();
    expect((await read([root.id]))[0].updated_at).toEqual(updatedBefore);
    // the delete itself removes no chunk; the sweeper does
    for (const id of subtree) expect(await chunkCount(id)).toBeGreaterThanOrEqual(1);

    // ONE tick: exactly the trashed pages are selected, their chunks deleted and their flags cleared
    const second = await tick(indexTenant);
    expect(second.selected).toEqual(subtree);
    expect(second.outcome).toMatchObject({ selected: 3, indexed: 3, failed: 0, busy: 0, deferred: 0 });
    expect(second.outcome.chunksDeleted).toBeGreaterThanOrEqual(3);
    for (const id of subtree) expect(await chunkCount(id)).toBe(0);
    expect((await read(subtree)).every((r) => r.index_dirty_at === null)).toBe(true);
    expect(await chunkCount(sibling.id)).toBeGreaterThanOrEqual(1);

    // restore keeps its own marking (ALY-42 AC-23): dirty again, and one tick brings the chunks back
    const restored = await trash.restore(owner, ownerSource, root.id);
    expect(restored.restored_count).toBe(3);
    expect((await read(subtree)).every((r) => r.deleted_at === null && r.index_dirty_at !== null && r.index_attempts === 0)).toBe(true);
    const third = await tick(indexTenant);
    expect(third.selected).toEqual(subtree);
    expect(third.outcome).toMatchObject({ selected: 3, indexed: 3, failed: 0, busy: 0, deferred: 0 });
    for (const id of subtree) expect(await chunkCount(id)).toBeGreaterThanOrEqual(1);
    expect((await read(subtree)).every((r) => r.index_dirty_at === null)).toBe(true);

    // a batch restored before any sweep: its chunks never left; one tick keeps them as they are and clears the flags
    const chunksBefore = await Promise.all(subtree.map((id) => chunkCount(id)));
    await trash.delete(owner, ownerSource, root.id);
    expect(await Promise.all(subtree.map((id) => chunkCount(id)))).toEqual(chunksBefore);
    await trash.restore(owner, ownerSource, root.id);
    expect((await read(subtree)).every((r) => r.deleted_at === null && r.index_dirty_at !== null)).toBe(true);
    const fourth = await tick(indexTenant);
    expect(fourth.selected).toEqual(subtree);
    expect(fourth.outcome).toMatchObject({ selected: 3, indexed: 3, failed: 0, busy: 0, deferred: 0, chunksInserted: 0, chunksDeleted: 0 });
    expect(await Promise.all(subtree.map((id) => chunkCount(id)))).toEqual(chunksBefore);
    expect((await read(subtree)).every((r) => r.index_dirty_at === null)).toBe(true);
  }, 60_000);

  it("a trash of more than 5 pages never takes a tenant's reindex slots from a later save: the next tick selects the live page first, the trashed pages drain after it (ALY-54)", async () => {
    const owner: KbPrincipal = { ...principal, tenantId: rankTenant };
    const ownerSource = buildSourceContext({ user: { userId: actor, tenantId: rankTenant, teamIds: [] } });
    const root = await pages.create(owner, ownerSource, { space: rankSpaceId, title: "Big trash" } as never);
    const trashed = [root.id];
    for (let i = 0; i < 5; i += 1) {
      trashed.push((await pages.create(owner, ownerSource, { space: rankSpaceId, title: `Big trash ${i}`, parent: root.id } as never)).id);
    }
    const live = await pages.create(owner, ownerSource, {
      space: rankSpaceId,
      title: "Saved later",
      content_md: "# Saved later\n\nlive body words saved after the big trash\n",
    } as never);

    const deleted = await trash.delete(owner, ownerSource, root.id);
    expect(deleted.deleted_count).toBe(6);
    // trashed earlier than the save: one second back from their own mark, so the order never hangs on the clock
    await prisma.$executeRaw`
      UPDATE kb_pages SET index_dirty_at = index_dirty_at - interval '1 second'
       WHERE tenant_id = ${rankTenant} AND id = ANY(${trashed}::text[])`;
    // the save lands after the trash: its mark is the newest of the tenant (the session close marks it)
    await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: rankTenant, pageIds: [live.id] }));
    const marks = await prisma.kbPage.findMany({ where: { id: { in: [...trashed, live.id] } } });
    const liveMark = marks.find((r) => r.id === live.id)!.index_dirty_at!.getTime();
    expect(marks.filter((r) => r.id !== live.id).every((r) => r.index_dirty_at !== null && r.index_dirty_at.getTime() < liveMark)).toBe(true);

    // the next tick: the live page is selected (and indexed) although 6 older trashed pages are dirty
    const first = await tick(rankTenant);
    expect(first.selected).toHaveLength(REINDEX_LIMITS.perTenant);
    expect(first.selected).toContain(live.id);
    expect(first.selected.filter((id) => trashed.includes(id))).toHaveLength(REINDEX_LIMITS.perTenant - 1);
    expect(first.outcome).toMatchObject({ selected: 5, indexed: 5, failed: 0, busy: 0, deferred: 0 });
    expect(await chunkCount(live.id)).toBeGreaterThanOrEqual(1);
    expect((await row(live.id)).index_dirty_at).toBeNull();

    // the trashed pages are not starved: the remaining ones go at the next tick
    const second = await tick(rankTenant);
    expect(second.selected).toEqual(trashed.filter((id) => !first.selected.includes(id)).sort());
    expect(second.outcome).toMatchObject({ selected: 2, indexed: 2, failed: 0 });
    const after = await prisma.kbPage.findMany({ where: { id: { in: trashed } } });
    expect(after.every((r) => r.deleted_at !== null && r.index_dirty_at === null)).toBe(true);
  }, 60_000);

  it("restores to the space root when the parent is trashed and appends when the slot is taken", async () => {
    const parent = await create({ title: "parent" });
    const child = await create({ title: "child", parent: parent.id });
    await trash.delete(principal, source, child.id);
    const parentBatch = await trash.delete(principal, source, parent.id);
    expect(parentBatch.deleted_count).toBe(1);
    const restoredChild = await trash.restore(principal, source, child.id);
    expect(restoredChild.restored_count).toBe(1);
    expect((await row(child.id)).parent_id).toBeNull();

    // slot taken: another live root page now holds the position of a restored root page
    const x = await create({ title: "x" });
    const xPosition = (await row(x.id)).position;
    await trash.delete(principal, source, x.id);
    const y = await create({ title: "y" });
    await prisma.kbPage.update({ where: { id: y.id }, data: { position: xPosition } });
    await trash.restore(principal, source, x.id);
    const after = await row(x.id);
    expect(after.position).not.toBe(xPosition);
    expect(after.position > xPosition).toBe(true);
  });

  it("the purge sweeps only expired batches, with versions, revision log and links, and keeps events", async () => {
    const page = await create({ title: "doomed" });
    const kid = await create({ title: "kid", parent: page.id });
    const keeper = await create({ title: "keeper" });
    const target = await create({ title: "linked" });
    await prisma.kbLink.create({ data: { tenant_id: tenant, source_page_id: page.id, target_page_id: target.id } });
    await prisma.kbLink.create({ data: { tenant_id: tenant, source_page_id: keeper.id, target_page_id: page.id } });
    const del = await trash.delete(principal, source, page.id);
    expect(del.deleted_count).toBe(2);

    // fresh trash is not purged
    await drain();
    expect(await prisma.kbPage.count({ where: { id: { in: [page.id, kid.id] } } })).toBe(2);

    await age([page.id, kid.id]);
    await drain();
    expect(await prisma.kbPage.count({ where: { id: { in: [page.id, kid.id] } } })).toBe(0);
    expect(await prisma.kbPageVersion.count({ where: { page_id: { in: [page.id, kid.id] } } })).toBe(0);
    expect(await prisma.kbPageRevision.count({ where: { page_id: { in: [page.id, kid.id] } } })).toBe(0);
    expect(await prisma.kbLink.count({ where: { OR: [{ source_page_id: page.id }, { target_page_id: page.id }] } })).toBe(0);
    // audit rows outlive the page; live pages are untouched
    expect(await prisma.kbPageEvent.count({ where: { page_id: page.id } })).toBeGreaterThan(0);
    expect(await prisma.kbPage.count({ where: { id: { in: [keeper.id, target.id] } } })).toBe(2);
  });

  it("a running restore wins: the purge skips the page while the restore holds its locks, then purges it", async () => {
    const page = await create({ title: "contested" });
    await trash.delete(principal, source, page.id);
    await age([page.id]);

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const restoreLocks = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"kb:page:" + page.id}::text, 0))`;
        held();
        await gate;
      },
      { timeout: 30_000 },
    );
    await holding;

    const seen = await purgeUntil({
      sweeper,
      tenantIds: [tenant],
      until: (o) => o.kind === "busy" && o.id === page.id,
    });
    expect(seen.at(-1)).toMatchObject({ kind: "busy", id: page.id });
    expect(await prisma.kbPage.count({ where: { id: page.id } })).toBe(1);
    release();
    await restoreLocks;

    // the restore committed first: the page is live and is not purged
    await trash.restore(principal, source, page.id);
    await drain();
    expect((await row(page.id)).deleted_at).toBeNull();

    // trashed and aged again, nothing holds it: the purge goes through
    await trash.delete(principal, source, page.id);
    await age([page.id]);
    await drain();
    expect(await prisma.kbPage.count({ where: { id: page.id } })).toBe(0);
  }, 60_000);

  itNeedsMigration("keeps the version delete guard closed outside the purge transaction (needs the kb_core migration, ALY-42.16)", async () => {
    expect(await triggerExists("kb_page_versions_guard_delete")).toBe(true);
    const page = await create({ title: "guarded" });
    await expect(prisma.kbPageVersion.deleteMany({ where: { page_id: page.id } })).rejects.toBeDefined();
    // the flag was transaction local: this connection (pool) did not keep it
    const flag = await prisma.$queryRaw<Array<{ v: string | null }>>`SELECT current_setting('kb.purge', true) AS v`;
    expect(flag[0]?.v ?? "").not.toBe("on");
  });
});
