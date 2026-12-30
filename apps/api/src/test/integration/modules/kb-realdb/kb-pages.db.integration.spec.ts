import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext, migrationSourceContext } from "../../../../modules/kb/context/source-context.js";
import { generateShortId, SHORT_ID_ALPHABET } from "../../../../modules/kb/domain/short-id.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";
import { createStatementCounter, median, recordMetric, timeMsAsync } from "../../../test-metrics.js";

/**
 * Page creation on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL). The CI database
 * comes from `prisma db push`, so the partial unique indexes of the kb_core migration may be absent:
 * assertions that need them check `pg_indexes` first. Cleanup uses DELETE (never TRUNCATE) and sets
 * `kb.purge` with `set_config(..., true)` inside a transaction for the spaces.
 */
describeDb("kb page create on PostgreSQL (AC-05, AC-18, AC-46)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let repository: KbPagesRepository;
  let service: KbPagesService;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const ensureTenant = randomUUID();
  const actor = randomUUID();
  const spaceId = randomUUID();
  const otherSpaceId = randomUUID();
  const principal: KbPrincipal = {
    userId: actor,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const human = buildSourceContext({ user: { userId: actor, tenantId: tenant, teamIds: [] } });

  const create = (over: Record<string, unknown> = {}) =>
    service.create(principal, human, { space: spaceId, title: "Page", ...over } as never);

  /** A caller of its own: one caller holds at most 2 concurrent creates per instance (429 concurrent_writes). */
  const createAs = (userId: string, over: Record<string, unknown> = {}) =>
    service.create(
      { ...principal, userId },
      buildSourceContext({ user: { userId, tenantId: tenant, teamIds: [] } }),
      { space: spaceId, title: "Page", ...over } as never,
    );

  async function indexExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = ${name}`;
    return (rows[0]?.n ?? 0) > 0;
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    repository = new KbPagesRepository(prisma);
    service = new KbPagesService(
      repository,
      new KbPageResolver(repository),
      new KbSaveHookRegistry(),
      { withMissionRef: async (source: unknown) => source } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig(),
    );
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: otherSpaceId, tenant_id: otherTenant, kind: "company" } });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const tenants = [tenant, otherTenant, ensureTenant];
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants }, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.tenant.deleteMany({ where: { id: ensureTenant } });
    await moduleRef?.close();
  }, 120_000);

  it("creates page, version 1 (open session), revision hash and event rows in one transaction", async () => {
    const result = await create({ title: "Runbook", content_md: "" });
    expect(result).toMatchObject({ revision: 1, version: 1, space_kind: "company" });
    expect(result.short_id).toHaveLength(10);
    expect(result.url_path).toBe(`/kb/_company/runbook-${result.short_id}`);

    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id: result.id } });
    expect(page).toMatchObject({ version: 1, revision: 1, created_by: actor, updated_by: actor, parent_id: null });
    const versions = await prisma.kbPageVersion.findMany({ where: { page_id: result.id } });
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 1, source: "human", actor_id: actor, closed_at: null, title: "Runbook" });
    const revisions = await prisma.kbPageRevision.findMany({ where: { page_id: result.id } });
    expect(revisions).toEqual([
      { page_id: result.id, revision: 1, tenant_id: tenant, content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    const events = await prisma.kbPageEvent.findMany({ where: { page_id: result.id } });
    expect(events).toMatchObject([{ type: "created", actor_id: actor, source: "human", version: 1 }]);
  });

  it("stores version 1 already closed, with no open session, for the migration source", async () => {
    const migration = migrationSourceContext({ tenantId: tenant, actorUserId: actor, teamIds: [] });
    const result = await service.create(principal, migration, { space: spaceId, title: "Legacy" } as never);
    const versions = await prisma.kbPageVersion.findMany({ where: { page_id: result.id } });
    expect(versions).toHaveLength(1);
    expect(versions[0].source).toBe("migration");
    expect(versions[0].closed_at).not.toBeNull();
    expect(versions[0].closed_at!.getTime()).toBeGreaterThanOrEqual(versions[0].started_at.getTime());
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id: result.id } });
    expect(page.index_dirty_at).not.toBeNull();
  });

  it("two concurrent creates get distinct short ids and distinct positions", async () => {
    const [a, b] = await Promise.all([create({ title: "A" }), create({ title: "B" })]);
    expect(a.short_id).not.toBe(b.short_id);
    const rows = await prisma.kbPage.findMany({ where: { id: { in: [a.id, b.id] } }, select: { position: true } });
    expect(new Set(rows.map((r) => r.position)).size).toBe(2);
  });

  it("1,000 creates at the end of the space root, 8 callers at a time, keep positions unique and monotone per caller, with no insert conflict", async () => {
    // The space root is not capped at 500 children (only the 10,000 pages of the space).
    const conflicts: unknown[] = [];
    const original = repository.insertPage.bind(repository);
    const spy = jest.spyOn(repository, "insertPage").mockImplementation(async (...args) => {
      try {
        return await original(...args);
      } catch (error) {
        conflicts.push(error);
        throw error;
      }
    });
    const total = 1000;
    let next = 0;
    const perCaller: string[][] = [];
    const worker = async () => {
      const userId = randomUUID();
      const mine: string[] = [];
      perCaller.push(mine);
      while (next < total) {
        const n = next++;
        mine.push((await createAs(userId, { title: `n${n}` })).id);
      }
    };
    try {
      await Promise.all(Array.from({ length: 8 }, worker));
    } finally {
      spy.mockRestore();
    }
    expect(conflicts).toEqual([]);
    const rows = await prisma.kbPage.findMany({
      where: { tenant_id: tenant, space_id: spaceId, parent_id: null, deleted_at: null },
      select: { id: true, position: true },
    });
    expect(rows.length).toBeGreaterThanOrEqual(total);
    const positionOf = new Map(rows.map((r) => [r.id, r.position]));
    expect(new Set(positionOf.values()).size).toBe(rows.length);
    // Appends serialized by the lock: each caller's own pages come out in increasing position.
    for (const mine of perCaller) {
      const positions = mine.map((id) => positionOf.get(id) as string);
      expect([...positions].sort()).toEqual(positions);
    }
  }, 180_000);

  it("refuses the 501st child of one parent under concurrency (the cap is checked under the lock)", async () => {
    const holder = await create({ title: "Holder" });
    const results: Array<"ok" | "limit"> = [];
    let next = 0;
    const worker = async () => {
      const userId = randomUUID();
      while (next < 510) {
        next++;
        try {
          await createAs(userId, { title: "c", parent: holder.id });
          results.push("ok");
        } catch (error) {
          expect(JSON.stringify((error as { getResponse?: () => unknown }).getResponse?.())).toContain("children_per_parent");
          results.push("limit");
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    expect(results.filter((r) => r === "ok")).toHaveLength(500);
    expect(await prisma.kbPage.count({ where: { tenant_id: tenant, parent_id: holder.id } })).toBe(500);
  }, 180_000);

  it("a position collision under the lock (stale neighbour) retries the whole transaction (needs the kb_core sibling index)", async () => {
    if (!(await indexExists("kb_pages_sibling_position_idx"))) {
      console.warn("kb_pages_sibling_position_idx missing (db push database): position collision test not applicable");
      return;
    }
    const holder = await create({ title: "Collide" });
    const c1 = await create({ title: "c1", parent: holder.id });
    const c2 = await create({ title: "c2", parent: holder.id });
    const p1 = (await prisma.kbPage.findUniqueOrThrow({ where: { id: c1.id } })).position;
    const p2 = (await prisma.kbPage.findUniqueOrThrow({ where: { id: c2.id } })).position;
    const transaction = jest.spyOn(repository, "transaction");
    // A stale "last sibling" makes the computed key equal to c2's: the unique index swallows the insert
    // (zero rows, not a short id), KbPageInsertConflict is thrown and the whole transaction is retried.
    jest.spyOn(repository, "lastPosition").mockResolvedValueOnce(p1);
    const c3 = await create({ title: "c3", parent: holder.id });
    expect(transaction).toHaveBeenCalledTimes(2);
    const p3 = (await prisma.kbPage.findUniqueOrThrow({ where: { id: c3.id } })).position;
    expect(p3).not.toBe(p2);
    expect(p3 > p2).toBe(true);
    jest.restoreAllMocks();
  });

  it("concurrent inserts after the same sibling stay unique under the lock", async () => {
    const first = await create({ title: "gap-a" });
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createAs(randomUUID(), { title: `gap-${i}`, after: first.id })));
    const created = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof create>>> => r.status === "fulfilled");
    expect(created.length).toBe(6);
    const rows = await prisma.kbPage.findMany({ where: { id: { in: created.map((r) => r.value.id) } }, select: { position: true } });
    expect(new Set(rows.map((r) => r.position)).size).toBe(6);
  });

  it("a short id held by two trashed pages stays held (unique index covers every row)", async () => {
    const [a, b] = [await create({ title: "T1" }), await create({ title: "T2" })];
    for (const page of [a, b]) {
      await prisma.kbPage.update({ where: { id: page.id }, data: { deleted_at: new Date(), deleted_by: actor, delete_batch_id: randomUUID() } });
    }
    for (const page of [a, b]) {
      const inserted = await repository.transaction((tx) =>
        repository.insertPage(tx, {
          id: randomUUID(),
          tenantId: tenant,
          spaceId,
          parentId: null,
          position: `R${generateShortId()}`,
          shortId: page.short_id,
          title: "dup",
          contentMd: "",
          actorId: actor,
        }),
      );
      expect(inserted).toBeNull();
    }
  });

  it("a short id held by a trashed page is never assigned again (unique index covers trashed rows)", async () => {
    const trashed = await create({ title: "To trash" });
    await prisma.kbPage.update({ where: { id: trashed.id }, data: { deleted_at: new Date(), deleted_by: actor, delete_batch_id: randomUUID() } });
    const inserted = await repository.transaction((tx) =>
      repository.insertPage(tx, {
        id: randomUUID(),
        tenantId: tenant,
        spaceId,
        parentId: null,
        position: `Q${generateShortId()}`.slice(0, 20),
        shortId: trashed.short_id,
        title: "dup",
        contentMd: "",
        actorId: actor,
      }),
    );
    expect(inserted).toBeNull();
    expect(await prisma.kbPage.count({ where: { short_id: trashed.short_id } })).toBe(1);
  });

  it("the database refuses a second open version row of the same page (needs the kb_core indexes)", async () => {
    if (!(await indexExists("kb_page_versions_one_open_per_page_idx"))) {
      console.warn("kb_page_versions_one_open_per_page_idx missing (db push database): open-session test not applicable");
      return;
    }
    const result = await create({ title: "Session" });
    await expect(
      prisma.$executeRaw`
        INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id, started_at, last_save_at)
        VALUES (${randomUUID()}, ${tenant}, ${result.id}, 2, 't', '', 'agent'::"KbSource", ${actor}, now(), now())`,
    ).rejects.toThrow();
  });

  it("a create blocked by the held space-tree lock answers 429 space_write_contention within the lock timeout", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => (markLocked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))`;
        markLocked();
        await held;
      },
      { timeout: 30_000 },
    );
    try {
      // the create starts only once the holder owns the lock (no sleep: BR-02); a holder that fails first fails the test
      await Promise.race([locked, holder.then(() => Promise.reject(new Error("the holder ended before taking the lock")))]);
      const { result, ms: elapsed } = await timeMsAsync(() =>
        create({ title: "blocked" }).then(
          () => null,
          (e: unknown) => e,
        ),
      );
      const error = result as { getStatus?: () => number; getResponse?: () => unknown; headers?: Record<string, string> } | null;
      recordMetric("kb.pages.create.blocked-by-tree-lock", elapsed, "ms");
      expect(error).not.toBeNull();
      expect(error?.getStatus?.()).toBe(429);
      expect(error?.getResponse?.()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "space_write_contention" } });
      expect(error?.headers).toEqual({ "Retry-After": "2" });
      // it waited for the lock timeout (a lower bound holds on any runner); no upper bound (AC-03)
      expect(elapsed).toBeGreaterThanOrEqual(1500);
    } finally {
      release();
      await holder;
    }
    await expect(create({ title: "after release" })).resolves.toBeDefined();
  }, 60_000);

  it("concurrent first writes ensure ONE personal and ONE company space (same id for every caller)", async () => {
    if (!(await indexExists("kb_spaces_one_personal_per_owner_idx")) || !(await indexExists("kb_spaces_one_company_per_tenant_idx"))) {
      console.warn("kb_spaces partial unique indexes missing (db push database): concurrent ensure test not applicable");
      return;
    }
    const plan = await prisma.plan.upsert({
      where: { name: "kb-pages-db-test-plan" },
      update: {},
      create: { name: "kb-pages-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({
      data: { id: ensureTenant, user_id: actor, name: "kb ensure", type: "enterprise", plan_id: plan.id },
    });
    const owner = randomUUID();
    const run = (kind: "personal" | "company") =>
      repository.transaction(async (tx) =>
        kind === "personal"
          ? repository.ensurePersonal(tx, ensureTenant, owner)
          : repository.ensureCompany(tx, ensureTenant),
      );
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => run("personal")),
      ...Array.from({ length: 6 }, () => run("company")),
    ]);
    const personal = new Set(results.slice(0, 6));
    const company = new Set(results.slice(6));
    expect(personal.size).toBe(1);
    expect(company.size).toBe(1);
    expect([...personal][0]).not.toBeNull();
    expect([...company][0]).not.toBeNull();
    expect(await prisma.kbSpace.count({ where: { tenant_id: ensureTenant, kind: "personal", owner_user_id: owner } })).toBe(1);
    expect(await prisma.kbSpace.count({ where: { tenant_id: ensureTenant, kind: "company" } })).toBe(1);
  }, 60_000);

  it("lists a 10,000 page space in one statement ordered by position (NFR-01 500 ms p95 reported, not asserted)", async () => {
    const big = randomUUID();
    await prisma.kbSpace.create({ data: { id: big, tenant_id: otherTenant, kind: "personal", owner_user_id: actor } });
    // short ids: a run-unique 7-character prefix from the short-id alphabet plus the row number in
    // base 56 (3 characters cover 10,000 rows): never collides with other statements, specs or runs
    const prefix = generateShortId().slice(0, 7);
    await prisma.$executeRaw`
      INSERT INTO kb_pages (id, tenant_id, space_id, position, short_id, title, created_by, updated_by)
      SELECT gen_random_uuid()::text, ${otherTenant}, ${big}, 'a' || lpad(i::text, 6, '0'),
             ${prefix}::text
               || substr(${SHORT_ID_ALPHABET}::text, 1 + ((i / 3136) % 56), 1)
               || substr(${SHORT_ID_ALPHABET}::text, 1 + ((i / 56) % 56), 1)
               || substr(${SHORT_ID_ALPHABET}::text, 1 + (i % 56), 1),
             'Page ' || i, ${actor}, ${actor}
        FROM generate_series(1, 10000) AS i`;
    // load-independent (AC-03): every listing is ONE statement that orders by position in SQL
    const counter = createStatementCounter();
    const db = counter.wrap(prisma);
    const run = async () => {
      counter.reset();
      const { result: rows, ms } = await timeMsAsync(() =>
        repository.listTree(db, { tenantId: otherTenant, spaceId: big, parentId: null, depth: 8 }),
      );
      expect(counter.statements.map((s) => s.method)).toEqual(["$queryRaw"]);
      expect(counter.statements[0].sql).toMatch(/ORDER BY[^;]*\bposition\b/);
      return { rows, ms };
    };
    await run(); // warm-up
    const samples: number[] = [];
    let last = await run();
    samples.push(last.ms);
    for (let i = 0; i < 4; i++) {
      last = await run();
      samples.push(last.ms);
    }
    expect(last.rows).toHaveLength(10_000);
    const positions = last.rows.map((r) => r.position);
    expect([...positions].sort()).toEqual(positions);
    recordMetric("kb.pages.list-tree.10k", median(samples), "ms", {
      target: 500,
      // NFR-01 is a p95: with 5 samples the p95 is the slowest one
      context: { stat: "median", p95: Math.max(...samples), samples: samples.length, statements: 1 },
    });
  }, 120_000);
});
