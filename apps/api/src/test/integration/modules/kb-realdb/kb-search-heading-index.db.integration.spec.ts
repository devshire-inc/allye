import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import type { KbSearchHit } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry, markPageDirty } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import type { KbSearchRow } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { KB_QUERY_VECTOR_DIMENSIONS, vectorLiteral } from "../../../../modules/kb/search/vector-search.js";
import { KbSectionsService } from "../../../../modules/kb/sections/kb-sections.service.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { describeKbDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * ALY-54.16 (AC-07, BR-03, D-04) on a real PostgreSQL (CI only: skipped without OAUTH_DATABASE_URL).
 *
 * - A page with repeated, marked-up and deeper headings is created and indexed through the core; a real
 *   full-text search (service) and a real hybrid statement (repository, a hand-made vector per chunk) return
 *   `heading_path` + `heading_index`, and the section route (KbSectionsService.readSection, the same split
 *   and outline as `GET /kb/pages/:page/section`) accepts that pair and returns the section holding the hit.
 * - Backfill: rows as the build before ALY-54.16 left them (NULL index, the lexer heading text as path)
 *   answer `heading_index: null`; the post file of db/migrations/202610142208_kb_chunks_heading_index marks
 *   exactly the live clean pages with such rows and skips a page whose row another session holds (SKIP
 *   LOCKED: it never waits); the sweeper re-index then writes path and index into the SAME rows (same id,
 *   hash and vector).
 * - The post file is global, so it runs in a SHORT transaction that is always rolled back: low lock and
 *   statement timeouts, the file, one read of this tenant's marks, then the rollback (assertions run after
 *   it). With SKIP LOCKED it never waits on another suite's page row; it holds the rows it marked for the
 *   few milliseconds of that transaction.
 *
 * Everything lives in one random tenant and one company space; only this file's pages are re-indexed.
 */
const POST_FILE = join(
  __dirname, "..", "..", "..", "..", "..", "db", "migrations", "202610142208_kb_chunks_heading_index", "10_mark_pages_for_heading_index.post.sql",
);
const MODEL = "kb-heading-index-test";

class RolledBack<T> extends Error {
  constructor(readonly value: T) {
    super("rolled back on purpose");
  }
}

type Marks = Map<string, { dirty: string | null; attempts: number }>;

interface ChunkRow {
  id: string;
  ordinal: number;
  content_hash: string;
  embedding: string | null;
  heading_path: string[];
  heading_index: number | null;
}

