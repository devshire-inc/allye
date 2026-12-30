import { TestingModule } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry, markPageDirty } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { REINDEX_LIMITS, ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { NOW_UTC } from "../../../../modules/kb/versions/kb-time.js";
import { ProjectsService } from "../../../../modules/projects/projects.service.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  seedProjectsTenant,
} from "../projects/projects-db.harness.js";
import { describeKbDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * ALY-54 AC-04 (ALY-42 AC-56) end to end on a real PostgreSQL (CI only, skipped without OAUTH_DATABASE_URL):
 * a project renamed through the real ProjectsService marks every LIVE page of its project space dirty with
 * `index_attempts = 0`, in the rename transaction and in one statement; trashed pages and the pages of other
 * spaces are not touched, and no page is edited. One reindex tick then rewrites the chunks, whose breadcrumb
 * reads the project name live (kb-chunks.repository.ts PAGE_SELECT), so a search by the new name finds the
 * pages and the old name no longer does, without any new edit of a page.
 *
 * Own tenant (seedProjectsTenant) and an own-tenant tick (the real selection SQL with REINDEX_LIMITS, the
 * global per-tick cap widened and the batch filtered to the tenant, as in kb-trash.db.integration.spec.ts):
 * parallel suites share the database, and the global cap of 20 must not crowd this tenant out.
 */
describeKbDb("project rename re-indexes every page of its project space on PostgreSQL (ALY-54 AC-04, ALY-42 AC-56)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let pages: KbPagesService;
  let trash: KbTrashService;
  let chunks: KbChunksRepository;
  let reindex: ReindexService;
  let search: KbSearchService;
  let seed: ProjectsDbSeed | undefined;

  // Letters only (a..p), so each project name is ONE word of the 'simple' text search configuration.
  const tag = randomUUID()
    .replace(/-/g, "")
    .slice(0, 8)
    .replace(/[0-9a-f]/g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]);
  const oldName = `Atlas${tag}`;
  const newName = `Borealis${tag}`;
  const otherName = `Cygnus${tag}`;
  const key = `R${tag.toUpperCase()}`.slice(0, 10);
  const otherKey = `O${tag.toUpperCase()}`.slice(0, 10);
  const content = (words: string) => `# Steps\n\n${words} for the project rename reindex test\n`;

  interface PageState {
    id: string;
    dirty: string | null;
    attempts: number;
    lastAttempt: string | null;
    updatedAt: Date;
    revision: number;
    deletedAt: Date | null;
    xmin: string;
    cmin: string;
  }

  const tenantId = (): string => seed!.tenantId;
  /** Page rows with the system columns: `xmin` is the writing transaction, `cmin` the statement inside it. */
  const pageStates = async (ids: string[]): Promise<Map<string, PageState>> => {
    const rows = await prisma.$queryRaw<PageState[]>(Prisma.sql`
      SELECT id, index_dirty_at::text AS dirty, index_attempts AS attempts, index_last_attempt_at::text AS "lastAttempt",
             updated_at AS "updatedAt", revision, deleted_at AS "deletedAt", xmin::text AS xmin, cmin::text AS cmin
        FROM kb_pages
       WHERE tenant_id = ${tenantId()} AND id = ANY(${ids}::text[])`);
    return new Map(rows.map((r) => [r.id, r]));
  };
  const projectRow = async (projectId: string) =>
    (
      await prisma.$queryRaw<Array<{ name: string; xmin: string }>>(Prisma.sql`
        SELECT name, xmin::text AS xmin FROM projects WHERE tenant_id = ${tenantId()} AND id = ${projectId}`)
    )[0];
  const breadcrumbsOf = async (pageId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<Array<{ breadcrumb: string }>>(Prisma.sql`
        SELECT breadcrumb FROM kb_chunks WHERE tenant_id = ${tenantId()} AND page_id = ${pageId} ORDER BY ordinal`)
    ).map((r) => r.breadcrumb);
  /** One reindex tick for this tenant only: the real selection SQL (5 per tenant, backoff, cap) and the real writer. */
  const tick = async () => {
    const batch = (await chunks.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 })).filter((c) => c.tenantId === tenantId());
    return { selected: batch.map((c) => c.pageId).sort(), outcome: await reindex.processBatch(batch) };
  };
  const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    seed = await seedProjectsTenant(prisma);
    const repository = new KbPagesRepository(prisma);
    const resolver = new KbPageResolver(repository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pages = new KbPagesService(repository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    trash = new KbTrashService(repository, new KbTrashRepository(prisma), resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    chunks = new KbChunksRepository();
    reindex = new ReindexService(prisma, chunks);
    // Embeddings disabled (no version, global flag off): full text only, zero port calls.
    search = new KbSearchService(
      resolver,
      repository,
      new KbSearchRepository(prisma),
      relaxedRateLimiter(),
      {} as never,
      { version: () => null, embeddingsActive: () => false } as never,
      {} as never,
      {} as never,
    );
  }, 120_000);

  afterAll(async () => {
    if (prisma && seed) {
      const tenant_id = seed.tenantId;
      await prisma.kbPageEvent.deleteMany({ where: { tenant_id } });
      await prisma.kbPage.deleteMany({ where: { tenant_id, parent_id: { not: null } } });
      await prisma.kbPage.deleteMany({ where: { tenant_id } });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
        await tx.kbSpace.deleteMany({ where: { tenant_id } });
      });
      await cleanupProjectsTenant(prisma, seed);
    }
    await shutdownValidationPool();
    await moduleRef?.close();
  }, 120_000);

  it("a rename through ProjectsService marks every live page of the space in its own transaction and one statement; one tick puts the new name in the breadcrumbs and the search", async () => {
    const owner = asUser(seed!, seed!.owner, seed!.teamA);
    const principal: KbPrincipal = {
      userId: seed!.owner,
      tenantId: tenantId(),
      teamIds: [seed!.teamA],
      permissions: new Set(["documentation_items:manage", "projects:manage"]),
      active: true,
    };
    const source = buildSourceContext({ user: { userId: seed!.owner, tenantId: tenantId(), teamIds: [seed!.teamA] } });

    // projects created through the real service: each gets its project space in the create transaction (ALY-42 AC-01)
    const project = await projects.create(owner, { name: oldName, key });
    const other = await projects.create(owner, { name: otherName, key: otherKey });
    const spaceOf = async (projectId: string) =>
      (await prisma.kbSpace.findFirstOrThrow({ where: { tenant_id: tenantId(), project_id: projectId, kind: "project" } })).id;
    const spaceId = await spaceOf(project.id);
    const otherSpaceId = await spaceOf(other.id);

    const mk = (space: string, title: string, parent?: string) =>
      pages.create(principal, source, { space, title, content_md: content(`${title} body words`), ...(parent ? { parent } : {}) } as never);
    const root = await mk(spaceId, "Rename runbook");
    const child = await mk(spaceId, "Rollout checklist", root.id);
    const grandchild = await mk(spaceId, "Rollback notes", child.id);
    const sibling = await mk(spaceId, "Release calendar");
    const retired = await mk(spaceId, "Retired draft", root.id);
    const control = await mk(otherSpaceId, "Other project page");
    const live = sorted([root.id, child.id, grandchild.id, sibling.id]);
    const inSpace = sorted([...live, retired.id]);
    const untouched = [retired.id, control.id];
    const all = [...live, ...untouched];
    // one tick takes at most perTenant (5) pages of a tenant: the whole space fits in one
    expect(inSpace.length).toBeLessThanOrEqual(REINDEX_LIMITS.perTenant);

    // the expected breadcrumb of the only chunk of each page: space > ancestors > page > heading
    const crumbs = (name: string): Record<string, string> => ({
      [root.id]: `${name} > Rename runbook > Steps`,
      [child.id]: `${name} > Rename runbook > Rollout checklist > Steps`,
      [grandchild.id]: `${name} > Rename runbook > Rollout checklist > Rollback notes > Steps`,
      [sibling.id]: `${name} > Release calendar > Steps`,
    });
    const expectBreadcrumbs = async (name: string) => {
      const expected = crumbs(name);
      for (const id of live) {
        const found = await breadcrumbsOf(id);
        expect(found.length).toBeGreaterThanOrEqual(1);
        expect({ id, breadcrumbs: sorted(found) }).toEqual({ id, breadcrumbs: [expected[id]] });
      }
    };
    const hitIds = async (q: string) => sorted((await search.search(principal, { q })).items.map((i) => i.id));

    // create leaves a page clean while its editing session is open; the explicit mark is that session close.
    // The page of the other project is indexed first, on its own tick.
    const markDirty = (ids: string[]) => prisma.$transaction((tx) => markPageDirty(tx, { tenantId: tenantId(), pageIds: ids }));
    await markDirty([control.id]);
    expect((await tick()).selected).toEqual([control.id]);
    expect(sorted(await breadcrumbsOf(control.id))).toEqual([`${otherName} > Other project page > Steps`]);

    // a trashed page in the space (child of a live page), then ONE tick indexes the space with its live and trashed pages
    expect((await trash.delete(principal, source, retired.id)).deleted_count).toBe(1);
    await markDirty(inSpace);
    const first = await tick();
    expect(first.selected).toEqual(inSpace);
    expect(first.outcome).toMatchObject({ selected: inSpace.length, indexed: inSpace.length, failed: 0, busy: 0, deferred: 0 });
    expect([...(await pageStates(all)).values()].every((s) => s.dirty === null)).toBe(true);
    await expectBreadcrumbs(oldName);
    expect(await breadcrumbsOf(retired.id)).toEqual([]); // trashed: never indexed (the tick settles it without chunks)
    expect(await hitIds(oldName)).toEqual(live);
    expect(await hitIds(newName)).toEqual([]);

    // a live page in backoff after failed attempts: without the reset of the rename the next tick would skip it
    await prisma.$executeRaw(Prisma.sql`
      UPDATE kb_pages SET index_dirty_at = ${NOW_UTC}, index_attempts = 3, index_last_attempt_at = ${NOW_UTC}
       WHERE tenant_id = ${tenantId()} AND id = ${child.id}`);
    expect((await chunks.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 })).filter((c) => c.tenantId === tenantId())).toEqual([]);

    const before = await pageStates(all);
    expect(before.get(retired.id)!.deletedAt).not.toBeNull();

    // the rename, through the real service and its real transaction
    await projects.update(owner, key, { name: newName });

    const renamed = await projectRow(project.id);
    expect(renamed.name).toBe(newName);
    const after = await pageStates(all);
    for (const id of live) {
      const was = before.get(id)!;
      const now = after.get(id)!;
      // dirty with attempts 0, and not an edit (no new revision, updated_at kept)
      expect({ id, dirty: now.dirty !== null, attempts: now.attempts }).toEqual({ id, dirty: true, attempts: 0 });
      expect({ id, revision: now.revision, updatedAt: now.updatedAt.getTime() }).toEqual({ id, revision: was.revision, updatedAt: was.updatedAt.getTime() });
      // written by the rename transaction itself: the same transaction id as the renamed project row
      expect({ id, xmin: now.xmin }).toEqual({ id, xmin: renamed.xmin });
    }
    // set-based: every marked row was written by ONE statement (one command id inside that transaction)
    expect(new Set(live.map((id) => after.get(id)!.cmin)).size).toBe(1);
    // the trashed page and the page of the other project are not touched at all (same row version)
    for (const id of untouched) expect({ id, state: after.get(id) }).toEqual({ id, state: before.get(id) });

    // the rename writes no chunk: the breadcrumbs (and the search) still show the old name until the tick
    await expectBreadcrumbs(oldName);
    expect(await hitIds(newName)).toEqual([]);

    // ONE tick: exactly the live pages of the space (the one in backoff included), chunks rewritten, flags cleared
    const second = await tick();
    expect(second.selected).toEqual(live);
    expect(second.outcome).toMatchObject({ selected: live.length, indexed: live.length, failed: 0, busy: 0, deferred: 0 });
    expect(second.outcome.chunksInserted).toBeGreaterThanOrEqual(live.length);
    expect(second.outcome.chunksDeleted).toBeGreaterThanOrEqual(live.length);
    const cleaned = await pageStates(all);
    for (const id of live) {
      expect({ id, dirty: cleaned.get(id)!.dirty, attempts: cleaned.get(id)!.attempts }).toEqual({ id, dirty: null, attempts: 0 });
    }
    await expectBreadcrumbs(newName);
    expect(sorted(await breadcrumbsOf(control.id))).toEqual([`${otherName} > Other project page > Steps`]);

    // the search by the new name finds every live page of the space through the breadcrumb; the old name nothing
    const found = await search.search(principal, { q: newName });
    expect(sorted(found.items.map((i) => i.id))).toEqual(live);
    expect(found.items.every((i) => i.breadcrumb.startsWith(`${newName} > `) && i.space_key === key)).toBe(true);
    expect(await hitIds(oldName)).toEqual([]);
  }, 120_000);
});
