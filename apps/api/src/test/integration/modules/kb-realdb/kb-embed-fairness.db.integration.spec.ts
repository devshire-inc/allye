import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../../database/prisma.service.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import { EmbedStep, KB_EMBED_PAUSE_MAX_MS } from "../../../../modules/kb/search/embed.step.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbEmbeddingStateRepository } from "../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import { KbTenantSettingsRepository } from "../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import { KbEmbedError } from "../../../../modules/kb/search/kb-embedder.js";
import { KbModelChangeDetector } from "../../../../modules/kb/search/model-change.js";
import { REINDEX_LIMITS, ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KB_QUERY_VECTOR_DIMENSIONS } from "../../../../modules/kb/search/vector-search.js";
import { describeKbDb, fixturePosition } from "./kb-db.harness.js";

jest.setTimeout(120_000);

/**
 * ALY-377 AC-11, AC-13 on a real PostgreSQL (CI only, skipped without OAUTH_DATABASE_URL): organizations whose AI
 * budget is used up do not take the slots of the chunk sweeper from the others. Real selection, chunk writer and embed
 * step; the provider is stood in. Parallel suites share the database, so a tick is the first `perTick` candidates among
 * the own organizations.
 */
describeKbDb("refused organizations do not starve the chunk sweeper (ALY-377 AC-11)", () => {
  const free: string[] = Array.from({ length: REINDEX_LIMITS.perTick }, () => randomUUID());
  const paying: string = randomUUID();
  const tenants = [...free, paying];
  const space = new Map<string, string>(tenants.map((id) => [id, randomUUID()]));
  const author = randomUUID();
  const asked: string[] = [];

  let prisma: PrismaService;
  let chunks: KbChunksRepository;
  let step: EmbedStep;
  let reindex: ReindexService;
  let refused = new Set<string>(free);

  /** A page marked dirty in 2001: older than what other suites mark. */
  const addPage = async (tenantId: string, minute: number): Promise<string> => {
    const id = randomUUID();
    await prisma.kbPage.create({
      data: {
        id, tenant_id: tenantId, space_id: space.get(tenantId)!, position: fixturePosition(String(minute)), short_id: generateShortId(),
        title: `Page ${minute}`, content_md: "# Steps\n\nwords of the fairness test\n", created_by: author, updated_by: author,
        index_dirty_at: new Date(Date.UTC(2001, 0, 1, 0, minute)),
      },
    });
    return id;
  };
  const select = async () =>
    (await chunks.listCandidates(prisma, { ...REINDEX_LIMITS, perTick: 100_000 }, await step.heldSpec()))
      .filter((c) => tenants.includes(c.tenantId))
      .slice(0, REINDEX_LIMITS.perTick);
  const tick = async () => {
    const batch = await select();
    return { pages: batch.map((c) => c.pageId), outcome: await reindex.processBatch(batch) };
  };
  const embedded = async (pageId: string) =>
    (await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_chunks WHERE page_id = ${pageId} AND embedding IS NOT NULL`)[0].n;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const state = new KbEmbeddingStateRepository(prisma);
    const current = (await state.readCurrent())!;
    chunks = new KbChunksRepository();
    const embedDocument = async (_text: string, o: { tenantId: string }) => {
      asked.push(o.tenantId);
      if (refused.has(o.tenantId)) throw new KbEmbedError("rate_limited", 6 * 3_600_000);
      return { vector: Array.from({ length: KB_QUERY_VECTOR_DIMENSIONS }, () => 0.5), model: current.model, dimensions: current.dimensions };
    };
    step = new EmbedStep(
      prisma,
      chunks,
      new KbTenantSettingsRepository(prisma),
      state,
      { version: () => "v1", embeddingsActive: () => true, globallyEnabled: () => true } as never,
      { embedDocument, embedQuery: jest.fn() } as never,
      new KbModelChangeDetector(prisma, state),
    );
    // The probe may pick a chunk of another suite.
    jest.spyOn(step, "probeIfDue").mockResolvedValue(undefined);
    reindex = new ReindexService(prisma, chunks, step);
    await prisma.user.create({ data: { id: author, email: `kb-fairness-${author}@example.invalid`, name: "author", type: "enterprise" } });
    for (const tenantId of tenants) await prisma.kbSpace.create({ data: { id: space.get(tenantId)!, tenant_id: tenantId, kind: "company" } as never });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (!prisma) return;
    const where = { tenant_id: { in: tenants } };
    await prisma.kbPageEvent.deleteMany({ where });
    await prisma.kbPage.deleteMany({ where });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where });
    });
    await prisma.$executeRaw`DELETE FROM kb_tenant_settings WHERE tenant_id = ANY(${tenants}::text[])`;
    await prisma.user.deleteMany({ where: { id: author } });
    await shutdownValidationPool();
    await prisma.$disconnect();
  });

  it("20 refused organizations with older pages fill one tick; the next one takes the page of the paying organization", async () => {
    const freePages: string[] = [];
    for (const [i, tenantId] of free.entries()) freePages.push(await addPage(tenantId, i));
    const payingPage = await addPage(paying, 500);

    const first = await tick();
    expect(first.pages).toEqual(freePages);
    expect(first.outcome).toMatchObject({ failed: 0, embedDeferred: free.length, chunksEmbedded: 0 });

    const second = await tick();
    expect(second.pages).toEqual([payingPage]);
    expect(await embedded(payingPage)).toBe(1);
    expect(asked).toEqual([...free, paying]);
  });

  it("a page without chunks of a refused organization is still written for the text search, without asking again", async () => {
    const before = asked.length;
    const late = await addPage(free[0], 600);
    expect((await tick()).pages).toEqual([late]);
    expect(asked).toHaveLength(before);
    expect(await prisma.kbChunk.count({ where: { page_id: late } })).toBe(1);
    expect(await select()).toEqual([]);
  });

  it("the pause ends on its own: the pages are embedded once the budget allows it", async () => {
    refused = new Set();
    const later = Date.now() + KB_EMBED_PAUSE_MAX_MS;
    const now = jest.spyOn(Date, "now").mockReturnValue(later);
    const batch = await select();
    now.mockRestore();
    expect(new Set(batch.map((c) => c.tenantId))).toEqual(new Set(free));
    const outcome = await reindex.processBatch(batch);
    expect(outcome).toMatchObject({ failed: 0, embedDeferred: 0, chunksEmbedded: batch.length });
  });
});
