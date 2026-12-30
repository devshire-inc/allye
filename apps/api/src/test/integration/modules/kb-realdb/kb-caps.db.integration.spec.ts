import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { migrationSourceContext } from "../../../../modules/kb/context/source-context.js";
import type { SourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbAgentCapsHook, KbDailyCapsHook } from "../../../../modules/kb/limits/kb-caps.hook.js";
import { KbVersionBytesMetric } from "../../../../modules/kb/limits/version-bytes.metric.js";
import type { KbSaveEvent, KbSaveKind } from "../../../../modules/kb/pages/save-hooks.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";

/**
 * The table counts of the daily and agent caps and the `kb_version_bytes` statement on PostgreSQL
 * (ciOnly: skipped without OAUTH_DATABASE_URL). The unit specs prove the decisions on a stand-in; this
 * proves the SQL itself: column names, the enum cast, the index-friendly predicates and the UTC window.
 * The clock is injected (a fixed day), rows are written with explicit timestamps.
 */
describeDb("kb daily caps and version bytes on PostgreSQL (AC-34, AC-44, NFR-04)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const actor = randomUUID();
  const otherActor = randomUUID();
  const spaceId = randomUUID();
  const otherSpaceId = randomUUID();
  const NOON = Date.parse("2026-03-10T12:00:00.000Z");
  const clock = () => NOON;
  const pages = Array.from({ length: 6 }, () => randomUUID());
  const foreignPage = randomUUID();
  const spaceTwo = randomUUID();
  const pageInSpaceTwo = randomUUID();

  const at = (iso: string) => new Date(iso);

  async function version(pageId: string, v: number, startedAt: string, extra: { source?: "human" | "agent" | "migration"; actor?: string; tenant?: string; lastSaveAt?: string } = {}) {
    await prisma.kbPageVersion.create({
      data: {
        id: randomUUID(),
        tenant_id: extra.tenant ?? tenant,
        page_id: pageId,
        version: v,
        title: `title ${v}`,
        content_md: `content ${v}`,
        source: extra.source ?? "human",
        actor_id: extra.actor ?? actor,
        started_at: at(startedAt),
        last_save_at: at(extra.lastSaveAt ?? startedAt),
        closed_at: at(extra.lastSaveAt ?? startedAt),
      },
    });
  }

  async function eventRow(pageId: string, type: string, when: string, source: "human" | "agent" = "agent", who = actor) {
    await prisma.kbPageEvent.create({
      data: { id: randomUUID(), tenant_id: tenant, page_id: pageId, type, actor_id: who, source, at: at(when) },
    });
  }

  const src = (source: "human" | "agent" | "migration", who = actor): SourceContext =>
    source === "migration"
      ? migrationSourceContext({ tenantId: tenant, actorUserId: who, teamIds: [] })
      : Object.freeze({ source, actorUserId: who, actorClient: null, missionRef: `ALY-${Math.floor(Math.random() * 1000)}`, tenantId: tenant, teamIds: [] });

  const ev = (pageId: string, kind: KbSaveKind, source: SourceContext, version = 1): KbSaveEvent => ({
    pageId, spaceId, tenantId: tenant, contentMd: "", title: "", revision: 1, version, sessionClosed: false, source, kind,
  });

  const run = (hook: { run(tx: never, e: KbSaveEvent): Promise<void> }, e: KbSaveEvent) =>
    prisma.$transaction((tx) => hook.run(tx as never, e));

  async function wipe() {
    // version rows are removed only by a purge: the guard trigger needs `kb.purge` for this transaction
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbPageEvent.deleteMany({ where: { tenant_id: { in: [tenant, otherTenant] } } });
      await tx.kbPageVersion.deleteMany({ where: { tenant_id: { in: [tenant, otherTenant] } } });
    });
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: otherSpaceId, tenant_id: otherTenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: spaceTwo, tenant_id: tenant, kind: "personal", owner_user_id: actor } });
    await prisma.kbPage.create({
      data: {
        id: pageInSpaceTwo, tenant_id: tenant, space_id: spaceTwo, position: "a0",
        short_id: pageInSpaceTwo.replace(/-/g, "").slice(0, 10), title: "p-two", created_by: actor, updated_by: actor,
      },
    });
    for (const [i, id] of [...pages, foreignPage].entries()) {
      const isForeign = id === foreignPage;
      await prisma.kbPage.create({
        data: {
          id,
          tenant_id: isForeign ? otherTenant : tenant,
          space_id: isForeign ? otherSpaceId : spaceId,
          position: `a${i}`,
          short_id: id.replace(/-/g, "").slice(0, 10),
          title: `p${i}`,
          created_by: actor,
          updated_by: actor,
        },
      });
    }
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await wipe();
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: [tenant, otherTenant] } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: [tenant, otherTenant] } } });
    });
    await moduleRef?.close();
  }, 60_000);

  beforeEach(wipe);

  it("versions per page per day: the cap-th row of the UTC day is accepted, the next is refused, yesterday's last millisecond is not counted", async () => {
    const hook = new KbDailyCapsHook(() => 3, clock);
    await version(pages[0], 1, "2026-03-09T23:59:59.999Z");
    await version(pages[0], 2, "2026-03-10T00:00:00.000Z");
    await version(pages[0], 3, "2026-03-10T08:00:00.000Z");
    await version(pages[0], 4, "2026-03-10T23:59:59.999Z");
    await expect(run(hook, ev(pages[0], "save", src("human"), 4))).resolves.toBeUndefined();
    await version(pages[0], 5, "2026-03-10T09:00:00.000Z");
    await expect(run(hook, ev(pages[0], "save", src("human"), 5))).rejects.toMatchObject({
      response: { code: "KB_LIMIT_EXCEEDED", details: { limit: "versions_per_page_per_day", cap: 3 } },
    });
    // another page and another tenant are untouched
    await expect(run(hook, ev(pages[1], "save", src("human"), 1))).resolves.toBeUndefined();
    // the migration source is not exempt from this count cap
    await expect(run(hook, ev(pages[0], "save", src("migration"), 5))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
  });

  it("per-user daily bytes: sums the user's stored sizes of today, per user, with the newest-first bounded statement", async () => {
    await version(pages[0], 1, "2026-03-10T01:00:00.000Z");
    await version(pages[1], 1, "2026-03-10T02:00:00.000Z");
    await version(pages[2], 1, "2026-03-10T03:00:00.000Z", { actor: otherActor });
    await version(pages[3], 1, "2026-03-09T23:59:59.999Z");
    const sizes = await prisma.$queryRaw<Array<{ b: number }>>`
      SELECT pg_column_size(content_md)::int AS b FROM kb_page_versions WHERE tenant_id = ${tenant} AND actor_id = ${actor}
       AND started_at >= ${at("2026-03-10T00:00:00.000Z")} AND started_at < ${at("2026-03-11T00:00:00.000Z")}`;
    const mine = sizes.reduce((n, r) => n + r.b, 0);
    expect(mine).toBeGreaterThan(0);
    const roomy = new KbDailyCapsHook(() => 1000, clock, () => mine);
    await expect(run(roomy, ev(pages[1], "save", src("human"), 1))).resolves.toBeUndefined();
    const tight = new KbDailyCapsHook(() => 1000, clock, () => mine - 1);
    await expect(run(tight, ev(pages[1], "save", src("human"), 1))).rejects.toMatchObject({
      response: { details: { limit: "version_bytes_per_day" } },
    });
    const other = new KbDailyCapsHook(() => 1000, clock, () => mine - 1);
    await expect(run(other, ev(pages[2], "save", src("human", otherActor), 1))).resolves.toBeUndefined();
  });

  it("agent creates and moves per actor per day come from the events table", async () => {
    const hook = new KbAgentCapsHook(() => ({ creates: 2, moves: 2, pages: 100 }), clock);
    await eventRow(pages[0], "created", "2026-03-10T01:00:00.000Z");
    await eventRow(pages[1], "created", "2026-03-10T02:00:00.000Z");
    await eventRow(pages[2], "created", "2026-03-10T03:00:00.000Z", "human"); // another channel
    await eventRow(pages[3], "created", "2026-03-10T03:00:00.000Z", "agent", otherActor); // another actor
    await eventRow(pages[4], "created", "2026-03-09T23:59:59.999Z"); // yesterday
    await expect(run(hook, ev(pages[1], "create", src("agent")))).resolves.toBeUndefined();
    await eventRow(pages[5], "created", "2026-03-10T04:00:00.000Z");
    await expect(run(hook, ev(pages[5], "create", src("agent")))).rejects.toMatchObject({
      response: { details: { limit: "agent_creates_per_day", cap: 2 } },
    });
    await eventRow(pages[0], "moved", "2026-03-10T05:00:00.000Z");
    await eventRow(pages[1], "moved", "2026-03-10T05:01:00.000Z");
    await expect(run(hook, ev(pages[0], "move", src("agent")))).resolves.toBeUndefined();
    await eventRow(pages[2], "moved", "2026-03-10T05:02:00.000Z");
    await expect(run(hook, ev(pages[0], "move", src("agent")))).rejects.toMatchObject({
      response: { details: { limit: "agent_moves_per_day" } },
    });
  });

  it("agent distinct pages: written or restored rows count once per page, whatever the mission reference", async () => {
    const hook = new KbAgentCapsHook(() => ({ creates: 100, moves: 100, pages: 2 }), clock);
    await version(pages[0], 1, "2026-03-10T01:00:00.000Z", { source: "agent" });
    await version(pages[0], 2, "2026-03-10T02:00:00.000Z", { source: "agent" });
    await version(pages[1], 1, "2026-03-10T03:00:00.000Z", { source: "agent" });
    await version(pages[2], 1, "2026-03-10T03:30:00.000Z", { source: "human" }); // a human write is not counted
    // two distinct pages, a third write on the first page: the set did not grow
    await expect(run(hook, ev(pages[0], "save", src("agent"), 2))).resolves.toBeUndefined();
    await version(pages[3], 1, "2026-03-10T04:00:00.000Z", { source: "agent" });
    await expect(run(hook, ev(pages[3], "restore", src("agent"), 1))).rejects.toMatchObject({
      response: { details: { limit: "agent_pages_per_day", cap: 2 } },
    });
    // a session that began yesterday and was saved today counts today
    await wipe();
    await version(pages[0], 1, "2026-03-09T23:55:00.000Z", { source: "agent", lastSaveAt: "2026-03-10T00:05:00.000Z" });
    await version(pages[1], 1, "2026-03-10T01:00:00.000Z", { source: "agent" });
    await version(pages[2], 1, "2026-03-10T02:00:00.000Z", { source: "agent" });
    await expect(run(hook, ev(pages[2], "save", src("agent"), 1))).rejects.toMatchObject({ code: "KB_LIMIT_EXCEEDED" });
  });

  it("concurrent agent writes in DIFFERENT spaces at cap - 1: exactly one passes (actor advisory lock)", async () => {
    const hook = new KbAgentCapsHook(() => ({ creates: 100, moves: 100, pages: 2 }), clock);
    await version(pages[0], 1, "2026-03-10T01:00:00.000Z", { source: "agent" }); // cap - 1 = 1 page already written
    const insertAgentRow = (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], pageId: string) =>
      tx.kbPageVersion.create({
        data: {
          id: randomUUID(), tenant_id: tenant, page_id: pageId, version: 1, title: "t", content_md: "c", source: "agent",
          actor_id: actor, started_at: at("2026-03-10T06:00:00.000Z"), last_save_at: at("2026-03-10T06:00:00.000Z"),
          closed_at: at("2026-03-10T06:00:00.000Z"),
        },
      });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let firstDone!: () => void;
    const firstCounted = new Promise<void>((r) => (firstDone = r));
    const first = prisma.$transaction(
      async (tx) => {
        await insertAgentRow(tx, pages[1]);
        await hook.run(tx as never, ev(pages[1], "save", src("agent")));
        firstDone();
        await gate; // keeps the transaction (and the actor lock) open
      },
      { timeout: 20_000 },
    );
    await firstCounted;
    const second = prisma.$transaction(
      async (tx) => {
        await insertAgentRow(tx, pageInSpaceTwo);
        await hook.run(tx as never, { ...ev(pageInSpaceTwo, "save", src("agent")), spaceId: spaceTwo });
      },
      { timeout: 20_000 },
    );
    const secondOutcome = second.then(
      () => "passed",
      (e) => (e?.response?.details?.limit as string) ?? `error:${e?.message}`,
    );
    await new Promise((r) => setTimeout(r, 750)); // the second one is blocked on the lock, not counting yet
    release();
    await first;
    expect(await secondOutcome).toBe("agent_pages_per_day");
    const rows = await prisma.kbPageVersion.count({ where: { tenant_id: tenant, source: "agent", actor_id: actor } });
    expect(rows).toBe(2); // the refused write rolled back: cap pages exist, not cap + 1
  }, 60_000);

  it("kb_version_bytes: per tenant, stored sizes only, with today's share, under the shared sweeper lock", async () => {
    await version(pages[0], 1, "2026-03-09T10:00:00.000Z");
    await version(pages[0], 2, "2026-03-10T10:00:00.000Z");
    await version(foreignPage, 1, "2026-03-10T10:00:00.000Z", { tenant: otherTenant });
    const metric = new KbVersionBytesMetric(new KbSweeperLock(prisma));
    const rows = await metric.collect(NOON);
    expect(rows).not.toBeNull();
    const mine = rows!.find((r) => r.tenantId === tenant)!;
    const theirs = rows!.find((r) => r.tenantId === otherTenant)!;
    expect(mine.versions).toBe(2);
    expect(mine.bytes).toBeGreaterThan(0);
    expect(mine.addedTodayBytes).toBeGreaterThan(0);
    expect(mine.addedTodayBytes).toBeLessThan(mine.bytes);
    expect(theirs.versions).toBe(1);
    expect(theirs.addedTodayBytes).toBe(theirs.bytes);
  });
});
