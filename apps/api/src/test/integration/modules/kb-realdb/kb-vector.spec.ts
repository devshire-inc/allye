import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import type { KbSearchResult } from "../../../../modules/kb/kb.contract.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { EmbedStep } from "../../../../modules/kb/search/embed.step.js";
import { KB_BACKLOG_COUNT_CAP, KbChunksRepository, UTC_TODAY } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import type { HeldSpec, MarkBatch } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbEmbeddingStateRepository } from "../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import { aclWhere, hybridStatement, KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import type { KbSearchRow, StatementInput } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { KbTenantSettingsRepository } from "../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import type { KbEmbedder, KbEmbedding } from "../../../../modules/kb/search/kb-embedder.js";
import { KbModelChangeDetector } from "../../../../modules/kb/search/model-change.js";
import { REINDEX_LIMITS, ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { RRF_K } from "../../../../modules/kb/search/rrf.sql.js";
import { KbSearchInput, KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { KbTenantSettingsService } from "../../../../modules/kb/search/tenant-settings.service.js";
import {
  HNSW_EF_SEARCH_FALLBACK,
  KB_QUERY_VECTOR_DIMENSIONS,
  PGVECTOR_VERSION_PROBE,
  supportsIterativeScan,
  vectorLiteral,
  vectorScanSettings,
} from "../../../../modules/kb/search/vector-search.js";
import type { KbQueryVector } from "../../../../modules/kb/search/vector-search.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { describeKbDb as describeDb, failIfKbObjectMissing, relaxedRateLimiter } from "./kb-db.harness.js";
import { createKbSearchFixture } from "./kb-search.fixture.js";
import type { UserKey } from "./kb-search.fixture.js";

// The fixture is built through the real services (a few hundred statements) on a shared CI database.
jest.setTimeout(120_000);

const DIM = KB_QUERY_VECTOR_DIMENSIONS;

/** A deterministic unit vector of 768 dimensions from a few (axis, weight) entries. */
function unit(entries: Array<[number, number]>): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const [axis, weight] of entries) v[axis] += weight;
  const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  return v.map((x) => x / norm);
}
/** The unit vector at angle `theta` (radians) from axis `a` in the plane (a, b): cosine distance 1 - cos(theta). */
const atAngle = (a: number, b: number, theta: number): number[] => unit([[a, Math.cos(theta)], [b, Math.sin(theta)]]);
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * EXPLAIN takes no bind parameters reliably: the statement's values are inlined as validated literals.
 * Only the shapes this file produces are accepted (ids, tokens, model names, pgvector literals, numbers,
 * booleans, arrays of ids); a quote or anything else throws, so nothing can change the SQL text.
 */
function inlineForExplain(sql: Prisma.Sql): string {
  const SAFE = /^[A-Za-z0-9_.,:/+\-\[\] ]*$/;
  const literal = (value: unknown): string => {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    if (typeof value === "string" && SAFE.test(value)) return `'${value}'`;
    if (Array.isArray(value) && value.every((v) => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v))) return `'{${value.join(",")}}'`;
    throw new Error(`inlineForExplain: unsupported value ${JSON.stringify(value)?.slice(0, 40)}`);
  };
  return sql.text.replace(/\$(\d+)/g, (_, n: string) => literal(sql.values[Number(n) - 1]));
}

/**
 * Vector leg, RRF fusion and vector nulling on a real PostgreSQL with pgvector (ciOnly: skipped without
 * OAUTH_DATABASE_URL; ALY-48.4). Anchor: AC-10, with real-database reinforcement of AC-03, AC-04, AC-06,
 * AC-07, AC-08 and BR-04 (D-01, D-07, D-111, D-114).
 *
 * Fixed fake embeddings: deterministic unit vectors built here, written straight into
 * kb_chunks.embedding / embedding_model / embedding_dim / embedded_at with the model and dimensions of
 * the persisted `kb_embedding_state` row (read, never changed by this file: it is global). The query
 * vector comes from a fake KbEmbedder; everything else is real (KbSearchService, repositories, Prisma).
 *
 * ACL differential: the ALY-43 fixture (kb-search.fixture.ts, the same rows as kb-search.spec.ts) is
 * indexed through ReindexService, then every chunk gets a vector. For every user x page x personal
 * opt-in, the expectation is the PURE policy (`canRead`, `visible`), the observation is presence in the
 * exhaustive result of each leg: the vector leg alone (a query text no chunk matches, so the fused
 * result is the vector leg; every readable chunk fits its LIMIT 50) and the full-text leg alone (a
 * query vector of a model no chunk has, so the fused result is the full-text leg). Nothing is filtered
 * after the statement.
 *
 * Isolation: random tenants owned by this file (the fixture's T, T2, TG and five FAIR tenants), DELETE
 * only cleanup; dirty pages are recent (never older than the year-2000 pages of kb-search's fairness
 * test) or kept out of every selection by their backoff. Timing is never asserted (NFR-01 has no task).
 */
