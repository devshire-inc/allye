import { KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import type { KbSearchParams } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { RRF_K, RRF_LEG_LIMIT } from "../../../../modules/kb/search/rrf.sql.js";
import {
  FLOAT4_MAX_MAGNITUDE,
  FLOAT4_MIN_NORMAL,
  float4SquaredNorm,
  HNSW_EF_SEARCH_FALLBACK,
  HNSW_EF_SEARCH_ITERATIVE,
  HNSW_MAX_SCAN_TUPLES,
  KB_QUERY_VECTOR_DIMENSIONS,
  isQueryVector,
  supportsIterativeScan,
  vectorLiteral,
  vectorScanSettings,
} from "../../../../modules/kb/search/vector-search.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
/** Parameter numbers differ between the legs; the fragments must not. */
const unnumbered = (text: string) => text.replace(/\$\d+/g, "$?");

/**
 * TS mirror of the SQL scoring of rrf.sql.ts: score = sum over the legs of 1 / (k + rank), the fts term
 * first then the vector term (the same float addition order as the SQL), absent leg = 0; order by score
 * DESC then chunk id ASC bytewise (COLLATE "C").
 */
function rrfMirror(fts: string[], vec: string[], k = RRF_K): Array<{ id: string; score: number }> {
  const f = new Map(fts.slice(0, RRF_LEG_LIMIT).map((id, i) => [id, i + 1]));
  const v = new Map(vec.slice(0, RRF_LEG_LIMIT).map((id, i) => [id, i + 1]));
  const ids = [...new Set([...f.keys(), ...v.keys()])];
  return ids
    .map((id) => ({ id, score: (f.has(id) ? 1 / (k + f.get(id)!) : 0) + (v.has(id) ? 1 / (k + v.get(id)!) : 0) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

describe("RRF fusion (ALY-48 AC-06)", () => {
  // Two ranked lists with overlaps (A, C), single-leg hits (B, D fts only; E, F vector only) and a tie
  // (D and F both 1/64) broken by chunk id: F's id sorts before D's.
  const A = "c-0a";
  const B = "c-0b";
  const C = "c-0c";
  const D = "c-0f";
  const E = "c-0e";
  const F = "c-0d";
  const FTS = [A, B, C, D];
  const VEC = [C, A, E, F];
  /** Hand computed: k = 60, ranks 1-based. */
  const EXPECTED = [
    { id: A, score: 1 / 61 + 1 / 62 }, // 0.0325224749
    { id: C, score: 1 / 63 + 1 / 61 }, // 0.0322664585
    { id: B, score: 1 / 62 }, // 0.0161290323
    { id: E, score: 1 / 63 }, // 0.0158730159
    { id: F, score: 1 / 64 }, // 0.015625 (tie with D, smaller id)
    { id: D, score: 1 / 64 },
  ];

  it("uses k = 60 and the top 50 of each leg", () => {
    expect(RRF_K).toBe(60);
    expect(RRF_LEG_LIMIT).toBe(50);
  });

  it("the TS mirror of the SQL scoring matches the hand-computed fixture (overlaps, one-leg hits, tie by chunk id)", () => {
    const fused = rrfMirror(FTS, VEC);
    expect(fused.map((r) => r.id)).toEqual(EXPECTED.map((r) => r.id));
    fused.forEach((r, i) => expect(r.score).toBeCloseTo(EXPECTED[i]!.score, 15));
    expect(fused[0]!.score).toBeCloseTo(0.0325224749, 9);
    expect(fused[4]!.score).toBe(fused[5]!.score);
  });

  it("drops what is below the top 50 of a leg", () => {
    const long = Array.from({ length: 60 }, (_, i) => `c-${String(i).padStart(3, "0")}`);
    const fused = rrfMirror(long, []);
    expect(fused).toHaveLength(50);
    expect(fused.map((r) => r.id)).not.toContain("c-050");
  });
});

const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select"]),
  active: true,
  ...over,
});

const VECTOR = Array.from({ length: KB_QUERY_VECTOR_DIMENSIONS }, (_, i) => (i % 7) / 8 - 0.25);

describe("hybrid statement (ALY-48 AC-06, BR-04, D-111)", () => {
  const make = (extversion: string | null | Error = "0.8.0", nodes = 5) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValueOnce([{ nodes }]).mockResolvedValue([]),
    };
    const probe = jest.fn(async (_sql: unknown) => {
      if (extversion instanceof Error) throw extversion;
      return extversion === null ? [] : [{ extversion }];
    });
    const prisma = {
      $queryRaw: probe,
      $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    return { prisma, tx, probe, repo: new KbSearchRepository(prisma as never) };
  };
  const base: KbSearchParams = {
    tenantId: "t1",
    text: "deploy rollback",
    limit: 7,
    spaceIds: ["s-1", "s-2"],
    principal: principal(),
    spaceKind: null,
    includePersonal: false,
    subtreeRootId: null,
    vector: { literal: vectorLiteral(VECTOR), model: "current-model", dimensions: 768 },
  };
  const statement = (m: ReturnType<typeof make>) => m.tx.$queryRaw.mock.calls[1][0];
  const leg = (text: string, name: "fts" | "vec") => {
    const start = text.indexOf(`${name} AS (`);
    return text.slice(start, text.indexOf(name === "fts" ? "vec AS (" : "fused AS (", start));
  };
  /** The WHERE of a leg, without the leg's own match condition. */
  const aclOf = (legText: string, match: string) => {
    const start = legText.indexOf("WHERE c.tenant_id");
    const w = unnumbered(legText.slice(start, legText.indexOf("ORDER BY", start)));
    expect(w).toContain(match);
    return w.replace(match, "<match>");
  };

  it("fuses the two legs with RRF in ONE statement: k = 60, LIMIT 50 per leg, FULL OUTER JOIN, score DESC then chunk id", async () => {
    const m = make();
    await m.repo.search(base);
    expect(m.tx.$queryRaw).toHaveBeenCalledTimes(2);
    const text = flat(statement(m));
    expect(text).toMatch(/^WITH RECURSIVE q AS \( SELECT websearch_to_tsquery\('simple', \$\d+\) AS query \), fts AS \(/);
    expect(text.match(/LIMIT 50\b/g)).toHaveLength(2);
    expect(text).toContain("FROM fts f FULL OUTER JOIN vec v ON v.chunk_id = f.chunk_id");
    expect(text).toContain("COALESCE(1.0::float8 / (60 + f.rnk), 0) + COALESCE(1.0::float8 / (60 + v.rnk), 0)");
    expect(text).toMatch(/ORDER BY fu\.score DESC, fu\.chunk_id COLLATE "C" ASC LIMIT \$\d+::int$/);
    expect(statement(m).values).toContain(7);
    expect(text).toContain("fu.score AS rank");
    expect(text).toContain("c.id AS chunk_id");
  });

  it("ranks each leg 1-based inside its own top 50 (fts by rank, page, ordinal; vector by distance then chunk id)", async () => {
    const m = make();
    await m.repo.search(base);
    const text = flat(statement(m));
    expect(leg(text, "fts")).toContain("row_number() OVER (ORDER BY x.rank DESC, x.page_id ASC, x.ordinal ASC) AS rnk");
    expect(leg(text, "fts")).toContain("ORDER BY rank DESC, c.page_id ASC, c.ordinal ASC LIMIT 50");
    expect(leg(text, "vec")).toContain('row_number() OVER (ORDER BY y.distance ASC, y.chunk_id COLLATE "C" ASC) AS rnk');
    expect(leg(text, "vec")).toMatch(/ORDER BY c\.embedding <=> \$\d+::vector LIMIT 50/);
  });

  it("builds both legs from ONE ACL fragment (tenant, guard, spaces, live page and space, personal rule, policy)", async () => {
    for (const variant of [
      base,
      { ...base, includePersonal: true, spaceKind: "personal" as const },
      { ...base, subtreeRootId: "p-1" },
      { ...base, principal: principal({ permissions: new Set(["projects:manage", "documentation_items:select"]) }) },
    ]) {
      const m = make();
      await m.repo.search(variant);
      const text = flat(statement(m));
      const fts = aclOf(leg(text, "fts"), "AND c.tsv @@ q.query");
      const vec = aclOf(leg(text, "vec"), "AND c.embedding IS NOT NULL AND c.embedding_model = $?::text AND c.embedding_dim = $?::int");
      expect(vec).toEqual(fts);
      expect(fts).toContain("c.space_id = ANY($?::text[])");
      expect(fts).toContain("pg.deleted_at IS NULL AND s.deleted_at IS NULL");
      expect(fts).toContain("-- rule:personal");
      expect(fts).toContain("-- rule:tenant");
      expect(fts).toMatch(/numnode\(g\.query\)/);
      if (!variant.includePersonal) expect(fts).toContain("s.kind <> 'personal'");
      else expect(fts).not.toContain("s.kind <> 'personal'");
      if (variant.subtreeRootId) expect(fts).toContain("AND c.page_id IN (SELECT id FROM subtree)");
    }
  });

  it("restricts the vector leg to the persisted current model and dimensions and binds the vector as a text parameter", async () => {
    const m = make();
    await m.repo.search(base);
    const query = statement(m);
    const text = flat(query);
    expect(leg(text, "vec")).toMatch(/AND c\.embedding IS NOT NULL AND c\.embedding_model = \$\d+::text AND c\.embedding_dim = \$\d+::int/);
    expect(query.values).toEqual(expect.arrayContaining(["current-model", 768, base.vector!.literal]));
    expect(text).not.toContain("0.375,");
    expect(text).not.toContain(base.text);
  });

  it("selects the hit columns of ALY-43 for the fused chunks, joined live and tenant scoped", async () => {
    const m = make();
    m.tx.$queryRaw.mockReset();
    m.tx.$queryRaw.mockResolvedValueOnce([{ nodes: 3 }]).mockResolvedValueOnce([
      { chunk_id: "c-1", page_id: "p", short_id: "Zq4Rt8Wn2c", title: "T", space_kind: "project", project_key: "ALY", stale: false, breadcrumb: "b", heading_path: ["h"], heading_index: 2, snippet: "s", rank: 1 / 61 + 1 / 62 },
    ]);
    await expect(m.repo.search(base)).resolves.toEqual([
      { chunkId: "c-1", pageId: "p", shortId: "Zq4Rt8Wn2c", title: "T", spaceKind: "project", projectKey: "ALY", stale: false, breadcrumb: "b", headingPath: ["h"], headingIndex: 2, snippet: "s", rank: 1 / 61 + 1 / 62 },
    ]);
    const text = flat(statement(m));
    const tail = text.slice(text.indexOf("FROM fused fu"));
    // the hit columns of the fused chunks carry the stored heading index, as in full text (ALY-54 AC-07)
    const hitSelect = text.slice(text.lastIndexOf("SELECT c.id AS chunk_id"), text.indexOf("FROM fused fu"));
    expect(hitSelect).toContain("c.heading_index AS heading_index");
    expect(tail).toMatch(/JOIN kb_chunks c ON c\.id = fu\.chunk_id AND c\.tenant_id = \$\d+/);
    expect(tail).toContain("JOIN kb_pages pg ON pg.id = c.page_id AND pg.tenant_id = c.tenant_id AND pg.space_id = c.space_id");
    expect(text).toContain("(pg.revision <> c.page_revision) AS stale");
  });

  it("turns the subtree CTE and the subtree filter on together for any non-null root id, even an empty string", async () => {
    for (const vector of [base.vector, null]) {
      const m = make();
      await m.repo.search({ ...base, vector, subtreeRootId: "" });
      const text = flat(statement(m));
      expect(text).toContain("subtree(id, depth) AS (");
      expect(text).toContain("AND c.page_id IN (SELECT id FROM subtree)");
      const none = make();
      await none.repo.search({ ...base, vector, subtreeRootId: null });
      expect(flat(statement(none))).not.toContain("subtree");
    }
  });

  it("runs the fused statement after the tsquery preflight in the same transaction; no chunk statement when the query compiles to nothing", async () => {
    const m = make("0.8.0", 0);
    await expect(m.repo.search(base)).resolves.toEqual([]);
    expect(m.tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  describe("iterative scan or the bounded fallback (D-111)", () => {
    const settings = (m: ReturnType<typeof make>) => m.tx.$executeRaw.mock.calls.map((c) => flat(c[0]));

    it("pgvector >= 0.8.0 turns on relaxed iterative scan with a bounded max_scan_tuples, transaction local", async () => {
      const m = make("0.8.1");
      await m.repo.search(base);
      expect(settings(m)).toEqual([
        expect.stringMatching(/set_config\('statement_timeout'/),
        "SET LOCAL hnsw.iterative_scan = relaxed_order",
        `SET LOCAL hnsw.max_scan_tuples = ${HNSW_MAX_SCAN_TUPLES}`,
        `SET LOCAL hnsw.ef_search = ${HNSW_EF_SEARCH_ITERATIVE}`,
      ]);
      // set before the fused statement
      const lastSet = m.tx.$executeRaw.mock.invocationCallOrder.at(-1)!;
      expect(lastSet).toBeLessThan(m.tx.$queryRaw.mock.invocationCallOrder[1]!);
    });

    it("older pgvector, a missing extension row or a failed probe use the documented bounded ef_search fallback", async () => {
      for (const probe of ["0.7.4", "0.5.1", null, new Error("boom")]) {
        const m = make(probe);
        await m.repo.search(base);
        expect(settings(m).slice(1)).toEqual([`SET LOCAL hnsw.ef_search = ${HNSW_EF_SEARCH_FALLBACK}`]);
      }
    });

    it("probes the extension version once per repository instance (cached); a failed probe is retried", async () => {
      const m = make("0.8.0");
      await m.repo.search(base);
      await m.repo.search(base);
      expect(m.probe).toHaveBeenCalledTimes(1);
      expect(flat(m.probe.mock.calls[0]![0])).toBe("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
      const failing = make(new Error("boom"));
      await failing.repo.search(base);
      await failing.repo.search(base);
      expect(failing.probe).toHaveBeenCalledTimes(2);
    });

    it("the full-text-only search neither probes nor changes scan settings", async () => {
      const m = make("0.8.0");
      await m.repo.search({ ...base, vector: null });
      expect(m.probe).not.toHaveBeenCalled();
      expect(m.tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(flat(statement(m))).not.toContain("fused");
    });

    it("supportsIterativeScan compares versions numerically and the bounds stay sane", () => {
      expect(supportsIterativeScan("0.8.0")).toBe(true);
      expect(supportsIterativeScan("0.10.0")).toBe(true);
      expect(supportsIterativeScan("1.0")).toBe(true);
      expect(supportsIterativeScan("0.7.9")).toBe(false);
      expect(supportsIterativeScan("garbage")).toBe(false);
      expect(supportsIterativeScan(null)).toBe(false);
      expect(vectorScanSettings("0.8.0").map(flat)).toHaveLength(3);
      expect(HNSW_EF_SEARCH_ITERATIVE).toBeGreaterThanOrEqual(RRF_LEG_LIMIT);
      expect(HNSW_EF_SEARCH_FALLBACK).toBeGreaterThanOrEqual(RRF_LEG_LIMIT);
      expect(HNSW_EF_SEARCH_FALLBACK).toBeLessThanOrEqual(1000);
    });
  });

  describe("query vector checks", () => {
    it("accepts exactly 768 finite numbers, not all zero, and renders a pgvector text literal", () => {
      expect(isQueryVector(VECTOR)).toBe(true);
      expect(vectorLiteral([0.5, -1, 0])).toBe("[0.5,-1,0]");
      for (const bad of [VECTOR.slice(1), [...VECTOR, 0], VECTOR.map((x, i) => (i === 3 ? Number.NaN : x)), VECTOR.map((x, i) => (i === 3 ? Infinity : x)), VECTOR.map(() => 0), VECTOR.map(() => -0), "x", null, VECTOR.map(String)]) {
        expect(isQueryVector(bad)).toBe(false);
      }
      expect(isQueryVector(VECTOR.map((_, i) => (i === 767 ? 1e-9 : 0)))).toBe(true);
    });

    it("rejects components that overflow float4 and vectors whose every component underflows to zero in float4", () => {
      expect(FLOAT4_MAX_MAGNITUDE).toBe(3.4e38);
      const at = (i: number, x: number) => VECTOR.map((v, j) => (j === i ? x : v));
      expect(isQueryVector(at(5, 3.4e38))).toBe(false); // in range, but its square overflows the float4 norm (medic 48.3)
      expect(isQueryVector(at(5, 3.5e38))).toBe(false);
      expect(isQueryVector(at(5, -1e39))).toBe(false);
      const tiny = (x: number) => VECTOR.map((_, j) => (j === 767 ? x : 0));
      expect(isQueryVector(tiny(9e-31))).toBe(false);
      expect(isQueryVector(VECTOR.map(() => 1e-40))).toBe(false);
    });

    it("rejects vectors whose float4 squared norm is not a positive normal float4 (NaN cosine in pgvector)", () => {
      const tiny = (x: number) => VECTOR.map((_, j) => (j === 767 ? x : 0));
      expect(FLOAT4_MIN_NORMAL).toBe(2 ** -126);
      // every component is a representable float4 (>= 1e-30) but the squares underflow: norm 0
      expect(isQueryVector(tiny(1e-30))).toBe(false);
      expect(isQueryVector(tiny(-1e-30))).toBe(false);
      expect(isQueryVector(VECTOR.map(() => 1e-25))).toBe(false);
      expect(float4SquaredNorm(tiny(1e-30))).toBe(0);
      // a single component around 1e-18 keeps a normal float4 norm; 1e-20 does not
      expect(isQueryVector(tiny(1e-18))).toBe(true);
      expect(isQueryVector(tiny(-1e-18))).toBe(true);
      expect(isQueryVector(tiny(1e-20))).toBe(false);
      // the accumulation is float4: 768 components of 1e-19 sum to a normal value
      expect(isQueryVector(VECTOR.map(() => 1e-19))).toBe(true);
      expect(float4SquaredNorm([0.5, -0.5])).toBe(0.5);
      // medic 48.3: a float4 norm that overflows to Infinity is rejected as well (NaN cosine)
      expect(Number.isFinite(float4SquaredNorm(VECTOR.map(() => 1e20)))).toBe(false);
      expect(isQueryVector(VECTOR.map(() => 1e20))).toBe(false);
      expect(isQueryVector(tiny(1e18))).toBe(true);
      expect(isQueryVector(tiny(1e20))).toBe(false);
      expect(isQueryVector(VECTOR)).toBe(true);
    });
  });
});
