import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KB_LIMITS } from "../../../../modules/kb/limits/kb-limits.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { PurgeContributorRegistry } from "../../../../modules/kb/purge/purge-contributor.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { builtinPurgeContributors } from "../../../../modules/kb/trash/builtin-purge-contributors.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KB_PURGE_PAGES_PER_BATCH, KbPurgeSweeper, PurgeOutcome } from "../../../../modules/kb/trash/purge.sweeper.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService, runWithSessionRetry } from "../../../../modules/kb/versions/kb-versions.service.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter, fixturePosition } from "./kb-db.harness.js";
import { kbCoreMigrationApplied, purgeNextRootScoped, purgeUntil, runOnceScoped } from "./kb-purge-test-utils.js";

/** Decided at load (see kb-purge-test-utils.ts): reported as skipped, never as passed, without the migration. */
const itNeedsMigration = kbCoreMigrationApplied() ? it : it.skip;

/**
 * Purge of spaces and wide trees, restore against purge and caps on a real PostgreSQL (CI only, skipped
 * without OAUTH_DATABASE_URL). The CI database may come from `prisma db push` (no triggers or partial
 * indexes): assertions that need them check first and warn, naming ALY-42.16, instead of passing vacuously.
 * Trashed fixtures are backdated 800 days so they are the OLDEST expired rows of a shared database.
 */
