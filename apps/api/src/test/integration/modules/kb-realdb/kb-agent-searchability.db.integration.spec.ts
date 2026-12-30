import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId, SHORT_ID_ALPHABET } from "../../../../modules/kb/domain/short-id.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import type { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import type { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { REINDEX_LIMITS } from "../../../../modules/kb/search/reindex.service.js";
import type { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import type { KbSearchService } from "../../../../modules/kb/search/search.service.js";
import type { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { createStatementCounter, median, recordMetric, timeMsAsync } from "../../../test-metrics.js";
import { describeKbDb, failIfKbObjectMissing } from "./kb-db.harness.js";
import { createKbSearchFixture } from "./kb-search.fixture.js";

// The ACL fixture is built through the real services, plus one 10,000-row insert, on a shared CI database.
jest.setTimeout(120_000);

/**
 * ALY-54 AC-09 / BR-04 / D-02 on a real PostgreSQL (CI only: skipped without OAUTH_DATABASE_URL).
 *
 * An agent write (the MCP delegation channel, `isMcpDelegation`) marks its page dirty inside the save
 * transaction, so ONE reindex tick makes the new text searchable while the agent's editing session is still
 * open: no session close, no idle window. The mark preserves the backoff: a page that is already dirty keeps
 * its `index_dirty_at` and `index_attempts` across agent saves, and only the session close (unchanged, AC-56)
 * resets them. Web and human writes are unchanged (no mark until the session closes).
 *
 * The tick is the real selection SQL with REINDEX_LIMITS (5 per tenant, backoff, attempts cap) and the real
 * writer, filtered to this file's tenant and with the global per-tick cap widened, as in
 * kb-project-rename-reindex.db.integration.spec.ts: parallel suites share the database and the global cap of
 * 20 must not crowd this tenant out. The cost of the real `selectBatch` on a 10,000-page space is measured
 * and recorded (never asserted, ALY-54 AC-03); the asserted properties are load-independent: one statement,
 * which CAN be served by the partial index `kb_pages_index_dirty_idx` (EXPLAIN with sequential scans
 * disabled, so the answer depends neither on table statistics nor on how many pages parallel suites dirtied;
 * the planner's own choice is printed and recorded, never asserted).
 */

/**
 * EXPLAIN takes no bind parameters reliably (as in kb-vector.spec.ts): the statement's values are inlined.
 * The tick selection binds numbers only (limits, attempts, backoff); anything else throws, so nothing can
 * change the SQL text.
 */
function inlineForExplain(sql: Prisma.Sql): string {
  return sql.text.replace(/\$(\d+)/g, (_, n: string) => {
    const value = sql.values[Number(n) - 1];
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    throw new Error(`inlineForExplain: unsupported value ${JSON.stringify(value)?.slice(0, 40)}`);
  });
}

describeKbDb("agent saves are searchable after one reindex tick without a session close (ALY-54 AC-09, BR-04, D-02)", () => {
  const fx = createKbSearchFixture();
  const { run, TG, U, space, tgAdmin, allPages, sourceOf, agentSourceOf, dirtyText, chunkCount } = fx;
  let prisma: PrismaService;
  let pagesService: KbPagesService;
  let versions: KbVersionsService;
  let chunksRepository: KbChunksRepository;
  let reindex: ReindexService;
  let search: KbSearchService;

  // Letters only (a..p): every token is ONE word of the text search configuration.
  const tag = run.replace(/[0-9a-f]/g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]);
  const word = (name: string) => `${name}${tag}`;
  const agent = () => agentSourceOf(TG, U.tgAdmin);

  /** One reindex tick for this tenant only: the real selection SQL (5 per tenant, backoff, cap) and the real writer. */
  const tick = async () => {
    const batch = (await chunksRepository.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 })).filter((c) => c.tenantId === TG);
    return { selected: batch.map((c) => c.pageId).sort(), outcome: await reindex.processBatch(batch) };
  };
  /** Eligible pages of this tenant (the same selection, nothing processed). */
  const eligible = async (): Promise<string[]> =>
    (await chunksRepository.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 }))
      .filter((c) => c.tenantId === TG)
      .map((c) => c.pageId)
      .sort();
  /** Page ids found for one word (personal spaces included: the 10,000-page space is the admin's personal space). */
  const hits = async (q: string): Promise<string[]> => [
    ...new Set((await search.search(tgAdmin, { q, limit: "20", include_personal: "true" })).items.map((i) => i.id)),
  ];
  const indexState = async (pageId: string) => {
    const row = await prisma.kbPage.findUniqueOrThrow({ where: { id: pageId } });
    return { dirtyAt: await dirtyText(pageId), attempts: row.index_attempts, lastAttemptAt: row.index_last_attempt_at?.toISOString() ?? null };
  };
  const versionsOf = (pageId: string) => prisma.kbPageVersion.findMany({ where: { page_id: pageId }, orderBy: { version: "asc" } });

  /** A whole-page save through the delegated route's service, from a complete read (D-09: base_content_sha256). */
  async function agentSave(pageId: string, contentMd: string) {
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id: pageId } });
    return versions.savePage(tgAdmin, agent(), pageId, {
      content_md: contentMd,
      base_revision: page.revision,
      base_content_sha256: contentSha256(page.content_md ?? ""),
    });
  }
  const agentCreate = (title: string, contentMd: string, spaceId = space.tg) =>
    pagesService.create(tgAdmin, agent(), { space: spaceId, title, content_md: contentMd } as never);

  beforeAll(async () => {
    await fx.setup();
    ({ prisma, pagesService, versions, chunksRepository, reindex, search } = fx.services());
    // The ACL pages of this fixture are dirty (mkPage): index them now so no backlog of this file remains.
    for (const f of allPages()) await reindex.reindexPage(f.tenantId, f.id);
  }, 240_000);

  afterAll(() => fx.teardown(), 180_000);

  it("an agent create is dirty at once, and one tick makes it searchable while its session stays open", async () => {
    const first = word("agentcreate");
    const created = await agentCreate("Agent created", `${first} body text\n`);
    expect(await dirtyText(created.id)).not.toBeNull();
    expect(await indexState(created.id)).toMatchObject({ attempts: 0 });
    expect(await hits(first)).toEqual([]);

    const { selected, outcome } = await tick();
    expect(selected).toEqual([created.id]);
    expect(outcome).toMatchObject({ selected: 1, indexed: 1, failed: 0, busy: 0, deferred: 0 });
    expect(await dirtyText(created.id)).toBeNull();
    expect(await chunkCount(created.id)).toBeGreaterThanOrEqual(1);
    expect(await hits(first)).toEqual([created.id]);
    // no session was closed: the agent's version 1 is still open
    const rows = await versionsOf(created.id);
    expect(rows.map((r) => [r.version, r.source, r.actor_client, r.closed_at])).toEqual([[1, "agent", "claude-code", null]]);
  });

  it("an agent save inside its open session: one tick makes the new text searchable and the old text is gone", async () => {
    const before = word("agentbefore");
    const after = word("agentafter");
    const created = await agentCreate("Agent saved", `${before} body text\n`);
    await tick();
    expect(await hits(before)).toEqual([created.id]);
    expect(await dirtyText(created.id)).toBeNull();

    const saved = await agentSave(created.id, `${after} body text\n`);
    expect(saved).toMatchObject({ version: 1 }); // the same session: no new version, nothing closed
    expect(await dirtyText(created.id)).not.toBeNull();
    expect(await indexState(created.id)).toMatchObject({ attempts: 0 });

    const { selected, outcome } = await tick();
    expect(selected).toEqual([created.id]);
    expect(outcome).toMatchObject({ indexed: 1, failed: 0, busy: 0, deferred: 0 });
    expect(await dirtyText(created.id)).toBeNull();
    expect(await hits(after)).toEqual([created.id]);
    expect(await hits(before)).toEqual([]);
    const rows = await versionsOf(created.id);
    expect(rows.map((r) => [r.version, r.source, r.closed_at])).toEqual([[1, "agent", null]]);
  });

  it("web and human writes are unchanged: a human create and save inside the session mark nothing", async () => {
    const human = sourceOf(TG, U.tgAdmin);
    const created = await pagesService.create(tgAdmin, human, { space: space.tg, title: "Human page", content_md: `${word("humanone")}\n` } as never);
    expect(await dirtyText(created.id)).toBeNull();
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id: created.id } });
    await versions.savePage(tgAdmin, human, created.id, { content_md: `${word("humantwo")}\n`, base_revision: page.revision });
    expect(await dirtyText(created.id)).toBeNull();
    expect(await eligible()).toEqual([]);
    const rows = await versionsOf(created.id);
    expect(rows.map((r) => [r.version, r.source, r.closed_at])).toEqual([[1, "human", null]]);
  });

  it("a 10,000-page space: the tick's selection stays one statement that the partial index kb_pages_index_dirty_idx can serve (plan and duration recorded, never asserted)", async () => {
    const index = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'kb_pages' AND indexname = 'kb_pages_index_dirty_idx'`;
    if ((index[0]?.n ?? 0) === 0) {
      failIfKbObjectMissing("kb_pages_index_dirty_idx is missing");
      return;
    }
    const big = randomUUID();
    await prisma.kbSpace.create({ data: { id: big, tenant_id: TG, kind: "personal", owner_user_id: U.tgAdmin } });
    // five agent creates first (the service places them in the empty space), then 9,995 clean raw rows:
    // 10,000 live pages, the pages_per_space default, of which only the agent's five are dirty
    const agentIds: string[] = [];
    for (let i = 0; i < 5; i += 1) agentIds.push((await agentCreate(`Agent bulk ${i}`, `${word("agentbulk")} ${i}\n`, big)).id);
    // short ids: a run-unique 7-character prefix plus the row number in base 56 (as kb-pages.db.integration.spec.ts)
    const prefix = generateShortId().slice(0, 7);
    await prisma.$executeRaw`
      INSERT INTO kb_pages (id, tenant_id, space_id, position, short_id, title, created_by, updated_by)
      SELECT gen_random_uuid()::text, ${TG}, ${big}, 'a' || lpad(i::text, 6, '0'),
             ${prefix}::text
               || substr(${SHORT_ID_ALPHABET}::text, 1 + ((i / 3136) % 56), 1)
               || substr(${SHORT_ID_ALPHABET}::text, 1 + ((i / 56) % 56), 1)
               || substr(${SHORT_ID_ALPHABET}::text, 1 + (i % 56), 1),
             'Bulk ' || i, ${U.owner}, ${U.owner}
        FROM generate_series(1, 9995) AS i`;
    expect(await prisma.kbPage.count({ where: { space_id: big, deleted_at: null } })).toBe(10_000);

    // the tenant's eligible pages are exactly the agent's five (backoff, cap and fairness rules of the real SQL)
    expect(await eligible()).toEqual([...agentIds].sort());

    // the real tick selection, recorded statement by statement
    const counter = createStatementCounter();
    const captured: Prisma.Sql[] = [];
    const select = () =>
      prisma.$transaction((tx) =>
        reindex.selectBatch(
          counter.wrap({
            $queryRaw: (query: Prisma.Sql) => {
              captured.push(query);
              return tx.$queryRaw(query);
            },
          }) as unknown as Prisma.TransactionClient,
        ),
      );
    const sample = async () => {
      counter.reset();
      captured.length = 0;
      const { result, ms } = await timeMsAsync(select);
      expect(counter.statements.map((s) => s.method)).toEqual(["$queryRaw"]);
      expect(result.length).toBeLessThanOrEqual(REINDEX_LIMITS.perTick);
      expect(result.filter((c) => c.tenantId === TG).length).toBeLessThanOrEqual(REINDEX_LIMITS.perTenant);
      return ms;
    };
    await sample(); // warm-up
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) samples.push(await sample());

    // The one statement CAN be served by the partial index of the dirty pages. Deterministic form: with
    // sequential scans disabled (SET LOCAL, this transaction only) the planner must take an index path, and
    // kb_pages_index_dirty_idx is the only index whose predicate (index_dirty_at IS NOT NULL) the statement
    // implies; were the WHERE changed so the index no longer applies, the plan would show another index or
    // the disabled sequential scan. Neither table statistics (no ANALYZE) nor the number of pages parallel
    // suites dirtied can change it. The planner's own choice is printed and recorded, never asserted.
    const statement = captured[0];
    const { natural, forced } = await prisma.$transaction(async (tx) => {
      const explain = async (): Promise<string> =>
        (await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${inlineForExplain(statement)}`)).map((r) => r["QUERY PLAN"]).join("\n");
      const unforced = await explain();
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      return { natural: unforced, forced: await explain() };
    });
    console.info(`[ALY-54.17] tick selection plan (planner's choice):\n${natural}`);
    expect(forced).toContain("kb_pages_index_dirty_idx");

    recordMetric("kb.reindex.select-batch.10k", median(samples), "ms", {
      context: {
        stat: "median",
        max: Math.max(...samples),
        samples: samples.length,
        statements: 1,
        spacePages: 10_000,
        dirtyInSpace: 5,
        naturalPlanUsesDirtyIndex: natural.includes("kb_pages_index_dirty_idx"),
      },
    });

    // one tick indexes the five (all within the per-tenant batch of 5)
    const { selected, outcome } = await tick();
    expect(selected).toEqual([...agentIds].sort());
    expect(outcome).toMatchObject({ selected: 5, indexed: 5, failed: 0, busy: 0, deferred: 0 });
    expect(await hits(word("agentbulk"))).toEqual(expect.arrayContaining(agentIds));
  });

  it("repeated agent saves of a page in backoff keep its index_dirty_at and attempts; the session close still resets them (AC-56)", async () => {
    const inBackoff = await agentCreate("Agent backoff", `${word("backoffzero")}\n`);
    const atCap = await agentCreate("Agent at cap", `${word("capzero")}\n`);
    // explicit states: attempts 5 with a recent failure (backoff 30 s x 2^4 = 480 s, not elapsed), and the cap
    const dirtyAt = new Date(Date.UTC(2003, 0, 1));
    const lastAttempt = new Date(Date.now() - 10_000);
    await prisma.kbPage.update({ where: { id: inBackoff.id }, data: { index_dirty_at: dirtyAt, index_attempts: 5, index_last_attempt_at: lastAttempt } });
    await prisma.kbPage.update({
      where: { id: atCap.id },
      data: { index_dirty_at: dirtyAt, index_attempts: REINDEX_LIMITS.maxAttempts, index_last_attempt_at: lastAttempt },
    });
    const backoffState = await indexState(inBackoff.id);
    const capState = await indexState(atCap.id);
    expect(backoffState).toMatchObject({ attempts: 5 });
    expect(backoffState.dirtyAt).toMatch(/^2003-01-01/);
    expect(await eligible()).toEqual([]);

    for (let i = 1; i <= 3; i += 1) {
      await agentSave(inBackoff.id, `${word("backoffsave")} ${i}\n`);
      await agentSave(atCap.id, `${word("capsave")} ${i}\n`);
      // neither the mark time nor the attempts moved: the backoff and the cap survive every agent save
      expect(await indexState(inBackoff.id)).toEqual(backoffState);
      expect(await indexState(atCap.id)).toEqual(capState);
      expect(await eligible()).toEqual([]);
    }
    // the saves landed in the agent's open session
    expect((await versionsOf(inBackoff.id)).map((r) => [r.version, r.closed_at])).toEqual([[1, null]]);
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: inBackoff.id } })).content_md).toBe(`${word("backoffsave")} 3\n`);

    // close path unchanged: the agent's own session close marks with the AC-56 reset, so the page is selected again
    const closed = await versions.closeOwnSession({ tenantId: TG, userId: U.tgAdmin }, async () => tgAdmin, agent(), inBackoff.id);
    expect(closed).toMatchObject({ closed: true, version: 1 });
    const reset = await indexState(inBackoff.id);
    expect(reset.attempts).toBe(0);
    expect(reset.dirtyAt).not.toBe(backoffState.dirtyAt);
    expect(await eligible()).toEqual([inBackoff.id]);
    const { outcome } = await tick();
    expect(outcome).toMatchObject({ indexed: 1, failed: 0 });
    expect(await hits(word("backoffsave"))).toEqual([inBackoff.id]);
  });
});