describeDb("kb vector leg, RRF and vector nulling on PostgreSQL (ALY-48 AC-10)", () => {
  const fx = createKbSearchFixture();
  const { run, T, T2, TG, FAIR, U, team, project, space, fairSpace, USERS, principals, tgAdmin, fix, allPages, sourceOf, nextPosition, descriptors, visible, markDirty } = fx;

  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let resolver: KbPageResolver;
  let trash: KbTrashService;
  let chunksRepository: KbChunksRepository;
  let reindex: ReindexService;
  let searchRepository: KbSearchRepository;
  let settingsRepository: KbTenantSettingsRepository;
  let stateRepository: KbEmbeddingStateRepository;
  let settingsService: KbTenantSettingsService;
  let hybrid: KbSearchService;
  let current: { model: string; dimensions: number };

  /** What the fake port answers to the next query embeddings. */
  let queryAnswer: { vector: number[]; model: string; dimensions: number };
  const embedQuery = jest.fn(async (): Promise<KbEmbedding> => ({ ...queryAnswer }));
  const queryEmbedder = { embedQuery, embedDocument: jest.fn() } as unknown as KbEmbedder;

  const OTHER_MODEL = `kbvector-other-${run}`;
  const NO_HIT = `nohit${run}`; // no chunk contains it: the full-text leg is empty
  const ACL_QUERY = unit([[767, 1]]); // every fixture chunk has a positive 767 component
  const adminOf = (tenantId: string): KbPrincipal => ({
    userId: U.owner,
    tenantId,
    teamIds: [],
    permissions: new Set(["documentation_items:manage", "projects:manage"]),
    active: true,
  });
  const queryVector = (vector: number[], model = current.model): KbQueryVector => ({ literal: vectorLiteral(vector), model, dimensions: DIM });
  const sorted = (ids: Iterable<string>): string[] => [...ids].sort();
  const uniq = (ids: string[]): string[] => sorted(new Set(ids));
  const pagesOf = (result: KbSearchResult): string[] => uniq(result.items.map((i) => i.id));
  const find = (user: UserKey, input: KbSearchInput): Promise<KbSearchResult> => hybrid.search(principals[user], input);

  /** A page written with plain Prisma (no session, flag clear): the chunks below are written by hand. */
  async function rawPage(tenantId: string, spaceId: string, title: string): Promise<string> {
    const id = randomUUID();
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: tenantId,
        space_id: spaceId,
        position: nextPosition(),
        short_id: generateShortId(),
        title,
        content_md: `${title} body`,
        created_by: U.owner,
        updated_by: U.owner,
      },
    });
    return id;
  }

  /** One chunk at the page revision, with a vector of `model` (default the current one) or none. */
  async function rawChunk(c: {
    id?: string;
    tenantId: string;
    spaceId: string;
    pageId: string;
    ordinal: number;
    text: string;
    vector?: number[] | null;
    model?: string;
  }): Promise<string> {
    const id = c.id ?? randomUUID();
    const literal = c.vector ? vectorLiteral(c.vector) : null;
    const model = c.vector ? (c.model ?? current.model) : null;
    const dim = c.vector ? DIM : null;
    await prisma.$executeRaw`
      INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, breadcrumb, text, content_hash, page_revision,
                             embedding, embedding_model, embedding_dim, embedded_at)
      VALUES (${id}, ${c.tenantId}, ${c.spaceId}, ${c.pageId}, ${c.ordinal}::int, ARRAY[]::text[], 'Company', ${c.text}, ${hashOf(c.text)},
              (SELECT revision FROM kb_pages WHERE id = ${c.pageId}),
              ${literal}::vector, ${model}::text, ${dim}::int,
              CASE WHEN ${literal}::text IS NULL THEN NULL ELSE (clock_timestamp() AT TIME ZONE 'UTC') END)`;
    return id;
  }

  const vectorColumns = async (tenantId: string) =>
    (
      await prisma.$queryRaw<Array<{ total: number; any_set: number; current_model: number }>>`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE embedding IS NOT NULL OR embedding_model IS NOT NULL OR embedding_dim IS NOT NULL OR embedded_at IS NOT NULL)::int AS any_set,
               count(*) FILTER (WHERE embedding IS NOT NULL AND embedding_model = ${current.model} AND embedding_dim = ${current.dimensions}::int)::int AS current_model
          FROM kb_chunks WHERE tenant_id = ${tenantId}`
    )[0];

  /** The hybrid statement as a caller with these readable spaces (both legs, RRF, the ACL WHERE). */
  const statement = (principal: KbPrincipal, text: string, vector: KbQueryVector, spaceIds: string[], includePersonal: boolean, limit = 100) =>
    searchRepository.search({ tenantId: principal.tenantId, text, limit, spaceIds, principal, spaceKind: null, includePersonal, subtreeRootId: null, vector });

  beforeAll(async () => {
    await fx.setup();
    ({ prisma, pagesRepository, resolver, trash, chunksRepository, reindex, searchRepository } = fx.services());
    settingsRepository = new KbTenantSettingsRepository(prisma);
    stateRepository = new KbEmbeddingStateRepository(prisma);
    settingsService = new KbTenantSettingsService(settingsRepository);
    const state = await stateRepository.readCurrent();
    if (!state) throw new Error("kb_embedding_state row missing (the harness seeds it)");
    expect(state.dimensions).toBe(DIM);
    current = { model: state.model, dimensions: state.dimensions };
    queryAnswer = { vector: ACL_QUERY, model: current.model, dimensions: DIM };
    // Embeddings active (version v1, global flag on) and a fake port: the vector leg runs.
    hybrid = new KbSearchService(
      resolver,
      pagesRepository,
      searchRepository,
      relaxedRateLimiter(),
      queryEmbedder,
      { version: () => "v1", embeddingsActive: () => true } as never,
      settingsRepository,
      stateRepository,
    );

    // The ALY-43 fixture through the real chunk writer (no embed step: chunks without vectors, flag cleared) ...
    for (const f of allPages()) {
      const result = await reindex.reindexPage(f.tenantId, f.id);
      expect({ key: f.key, status: result.status }).toEqual({ key: f.key, status: "indexed" });
    }
    // ... the states set AFTER indexing in kb-search.spec (chunks exist, only the SQL rules can exclude them) ...
    await prisma.project.update({ where: { id: project.p5 }, data: { deleted_at: new Date() } });
    await prisma.team.update({ where: { id: team.dead }, data: { deleted_at: new Date() } });
    await trash.delete(principals.admin, sourceOf(T, U.admin), fix.ct.id);
    fix.ct.trashed = true;
    // ... then a fixed fake embedding on every chunk of both tenants (trashed page and deleted space included).
    const chunks = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM kb_chunks WHERE tenant_id = ANY(${[T, T2]}::text[]) ORDER BY id`;
    for (let i = 0; i < chunks.length; i += 1) {
      await prisma.$executeRaw`
        UPDATE kb_chunks SET embedding = ${vectorLiteral(unit([[i % 700, 1], [767, 0.5]]))}::vector, embedding_model = ${current.model},
               embedding_dim = ${DIM}::int, embedded_at = (clock_timestamp() AT TIME ZONE 'UTC')
         WHERE id = ${chunks[i].id}`;
    }
  }, 240_000);

  afterAll(async () => {
    if (prisma) await prisma.$executeRaw`DELETE FROM kb_tenant_settings WHERE tenant_id = ANY(${fx.tenants}::text[])`;
    await fx.teardown();
  }, 180_000);

  // ---------------------------------------------------------------------------------------------
  // 1. ACL differential on both legs (AC-10, BR-04, D-01, D-07)
  // ---------------------------------------------------------------------------------------------
  describe("1. ACL differential: canRead equals presence in the exhaustive result of each leg", () => {
    it("every fixture page (trashed page and deleted space included) has a chunk embedded at the persisted model: a missing hit can only be the ACL", async () => {
      for (const f of allPages()) {
        const rows = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM kb_chunks
           WHERE page_id = ${f.id} AND embedding IS NOT NULL AND embedding_model = ${current.model} AND embedding_dim = ${DIM}::int`;
        expect({ key: f.key, embedded: rows[0].n >= 1 }).toEqual({ key: f.key, embedded: true });
      }
    });

    it("vector leg (service, query text matching nothing): for EVERY user x page x opt-in a hit exists iff the policy lets the user read the page", async () => {
      const d = await descriptors();
      const mismatches: string[] = [];
      let positives = 0;
      let negatives = 0;
      embedQuery.mockClear();
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const result = await find(user, { q: NO_HIT, limit: "20", include_personal: optIn ? "true" : "false" });
          for (const item of result.items) if (item.mode !== "hybrid") mismatches.push(`${user} optIn=${optIn}: mode ${item.mode}`);
          const got = new Set(result.items.map((i) => i.id));
          for (const f of allPages()) {
            const want = visible(d, user, f, optIn);
            if (want) positives += 1;
            else negatives += 1;
            if (got.has(f.id) !== want) mismatches.push(`${user} x ${f.key} optIn=${optIn}: got ${got.has(f.id)}, want ${want}`);
          }
          const known = new Set(allPages().map((f) => f.id));
          for (const id of got) if (!known.has(id)) mismatches.push(`${user} optIn=${optIn}: foreign hit ${id}`);
        }
      }
      expect(mismatches).toEqual([]);
      expect(positives).toBeGreaterThan(20);
      expect(negatives).toBeGreaterThan(20);
      // the query vector came from the port pinned to the version, with the caller's tenant (AC-06, AC-09)
      expect(embedQuery).toHaveBeenCalled();
      for (const call of embedQuery.mock.calls as unknown as Array<[string, { version: string; tenantId: string }]>) {
        expect(call[0]).toBe(NO_HIT);
        expect(call[1]).toMatchObject({ version: "v1" });
      }
    });

    it("full-text leg of the hybrid statement (a query vector of a model no chunk has): for EVERY user x page x opt-in, presence equals the policy; ranks are the RRF terms of one leg", async () => {
      const d = await descriptors();
      const mismatches: string[] = [];
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const principal = principals[user];
          const spaceIds = await searchRepository.readableSpaceIds(principal, { spaceKind: null, includePersonal: optIn });
          const rows = await statement(principal, fx.COMMON, queryVector(ACL_QUERY, OTHER_MODEL), spaceIds, optIn);
          rows.forEach((row, i) => {
            if (Math.abs(row.rank - 1 / (RRF_K + i + 1)) > 1e-12) mismatches.push(`${user} optIn=${optIn}: rank ${row.rank} at ${i}`);
          });
          const got = new Set(rows.map((r) => r.pageId));
          for (const f of allPages()) {
            const want = visible(d, user, f, optIn);
            if (got.has(f.id) !== want) mismatches.push(`${user} x ${f.key} optIn=${optIn}: got ${got.has(f.id)}, want ${want}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    });

    it("the vector leg defends itself: over-broad spaceIds (every fixture space of both tenants) still return exactly the policy set", async () => {
      const d = await descriptors();
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const rows = await statement(principals[user], NO_HIT, queryVector(ACL_QUERY), fx.fixtureSpaceIds(), optIn);
          const want = allPages()
            .filter((f) => visible(d, user, f, optIn))
            .map((f) => f.id);
          expect({ user, optIn, ids: uniq(rows.map((r) => r.pageId)) }).toEqual({ user, optIn, ids: sorted(want) });
        }
      }
    });

    it("both legs together (service, common token): the union is the policy set, mode hybrid; another user's personal page never appears", async () => {
      const d = await descriptors();
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const result = await find(user, { q: fx.COMMON, limit: "20", include_personal: optIn ? "true" : "false" });
          const want = allPages()
            .filter((f) => visible(d, user, f, optIn))
            .map((f) => f.id);
          expect({ user, optIn, ids: pagesOf(result) }).toEqual({ user, optIn, ids: sorted(want) });
          expect(result.items.every((i) => i.mode === "hybrid")).toBe(true);
        }
      }
      // concrete anchors (D-07): memberA sees its own personal pages only with the opt-in; nobody else ever does
      expect(pagesOf(await find("memberA", { q: NO_HIT, limit: "20" }))).not.toContain(fix.pa.id);
      expect(pagesOf(await find("memberA", { q: NO_HIT, limit: "20", include_personal: "true" }))).toEqual(
        expect.arrayContaining([fix.pa.id, fix.pac.id]),
      );
      for (const user of ["admin", "editorB", "outsider", "orphanOwner", "zeroPerm"] as UserKey[]) {
        const ids = pagesOf(await find(user, { q: NO_HIT, limit: "20", include_personal: "true" }));
        expect({ user, leaked: ids.filter((id) => [fix.pa.id, fix.pac.id, fix.po.id].includes(id)) }).toEqual({ user, leaked: [] });
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // 2. RRF order on the executed statement (AC-06, AC-07, AC-08)
  // ---------------------------------------------------------------------------------------------
  describe("2. RRF order of the hand-computed fixture (rrf.spec.ts) on the executed statement", () => {
    // Same fixture as src/test/unit/modules/kb/rrf.spec.ts: FTS = A, B, C, D; vector = C, A, E, F;
    // fused = A, C, B, E, F, D with the D/F tie (1/64) broken by chunk id (F's id sorts first).
    const prefix = `rrf-${run}`;
    const id = { A: `${prefix}-0a`, B: `${prefix}-0b`, C: `${prefix}-0c`, D: `${prefix}-0f`, E: `${prefix}-0e`, F: `${prefix}-0d` };
    const TOKEN = `rrftok${run}`;
    const AXIS = 100;
    const query = unit([[AXIS, 1]]);
    const EXPECTED = [
      { id: id.A, score: 1 / 61 + 1 / 62 },
      { id: id.C, score: 1 / 63 + 1 / 61 },
      { id: id.B, score: 1 / 62 },
      { id: id.E, score: 1 / 63 },
      { id: id.F, score: 1 / 64 },
      { id: id.D, score: 1 / 64 },
    ];
    let pageId: string;

    beforeAll(async () => {
      pageId = await rawPage(TG, space.tg, `RRF page ${run}`);
      const base = { tenantId: TG, spaceId: space.tg, pageId };
      // A..D: the same full-text content (equal ts_rank_cd), so the full-text order is the ordinal (A, B, C, D).
      // Vectors: C nearest, then A, E, F; B and D have none (full-text only); E and F do not contain the token.
      await rawChunk({ ...base, id: id.A, ordinal: 0, text: `${TOKEN} shared body`, vector: atAngle(AXIS, AXIS + 1, 0.2) });
      await rawChunk({ ...base, id: id.B, ordinal: 1, text: `${TOKEN} shared body` });
      await rawChunk({ ...base, id: id.C, ordinal: 2, text: `${TOKEN} shared body`, vector: atAngle(AXIS, AXIS + 1, 0) });
      await rawChunk({ ...base, id: id.D, ordinal: 3, text: `${TOKEN} shared body` });
      await rawChunk({ ...base, id: id.E, ordinal: 4, text: "unrelated words here", vector: atAngle(AXIS, AXIS + 1, 0.4) });
      await rawChunk({ ...base, id: id.F, ordinal: 5, text: "other unrelated words", vector: atAngle(AXIS, AXIS + 1, 0.6) });
    });

    it("the legs alone are the fixture's ranked lists (full text: A, B, C, D; vector: C, A, E, F)", async () => {
      const fts = await statement(tgAdmin, TOKEN, queryVector(query, OTHER_MODEL), [space.tg], false);
      expect(fts.map((r) => r.chunkId)).toEqual([id.A, id.B, id.C, id.D]);
      const vec = await statement(tgAdmin, NO_HIT, queryVector(query), [space.tg], false);
      expect(vec.map((r) => r.chunkId)).toEqual([id.C, id.A, id.E, id.F]);
    });

    it("the fused statement returns A, C, B, E, F, D with the hand-computed scores and the D/F tie broken by chunk id", async () => {
      const rows: KbSearchRow[] = await statement(tgAdmin, TOKEN, queryVector(query), [space.tg], false);
      expect(rows.map((r) => r.chunkId)).toEqual(EXPECTED.map((e) => e.id));
      rows.forEach((row, i) => expect(row.rank).toBeCloseTo(EXPECTED[i].score, 12));
      expect(rows[4].rank).toBe(rows[5].rank);
      expect(rows.every((r) => r.pageId === pageId)).toBe(true);
    });

    it("through the service: the same scores in the same order, mode hybrid; a query vector of another model is full text only (AC-07, AC-08)", async () => {
      queryAnswer = { vector: query, model: current.model, dimensions: DIM };
      const result = await hybrid.search(tgAdmin, { q: TOKEN, limit: "20" });
      expect(result.items.map((i) => i.mode)).toEqual(EXPECTED.map(() => "hybrid"));
      result.items.forEach((item, i) => expect(item.rank).toBeCloseTo(EXPECTED[i].score, 12));

      queryAnswer = { vector: query, model: OTHER_MODEL, dimensions: DIM };
      const fallback = await hybrid.search(tgAdmin, { q: TOKEN, limit: "20" });
      expect(fallback.items).toHaveLength(4); // A..D: the full-text matches only
      expect(fallback.items.every((i) => i.mode === "fts")).toBe(true);
      queryAnswer = { vector: ACL_QUERY, model: current.model, dimensions: DIM };
      // the query result never changed the persisted model (D-112)
      expect(await stateRepository.readCurrent()).toMatchObject(current);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // 3. HNSW recall with a selective filter (AC-07, D-111)
  // ---------------------------------------------------------------------------------------------
  describe("3. HNSW recall with a selective filter", () => {
    const AXIS = 200;
    const query = unit([[AXIS, 1]]);
    const READABLE_ANGLES = [0.3, 0.35, 0.4, 0.45, 0.5];
    /** All nearer the query than any readable chunk, in another tenant; more than the fallback candidate list. */
    const DISTRACTORS = HNSW_EF_SEARCH_FALLBACK + 200;
    const OTHER_TOKEN = `hnswother${run}`;
    const readable: string[] = [];
    let otherModelChunk: string;
    let principal: KbPrincipal;

    beforeAll(async () => {
      principal = adminOf(FAIR[0]);
      const page = await rawPage(FAIR[0], fairSpace[0], `HNSW readable ${run}`);
      for (let i = 0; i < READABLE_ANGLES.length; i += 1) {
        readable.push(
          await rawChunk({ tenantId: FAIR[0], spaceId: fairSpace[0], pageId: page, ordinal: i, text: `readable ${i}`, vector: atAngle(AXIS, AXIS + 1, READABLE_ANGLES[i]) }),
        );
      }
      // the nearest chunk of the tenant, but of another model: ignored by the vector leg, served by full text (AC-07, AC-08)
      otherModelChunk = await rawChunk({
        tenantId: FAIR[0], spaceId: fairSpace[0], pageId: page, ordinal: 99, text: `${OTHER_TOKEN} stale model`, vector: atAngle(AXIS, AXIS + 1, 0), model: OTHER_MODEL,
      });
      // distractors built in SQL (same unit vectors as atAngle: cos/sin on the 1-based elements AXIS+1 and AXIS+2),
      // angles 0.01 .. 0.26 rad: every one nearer than the nearest readable chunk (0.30 rad)
      const distractorPage = await rawPage(FAIR[1], fairSpace[1], `HNSW distractors ${run}`);
      await prisma.$executeRaw`
        INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, breadcrumb, text, content_hash, page_revision,
                               embedding, embedding_model, embedding_dim, embedded_at)
        SELECT ${`hnsw-${run}-`} || d.o::text, ${FAIR[1]}, ${fairSpace[1]}, ${distractorPage}, d.o, ARRAY[]::text[], 'Company',
               'distractor', ${hashOf("distractor")}, (SELECT revision FROM kb_pages WHERE id = ${distractorPage}),
               (SELECT array_agg(CASE WHEN g = ${AXIS + 1}::int THEN cos(d.a) WHEN g = ${AXIS + 2}::int THEN sin(d.a) ELSE 0 END ORDER BY g)
                  FROM generate_series(1, ${DIM}::int) g)::vector,
               ${current.model}, ${DIM}::int, (clock_timestamp() AT TIME ZONE 'UTC')
          FROM (SELECT o, 0.01::float8 + 0.25::float8 * o / ${DISTRACTORS}::float8 AS a FROM generate_series(0, ${DISTRACTORS - 1}::int) o) d`;
    }, 120_000);

    /** The real hybrid statement of the repository (exported builder) for this caller: the vector leg only (no text match). */
    const realStatement = (): Prisma.Sql => {
      const params: StatementInput = {
        tenantId: FAIR[0],
        text: NO_HIT,
        limit: 100,
        acl: { spaceIds: [fairSpace[0]], principal, spaceKind: null, includePersonal: false, subtreeRootId: null },
        vector: queryVector(query),
      };
      return hybridStatement(params, params.vector!, Prisma.empty, aclWhere(params.tenantId, params.acl));
    };

    it("the real vector-leg statement takes the ordered HNSW index scan (plan asserted) and returns exactly the readable chunks, nearest first, despite more nearer chunks than the fallback list outside the filter", async () => {
      const probe = await prisma.$queryRaw<Array<{ extversion: string }>>(PGVECTOR_VERSION_PROBE);
      const extversion = probe[0]?.extversion ?? null;
      const iterative = supportsIterativeScan(extversion);
      const index = await prisma.$queryRaw<Array<{ present: boolean }>>`SELECT to_regclass('public.kb_chunks_embedding_hnsw_idx') IS NOT NULL AS present`;
      if (!index[0]?.present) failIfKbObjectMissing("kb_chunks_embedding_hnsw_idx is missing");
      const settings = vectorScanSettings(extversion);
      expect(settings).toHaveLength(iterative ? 3 : 1);
      console.info(`[ALY-48.4] pgvector ${extversion ?? "unknown"}: branch ${iterative ? "iterative_scan(relaxed_order)" : "fallback(ef_search)"}; hnsw index present=${index[0]?.present}`);
      // Version checked unconditionally: with 600 nearer distractors only the iterative scan can fill the leg.
      if (!iterative) {
        const reason = `pgvector ${extversion ?? "unknown"} < 0.8: iterative scan unavailable, recall vs ${DISTRACTORS} distractors not applicable`;
        if (process.env.CI) throw new Error(`${reason} (CI must run pgvector >= 0.8; pgvector/pgvector:pg16 ships it)`);
        console.warn(`[ALY-48.4] skipped the recall rows: ${reason}`);
        return;
      }

      const statementSql = realStatement();
      const { plan, scan, rows } = await prisma.$transaction(
        async (tx) => {
          // exactly what the repository applies, then planner switches so the ordered HNSW scan is the only cheap path
          for (const set of settings) await tx.$executeRaw(set);
          await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
          await tx.$executeRawUnsafe("SET LOCAL enable_bitmapscan = off");
          await tx.$executeRawUnsafe("SET LOCAL enable_sort = off");
          const shown = await tx.$queryRawUnsafe<Array<{ v: string }>>("SELECT current_setting('hnsw.iterative_scan', true) AS v");
          const explained = await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${inlineForExplain(statementSql)}`);
          const executed = await tx.$queryRaw<Array<{ chunk_id: string; rank: number }>>(statementSql);
          return { plan: explained.map((r) => r["QUERY PLAN"]).join("\n"), scan: shown[0]?.v ?? null, rows: executed };
        },
        { timeout: 60_000 },
      );
      console.info(`[ALY-48.4] vector-leg plan:\n${plan}`);
      expect(scan).toBe("relaxed_order");
      if (index[0]?.present) expect(plan).toContain("kb_chunks_embedding_hnsw_idx");
      expect(rows.map((r) => r.chunk_id)).toEqual(readable);
      rows.forEach((row, i) => expect(Number(row.rank)).toBeCloseTo(1 / (RRF_K + i + 1), 12));

      // and through the repository itself (its own settings, its own transaction)
      const viaRepository = await statement(principal, NO_HIT, queryVector(query), [fairSpace[0]], false);
      expect(viaRepository.map((r) => r.chunkId)).toEqual(readable);
      expect(viaRepository.map((r) => r.chunkId)).not.toContain(otherModelChunk);
    });

    it("the chunk of another model is still served by full text, with the full-text term only (AC-08: full text only meanwhile)", async () => {
      const rows = await statement(principal, OTHER_TOKEN, queryVector(query), [fairSpace[0]], false);
      // fused: the other-model chunk from the full-text leg (rank 1, no vector term) plus the five vector-only chunks
      expect(sorted(rows.map((r) => r.chunkId))).toEqual(sorted([otherModelChunk, ...readable]));
      expect(rows.find((r) => r.chunkId === otherModelChunk)!.rank).toBeCloseTo(1 / (RRF_K + 1), 12);
      for (const [i, chunkId] of readable.entries()) expect(rows.find((r) => r.chunkId === chunkId)!.rank).toBeCloseTo(1 / (RRF_K + i + 1), 12);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // 4. Tenant disable nulls every stored vector of that tenant (AC-04, AC-10, D-114)
  // ---------------------------------------------------------------------------------------------
  describe("4. tenant disable", () => {
    it("leaves no stored vector for the tenant (all four columns null), other tenants untouched, and the tenant's search is full text only", async () => {
      const t2Before = await vectorColumns(T2);
      const tBefore = await vectorColumns(T);
      const tgBefore = await vectorColumns(TG);
      expect(t2Before.any_set).toBeGreaterThan(0);
      expect(tBefore.current_model).toBeGreaterThan(0);

      await settingsService.updateEmbeddings(principals.t2admin, { enabled: false });

      const t2After = await vectorColumns(T2);
      expect(t2After).toEqual({ total: t2Before.total, any_set: 0, current_model: 0 });
      expect(await vectorColumns(T)).toEqual(tBefore);
      expect(await vectorColumns(TG)).toEqual(tgBefore);

      embedQuery.mockClear();
      const result = await hybrid.search(principals.t2admin, { q: fx.COMMON, limit: "20" });
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.every((i) => i.mode === "fts")).toBe(true);
      expect(embedQuery).not.toHaveBeenCalled(); // disabled = zero port calls
      // T is untouched: still hybrid
      expect((await find("admin", { q: fx.COMMON, limit: "20" })).items.every((i) => i.mode === "hybrid")).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // 5. Carried real-database cases of the embed step (AC-03, AC-04, D-113, D-114)
  // ---------------------------------------------------------------------------------------------
  describe("5. embed step on PostgreSQL", () => {
    const todayText = async (): Promise<string> =>
      (await prisma.$queryRaw<Array<{ d: string }>>(Prisma.sql`SELECT ${UTC_TODAY}::text AS d`))[0].d;
    const settingsOf = async (tenantId: string) =>
      (
        await prisma.$queryRaw<Array<{ day: string | null; used: number; enabled: boolean }>>`
          SELECT embed_day::text AS day, embed_chunks_day::int AS used, embeddings_enabled AS enabled FROM kb_tenant_settings WHERE tenant_id = ${tenantId}`
      )[0];
    const dirtyText = async (pageId: string): Promise<string | null> =>
      (await prisma.$queryRaw<Array<{ d: string | null }>>`SELECT index_dirty_at::text AS d FROM kb_pages WHERE id = ${pageId}`)[0].d;
    /** A page of the tenant's company space with one chunk (null embedding unless `vector`), flag clear. */
    async function pageWithChunk(tenantIndex: number, label: string, vector?: number[], model?: string): Promise<string> {
      const page = await rawPage(FAIR[tenantIndex], fairSpace[tenantIndex], `${label} ${run}`);
      await rawChunk({ tenantId: FAIR[tenantIndex], spaceId: fairSpace[tenantIndex], pageId: page, ordinal: 0, text: `${label} chunk`, vector, model });
      return page;
    }

    it("budget: two concurrent reservations at budget - 1 grant one unit in total; the counter never overshoots", async () => {
      const B = FAIR[3];
      const BUDGET = 10;
      await settingsRepository.ensureSettingsRow(prisma, B);
      await prisma.$executeRaw(Prisma.sql`UPDATE kb_tenant_settings SET embed_day = ${UTC_TODAY}, embed_chunks_day = ${BUDGET - 1}::int WHERE tenant_id = ${B}`);
      const [first, second] = await Promise.all([
        settingsRepository.reserveEmbedBudget(B, 5, BUDGET),
        settingsRepository.reserveEmbedBudget(B, 5, BUDGET),
      ]);
      expect(first.granted + second.granted).toBe(1);
      expect(await settingsOf(B)).toMatchObject({ used: BUDGET, day: await todayText() });
      expect(await settingsRepository.reserveEmbedBudget(B, 1, BUDGET)).toEqual({ granted: 0, day: null });
      expect((await settingsOf(B)).used).toBe(BUDGET);
    });

    it("budget: the UTC day rollover resets the counter; a release on the old day gives nothing back", async () => {
      const B = FAIR[3];
      const BUDGET = 10;
      await prisma.$executeRaw(Prisma.sql`UPDATE kb_tenant_settings SET embed_day = ${UTC_TODAY} - 1, embed_chunks_day = ${BUDGET}::int WHERE tenant_id = ${B}`);
      const yesterday = (await settingsOf(B)).day!;
      const today = await todayText();
      expect(yesterday < today).toBe(true);
      expect(await settingsRepository.reserveEmbedBudget(B, 3, BUDGET)).toEqual({ granted: 3, day: today });
      expect(await settingsOf(B)).toMatchObject({ used: 3, day: today });
      await settingsRepository.releaseEmbedBudget(B, 2, yesterday);
      expect((await settingsOf(B)).used).toBe(3);
      await settingsRepository.releaseEmbedBudget(B, 1, today);
      expect((await settingsOf(B)).used).toBe(2);
    });

    it("held pages: the stamp equality (TIMESTAMP(3)) and the ms-999 embed-failure sentinel decide; held pages leave the selection, are counted, and leave the oldest age", async () => {
      const H = FAIR[2];
      // a budget nobody else reaches: the global held count is exactly this tenant's
      const HELD_BUDGET = 2_000_000_000;
      const held: HeldSpec = { ...current, budget: HELD_BUDGET };
      await settingsRepository.ensureSettingsRow(prisma, H);
      await prisma.$executeRaw(Prisma.sql`UPDATE kb_tenant_settings SET embed_day = ${UTC_TODAY}, embed_chunks_day = ${HELD_BUDGET}::int WHERE tenant_id = ${H}`);
      const [stamped, unstamped, embedFailed, writeFailed, remarked] = [
        await pageWithChunk(2, "held stamped"),
        await pageWithChunk(2, "held unstamped"),
        await pageWithChunk(2, "held embed failure"),
        await pageWithChunk(2, "held write failure"),
        await pageWithChunk(2, "held remarked"),
      ];
      await markDirty(H, stamped, unstamped, embedFailed, writeFailed, remarked);
      // the chunk write ran for the current mark (tx1 of the sweeper)
      for (const id of [stamped, remarked]) {
        await chunksRepository.markChunksWritten(prisma, { tenantId: H, pageId: id, dirtyAt: (await dirtyText(id))! });
      }
      await markDirty(H, remarked); // a newer mark: the stamp no longer equals index_dirty_at
      await prisma.$transaction((tx) => chunksRepository.recordFailure(tx, { tenantId: H, pageId: embedFailed, embed: true }));
      await prisma.$transaction((tx) => chunksRepository.recordFailure(tx, { tenantId: H, pageId: writeFailed, embed: false }));

      const stamps = await prisma.$queryRaw<Array<{ id: string; equal: boolean | null; ms: number | null; attempts: number }>>`
        SELECT id, (index_last_attempt_at = index_dirty_at) AS equal,
               (EXTRACT(MILLISECONDS FROM index_last_attempt_at)::int % 1000) AS ms, index_attempts AS attempts
          FROM kb_pages WHERE tenant_id = ${H}`;
      const by = new Map(stamps.map((s) => [s.id, s]));
      expect(by.get(stamped)).toMatchObject({ equal: true, attempts: 0 });
      expect(by.get(remarked)).toMatchObject({ equal: false, attempts: 0 });
      expect(by.get(unstamped)).toMatchObject({ equal: null, attempts: 0 });
      expect(by.get(embedFailed)).toMatchObject({ ms: 999, attempts: 1 });
      expect(by.get(writeFailed)!.ms).not.toBe(999);
      expect(by.get(writeFailed)!.attempts).toBe(1);

      // the 30 s backoff of the failed pages has elapsed (milliseconds kept): only the held rule can exclude them now
      await prisma.$executeRaw`
        UPDATE kb_pages SET index_last_attempt_at = index_last_attempt_at - interval '1 hour'
         WHERE tenant_id = ${H} AND id = ANY(${[embedFailed, writeFailed]}::text[])`;
      const selected = async (spec: HeldSpec | null) =>
        new Set(
          (await chunksRepository.listCandidates(prisma, { ...REINDEX_LIMITS, perTenant: 10_000, perTick: 100_000 }, spec))
            .filter((c) => c.tenantId === H)
            .map((c) => c.pageId),
        );
      expect(sorted(await selected(held))).toEqual(sorted([unstamped, writeFailed, remarked]));
      expect(sorted(await selected(null))).toEqual(sorted([stamped, unstamped, embedFailed, writeFailed, remarked]));
      expect((await chunksRepository.dirtyStats(prisma, REINDEX_LIMITS.maxAttempts, held)).heldPages).toBe(2);

      // oldest age: a held page dirty since 1990 does not count; the same page with a chunk-write failure stamp does.
      // attempts 7: its backoff (32 min) keeps it out of every selection meanwhile.
      const old = await pageWithChunk(2, "held old");
      await prisma.$executeRaw`
        UPDATE kb_pages SET index_dirty_at = '1990-01-01 00:00:00', index_attempts = 7,
               index_last_attempt_at = date_trunc('second', clock_timestamp() AT TIME ZONE 'UTC') + interval '999 milliseconds'
         WHERE id = ${old}`;
      const since = (iso: string) => (Date.now() - Date.parse(iso)) / 1000;
      const heldStats = await chunksRepository.dirtyStats(prisma, REINDEX_LIMITS.maxAttempts, held);
      expect(heldStats.heldPages).toBe(3);
      expect(heldStats.oldestAgeSeconds ?? 0).toBeLessThan(since("1999-01-01T00:00:00Z"));
      await prisma.$executeRaw`
        UPDATE kb_pages SET index_last_attempt_at = date_trunc('second', clock_timestamp() AT TIME ZONE 'UTC') + interval '998 milliseconds'
         WHERE id = ${old}`;
      const unheldStats = await chunksRepository.dirtyStats(prisma, REINDEX_LIMITS.maxAttempts, held);
      expect(unheldStats.heldPages).toBe(2);
      expect(unheldStats.oldestAgeSeconds ?? 0).toBeGreaterThan(since("1990-01-01T00:00:00Z") - 86_400);
      // out of the sweeper's way from here on
      await prisma.$executeRaw`UPDATE kb_pages SET index_dirty_at = NULL, index_attempts = 0, index_last_attempt_at = NULL WHERE tenant_id = ${H}`;
    });

    it("batched keyset marking: marks only clean pages with a chunk needing embedding, a second pass marks 0, a pending mark keeps its attempts", async () => {
      const M = FAIR[4];
      const noVector = await pageWithChunk(4, "mark none");
      const otherModel = await pageWithChunk(4, "mark other", unit([[300, 1]]), OTHER_MODEL);
      const currentModel = await pageWithChunk(4, "mark current", unit([[301, 1]]));
      const noVector2 = await pageWithChunk(4, "mark none 2");
      const pending = await pageWithChunk(4, "mark pending");
      await prisma.$executeRaw`
        UPDATE kb_pages SET index_dirty_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '5 minutes', index_attempts = 3,
               index_last_attempt_at = clock_timestamp() AT TIME ZONE 'UTC'
         WHERE id = ${pending}`;
      const pendingBefore = await prisma.kbPage.findUniqueOrThrow({ where: { id: pending } });

      const pass = async (): Promise<{ marked: number; batches: number }> => {
        let marked = 0;
        let batches = 0;
        let after: string | null = null;
        for (;;) {
          const cursor: string | null = after;
          const batch: MarkBatch = await prisma.$transaction((tx) =>
            chunksRepository.markPagesNeedingEmbedding(tx, { ...current, tenantId: M, after: cursor, limit: 1 }),
          );
          batches += 1;
          marked += batch.marked;
          if (batch.done) return { marked, batches };
          after = batch.last;
        }
      };
      const first = await pass();
      expect(first.marked).toBe(3);
      expect(first.batches).toBeGreaterThanOrEqual(4); // one page per batch, then an empty one
      for (const id of [noVector, otherModel, noVector2]) expect(await dirtyText(id)).not.toBeNull();
      expect(await dirtyText(currentModel)).toBeNull();
      expect((await pass()).marked).toBe(0);
      const pendingAfter = await prisma.kbPage.findUniqueOrThrow({ where: { id: pending } });
      expect(pendingAfter.index_attempts).toBe(3);
      expect(pendingAfter.index_dirty_at).toEqual(pendingBefore.index_dirty_at);
      await prisma.$executeRaw`UPDATE kb_pages SET index_dirty_at = NULL, index_attempts = 0, index_last_attempt_at = NULL WHERE tenant_id = ${M}`;
    });

    it("tx2 stores the vectors of an enabled tenant, and stores nothing when the tenant is disabled while the port is called", async () => {
      const M = FAIR[4];
      const document: KbEmbedding = { vector: unit([[400, 1]]), model: current.model, dimensions: DIM };
      let onCall: () => Promise<void> = async () => undefined;
      const embedDocument = jest.fn(async (): Promise<KbEmbedding> => {
        await onCall();
        return { ...document };
      });
      const step = new EmbedStep(
        prisma,
        chunksRepository,
        settingsRepository,
        stateRepository,
        { version: () => "v1", embeddingsActive: () => true, globallyEnabled: () => true } as never,
        { embedDocument, embedQuery: jest.fn() } as unknown as KbEmbedder,
        new KbModelChangeDetector(prisma, stateRepository),
      );
      const gate = { target: current, version: "v1" as const };
      const prepare = async (label: string) => {
        const pageId = await pageWithChunk(4, label);
        await markDirty(M, pageId);
        const dirtyAt = (await dirtyText(pageId))!;
        await chunksRepository.markChunksWritten(prisma, { tenantId: M, pageId, dirtyAt });
        const revision = (await prisma.kbPage.findUniqueOrThrow({ where: { id: pageId } })).revision;
        return { tenantId: M, pageId, revision, dirtyAt };
      };
      const stored = async (pageId: string) =>
        (await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_chunks WHERE page_id = ${pageId} AND embedding IS NOT NULL`)[0].n;

      step.beginTick();
      const control = await prepare("tx2 control");
      expect(await step.embedPage(control, gate)).toEqual({ kind: "complete", embedded: 1 });
      expect(await stored(control.pageId)).toBe(1);
      expect(await dirtyText(control.pageId)).toBeNull();

      const refused = await prepare("tx2 refused");
      onCall = async () => {
        await settingsService.updateEmbeddings(adminOf(M), { enabled: false });
      };
      expect(await step.embedPage(refused, gate)).toEqual({ kind: "deferred", embedded: 0 });
      expect(embedDocument).toHaveBeenCalledTimes(2);
      expect(embedDocument.mock.calls[1]).toEqual([expect.any(String), expect.objectContaining({ version: "v1", tenantId: M })]);
      expect(await stored(refused.pageId)).toBe(0);
      expect(await dirtyText(refused.pageId)).toBe(refused.dirtyAt); // still dirty, no attempt counted
      expect((await vectorColumns(M)).any_set).toBe(0); // the disable nulled the control's vector too
      expect((await settingsOf(M)).enabled).toBe(false);
      // the repository guard alone refuses too (the NOT EXISTS on the settings row)
      const [chunk] = await prisma.$queryRaw<Array<{ id: string; hash: string }>>`
        SELECT id, content_hash AS hash FROM kb_chunks WHERE page_id = ${refused.pageId}`;
      const written = await prisma.$transaction((tx) =>
        chunksRepository.storeEmbeddings(tx, M, refused.pageId, [{ id: chunk.id, contentHash: chunk.hash.trim(), ...document }]),
      );
      expect(written).toBe(0);
      await prisma.$executeRaw`UPDATE kb_pages SET index_dirty_at = NULL, index_attempts = 0, index_last_attempt_at = NULL WHERE tenant_id = ${M}`;
    });

    it("the probe read and the capped re-embed backlog COUNT execute (no timing asserted)", async () => {
      const probe = await prisma.$transaction((tx) => chunksRepository.findProbeChunk(tx));
      expect(probe).not.toBeNull();
      expect(typeof probe!.tenantId).toBe("string");
      const backlog = await prisma.$transaction((tx) => chunksRepository.countReembedBacklog(tx, current));
      // at least the full-text-only RRF chunks B and D of TG (enabled, no vector)
      expect(backlog).toBeGreaterThanOrEqual(2);
      expect(backlog).toBeLessThanOrEqual(KB_BACKLOG_COUNT_CAP);
    });
  });
});
