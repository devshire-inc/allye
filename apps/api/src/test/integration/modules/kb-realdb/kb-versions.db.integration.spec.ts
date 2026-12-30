import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext, migrationSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { KbSessionSweeper } from "../../../../modules/kb/versions/kb-session-sweeper.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { IDLE_WINDOW_MS, KbVersionsService, runWithSessionRetry } from "../../../../modules/kb/versions/kb-versions.service.js";
import { describeKbDb as describeDb, failIfKbObjectMissing, relaxedLimitsConfig, relaxedRateLimiter, fixturePosition } from "./kb-db.harness.js";

/**
 * Sessions, history, restore, importVersion, sweeper and the redaction primitive on a real PostgreSQL
 * (ciOnly: skipped without OAUTH_DATABASE_URL). The CI database may come from `prisma db push`
 * (no partial indexes, no triggers): assertions that need them check `pg_indexes` / `pg_trigger`.
 * Cleanup uses DELETE (never TRUNCATE); the spaces need `kb.purge` set with set_config(..., true).
 */
describeDb("kb versions on PostgreSQL (AC-06 to AC-09, D-12)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let versionsRepository: KbVersionsRepository;
  let service: KbVersionsService;
  let pagesService: KbPagesService;
  let sweeper: KbSessionSweeper;
  const tenant = randomUUID();
  const spaceId = randomUUID();
  const actorA = randomUUID();
  const actorB = randomUUID();
  const principal: KbPrincipal = {
    userId: actorA,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const as = (userId: string, agent = false) =>
    buildSourceContext({ user: { userId, tenantId: tenant, teamIds: [], ...(agent ? { isMcpDelegation: true, clientId: "claude-code" } : {}) } });

  const newPage = async (title = "Page", content_md = "v1") => {
    const created = await pagesService.create(principal, as(actorA), { space: spaceId, title, content_md } as never);
    return created.id;
  };
  const save = (pageId: string, userId: string, contentMd: string, agent = false) =>
    runWithSessionRetry(() =>
      pagesRepository.transaction((tx) =>
        service.applySave(tx, { tenantId: tenant, pageId, source: as(userId, agent), title: "T", contentMd }),
      ),
    );
  const rowsOf = (pageId: string) => prisma.kbPageVersion.findMany({ where: { page_id: pageId }, orderBy: { version: "asc" } });
  /**
   * Ages the open session of a page. started_at moves with last_save_at (the kb_core CHECK needs
   * closed_at >= started_at and the sweeper closes at last_save_at), and the identity trigger of an
   * open row forbids touching started_at, so the update runs with triggers disabled for the transaction
   * (session_replication_role, superuser of the disposable CI database).
   */
  const backdate = (pageId: string, ms: number) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('session_replication_role', 'replica', true)`;
      await tx.$executeRaw`UPDATE kb_page_versions
                              SET last_save_at = last_save_at - (${ms}::float8 * interval '1 millisecond'),
                                  started_at = started_at - (${ms}::float8 * interval '1 millisecond')
                            WHERE page_id = ${pageId} AND closed_at IS NULL`;
    });
  /** The session sweeper lock is shared by every worker (and by kb-core.spec): retry while it is held elsewhere. */
  const sweepIdle = async (): Promise<number> => {
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      const closed = await sweeper.closeIdleSessions();
      if (closed !== null) return closed;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the kb session sweeper lock stayed held by another worker");
  };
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

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    versionsRepository = new KbVersionsRepository(prisma);
    const hooks = new KbSaveHookRegistry();
    const resolver = new KbPageResolver(pagesRepository);
    service = new KbVersionsService(versionsRepository, pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    sweeper = new KbSessionSweeper(new KbSweeperLock(prisma), versionsRepository);
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
    });
    await moduleRef?.close();
  }, 120_000);

  it("A, B, A through the engine gives versions 1, 2, 3 with one closed row per run and one open row", async () => {
    const id = await newPage("abc", "a1"); // version 1 open (A, web)
    await save(id, actorB, "b1");
    await save(id, actorA, "a2");
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.version, r.actor_id, r.closed_at !== null])).toEqual([
      [1, actorA, true],
      [2, actorB, true],
      [3, actorA, false],
    ]);
    expect(rows.map((r) => r.content_md)).toEqual(["a1", "b1", "a2"]);
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page).toMatchObject({ version: 3, revision: 3, content_md: "a2" });
    expect(page.index_dirty_at).not.toBeNull(); // closing marked the page dirty (AC-56)
    const log = await prisma.kbPageRevision.findMany({ where: { page_id: id }, orderBy: { revision: "asc" } });
    expect(log.map((r) => r.revision)).toEqual([1, 2, 3]);
  });

  it("same actor, same source updates the open row and bumps only the revision; another source closes it", async () => {
    const id = await newPage("same", "s1");
    await save(id, actorA, "s2");
    await save(id, actorA, "s3");
    expect(await rowsOf(id)).toHaveLength(1);
    expect(await prisma.kbPage.findUniqueOrThrow({ where: { id } })).toMatchObject({ version: 1, revision: 3 });
    await save(id, actorA, "s4", true); // same actor through the agent channel
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.version, r.source, r.closed_at !== null])).toEqual([[1, "human", true], [2, "agent", false]]);
    expect(rows[1].actor_client).toBe("claude-code");
  });

  it("concurrent saves of A, B and A (Promise.all) keep contiguous versions and exactly one open row", async () => {
    const id = await newPage("race", "r0");
    await Promise.all([save(id, actorA, "ra"), save(id, actorB, "rb"), save(id, actorA, "ra2")]);
    const rows = await rowsOf(id);
    expect(rows.map((r) => r.version)).toEqual(rows.map((_, i) => i + 1));
    expect(rows.filter((r) => r.closed_at === null)).toHaveLength(1);
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.version).toBe(rows.length);
    expect(page.revision).toBe(4);
    expect(rows[rows.length - 1].content_md).toBe(page.content_md);
  });

  it("a save racing the sweeper over an idle session yields exactly one new version and no 500", async () => {
    for (let i = 0; i < 6; i += 1) {
      const id = await newPage(`sweep-${i}`, "x");
      await backdate(id, IDLE_WINDOW_MS + 60_000);
      const [saved] = await Promise.all([save(id, actorA, `y${i}`), sweeper.closeIdleSessions()]);
      expect(saved.version).toBe(2);
      const rows = await rowsOf(id);
      expect(rows.map((r) => [r.version, r.closed_at !== null])).toEqual([[1, true], [2, false]]);
      // closed at its last save, not at the sweep
      expect(rows[0].closed_at!.getTime()).toBeLessThanOrEqual(rows[0].last_save_at.getTime());
    }
  }, 60_000);

  it("the sweeper closes idle sessions at their last save, marks dirty and is idempotent", async () => {
    const id = await newPage("idle", "i");
    await prisma.kbPage.update({ where: { id }, data: { index_dirty_at: null } });
    await backdate(id, IDLE_WINDOW_MS + 1_000);
    await sweepIdle();
    const [row] = await rowsOf(id);
    expect(row.closed_at).not.toBeNull();
    expect(row.closed_at!.getTime()).toBe(row.last_save_at.getTime());
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id } })).index_dirty_at).not.toBeNull();
    // idempotent for THIS page: a second run neither reopens nor re-stamps the row (the table is shared)
    await sweepIdle();
    const [again] = await rowsOf(id);
    expect(again.closed_at!.getTime()).toBe(row.closed_at!.getTime());
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it("closes sessions of a page of a project space whose project is gone or archived (no project join)", async () => {
    const projectSpace = randomUUID();
    const pageId = randomUUID();
    await prisma.kbSpace.create({ data: { id: projectSpace, tenant_id: tenant, kind: "project", project_id: randomUUID() } });
    await prisma.kbPage.create({
      data: {
        id: pageId, tenant_id: tenant, space_id: projectSpace, position: "a0", short_id: "Zq7Xp3mQ9a", title: "p",
        content_md: "c", version: 1, revision: 1, created_by: actorA, updated_by: actorA,
      },
    });
    await prisma.kbPageVersion.create({
      data: {
        id: randomUUID(), tenant_id: tenant, page_id: pageId, version: 1, title: "p", content_md: "c", source: "human",
        actor_id: actorA, last_save_at: new Date(Date.now() - IDLE_WINDOW_MS - 60_000), started_at: new Date(Date.now() - IDLE_WINDOW_MS - 120_000),
      },
    });
    await sweepIdle();
    expect((await rowsOf(pageId))[0].closed_at).not.toBeNull();
  });

  it("the database allows one open row per page (needs the kb_core partial index)", async () => {
    if (!(await indexExists("kb_page_versions_one_open_per_page_idx"))) {
      notApplicable("one-open-row index missing");
      return;
    }
    const id = await newPage("one-open", "o");
    await expect(
      prisma.kbPageVersion.create({
        data: { id: randomUUID(), tenant_id: tenant, page_id: id, version: 2, title: "x", content_md: "x", source: "agent", actor_id: actorB },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("a closed version is frozen by the trigger (needs the kb_core trigger), an open row is not", async () => {
    if (!(await triggerExists("kb_page_versions_closed_frozen"))) {
      notApplicable("kb_page_versions_closed_frozen missing");
      return;
    }
    const id = await newPage("frozen", "f1");
    await save(id, actorB, "f2"); // closes version 1
    await expect(
      prisma.$executeRaw`UPDATE kb_page_versions SET content_md = 'tampered' WHERE page_id = ${id} AND version = 1`,
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE kb_page_versions SET content_md = 'ok' WHERE page_id = ${id} AND version = 2`,
    ).resolves.toBe(1);
  });

  it("restore creates a closed version with restored_from, closes the open session and is a no-op for equal content", async () => {
    const id = await newPage("Original title", "first body");
    await save(id, actorB, "second body");
    const result = await service.restoreVersion(principal, as(actorA), id, "1");
    expect(result).toMatchObject({ id, version: 3, created: true, restored_from: 1 });
    const rows = await rowsOf(id);
    expect(rows.every((r) => r.closed_at !== null)).toBe(true);
    expect(rows[2]).toMatchObject({ version: 3, restored_from: 1, content_md: "first body", title: "Original title" });
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page).toMatchObject({ version: 3, content_md: "first body", title: "Original title", parent_id: null });
    const again = await service.restoreVersion(principal, as(actorA), id, "3");
    expect(again).toMatchObject({ created: false, version: 3 });
    expect(await rowsOf(id)).toHaveLength(3);
  });

  it("history reads: list, get and diff", async () => {
    const id = await newPage("History", "# A\n\none\n");
    await save(id, actorB, "# A\n\ntwo\n");
    const list = await service.listVersions(principal, id, { limit: "1" });
    expect(list.items.map((i) => i.version)).toEqual([2]);
    expect(list.next_cursor).toBe("2");
    const v1 = await service.getVersion(principal, id, "1");
    expect(v1.content_md).toBe("# A\n\none\n");
    const diff = await service.diffVersions(principal, id, { from: "1", to: "2" });
    expect(diff.items.map((i) => i.type)).toContain("changed");
  });

  it("importVersion inserts a closed historical row and changes the page only for the latest version", async () => {
    const id = await newPage("Imported", "now");
    const migration = migrationSourceContext({ tenantId: tenant, actorUserId: actorA, teamIds: [] });
    const at = (iso: string) => new Date(iso);
    const base = {
      tenantId: tenant, pageId: id, source: migration, title: "Old", contentMd: "old",
      startedAt: at("2026-01-01T10:00:00Z"), lastSaveAt: at("2026-01-01T10:01:00Z"), closedAt: at("2026-01-01T10:02:00Z"),
      links: { pageIds: [], specIds: [], author: { userId: actorA, tenantId: tenant, teamIds: [], permissions: new Set<string>(), active: true } },
    };
    // page is at version 1; version 2 is the latest -> page changes
    await expect(pagesRepository.transaction((tx) => service.importVersion(tx, { ...base, version: 2 }))).resolves.toEqual({ version: 2, latest: true });
    expect(await prisma.kbPage.findUniqueOrThrow({ where: { id } })).toMatchObject({ version: 2, content_md: "old", title: "Old" });
    // a duplicate is refused, a lower unused number is historical only
    await expect(pagesRepository.transaction((tx) => service.importVersion(tx, { ...base, version: 2 }))).rejects.toMatchObject({
      response: { details: { rule: "version.duplicate" } },
    });
    const rows = await rowsOf(id);
    expect(rows.find((r) => r.version === 2)).toMatchObject({ source: "migration", actor_id: actorA });
    expect(rows.find((r) => r.version === 2)!.closed_at).not.toBeNull();
    expect(rows.filter((r) => r.closed_at === null)).toHaveLength(0);
  });

  it("redactVersionRows redacts only closed rows holding the string, with a strictly newer redacted_at each time", async () => {
    const secret = "sk_live_0123456789";
    const id = await newPage(`Title ${secret}`, `body ${secret} end`);
    await save(id, actorB, "clean body");
    await save(id, actorA, `again ${secret}`);
    await save(id, actorB, "final");
    const { ids: changed, complete } = await pagesRepository.transaction((tx) =>
      versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: secret, replacement: "[redacted]" }),
    );
    expect(complete).toBe(true);
    const rows = await rowsOf(id);
    const redactedVersions = rows.filter((r) => changed.includes(r.id)).map((r) => r.version).sort();
    expect(redactedVersions).toEqual([1, 3]);
    for (const r of rows.filter((x) => changed.includes(x.id))) {
      expect(r.content_md).not.toContain(secret);
      expect(r.title).not.toContain(secret);
      expect(r.redacted_at).not.toBeNull();
    }
    expect(rows.find((r) => r.version === 2)!.redacted_at).toBeNull();
    const first = rows.find((r) => r.version === 1)!.redacted_at!;
    // a second string in the same row: the stamp must be strictly newer (the trigger enforces it)
    await pagesRepository.transaction((tx) =>
      versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: "body [redacted]", replacement: "[x]" }),
    );
    const second = (await rowsOf(id)).find((r) => r.version === 1)!.redacted_at!;
    expect(second.getTime()).toBeGreaterThan(first.getTime());
    // nothing left to redact
    expect(
      await pagesRepository.transaction((tx) =>
        versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: secret, replacement: "[redacted]" }),
      ),
    ).toEqual({ ids: [], complete: true });
  });

  it("redaction removes a needle the replacement recomposed (re-picked until none remains)", async () => {
    const id = await newPage("recompose", "123" + "12345678" + "5678");
    await save(id, actorB, "later");
    const result = await pagesRepository.transaction((tx) =>
      versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: "12345678", replacement: "4" }),
    );
    expect(result.complete).toBe(true);
    const [first] = await rowsOf(id);
    expect(first.content_md).toBe("4");
    expect(first.redacted_at).not.toBeNull();
  });

  it("redaction drains more than one batch of closed rows (250 rows) and reports complete", async () => {
    const secret = "tok_secret_987654";
    const id = await newPage("many", `v1 ${secret}`);
    const base = Date.now() - 3_600_000;
    await prisma.kbPageVersion.createMany({
      data: Array.from({ length: 250 }, (_, i) => ({
        id: randomUUID(), tenant_id: tenant, page_id: id, version: i + 2, title: "m", content_md: `n${i} ${secret}`,
        source: "human" as const, actor_id: actorB, started_at: new Date(base + i), last_save_at: new Date(base + i), closed_at: new Date(base + i),
      })),
    });
    await prisma.$executeRaw`UPDATE kb_page_versions SET closed_at = last_save_at WHERE page_id = ${id} AND closed_at IS NULL`;
    const result = await pagesRepository.transaction((tx) =>
      versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: secret, replacement: "[x]" }),
    );
    expect(result.complete).toBe(true);
    expect(result.ids).toHaveLength(251);
    expect(await prisma.kbPageVersion.count({ where: { page_id: id, content_md: { contains: secret } } })).toBe(0);
  }, 60_000);

  it("writes consistent UTC timestamps when the session TimeZone is not UTC (save, restore row and create path)", async () => {
    const id = await newPage("tz", "tz1");
    await pagesRepository.transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TimeZone = 'America/Sao_Paulo'`;
      await service.applySave(tx, { tenantId: tenant, pageId: id, source: as(actorB), title: "T", contentMd: "tz2" });
      await service.applySave(tx, {
        tenantId: tenant, pageId: id, source: as(actorB),
        restore: { version: 1, load: async () => ({ title: "tz", contentMd: "tz1" }) },
      });
    });
    // the create path (pages repository) in the same non-UTC session
    const created = randomUUID();
    await prisma.kbPage.create({
      data: {
        id: created, tenant_id: tenant, space_id: spaceId, position: fixturePosition(`tz${Date.now()}`), short_id: randomUUID().replace(/-/g, "").slice(0, 10),
        title: "c", content_md: "c", version: 1, revision: 1, created_by: actorA, updated_by: actorA,
      },
    });
    await pagesRepository.transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TimeZone = 'America/Sao_Paulo'`;
      await pagesRepository.insertVersion(tx, {
        id: randomUUID(), tenantId: tenant, pageId: created, title: "c", contentMd: "c", source: "migration",
        actorId: actorA, actorClient: null, missionRef: null, closed: true,
      });
    });
    const [createdRow] = await rowsOf(created);
    expect(createdRow.started_at.getTime()).toBe(createdRow.last_save_at.getTime());
    expect(createdRow.closed_at!.getTime()).toBe(createdRow.started_at.getTime());
    expect(Math.abs(createdRow.started_at.getTime() - Date.now())).toBeLessThan(60_000);
    const rows = await rowsOf(id);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) {
      expect(Math.abs(r.started_at.getTime() - Date.now())).toBeLessThan(60_000); // a 3 h shift would show here
      if (r.closed_at) expect(r.closed_at.getTime()).toBeGreaterThanOrEqual(r.started_at.getTime());
    }
    const restored = rows.find((r) => r.restored_from === 1)!;
    expect(restored.started_at.getTime()).toBe(restored.last_save_at.getTime());
    expect(restored.closed_at!.getTime()).toBe(restored.started_at.getTime());
  });

  it("restore racing a committed redaction never resurrects the redacted text (re-read under the page lock)", async () => {
    const secret = "pw_hunter2_secret";
    const id = await newPage("race-redact", `first ${secret}`);
    await save(id, actorB, "clean second");
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let locked: () => void = () => undefined;
    const lockTaken = new Promise<void>((r) => (locked = r));
    const redaction = pagesRepository.transaction(async (tx) => {
      await versionsRepository.lockPage(tx, tenant, id);
      await versionsRepository.redactVersionRows(tx, { tenantId: tenant, pageId: id, needle: secret, replacement: "[redacted]" });
      locked();
      await held;
    });
    await lockTaken; // the redaction tx holds the page lock and has rewritten the rows (uncommitted)
    const restoring = service.restoreVersion(principal, as(actorA), id, "1").catch((e) => e);
    // deterministic: wait until a backend is blocked on a row lock of kb_pages (the restore at lockPage)
    for (let i = 0; i < 400; i += 1) {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM kb_pages%'`;
      if ((rows[0]?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 25));
      if (i === 399) throw new Error("the restore never reached the page lock");
    }
    release();
    await redaction;
    const outcome = await restoring;
    expect(outcome.getResponse?.()).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "version.redacted" } });
    expect((await rowsOf(id)).map((r) => r.version)).toEqual([1, 2]);
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id } })).content_md).toBe("clean second");
  }, 30_000);

  it("an agent restore keeps source, client and mission reference; an empty historical title restores", async () => {
    const id = await newPage("", "agent body");
    await save(id, actorB, "other");
    const agent = buildSourceContext({
      user: { userId: actorA, tenantId: tenant, teamIds: [], isMcpDelegation: true, clientId: "claude-code" },
    });
    const result = await service.restoreVersion(principal, Object.freeze({ ...agent, missionRef: "ALY-42.5" }), id, "1");
    expect(result).toMatchObject({ created: true, restored_from: 1 });
    const row = (await rowsOf(id)).find((r) => r.version === 3)!;
    expect(row).toMatchObject({ source: "agent", actor_client: "claude-code", mission_ref: "ALY-42.5", title: "", closed_at: expect.any(Date) });
  });
});