describeKbDb("kb search heading_index on PostgreSQL (ALY-54 AC-07, D-04)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesService: KbPagesService;
  let sections: KbSectionsService;
  let chunks: KbChunksRepository;
  let reindex: ReindexService;
  let searchRepository: KbSearchRepository;
  let search: KbSearchService;
  const run = randomUUID().replace(/-/g, "").slice(0, 8);
  const tenant = randomUUID();
  const spaceId = randomUUID();
  const actor = randomUUID();
  const principal: KbPrincipal = {
    userId: actor,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const web = buildSourceContext({ user: { userId: actor, tenantId: tenant, teamIds: [] } });

  /** One unique search word per section; the expected path and index are worked out by hand. */
  const content = (tag: string) =>
    [
      `# Guide\n\nintro ${tag}intro words\n\n`,
      "## Setup\n\n", // empty section: no chunk, but it is occurrence 0 of ["Guide", "Setup"]
      `## Setup\n\nfirst ${tag}first words\n\n#### Detail\n\ndeep ${tag}deep words\n\n`,
      `## **Setup** &amp; run\n\nmarkup ${tag}markup words\n\n`,
      `# Guide\n\n## Setup\n\nsecond ${tag}second words\n`,
    ].join("");
  const EXPECTED: Record<string, [string[], number]> = {
    intro: [["Guide"], 0],
    first: [["Guide", "Setup"], 1],
    deep: [["Guide", "Setup"], 1], // H4 content stays in its H1-H3 section
    markup: [["Guide", "Setup & run"], 0],
    second: [["Guide", "Setup"], 2], // the second `# Guide` does not restart the count of the identical path
  };

  const newIndexedPage = async (title: string, md: string): Promise<string> => {
    const created = await pagesService.create(principal, web, { space: spaceId, title, content_md: md } as never);
    await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: tenant, pageIds: [created.id] }));
    expect((await reindex.reindexPage(tenant, created.id)).status).toBe("indexed");
    return created.id;
  };
  const rowsOf = (pageId: string) =>
    prisma.$queryRaw<ChunkRow[]>`
      SELECT id, ordinal, content_hash, embedding::text AS embedding, COALESCE(heading_path, ARRAY[]::text[]) AS heading_path, heading_index
        FROM kb_chunks WHERE tenant_id = ${tenant} AND page_id = ${pageId} ORDER BY ordinal`;
  /** One unit vector per chunk (axis = offset + ordinal), stored like the embed step stores vectors. */
  const embedAll = async (pageId: string, offset: number): Promise<void> => {
    const rows = await rowsOf(pageId);
    const stored = await chunks.storeEmbeddings(
      prisma,
      tenant,
      pageId,
      rows.map((r) => ({ id: r.id, contentHash: r.content_hash.trim(), vector: axis(offset + r.ordinal), model: MODEL, dimensions: KB_QUERY_VECTOR_DIMENSIONS })),
    );
    expect(stored).toBe(rows.length);
  };
  const axis = (i: number): number[] => Array.from({ length: KB_QUERY_VECTOR_DIMENSIONS }, (_, k) => (k === i ? 1 : 0));
  const hitsFor = async (q: string): Promise<KbSearchHit[]> => (await search.search(principal, { q })).items;

  /**
   * Runs the post file and reads the marks of `pageIds`, then rolls back at once (the file is global). Never
   * waits on a row (SKIP LOCKED); the low timeouts make any other wait fail fast instead of holding rows.
   */
  const runPostRolledBack = (pageIds: string[]): Promise<Marks> =>
    prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '1s'");
          await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
          await tx.$executeRawUnsafe(readFileSync(POST_FILE, "utf8"));
          const rows = await tx.$queryRaw<Array<{ id: string; dirty: string | null; attempts: number }>>`
            SELECT id, index_dirty_at::text AS dirty, index_attempts AS attempts
              FROM kb_pages WHERE tenant_id = ${tenant} AND id = ANY(${pageIds}::text[])`;
          throw new RolledBack<Marks>(new Map(rows.map((r) => [r.id, { dirty: r.dirty, attempts: r.attempts }])));
        },
        { timeout: 15_000 },
      )
      .then(
        () => {
          throw new Error("the post file transaction must roll back");
        },
        (error: unknown) => {
          if (error instanceof RolledBack) return error.value as Marks;
          throw error;
        },
      );

  /** The section route accepts the pair and returns the section that holds `text`. */
  const expectAddressable = async (pageId: string, path: string[], index: number, text: string): Promise<void> => {
    const section = await sections.readSection(principal, pageId, { path, index });
    expect({ path: section.path, index: section.index }).toEqual({ path, index });
    expect(section.text).toContain(text);
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    const pagesRepository = new KbPagesRepository(prisma);
    const hooks = new KbSaveHookRegistry();
    const resolver = new KbPageResolver(pagesRepository);
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    const gate = new KbContentValidationGate();
    const versions = new KbVersionsService(
      new KbVersionsRepository(prisma), pagesRepository, resolver, hooks, missionRefs, gate, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig(),
    );
    sections = new KbSectionsService(versions, pagesRepository, resolver, missionRefs, gate, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    chunks = new KbChunksRepository();
    reindex = new ReindexService(prisma, chunks);
    searchRepository = new KbSearchRepository(prisma);
    // Embeddings disabled for the service (full text, zero port calls); the hybrid statement is run on the repository.
    search = new KbSearchService(
      resolver, pagesRepository, searchRepository, relaxedRateLimiter(), {} as never,
      { version: () => null, embeddingsActive: () => false } as never, {} as never, {} as never,
    );
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
  }, 60_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
      await prisma.kbPage.deleteMany({ where: { tenant_id: tenant } });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
        await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
      });
    }
    await shutdownValidationPool();
    await moduleRef?.close();
  }, 120_000);

  it("a full-text hit returns the heading path and index the section route accepts (duplicates, markup, deeper headings)", async () => {
    const tag = `a${run}`;
    const pageId = await newIndexedPage("Heading index FTS", content(tag));
    for (const [word, [path, index]] of Object.entries(EXPECTED)) {
      const hits = await hitsFor(`${tag}${word}`);
      expect(hits.map((h) => ({ id: h.id, heading_path: h.heading_path, heading_index: h.heading_index }))).toEqual([
        { id: pageId, heading_path: path, heading_index: index },
      ]);
      await expectAddressable(pageId, path, index, `${tag}${word}`);
    }
  });

  it("a hybrid hit carries the same stored index, and every fused chunk is addressable", async () => {
    const tag = `b${run}`;
    const pageId = await newIndexedPage("Heading index hybrid", content(tag));
    await embedAll(pageId, 0);
    const rows = await rowsOf(pageId);
    const second = rows.find((r) => r.heading_index === 2)!;
    const hybrid: KbSearchRow[] = await searchRepository.search({
      tenantId: tenant,
      text: `${tag}second`,
      limit: 20,
      spaceIds: [spaceId],
      principal,
      spaceKind: null,
      includePersonal: false,
      subtreeRootId: null,
      vector: { literal: vectorLiteral(axis(second.ordinal)), model: MODEL, dimensions: KB_QUERY_VECTOR_DIMENSIONS },
    });
    // the chunk found by both legs is first; whatever else the vector leg returns (HNSW recall decides how
    // many of the other chunks) must be chunks of this page carrying their stored, addressable pair
    expect(hybrid[0]).toMatchObject({ chunkId: second.id, headingPath: ["Guide", "Setup"], headingIndex: 2 });
    for (const row of hybrid) {
      const stored = rows.find((r) => r.id === row.chunkId)!;
      expect({ path: row.headingPath, index: row.headingIndex }).toEqual({ path: stored.heading_path, index: stored.heading_index });
      await expectAddressable(pageId, row.headingPath, row.headingIndex as number, row.snippet);
    }
  });

  it("backfill: the post file marks exactly the live clean pages with NULL-index chunks, and the re-index fills the same rows without a new hash or vector", async () => {
    const tag = `c${run}`;
    const legacy = await newIndexedPage("Heading index legacy", content(tag));
    const current = await newIndexedPage("Heading index current", `# Kept\n\nkept ${tag}kept words\n`);
    const exhausted = await newIndexedPage("Heading index exhausted", `# Stuck\n\nstuck ${tag}stuck words\n`);
    const held = await newIndexedPage("Heading index held", `# Busy\n\nbusy ${tag}busy words\n`);
    await embedAll(legacy, 100);
    const before = await rowsOf(legacy);
    expect(before.every((r) => r.heading_index !== null && r.embedding !== null)).toBe(true);

    // what the build before ALY-54.16 stored: no index, the lexer heading text as path
    await prisma.$executeRaw`UPDATE kb_chunks SET heading_index = NULL WHERE tenant_id = ${tenant} AND page_id = ANY(${[legacy, exhausted, held]}::text[])`;
    await prisma.$executeRaw`
      UPDATE kb_chunks SET heading_path = ARRAY['Guide', '**Setup** &amp; run']::text[]
       WHERE tenant_id = ${tenant} AND page_id = ${legacy} AND heading_path = ARRAY['Guide', 'Setup & run']::text[]`;
    // an exhausted page keeps its mark and attempts
    await prisma.$executeRaw`
      UPDATE kb_pages SET index_dirty_at = '2001-01-01 00:00:00', index_attempts = 8 WHERE tenant_id = ${tenant} AND id = ${exhausted}`;

    // until the backfill, the hit answers null (contract: number | null)
    expect((await hitsFor(`${tag}second`)).map((h) => h.heading_index)).toEqual([null]);

    // another session holds the row of `held` (as a save or a re-index would) while the post file runs
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => (signalLocked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM kb_pages WHERE tenant_id = ${tenant} AND id = ${held} FOR NO KEY UPDATE`;
        signalLocked();
        await gate;
      },
      { timeout: 20_000 },
    );
    let marks: Marks;
    try {
      await Promise.race([locked, holder]);
      marks = await runPostRolledBack([legacy, current, exhausted, held]);
    } finally {
      release();
      await holder;
    }
    expect(marks.get(legacy)!.dirty).not.toBeNull();
    expect(marks.get(legacy)!.attempts).toBe(0);
    expect(marks.get(current)).toMatchObject({ dirty: null, attempts: 0 });
    expect(marks.get(exhausted)).toMatchObject({ dirty: "2001-01-01 00:00:00", attempts: 8 });
    // skipped, not waited for (a wait would have hit the 1 s lock_timeout): a straggler until its next re-index
    expect(marks.get(held)).toMatchObject({ dirty: null, attempts: 0 });

    // the same mark through the core (the post file was rolled back), then the sweeper's re-index
    await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: tenant, pageIds: [legacy] }));
    expect(await reindex.reindexPage(tenant, legacy)).toMatchObject({
      status: "indexed", inserted: 0, deleted: 0, moved: 0, revisionTouched: 0, headingTouched: before.length,
    });
    expect(await rowsOf(legacy)).toEqual(before);
    const hits = await hitsFor(`${tag}second`);
    expect(hits.map((h) => [h.heading_path, h.heading_index])).toEqual([[["Guide", "Setup"], 2]]);
    await expectAddressable(legacy, ["Guide", "Setup"], 2, `${tag}second`);
    await prisma.$executeRaw`UPDATE kb_pages SET index_dirty_at = NULL, index_attempts = 0 WHERE tenant_id = ${tenant} AND id = ${exhausted}`;
  });
});