describeDb("kb space purge, wide purge, restore vs purge and restore caps on PostgreSQL (AC-04, AC-23, AC-24, D-20)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let pages: KbPagesService;
  let trash: KbTrashService;
  let versions: KbVersionsService;
  let sweeper: KbPurgeSweeper;
  let trashRepository: KbTrashRepository;
  let resolver: KbPageResolver;

  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  const tenant = randomUUID();
  const admin = randomUUID();
  const orphanOwner = randomUUID();
  const capOwner = randomUUID();
  const teamLive = randomUUID();
  const teamGone = randomUUID();
  const projDeleted = randomUUID();
  const projTeamGone = randomUUID();
  const projRecent = randomUUID();
  const projLive = randomUUID();
  const company = randomUUID();
  const spDeleted = randomUUID();
  const spTeamGone = randomUUID();
  const spRecent = randomUUID();
  const spLive = randomUUID();
  const spOrphan = randomUUID();
  const spCap = randomUUID();

  const principal: KbPrincipal = {
    userId: admin,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const capPrincipal: KbPrincipal = { userId: capOwner, tenantId: tenant, teamIds: [], permissions: new Set(), active: true };
  const source = buildSourceContext({ user: { userId: admin, tenantId: tenant, teamIds: [] } });
  const capSource = buildSourceContext({ user: { userId: capOwner, tenantId: tenant, teamIds: [] } });
  const batch = () => randomUUID();
  const pageRow = (id: string) => prisma.kbPage.findUniqueOrThrow({ where: { id } });
  const exists = async (id: string) => (await prisma.kbPage.count({ where: { id } })) === 1;

  async function triggerExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = ${name}`;
    return (rows[0]?.n ?? 0) > 0;
  }

  /** One raw statement: `count` pages under `parentId`, live or trashed (backdated 800 days) in `batchId`. */
  async function insertMany(a: {
    spaceId: string;
    parentId: string | null;
    count: number;
    prefix: string;
    batchId?: string;
    tenantId?: string;
    by?: string;
  }): Promise<void> {
    const trashed = a.batchId !== undefined;
    const by = a.by ?? admin;
    await prisma.$executeRaw`
      INSERT INTO kb_pages (id, tenant_id, space_id, parent_id, position, short_id, title, content_md, version, revision,
                            created_by, updated_by, deleted_at, deleted_by, delete_batch_id)
      SELECT gen_random_uuid()::text, ${a.tenantId ?? tenant}, ${a.spaceId}, ${a.parentId}, 'a0' || lpad(g::text, 6, '0') || 'z',
             substr(md5(gen_random_uuid()::text), 1, 10), 'raw', 'raw', 1, 1, ${by}, ${by},
             CASE WHEN ${trashed}::boolean THEN (clock_timestamp() AT TIME ZONE 'UTC') - interval '800 days' END,
             CASE WHEN ${trashed}::boolean THEN ${by} END,
             CASE WHEN ${trashed}::boolean THEN ${a.batchId ?? ""}::text END
        FROM generate_series(1, ${a.count}) AS g`;
  }
  async function rawPage(a: { id?: string; spaceId: string; parentId?: string | null; position: string; batchId?: string; by?: string }) {
    const id = a.id ?? randomUUID();
    const trashed = a.batchId !== undefined;
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: tenant,
        space_id: a.spaceId,
        parent_id: a.parentId ?? null,
        position: fixturePosition(a.position),
        short_id: randomUUID().replace(/-/g, "").slice(0, 10),
        title: "raw",
        created_by: a.by ?? admin,
        updated_by: a.by ?? admin,
        ...(trashed
          ? { deleted_at: new Date(Date.now() - 800 * 24 * 3600 * 1000), deleted_by: a.by ?? admin, delete_batch_id: a.batchId }
          : {}),
      },
    });
    return id;
  }
  const code = (error: unknown) => (error as { getResponse?: () => { code?: string; details?: { limit?: string } } }).getResponse?.();
  const status = (error: unknown) => (error as { getStatus?: () => number }).getStatus?.();
  // Every pick is scoped to this spec's own tenant: parallel workers share the database and the sweeper lock.
  const drainRoots = (skip: string[] = []) => purgeUntil({ sweeper, tenantIds: [tenant], skip });
  const drainSpaces = () => purgeUntil({ sweeper, tenantIds: [tenant], mode: "spaces" });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    trashRepository = new KbTrashRepository(prisma);
    resolver = new KbPageResolver(pagesRepository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pages = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    trash = new KbTrashService(pagesRepository, trashRepository, resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    versions = new KbVersionsService(new KbVersionsRepository(prisma), pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    const registry = new PurgeContributorRegistry();
    for (const c of builtinPurgeContributors()) registry.register(c);
    sweeper = new KbPurgeSweeper(new KbSweeperLock(prisma), trashRepository, registry, { get: () => undefined } as never);

    const plan = await prisma.plan.upsert({
      where: { name: "kb-pages-db-test-plan" },
      update: {},
      create: { name: "kb-pages-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({ data: { id: tenant, user_id: admin, name: `kb purge ${tag}`, type: "enterprise", plan_id: plan.id } });
    await prisma.team.create({ data: { id: teamLive, tenant_id: tenant, name: "live team", prefix: `L${tag}`.slice(0, 10) } });
    await prisma.team.create({ data: { id: teamGone, tenant_id: tenant, name: "gone team", prefix: `G${tag}`.slice(0, 10) } });
    const project = (id: string, team: string, n: string) =>
      prisma.project.create({
        data: { id, tenant_id: tenant, team_id: team, name: `kb purge ${n} ${tag}`, key: `${n}${tag}`.slice(0, 10), created_by: admin },
      });
    await project(projDeleted, teamLive, "D");
    await project(projTeamGone, teamGone, "T");
    await project(projRecent, teamLive, "R");
    await project(projLive, teamLive, "V");
    const space = (id: string, kind: "company" | "project" | "personal", extra: Record<string, unknown> = {}) =>
      prisma.kbSpace.create({ data: { id, tenant_id: tenant, kind, ...extra } as never });
    await space(company, "company");
    await space(spDeleted, "project", { project_id: projDeleted });
    await space(spTeamGone, "project", { project_id: projTeamGone });
    await space(spRecent, "project", { project_id: projRecent });
    await space(spLive, "project", { project_id: projLive });
    await space(spOrphan, "personal", { owner_user_id: orphanOwner, orphaned_at: new Date() });
    await space(spCap, "personal", { owner_user_id: capOwner });
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbMigrationItem.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
    // children before parents: the parent key is NO ACTION per statement, so peel the tree level by level
    for (let i = 0; i < 70; i++) {
      const n = await prisma.$executeRaw`
        DELETE FROM kb_pages p WHERE p.tenant_id = ${tenant}
           AND NOT EXISTS (SELECT 1 FROM kb_pages c WHERE c.parent_id = p.id)`;
      if (n === 0) break;
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
    }, { timeout: 60_000 });
    await prisma.project.deleteMany({ where: { tenant_id: tenant } });
    await prisma.team.deleteMany({ where: { tenant_id: tenant } });
    await prisma.tenant.deleteMany({ where: { id: tenant } });
    await moduleRef?.close();
  }, 180_000);

  // -------------------------------------------------------------------------------------------
  // (a) D-20 space purge
  // -------------------------------------------------------------------------------------------
  it("purges the space of a project deleted past the retention (and of a deleted team), leaving recent, live, company and personal spaces alone", async () => {
    const long = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    const recent = new Date(Date.now() - 1 * 24 * 3600 * 1000);
    // live and trashed pages in every space; a migration report row points at the doomed space and one of its pages
    const doomedLive = await rawPage({ spaceId: spDeleted, position: "a0" });
    const doomedChild = await rawPage({ spaceId: spDeleted, parentId: doomedLive, position: "a0" });
    const b = batch();
    const doomedTrashed = await rawPage({ spaceId: spDeleted, position: "a1", batchId: b });
    await rawPage({ spaceId: spDeleted, parentId: doomedTrashed, position: "a0", batchId: b });
    await prisma.kbMigrationItem.create({
      data: { tenant_id: tenant, old_document_id: `old-${tag}`, proposed_space_id: spDeleted, page_id: doomedLive, status: "migrated" },
    });
    const teamGonePage = await rawPage({ spaceId: spTeamGone, position: "a0" });
    const recentPage = await rawPage({ spaceId: spRecent, position: "a0" });
    const livePage = await rawPage({ spaceId: spLive, position: "a0" });
    const companyPage = await rawPage({ spaceId: company, position: "z-keep" });
    const orphanLive = await rawPage({ spaceId: spOrphan, position: "a0", by: orphanOwner });

    await prisma.project.update({ where: { id: projDeleted }, data: { deleted_at: long } });
    await prisma.team.update({ where: { id: teamGone }, data: { deleted_at: long } });
    await prisma.project.update({ where: { id: projRecent }, data: { deleted_at: recent } });

    const outcomes = await drainSpaces();
    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.every((o) => o.kind === "purged")).toBe(true);

    expect(await prisma.kbSpace.count({ where: { id: { in: [spDeleted, spTeamGone] } } })).toBe(0);
    expect(await prisma.kbPage.count({ where: { id: { in: [doomedLive, doomedChild, doomedTrashed, teamGonePage] } } })).toBe(0);
    expect(await prisma.kbPage.count({ where: { space_id: spDeleted } })).toBe(0);
    // the migration report row stays, its references are cleared
    const item = await prisma.kbMigrationItem.findFirstOrThrow({ where: { tenant_id: tenant, old_document_id: `old-${tag}` } });
    expect(item).toMatchObject({ proposed_space_id: null, page_id: null });
    // everything else untouched
    expect(await prisma.kbSpace.count({ where: { id: { in: [spRecent, spLive, company, spOrphan, spCap] } } })).toBe(5);
    expect(await prisma.kbPage.count({ where: { id: { in: [recentPage, livePage, companyPage, orphanLive] } } })).toBe(4);
    // the project came back before the retention ended: its space is not purged on a later run
    await prisma.project.update({ where: { id: projRecent }, data: { deleted_at: null } });
    expect(await drainSpaces()).toEqual([]);
  }, 120_000);

  itNeedsMigration("the space delete needs kb.purge (guard trigger, needs the kb_core migration, ALY-42.16) and the flag does not outlive the purge transaction", async () => {
    expect(await triggerExists("kb_spaces_guard_delete")).toBe(true);
    await expect(prisma.kbSpace.deleteMany({ where: { id: spLive } })).rejects.toBeDefined();
    const flag = await prisma.$queryRaw<Array<{ v: string | null }>>`SELECT current_setting('kb.purge', true) AS v`;
    expect(flag[0]?.v ?? "").not.toBe("on");
  });

  it("an ORPHANED personal space keeps its live pages while an expired trashed page of it is purged (normal trash purge)", async () => {
    const live = await rawPage({ spaceId: spOrphan, position: "b0", by: orphanOwner });
    const expired = await rawPage({ spaceId: spOrphan, position: "b1", batchId: batch(), by: orphanOwner });
    const outcomes = await drainRoots();
    expect(outcomes.some((o) => o.kind === "purged" && o.id === expired)).toBe(true);
    expect(await exists(expired)).toBe(false);
    expect(await exists(live)).toBe(true);
    expect(await prisma.kbSpace.count({ where: { id: spOrphan } })).toBe(1);
  }, 60_000);

  // -------------------------------------------------------------------------------------------
  // (b) wide tree: slices of 500, deepest first, closed under descendants
  // -------------------------------------------------------------------------------------------
  it("drains a >500 row trashed tree over several slices, deepest first, never leaving a child without its parent", async () => {
    const b = batch();
    const root = await rawPage({ spaceId: company, position: "w0", batchId: b });
    const mids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const mid = await rawPage({ spaceId: company, parentId: root, position: `m${i}`, batchId: b });
      mids.push(mid);
      await insertMany({ spaceId: company, parentId: mid, count: 210, prefix: "l", batchId: b });
    }
    const total = 1 + 3 + 630;
    expect(total).toBeGreaterThan(KB_PURGE_PAGES_PER_BATCH);
    const inTree = () => prisma.kbPage.count({ where: { delete_batch_id: b } });
    expect(await inTree()).toBe(total);

    // first slice: 500 of the 630 leaves go, the root and mids stay (deepest first)
    const first = await purgeNextRootScoped(sweeper, [tenant]);
    expect(first).toMatchObject({ kind: "purged", id: root, pages: KB_PURGE_PAGES_PER_BATCH });
    expect(await inTree()).toBe(total - KB_PURGE_PAGES_PER_BATCH);
    expect(await exists(root)).toBe(true);
    // no remaining row points at a missing parent
    const orphans = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM kb_pages c
       WHERE c.delete_batch_id = ${b} AND c.parent_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM kb_pages p WHERE p.id = c.parent_id)`;
    expect(orphans[0].n).toBe(0);

    const rest = await purgeNextRootScoped(sweeper, [tenant]);
    expect(rest).toMatchObject({ kind: "purged", id: root, pages: total - KB_PURGE_PAGES_PER_BATCH });
    expect(await inTree()).toBe(0);
    expect(await exists(root)).toBe(false);
  }, 120_000);

  it("a delete of >= 1,500 rows stamps ONE deleted_at on the whole batch (single clock read per statement)", async () => {
    const root = await pages.create(principal, source, { space: company, title: "big batch" } as never);
    await insertMany({ spaceId: company, parentId: root.id, count: 1500, prefix: "k" });
    const result = await trash.delete(principal, source, root.id);
    expect(result.deleted_count).toBe(1501);
    const rows = await prisma.$queryRaw<Array<{ n: number; distinct_stamps: number; distinct_users: number }>>`
      SELECT count(*)::int AS n, count(DISTINCT deleted_at)::int AS distinct_stamps, count(DISTINCT deleted_by)::int AS distinct_users
        FROM kb_pages WHERE delete_batch_id = ${result.delete_batch_id}`;
    expect(rows[0]).toEqual({ n: 1501, distinct_stamps: 1, distinct_users: 1 });
  }, 120_000);

  // -------------------------------------------------------------------------------------------
  // (c) the real restore, mid-flight, against the purge
  // -------------------------------------------------------------------------------------------
  it("a REAL restore in flight (holding the space and page locks) wins: the purge reports busy and the page ends live", async () => {
    const created = await pages.create(principal, source, { space: company, title: "contested" } as never);
    await trash.delete(principal, source, created.id);
    await prisma.$executeRaw`UPDATE kb_pages SET deleted_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '800 days' WHERE id = ${created.id}`;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const gated = new KbSaveHookRegistry();
    gated.register({
      name: "gate",
      run: async () => {
        entered();
        await gate;
      },
    });
    const slowTrash = new KbTrashService(pagesRepository, trashRepository, resolver, gated, relaxedRateLimiter(), relaxedLimitsConfig());
    const restoring = slowTrash.restore(principal, source, created.id);
    await inside; // the restore transaction holds the space lock, the page lock and the row lock now

    const outcomes = await purgeUntil({
      sweeper,
      tenantIds: [tenant],
      until: (o) => o.kind === "busy" && o.id === created.id,
    });
    expect(outcomes.some((o) => o.kind === "busy" && o.id === created.id)).toBe(true);
    expect(await exists(created.id)).toBe(true);

    release();
    await expect(restoring).resolves.toMatchObject({ id: created.id, restored_count: 1 });
    expect((await pageRow(created.id)).deleted_at).toBeNull();
    await drainRoots();
    expect(await exists(created.id)).toBe(true);
  }, 60_000);

  // -------------------------------------------------------------------------------------------
  // (d) delete vs concurrent save
  // -------------------------------------------------------------------------------------------
  it("a delete racing a save ends consistently: the page is trashed, the saved version (if any) is the latest row, no 500", async () => {
    for (let i = 0; i < 5; i++) {
      const created = await pages.create(principal, source, { space: company, title: `race ${i}`, content_md: "v1" } as never);
      const save = runWithSessionRetry(() =>
        pagesRepository.transaction((tx) =>
          versions.applySave(tx, { tenantId: tenant, pageId: created.id, source, title: "T", contentMd: `saved ${i}` }),
        ),
      ).then(
        () => "saved" as const,
        (error) => error,
      );
      const del = trash.delete(principal, source, created.id);
      const [saved, deleted] = await Promise.all([save, del]);
      expect(deleted.deleted_count).toBe(1);
      if (saved !== "saved") {
        expect(code(saved)).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "page.trashed" } });
      }
      const row = await pageRow(created.id);
      expect(row.deleted_at).not.toBeNull();
      const latest = await prisma.kbPageVersion.findFirstOrThrow({ where: { page_id: created.id }, orderBy: { version: "desc" } });
      expect(latest.version).toBe(row.version);
      expect(latest.content_md).toBe(row.content_md);
    }
  }, 120_000);

  // -------------------------------------------------------------------------------------------
  // (e) caps on restore with real rows
  // -------------------------------------------------------------------------------------------
  it("restore re-checks depth with the subtree height included (KB_LIMIT_EXCEEDED depth) on real rows", async () => {
    let parent: string | null = null;
    let leaf = "";
    for (let level = 1; level <= 6; level++) {
      const created = await pages.create(principal, source, { space: company, title: `chain ${level}`, ...(parent ? { parent } : {}) } as never);
      parent = created.id;
      leaf = created.id;
    }
    const b = batch();
    const top = await rawPage({ spaceId: company, parentId: leaf, position: "t0", batchId: b });
    const mid = await rawPage({ spaceId: company, parentId: top, position: "t0", batchId: b });
    await rawPage({ spaceId: company, parentId: mid, position: "t0", batchId: b });
    const error = await trash.restore(principal, source, top).catch((e) => e);
    expect(status(error)).toBe(422);
    expect(code(error)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "depth" } });
    expect((await pageRow(top)).deleted_at).not.toBeNull();
    // one level less fits exactly (6 + 2 = 8)
    const shallow = await rawPage({ spaceId: company, parentId: leaf, position: "t1", batchId: batch() });
    await expect(trash.restore(principal, source, shallow)).resolves.toMatchObject({ restored_count: 1 });
  }, 60_000);

  it("restore re-checks the children cap of the parent (children_per_parent) on real rows", async () => {
    const parent = await pages.create(principal, source, { space: company, title: "crowded" } as never);
    await insertMany({ spaceId: company, parentId: parent.id, count: KB_LIMITS.childrenPerParent, prefix: "c" });
    const trashed = await rawPage({ spaceId: company, parentId: parent.id, position: "zz", batchId: batch() });
    const error = await trash.restore(principal, source, trashed).catch((e) => e);
    expect(code(error)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "children_per_parent" } });
    expect((await pageRow(trashed)).deleted_at).not.toBeNull();
  }, 60_000);

  it("restore re-checks the 10,000 live pages of the space (pages_per_space) on real rows", async () => {
    await insertMany({ spaceId: spCap, parentId: null, count: KB_LIMITS.pagesPerSpace - 1, prefix: "p", by: capOwner });
    const b = batch();
    const two = await rawPage({ spaceId: spCap, position: "t0", batchId: b, by: capOwner });
    await rawPage({ spaceId: spCap, parentId: two, position: "t0", batchId: b, by: capOwner });
    const error = await trash.restore(capPrincipal, capSource, two).catch((e) => e);
    expect(code(error)).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "pages_per_space" } });
    // a single page lands exactly on the cap
    const one = await rawPage({ spaceId: spCap, position: "t1", batchId: batch(), by: capOwner });
    await expect(trash.restore(capPrincipal, capSource, one)).resolves.toMatchObject({ restored_count: 1 });
    const live = await prisma.kbPage.count({ where: { space_id: spCap, deleted_at: null } });
    expect(live).toBe(KB_LIMITS.pagesPerSpace);
  }, 120_000);

  // -------------------------------------------------------------------------------------------
  // (f) a failing root is skipped and does not block the others
  // -------------------------------------------------------------------------------------------
  it("a root that cannot be purged (attachment rows, no contributor) fails alone, is backed off, and the healthy root still goes", async () => {
    const stuck = await rawPage({ spaceId: company, position: "s0", batchId: batch() });
    await prisma.kbAttachment.create({
      data: { id: randomUUID(), tenant_id: tenant, page_id: stuck, filename: "a.png", mime_type: "image/png", size_bytes: 10, created_by: admin },
    });
    const healthy = await rawPage({ spaceId: company, position: "s1", batchId: batch() });
    // the stuck root is the OLDEST: it is tried first and fails, the younger healthy root is still purged
    await prisma.$executeRaw`UPDATE kb_pages SET deleted_at = deleted_at - interval '100 days' WHERE id = ${stuck}`;

    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const first = await runOnceScoped(sweeper, [tenant]);
      expect(first.failed).toBeGreaterThanOrEqual(1);
      expect(Object.keys(first.failureCodes).length).toBeGreaterThanOrEqual(1);
      expect(await exists(healthy)).toBe(false);
      expect(await exists(stuck)).toBe(true);
      expect((await pageRow(stuck)).deleted_at).not.toBeNull(); // rolled back, intact

      const second = await runOnceScoped(sweeper, [tenant]); // backed off: not attempted again at once
      expect(second.failed).toBe(0);
    } finally {
      log.mockRestore();
    }
  }, 120_000);
});
