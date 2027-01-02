import { Prisma } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import type { ChunkDraft } from "../../../../modules/kb/search/chunker.js";
import { EmbedStep, KB_EMBED_DAILY_BUDGET, KB_EMBED_PAUSE_MAX_MS, KB_EMBED_TICK_BUDGET_MS, KB_EMBED_VERSION_RETRY_MS } from "../../../../modules/kb/search/embed.step.js";
import { KB_BACKLOG_COUNT_CAP, KB_MARK_BATCH_PAGES, KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbEmbeddingStateRepository } from "../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import { KbTenantSettingsRepository } from "../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import { KbEmbedError, type KbEmbedding, type KbEmbedOptions } from "../../../../modules/kb/search/kb-embedder.js";
import { KbEmbeddingConfig } from "../../../../modules/kb/search/kb-embedding-config.js";
import { KbModelChangeDetector } from "../../../../modules/kb/search/model-change.js";
import { logIndexSnapshot } from "../../../../modules/kb/search/reindex.metric.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KB_MARK_SWEEP_TICK_BUDGET_MS, KbReindexSweeper, REINDEX_SWEEPER_LOCK } from "../../../../modules/kb/search/reindex.sweeper.js";

/**
 * ALY-48.1c: the embed step of the chunk sweeper (AC-01, AC-02, AC-03, AC-04, AC-09, BR-01..03,
 * NFR-02). An in-memory model of the chunk, settings and state repositories plus a COUNTING fake
 * KbEmbedder; the SQL itself is asserted by the recorder tests at the end (DB proofs run in CI).
 */

const DIRTY_1 = "2026-10-12 10:00:00";
const DIRTY_2 = "2026-10-12 11:00:00";
const MODEL = "m-current";
const DIMS = 768;
const SECRET = "zzsecretword";

interface FakePage {
  id: string;
  tenantId: string;
  spaceId: string;
  title: string;
  contentMd: string;
  revision: number;
  deletedAt: Date | null;
  dirtyAt: string | null;
  attempts: number;
  /** index_last_attempt_at: stamped = dirtyAt by tx1 when it keeps the flag (chunks written for this mark), a failure time otherwise. */
  stamp: string | null;
  lastAttemptMs?: number;
  /** The millisecond marker of index_last_attempt_at: which path recorded the last failure. */
  lastFailure?: "embed" | "chunk";
}
interface FakeChunk {
  id: string;
  tenantId: string;
  pageId: string;
  ordinal: number;
  contentHash: string;
  pageRevision: number;
  breadcrumb: string;
  text: string;
  embedding: number[] | null;
  model: string | null;
  dims: number | null;
  /** ALY-54 D-04: absent/null on a row written before heading_index existed. */
  headingPath?: string[];
  headingIndex?: number | null;
}
type Target = { model: string; dimensions: number };
type HeldArg = (Target & { budget: number; pausedTenants?: readonly string[] }) | null;
type Behavior = (index: number, text: string, o: KbEmbedOptions) => KbEmbedding | Promise<KbEmbedding>;

const vec = (n = DIMS) => Array.from({ length: n }, () => 0.5);
const ok = (over: Partial<KbEmbedding> = {}): KbEmbedding => ({ vector: vec(), model: MODEL, dimensions: DIMS, ...over });

function createWorld(env: Record<string, string | undefined> = { KB_EMBEDDING_VERSION: "v1" }) {
  const state = { pages: new Map<string, FakePage>(), chunks: [] as FakeChunk[], seq: 0 };
  const DAY = "2026-10-12";
  /** Pages per marking batch in the fake (the real default is KB_MARK_BATCH_PAGES). */
  const markLimit = { value: 500 };
  /** The database's current UTC day (budget day). */
  const clock = { day: DAY };
  const settings = new Map<string, { enabled: boolean; used: number; day?: string }>();
  const probe = { inTx: 0, portInTx: false, lockTx: null as unknown, markDb: [] as unknown[], stampDb: [] as unknown[], order: [] as string[] };
  const embedState = { row: { model: MODEL, dimensions: DIMS, candidateModel: null, candidateDimensions: null, candidateCount: 0 } as null | Record<string, unknown> };
  const needs = (c: FakeChunk, t: Target) => c.embedding === null || c.model !== t.model || c.dims !== t.dimensions;
  const pageOf = (id: string) => state.pages.get(id);
  const asIndexPage = (p: FakePage) => ({
    id: p.id, tenantId: p.tenantId, spaceId: p.spaceId, title: p.title, contentMd: p.contentMd, revision: p.revision,
    deletedAt: p.deletedAt, indexDirtyAt: p.dirtyAt, spaceKind: "company" as const, projectName: null,
  });
  const enabled = (tenantId: string) => settings.get(tenantId)?.enabled ?? true;
  /**
   * The `heldPage` predicate of KbChunksRepository, evaluated on the fake rows with SQL three-valued
   * logic (null = SQL NULL): a comparison with a NULL `index_last_attempt_at` is NULL, not false.
   */
  const heldSql = (p: FakePage, held: HeldArg, max: number): boolean | null => {
    if (!held || p.deletedAt) return false;
    const s = settings.get(p.tenantId);
    const spent = s !== undefined && s.enabled && s.day === clock.day && s.used >= held.budget;
    if (!spent && !held.pausedTenants?.includes(p.tenantId)) return false;
    const rows = state.chunks.filter((c) => c.pageId === p.id && c.tenantId === p.tenantId);
    if (rows.some((c) => c.pageRevision !== p.revision) || !rows.some((c) => needs(c, held))) return false;
    const stamped = p.attempts !== 0 ? false : p.stamp === null || p.dirtyAt === null ? null : p.stamp === p.dirtyAt;
    const embedFailed = !(p.attempts > 0 && p.attempts < max) ? false : p.stamp === null ? null : p.lastFailure === "embed";
    if (stamped === true || embedFailed === true) return true;
    return stamped === null || embedFailed === null ? null : false;
  };
  /** `COALESCE(heldPage, false)`: the repository wraps the predicate, so the result is two-valued. */
  const isHeld = (p: FakePage, held: HeldArg, max: number): boolean => heldSql(p, held, max) ?? false;

  const chunks = {
    // Evaluates the selection predicate of the real SQL: dirty, under the attempts cap, backoff elapsed, not held.
    listCandidates: jest.fn(async (db: unknown, o: { maxAttempts: number; backoffBaseSeconds: number; backoffCapSeconds: number }, held: HeldArg = null) => {
      probe.order.push("listCandidates");
      void db;
      const backoffElapsed = (p: FakePage) =>
        p.attempts === 0 || p.lastAttemptMs === undefined ||
        Date.now() - p.lastAttemptMs >= Math.min(o.backoffBaseSeconds * 2 ** (p.attempts - 1), o.backoffCapSeconds) * 1000;
      return [...state.pages.values()]
        .filter((p) => p.dirtyAt && p.attempts < o.maxAttempts && backoffElapsed(p) && isHeld(p, held, o.maxAttempts) === false)
        .map((p) => ({ tenantId: p.tenantId, pageId: p.id }));
    }),
    readPage: jest.fn(async (_db: unknown, tenantId: string, pageId: string) => {
      const p = pageOf(pageId);
      return p && p.tenantId === tenantId ? asIndexPage(p) : null;
    }),
    lockAndLoadPage: jest.fn(async (_db: unknown, tenantId: string, pageId: string) => {
      if (lockFailure) {
        const e = lockFailure;
        lockFailure = null;
        throw e;
      }
      const p = pageOf(pageId);
      return p && p.tenantId === tenantId ? asIndexPage(p) : null;
    }),
    ancestorTitles: jest.fn(async () => [] as string[]),
    listChunks: jest.fn(async (_db: unknown, tenantId: string, pageId: string) =>
      state.chunks.filter((c) => c.pageId === pageId && c.tenantId === tenantId).sort((a, b) => a.ordinal - b.ordinal)
        .map((c) => ({
          id: c.id, ordinal: c.ordinal, contentHash: c.contentHash, pageRevision: c.pageRevision,
          headingPath: [...(c.headingPath ?? [])], headingIndex: c.headingIndex ?? null,
        }))),
    deleteChunks: jest.fn(async (_db: unknown, _t: string, _p: string, ids: readonly string[]) => {
      state.chunks = state.chunks.filter((c) => !ids.includes(c.id));
      return ids.length;
    }),
    deleteAllChunks: jest.fn(async (_db: unknown, _t: string, pageId: string) => {
      state.chunks = state.chunks.filter((c) => c.pageId !== pageId);
      return 0;
    }),
    parkChunks: jest.fn(async (_db: unknown, _t: string, _p: string, ids: readonly string[]) => {
      for (const c of state.chunks) if (ids.includes(c.id)) c.ordinal = -1 - c.ordinal;
      return ids.length;
    }),
    updateChunks: jest.fn(async (
      _db: unknown,
      _t: string,
      _p: string,
      rows: ReadonlyArray<{ id: string; ordinal: number; pageRevision: number; headingPath: string[]; headingIndex: number }>,
    ) => {
      for (const r of rows) {
        const c = state.chunks.find((x) => x.id === r.id)!;
        c.ordinal = r.ordinal;
        c.pageRevision = r.pageRevision;
        c.headingPath = [...r.headingPath];
        c.headingIndex = r.headingIndex;
      }
      return rows.length;
    }),
    insertChunks: jest.fn(async (_db: unknown, page: { tenantId: string; pageId: string }, drafts: readonly ChunkDraft[], revision: number) => {
      for (const d of drafts) {
        state.chunks.push({
          id: `c${++state.seq}`, tenantId: page.tenantId, pageId: page.pageId, ordinal: d.ordinal, contentHash: d.contentHash,
          pageRevision: revision, breadcrumb: d.breadcrumb, text: d.text, embedding: null, model: null, dims: null,
          headingPath: [...d.headingPath], headingIndex: d.headingIndex,
        });
      }
      return drafts.length;
    }),
    clearDirty: jest.fn(async (_db: unknown, a: { pageId: string; dirtyAt: string; revision: number }) => {
      const p = pageOf(a.pageId)!;
      if (p.dirtyAt !== a.dirtyAt || p.revision !== a.revision) return false;
      p.dirtyAt = null;
      p.attempts = 0;
      p.stamp = null;
      return true;
    }),
    recordFailure: jest.fn(async (_db: unknown, a: { pageId: string; embed?: boolean }) => {
      const p = pageOf(a.pageId)!;
      if (!p.dirtyAt) return null;
      p.attempts += 1;
      p.lastFailure = a.embed ? "embed" : "chunk";
      p.lastAttemptMs = Date.now();
      p.stamp = `failed-at-${Date.now()}`;
      return p.attempts;
    }),
    failClosed: jest.fn(async () => undefined),
    // Evaluates the stats of the real SQL: held pages leave the oldest age and are counted apart.
    dirtyStats: jest.fn(async (_db: unknown, max: number, held: HeldArg = null) => {
      const dirty = [...state.pages.values()].filter((p) => p.dirtyAt);
      const aged = dirty.filter((p) => p.attempts < max && isHeld(p, held, max) === false);
      return {
        oldestAgeSeconds: aged.length > 0 ? 1 : null,
        dirtyPages: dirty.length,
        exhaustedPages: dirty.filter((p) => p.attempts >= max).length,
        heldPages: dirty.filter((p) => isHeld(p, held, max) === true).length,
      };
    }),
    countChunksNeedingEmbedding: jest.fn(async (_db: unknown, tenantId: string, pageId: string, t: Target) =>
      state.chunks.filter((c) => c.tenantId === tenantId && c.pageId === pageId && needs(c, t)).length),
    listChunksNeedingEmbedding: jest.fn(async (_db: unknown, tenantId: string, pageId: string, t: Target) =>
      state.chunks.filter((c) => c.tenantId === tenantId && c.pageId === pageId && needs(c, t)).sort((a, b) => a.ordinal - b.ordinal)
        .map((c) => ({ id: c.id, contentHash: c.contentHash, breadcrumb: c.breadcrumb, text: c.text }))),
    // Models the WHERE of the real statement: tenant, page, id, content_hash and the tenant flag.
    storeEmbeddings: jest.fn(async (_db: unknown, tenantId: string, pageId: string, rows: ReadonlyArray<{ id: string; contentHash: string; vector: number[]; model: string; dimensions: number }>) => {
      probe.order.push("store");
      if (!enabled(tenantId)) return 0;
      let n = 0;
      for (const r of rows) {
        const c = state.chunks.find((x) => x.id === r.id && x.tenantId === tenantId && x.pageId === pageId && x.contentHash === r.contentHash);
        if (!c) continue;
        c.embedding = r.vector;
        c.model = r.model;
        c.dims = r.dimensions;
        n += 1;
      }
      return n;
    }),
    markChunksWritten: jest.fn(async (db: unknown, a: { tenantId: string; pageId: string; dirtyAt: string }) => {
      probe.order.push("stamp");
      probe.stampDb.push(db);
      const p = pageOf(a.pageId)!;
      if (p.tenantId === a.tenantId && p.dirtyAt === a.dirtyAt && p.attempts === 0) p.stamp = a.dirtyAt;
    }),
    // The probe query of the real SQL: a live chunk of an enabled tenant, needing embedding first.
    // The probe query of the real SQL: the first live chunk (current revision, enabled tenant) by id.
    findProbeChunk: jest.fn(async (_db: unknown) => {
      const live = state.chunks.filter((c) => {
        const p = pageOf(c.pageId);
        return p && !p.deletedAt && p.revision === c.pageRevision && enabled(c.tenantId);
      }).sort((a, b) => a.id.localeCompare(b.id));
      const c = live[0];
      return c ? { tenantId: c.tenantId, breadcrumb: c.breadcrumb, text: c.text } : null;
    }),
    // One keyset batch of the real statement: clean live pages of enabled tenants after the cursor, by id.
    markPagesNeedingEmbedding: jest.fn(async (db: unknown, a: Target & { tenantId?: string; after?: string | null; limit?: number }) => {
      probe.order.push("mark");
      probe.markDb.push(db);
      const limit = a.limit ?? markLimit.value;
      const batch = [...state.pages.values()]
        .filter((p) => !p.dirtyAt && !p.deletedAt && enabled(p.tenantId) && (!a.tenantId || p.tenantId === a.tenantId) && (!a.after || p.id > a.after))
        .filter((p) => state.chunks.some((c) => c.pageId === p.id && needs(c, a)))
        .sort((x, y) => x.id.localeCompare(y.id))
        .slice(0, limit);
      for (const p of batch) p.dirtyAt = DIRTY_2;
      return { marked: batch.length, last: batch.length > 0 ? batch[batch.length - 1].id : null, done: batch.length < limit };
    }),
    countReembedBacklog: jest.fn(async (_db: unknown, t: Target) =>
      state.chunks.filter((c) => {
        const p = pageOf(c.pageId);
        return p && !p.deletedAt && enabled(c.tenantId) && needs(c, t);
      }).length),
  };

  const settingsRepo = {
    findEmbeddingsEnabled: jest.fn(async (tenantId: string) => settings.get(tenantId)?.enabled ?? null),
    reserveEmbedBudget: jest.fn(async (tenantId: string, wanted: number, budget: number) => {
      const row = settings.get(tenantId) ?? { enabled: true, used: 0 };
      settings.set(tenantId, row);
      if ((row.day ?? clock.day) !== clock.day) row.used = 0;
      row.day = clock.day;
      if (!row.enabled || row.used >= budget) return { granted: 0, day: null };
      const granted = Math.min(wanted, budget - row.used);
      row.used += granted;
      return { granted, day: clock.day };
    }),
    // Models `WHERE embed_day = <reserved day>`: a release after midnight gives nothing back.
    releaseEmbedBudget: jest.fn(async (tenantId: string, count: number, day: string) => {
      const row = settings.get(tenantId);
      if (row && row.day === day) row.used = Math.max(0, row.used - count);
    }),
    ensureSettingsRow: jest.fn(async (db: unknown, tenantId: string) => {
      probe.order.push("ensure");
      if (!settings.has(tenantId)) settings.set(tenantId, { enabled: true, used: 0 });
      void db;
    }),
    shareLockEmbeddingsEnabled: jest.fn(async (_db: unknown, tenantId: string) => {
      probe.order.push("flag");
      return settings.get(tenantId)!.enabled;
    }),
  };
  type StateRow = { model: string; dimensions: number; candidateModel: string | null; candidateDimensions: number | null; candidateCount: number };
  const stateRepo = {
    readCurrent: jest.fn(async () => (embedState.row ? { ...embedState.row } : null)),
    shareLockCurrent: jest.fn(async () => {
      probe.order.push("state");
      return embedState.row ? { model: embedState.row.model, dimensions: embedState.row.dimensions } : null;
    }),
    lockForChange: jest.fn(async () => (embedState.row ? { ...embedState.row } : null)),
    writeCandidate: jest.fn(async (_db: unknown, c: Target | null, count: number) => {
      Object.assign(embedState.row!, { candidateModel: c?.model ?? null, candidateDimensions: c?.dimensions ?? null, candidateCount: count });
    }),
    persistModel: jest.fn(async (_db: unknown, t: Target) => {
      Object.assign(embedState.row!, { model: t.model, dimensions: t.dimensions, candidateModel: null, candidateDimensions: null, candidateCount: 0 });
    }),
  } as unknown as { readCurrent: jest.Mock<Promise<StateRow | null>> } & Record<string, jest.Mock>;

  let behavior: Behavior = () => ok();
  const calls: Array<{ text: string; o: KbEmbedOptions }> = [];
  const embedder = {
    embedQuery: jest.fn(),
    embedDocument: jest.fn(async (text: string, o: KbEmbedOptions) => {
      if (probe.inTx > 0) probe.portInTx = true;
      calls.push({ text, o });
      return behavior(calls.length, text, o);
    }),
  };

  const prisma = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      probe.inTx += 1;
      const snapshot = state.chunks.map((c) => ({ ...c }));
      try {
        return await fn({ tx: true });
      } catch (error) {
        state.chunks = snapshot;
        throw error;
      } finally {
        probe.inTx -= 1;
      }
    }),
  };
  const config = new KbEmbeddingConfig({ get: (name: string) => env[name] } as unknown as ConfigService);
  const detector = new KbModelChangeDetector(prisma as never, stateRepo as never);
  const step = new EmbedStep(prisma as never, chunks as never, settingsRepo as never, stateRepo as never, config, embedder as never, detector);
  const service = new ReindexService(prisma as never, chunks as never, step);
  const lock = {
    runExclusive: jest.fn(async (_name: string, fn: (tx: unknown) => Promise<unknown>) => {
      probe.lockTx ??= { lockTx: true }; // one identity: every batch runs under the sweeper lock
      return fn(probe.lockTx);
    }),
  };
  const sweeper = new KbReindexSweeper(lock as never, service);

  const para = (word: string) => `${word} `.repeat(30).trim();
  const doc = (n: number, word = "alpha") => Array.from({ length: n }, (_, i) => `# H${i}\n\n${para(`${word}${i}`)}\n`).join("\n");
  const addPage = (id: string, sections: number, over: Partial<FakePage> = {}) => {
    const p: FakePage = {
      id, tenantId: "t1", spaceId: "s1", title: `Title ${id}`, contentMd: doc(sections), revision: 1, deletedAt: null,
      dirtyAt: DIRTY_1, attempts: 0, stamp: null, ...over,
    };
    state.pages.set(id, p);
    return p;
  };
  const chunksOf = (pageId: string) => state.chunks.filter((c) => c.pageId === pageId).sort((a, b) => a.ordinal - b.ordinal);
  const embeddedOf = (pageId: string) => chunksOf(pageId).filter((c) => c.embedding !== null).length;
  const remark = (p: FakePage, at = DIRTY_2) => {
    p.dirtyAt = at;
    p.attempts = 0;
  };
  let lockFailure: unknown = null;
  return {
    state, settings, probe, clock, embedState, markLimit, chunks, settingsRepo, stateRepo, embedder, calls, prisma, config, step, service, lock, sweeper,
    addPage, chunksOf, embeddedOf, remark,
    setBehavior: (b: Behavior) => (behavior = b),
    failNextLock: (e: unknown) => (lockFailure = e),
  };
}

let warn: jest.SpyInstance;
let error: jest.SpyInstance;
let info: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
  error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const embedStateCandidate = (w: { embedState: { row: null | Record<string, unknown> } }) => Number(w.embedState.row?.candidateCount ?? 0);
const allLogs = () => JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]);

describe("embed step: happy path, idempotence and selection (AC-01, BR-01, BR-02, NFR-02, AC-09)", () => {
  it("AC-01: embeds every chunk through the pinned version with breadcrumb-prefixed text, stores model and dims, clears the flag", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 3, embedded: 3 });
    expect(w.calls).toHaveLength(3);
    const rows = w.chunksOf("p1");
    w.calls.forEach((c, i) => {
      expect(c.o).toMatchObject({ version: "v1", tenantId: "t1" });
      expect(c.text.startsWith(rows[i].breadcrumb)).toBe(true);
      expect(c.text).toContain(rows[i].text);
    });
    expect(rows.every((r) => r.model === MODEL && r.dims === DIMS && r.embedding?.length === DIMS)).toBe(true);
    expect(page.dirtyAt).toBeNull();
    expect(page.attempts).toBe(0);
  });

  it("AC-01 / NFR-02: a rerun on unchanged content makes ZERO port calls and clears the flag", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    await w.service.reindexPage("t1", "p1");
    w.remark(page);
    w.embedder.embedDocument.mockClear();
    const result = await w.service.reindexPage("t1", "p1");
    expect(w.embedder.embedDocument).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "indexed", embedded: 0 });
    expect(page.dirtyAt).toBeNull();
  });

  it("ALY-54 D-04: the heading-index backfill of embedded rows makes ZERO port calls and keeps every vector", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    await w.service.reindexPage("t1", "p1");
    const before = w.chunksOf("p1").map((c) => ({ id: c.id, hash: c.contentHash, embedding: c.embedding }));
    // rows as the build before ALY-54.16 left them: no heading index
    for (const c of w.chunksOf("p1")) c.headingIndex = null;
    w.remark(page);
    w.embedder.embedDocument.mockClear();
    const result = await w.service.reindexPage("t1", "p1");
    expect(w.embedder.embedDocument).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "indexed", inserted: 0, deleted: 0, headingTouched: 3, embedded: 0 });
    expect(w.chunksOf("p1").map((c) => ({ id: c.id, hash: c.contentHash, embedding: c.embedding }))).toEqual(before);
    expect(w.chunksOf("p1").map((c) => [c.headingPath, c.headingIndex])).toEqual([[["H0"], 0], [["H1"], 0], [["H2"], 0]]);
    expect(page.dirtyAt).toBeNull();
  });

  it("BR-01: only chunks with a null embedding or a model/dims different from the persisted current are embedded", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 4);
    await w.service.reindexPage("t1", "p1");
    const rows = w.chunksOf("p1");
    rows[1].model = "m-old";
    rows[2].embedding = null;
    rows[2].model = null;
    rows[2].dims = null;
    rows[3].dims = 1536;
    w.remark(page);
    w.calls.length = 0;
    await w.service.reindexPage("t1", "p1");
    expect(w.calls).toHaveLength(3);
    expect(w.calls.map((c) => c.text)).toEqual([1, 2, 3].map((i) => `${rows[i].breadcrumb}\n\n${rows[i].text}`));
    expect(page.dirtyAt).toBeNull();
  });

  it("the port is never called inside a database transaction (network outside every tx)", async () => {
    const w = createWorld();
    w.addPage("p1", 3);
    await w.service.reindexPage("t1", "p1");
    expect(w.calls).toHaveLength(3);
    expect(w.probe.portInTx).toBe(false);
  });

  it("the tenant passed to the port is the page row's, never the caller's argument", async () => {
    const w = createWorld();
    w.addPage("p1", 1, { tenantId: "t-row" });
    await w.service.reindexPage("t-row", "p1");
    expect(w.calls[0].o.tenantId).toBe("t-row");
    expect(w.settingsRepo.reserveEmbedBudget.mock.calls[0][0]).toBe("t-row");
  });

  it("classify: store when model and dims equal the persisted current; wrong dims or vector length rejects; another model is pending", async () => {
    const w = createWorld();
    await expect(w.step.classify(ok())).resolves.toBe("store");
    await expect(w.step.classify(ok({ dimensions: 1536 }))).resolves.toBe("reject_dimension");
    await expect(w.step.classify(ok({ vector: vec(10) }))).resolves.toBe("reject_dimension");
    await expect(w.step.classify(ok({ model: "m-new" }))).resolves.toBe("pending");
  });
});

describe("embed step failures (AC-02)", () => {
  it("AC-02: 7 of 10 failing keeps every chunk full-text stored, stores the successes, keeps the page dirty with ONE attempt, and embeds the rest next run", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 10);
    w.setBehavior((i) => {
      if (i > 3) throw new KbEmbedError("unavailable");
      return ok();
    });
    const first = await w.service.reindexPage("t1", "p1");
    expect(first.status).toBe("failed");
    expect(w.chunksOf("p1")).toHaveLength(10); // full-text rows written
    expect(w.embeddedOf("p1")).toBe(3);
    expect(page.dirtyAt).toBe(DIRTY_1);
    expect(page.attempts).toBe(1);

    w.setBehavior(() => ok());
    w.calls.length = 0;
    const second = await w.service.reindexPage("t1", "p1");
    expect(w.calls).toHaveLength(7);
    expect(second).toMatchObject({ status: "indexed", embedded: 7 });
    expect(w.embeddedOf("p1")).toBe(10);
    expect(page.dirtyAt).toBeNull();
  });

  it("AC-02: a non-KbEmbedError (timeout) also counts one attempt", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.setBehavior(() => {
      throw new Error("timeout");
    });
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("failed");
    expect(page.attempts).toBe(1);
    expect(page.dirtyAt).toBe(DIRTY_1);
  });

  it("AC-02: rate_limited pauses that tenant for the rest of the tick, NO attempt; other tenants continue; next tick resumes", async () => {
    const w = createWorld();
    const a1 = w.addPage("a1", 2);
    const a2 = w.addPage("a2", 2);
    const b1 = w.addPage("b1", 2, { tenantId: "t2" });
    w.setBehavior((_i, _t, o) => {
      if (o.tenantId === "t1") throw new KbEmbedError("rate_limited", 1000);
      return ok();
    });
    const tick = await w.service.processBatch([
      { tenantId: "t1", pageId: "a1" },
      { tenantId: "t1", pageId: "a2" },
      { tenantId: "t2", pageId: "b1" },
    ]);
    expect(w.calls.filter((c) => c.o.tenantId === "t1")).toHaveLength(1); // a2 skipped embedding
    expect(w.chunksOf("a2")).toHaveLength(2); // but its chunks were written
    expect([a1.attempts, a2.attempts]).toEqual([0, 0]);
    expect([a1.dirtyAt, a2.dirtyAt]).toEqual([DIRTY_1, DIRTY_1]);
    expect(b1.dirtyAt).toBeNull();
    expect(tick).toMatchObject({ failed: 0, embedDeferred: 2, chunksEmbedded: 2 });
    // the paused tenant's reserved budget for calls never made is released
    expect(w.settings.get("t1")!.used).toBe(1);

    w.setBehavior(() => ok());
    await w.service.processBatch([{ tenantId: "t1", pageId: "a1" }, { tenantId: "t1", pageId: "a2" }]);
    expect([a1.dirtyAt, a2.dirtyAt]).toEqual([null, null]);
  });

  it("ALY-377 AC-11: a refusal longer than a tick keeps the tenant paused across ticks; its written pages leave the selection, a new mark does not", async () => {
    const w = createWorld();
    const day = jest.spyOn(Date, "now").mockReturnValue(1_000_000_000_000);
    const clock = (ms: number) => day.mockReturnValue(1_000_000_000_000 + ms);
    w.addPage("a1", 2);
    w.setBehavior(() => {
      throw new KbEmbedError("rate_limited", 6 * 3_600_000); // the daily budget: hours until it starts again
    });
    const tick = async () => {
      const batch = await w.service.selectBatch({ tx: 1 } as never);
      await w.service.processBatch(batch);
      return batch.map((c) => c.pageId);
    };
    expect(await tick()).toEqual(["a1"]);
    expect(w.calls).toHaveLength(1);

    clock(60_000);
    const late = w.addPage("a2", 2); // no chunks yet: still selected, so the text search finds it
    expect(await tick()).toEqual(["a2"]);
    expect(w.chunksOf("a2")).toHaveLength(2);
    expect([w.calls.length, late.attempts, late.dirtyAt]).toEqual([1, 0, DIRTY_1]); // no port call, no attempt
    clock(120_000);
    expect(await tick()).toEqual([]);
    expect(await w.service.dirtyStats()).toMatchObject({ dirtyPages: 2, heldPages: 2 });

    // the pause ends after 15 minutes at most, not at the end of the refusal
    clock(KB_EMBED_PAUSE_MAX_MS - 1);
    expect(await tick()).toEqual([]);
    clock(KB_EMBED_PAUSE_MAX_MS);
    w.setBehavior(() => ok());
    expect(await tick()).toEqual(["a1", "a2"]);
    expect([w.embeddedOf("a1"), w.embeddedOf("a2")]).toEqual([2, 2]);
  });

  it("reject_dimension: a 1536-dim result is not stored, logs an error without text, and counts an attempt", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.state.pages.get("p1")!.contentMd = `# H\n\n${`${SECRET} `.repeat(30)}`;
    w.setBehavior(() => ok({ dimensions: 1536, vector: vec(1536) }));
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("failed");
    expect(w.embeddedOf("p1")).toBe(0);
    expect(page.attempts).toBe(1);
    expect(error.mock.calls.some(([, c]) => (c as { data: { code: string } }).data.code === "KB_EMBED_DIMENSION_REJECTED")).toBe(true);
    expect(allLogs()).not.toContain(SECRET);
  });

  it("after a pending result NO further port call happens in that tick (alternating fake), budget released, logged once", async () => {
    const w = createWorld();
    for (const id of ["a", "b", "c"]) w.addPage(id, 3);
    w.setBehavior((i) => (i % 2 === 1 ? ok({ model: "m-new" }) : ok()));
    const classify = jest.spyOn(w.step, "classify");
    const batch = ["a", "b", "c"].map((pageId) => ({ tenantId: "t1", pageId }));
    const tick = await w.service.processBatch(batch);
    expect(w.calls).toHaveLength(1);
    expect(classify).toHaveBeenCalledTimes(1); // the pending result went through the one seam
    expect(tick).toMatchObject({ failed: 0, embedDeferred: 3 });
    expect(w.settings.get("t1")!.used).toBe(1);
    const pendingLogs = () => warn.mock.calls.filter(([, c]) => (c as { data: { code: string } }).data.code === "KB_EMBED_MODEL_PENDING").length;
    expect(pendingLogs()).toBe(1);
    expect(allLogs()).not.toContain("alpha");

    await w.service.processBatch(batch); // next tick: a stored result, then the pending one stops the tick again
    expect(w.calls).toHaveLength(3);
    expect(pendingLogs()).toBe(2);
  });

  it("pending: a result of another model than the persisted current is not stored and counts NO attempt; the page stays dirty", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    w.setBehavior(() => ok({ model: "m-new" }));
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("embed_deferred");
    expect(w.embeddedOf("p1")).toBe(0);
    expect(page.attempts).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_1);
  });

  it("an abort the sweeper initiated at shutdown counts no attempt and keeps the page dirty", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    w.setBehavior((i, _t, o) => {
      if (i === 2) {
        w.step.onApplicationShutdown();
        expect(o.signal?.aborted).toBe(true);
        throw new KbEmbedError("unavailable");
      }
      return ok();
    });
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("embed_deferred");
    expect(page.attempts).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_1);
    w.calls.length = 0;
    w.remark(page, DIRTY_1);
    await w.service.reindexPage("t1", "p1"); // after shutdown no further port call
    expect(w.calls).toHaveLength(0);
  });

  it("version_unavailable: behaves as disabled for the rest of the tick (flag cleared, chunks kept unembedded), no attempt, logged once", async () => {
    const w = createWorld();
    const a = w.addPage("a", 2);
    const b = w.addPage("b", 2);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    const tick = await w.service.processBatch([{ tenantId: "t1", pageId: "a" }, { tenantId: "t1", pageId: "b" }]);
    expect(w.calls).toHaveLength(1);
    expect([a.dirtyAt, b.dirtyAt]).toEqual([null, null]);
    expect([a.attempts, b.attempts]).toEqual([0, 0]);
    expect(w.chunksOf("b")).toHaveLength(2);
    expect(tick.failed).toBe(0);
    const codes = error.mock.calls.map(([, c]) => (c as { data: { code: string } }).data.code);
    expect(codes.filter((c) => c === "KB_EMBED_VERSION_UNAVAILABLE")).toHaveLength(1);
    // the startup sweep of the next process re-marks them (chunks still need embedding)
    expect(w.chunksOf("a").every((c) => c.embedding === null)).toBe(true);
    expect(w.settings.get("t1")!.used).toBe(0); // the unit reserved for that call was released
  });

  it("medic: version_unavailable is sticky for the process: a later tick makes ZERO port calls and leaves the budget untouched", async () => {
    const w = createWorld();
    const a = w.addPage("a", 2);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    await w.service.processBatch([{ tenantId: "t1", pageId: "a" }]);
    w.setBehavior(() => ok());
    w.calls.length = 0;
    w.settingsRepo.reserveEmbedBudget.mockClear();
    w.remark(a);
    await w.service.processBatch([{ tenantId: "t1", pageId: "a" }]);
    expect(w.calls).toHaveLength(0);
    expect(w.settingsRepo.reserveEmbedBudget).not.toHaveBeenCalled();
    expect(a.dirtyAt).toBeNull();
    expect(w.settings.get("t1")!.used).toBe(0);
  });

  it("medic: heldSpec is null while the version is unavailable (nothing is held)", async () => {
    const w = createWorld();
    w.addPage("a", 1);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    await w.service.processBatch([{ tenantId: "t1", pageId: "a" }]);
    await expect(w.step.heldSpec()).resolves.toBeNull();
  });

  it("a persistently unavailable version over several TTLs never runs a marking sweep (retries only naturally dirty pages)", async () => {
    let now = 5_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const a = w.addPage("a", 2);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    await w.sweeper.runOnce(); // startup sweep (1), then the failing call; the page is cleared (disabled semantics)
    expect(a.dirtyAt).toBeNull();
    for (let i = 0; i < 3; i += 1) {
      now += KB_EMBED_VERSION_RETRY_MS - 1;
      w.remark(a);
      w.calls.length = 0;
      await w.sweeper.runOnce(); // inside the TTL: no port call
      expect(w.calls).toHaveLength(0);
      now += 1;
      w.remark(a);
      await w.sweeper.runOnce(); // TTL over: the naturally dirty page retries once and fails again (TTL restarts)
      expect(w.calls).toHaveLength(1);
    }
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1); // the startup sweep only
    expect(KB_EMBED_VERSION_RETRY_MS).toBe(15 * 60_000);
  });

  it("on recovery exactly ONE marking sweep runs, re-armed by the tick probe even when nothing is naturally dirty", async () => {
    let now = 5_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const a = w.addPage("a", 1);
    await w.sweeper.runOnce(); // startup sweep (1); a embedded (the start probe is not needed: a result was classified)
    expect(w.embeddedOf("a")).toBe(1);
    expect(w.calls).toHaveLength(1);

    const b = w.addPage("b", 2);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    await w.sweeper.runOnce(); // b cleared without vectors (disabled semantics)
    expect(b.dirtyAt).toBeNull();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1);

    w.setBehavior(() => ok());
    w.calls.length = 0;
    const used = w.settings.get("t1")!.used;
    now += KB_EMBED_VERSION_RETRY_MS - 1;
    await w.sweeper.runOnce(); // inside the TTL: no probe, no port call
    expect(w.calls).toHaveLength(0);
    now += 1;
    await w.sweeper.runOnce(); // TTL over, quiet tenant (nothing dirty): ONE probe call, classified only, re-arms the sweep
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0].o).toMatchObject({ version: "v1", tenantId: "t1" });
    expect(w.calls[0].text).toBe(`${w.chunksOf("a")[0].breadcrumb}\n\n${w.chunksOf("a")[0].text}`); // any chunk serves: the first by id
    expect(w.embeddedOf("b")).toBe(0); // the probe never stores
    expect(w.settings.get("t1")!.used).toBe(used + 1); // taken from the tenant's daily budget
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1);
    await w.sweeper.runOnce(); // the sweep runs under the lock and marks b, which is then embedded
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2);
    expect(w.probe.markDb[1]).toBe(w.probe.lockTx);
    expect(w.embeddedOf("b")).toBe(2);
    const calls = w.calls.length;
    await w.sweeper.runOnce();
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2); // exactly one recovery sweep
    expect(w.calls).toHaveLength(calls); // and no further probe
  });

  it("a probe that hits the unavailable version again restarts the TTL and re-arms nothing", async () => {
    let now = 5_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    w.addPage("a", 1);
    w.setBehavior(() => {
      throw new KbEmbedError("version_unavailable");
    });
    await w.sweeper.runOnce();
    w.calls.length = 0;
    now += KB_EMBED_VERSION_RETRY_MS;
    await w.sweeper.runOnce(); // the probe fails with the same error: TTL restarts, budget unit released
    expect(w.calls).toHaveLength(1);
    expect(w.settings.get("t1")?.used ?? 0).toBe(0);
    await w.sweeper.runOnce();
    now += KB_EMBED_VERSION_RETRY_MS - 1;
    await w.sweeper.runOnce();
    expect(w.calls).toHaveLength(1); // at most one probe per TTL while the outage lasts
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1);
  });

  it("a non-busy database error thrown inside the embed step is recorded as an EMBED failure", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.chunks.storeEmbeddings.mockRejectedValueOnce(Object.assign(new Error("db down"), { code: "P1001" }));
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("failed");
    expect(page.attempts).toBe(1);
    expect(page.lastFailure).toBe("embed");
    expect(w.chunks.recordFailure).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ tenantId: "t1", pageId: "p1", embed: true }));
    // a chunk-write failure is still recorded as such
    w.remark(page);
    w.chunks.insertChunks.mockRejectedValueOnce(new Error("insert failed"));
    w.chunks.listChunks.mockResolvedValueOnce([]);
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("failed");
    expect(page.lastFailure).toBe("chunk");
  });

  it("a busy error inside the embed step stays busy (no attempt)", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    w.chunks.storeEmbeddings.mockRejectedValueOnce(Object.assign(new Error("lock"), { code: "P2024" }));
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("busy");
    expect(page.attempts).toBe(0);
  });

  it.each([
    ["lock timeout 55P03", Object.assign(new Error("lock"), { code: "P2010", meta: { code: "55P03" } })],
    ["statement timeout 57014", Object.assign(new Error("cancel"), { code: "P2010", meta: { code: "57014" } })],
    ["deadlock 40P01", Object.assign(new Error("deadlock"), { code: "P2010", meta: { code: "40P01" } })],
    ["P2028", Object.assign(new Error("Transaction already closed"), { code: "P2028" })],
    ["any other DB error", new Error("connection reset")],
  ])("a detector error (%s) leaves the page dirty with NO attempt, releases the unsent budget and stops the tick", async (_label, failure) => {
    const w = createWorld();
    const page = w.addPage("p1", 3);
    w.addPage("p2", 1);
    w.setBehavior(() => ok({ model: "m-new" }));
    w.stateRepo.lockForChange.mockRejectedValueOnce(failure);
    const before = w.settings.get("t1")?.used ?? 0;
    const tick = await w.service.processBatch([{ tenantId: "t1", pageId: "p1" }, { tenantId: "t1", pageId: "p2" }]);
    expect(tick).toMatchObject({ failed: 0, busy: 0, embedDeferred: 2 });
    expect(page.attempts).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_1);
    expect(w.calls).toHaveLength(1); // the tick stopped after the busy state
    expect(w.settings.get("t1")!.used).toBe(before + 1); // 3 reserved, 1 sent, 2 given back
    expect(w.chunks.recordFailure).not.toHaveBeenCalled();
    expect(embedStateCandidate(w)).toBe(0); // nothing counted
  });

  it("the tenant flag is re-read uncached per page: a disable between two pages of a tick stops port calls for the second", async () => {
    const w = createWorld();
    const a = w.addPage("a", 1);
    const b = w.addPage("b", 2);
    w.setBehavior((_i, _t, o) => {
      w.settings.set(o.tenantId, { enabled: false, used: 1, day: "2026-10-12" });
      return ok();
    });
    const tick = await w.service.processBatch([{ tenantId: "t1", pageId: "a" }, { tenantId: "t1", pageId: "b" }]);
    expect(w.calls).toHaveLength(1); // page a only
    expect([b.dirtyAt, b.attempts]).toEqual([DIRTY_1, 0]);
    expect(w.chunksOf("b")).toHaveLength(2);
    expect(tick.failed).toBe(0);
    expect(w.settingsRepo.reserveEmbedBudget).toHaveBeenCalledTimes(1);
    void a;
  });

  it("the tick bound is also checked per chunk: sending stops, unsent budget released, page dirty, no attempt", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const a = w.addPage("a", 3);
    w.setBehavior(() => {
      now += KB_EMBED_TICK_BUDGET_MS;
      return ok();
    });
    const tick = await w.service.processBatch([{ tenantId: "t1", pageId: "a" }]);
    expect(w.calls).toHaveLength(1);
    expect(w.embeddedOf("a")).toBe(1);
    expect([a.dirtyAt, a.attempts]).toEqual([DIRTY_1, 0]);
    expect(w.settings.get("t1")!.used).toBe(1);
    expect(tick.embedDeferred).toBe(1);
  });

  it("a release after the UTC day changed gives nothing back (release is scoped to the reserved day)", async () => {
    const w = createWorld();
    w.addPage("a", 3);
    w.setBehavior(() => {
      w.settings.set("t1", { enabled: true, used: 0, day: "2026-10-13" }); // midnight passed, another reservation reset it
      throw new KbEmbedError("rate_limited");
    });
    await w.service.processBatch([{ tenantId: "t1", pageId: "a" }]);
    expect(w.settingsRepo.releaseEmbedBudget).toHaveBeenCalledWith("t1", 2, "2026-10-12");
    expect(w.settings.get("t1")!.used).toBe(0);
  });

  it("after the per-tick wall-clock bound no new page starts embedding (dirty, no attempt)", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const a = w.addPage("a", 1);
    const b = w.addPage("b", 1);
    w.setBehavior(() => {
      now += KB_EMBED_TICK_BUDGET_MS;
      return ok();
    });
    const tick = await w.service.processBatch([{ tenantId: "t1", pageId: "a" }, { tenantId: "t1", pageId: "b" }]);
    expect(w.calls).toHaveLength(1);
    expect(a.dirtyAt).toBeNull();
    expect([b.dirtyAt, b.attempts]).toEqual([DIRTY_1, 0]);
    expect(w.chunksOf("b")).toHaveLength(1); // full text still written
    expect(tick.embedDeferred).toBe(1);
    expect(KB_EMBED_TICK_BUDGET_MS).toBe(45_000);
  });
});

describe("tx2 re-checks (AC-01)", () => {
  it("medic: a mark set while the port was called (same revision) still stores the hash-matched vectors, skips only the clear, no attempt", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.setBehavior((i) => {
      if (i === 2) page.dirtyAt = DIRTY_2;
      return ok();
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "embed_deferred", embedded: 2 });
    expect(w.embeddedOf("p1")).toBe(2);
    expect(page.dirtyAt).toBe(DIRTY_2);
    expect(page.attempts).toBe(0);
    expect(w.probe.order.filter((o) => ["ensure", "flag", "store"].includes(o))).toEqual(["ensure", "flag", "store"]);
  });

  it("a new revision while the port was called stores nothing (superseded), no attempt", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.setBehavior((i) => {
      if (i === 2) {
        page.revision = 2;
        page.dirtyAt = DIRTY_2;
      }
      return ok();
    });
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("superseded");
    expect(w.embeddedOf("p1")).toBe(0);
    expect(w.chunks.storeEmbeddings).not.toHaveBeenCalled();
    expect(page.attempts).toBe(0);
  });

  it("tx2 locks the page, ensures the settings row, reads the flag FOR SHARE, the state FOR SHARE, THEN stores (page -> settings -> state -> chunks)", async () => {
    const w = createWorld();
    w.addPage("p1", 2);
    await w.service.reindexPage("t1", "p1");
    const tx2 = w.probe.order.slice(w.probe.order.indexOf("ensure"));
    expect(tx2.slice(0, 4)).toEqual(["ensure", "flag", "state", "store"]);
    const lockOrder = [w.chunks.lockAndLoadPage, w.settingsRepo.ensureSettingsRow, w.settingsRepo.shareLockEmbeddingsEnabled, w.stateRepo.shareLockCurrent, w.chunks.storeEmbeddings]
      .map((m) => m.mock.invocationCallOrder.at(-1)!);
    expect([...lockOrder].sort((a, b) => a - b)).toEqual(lockOrder);
    expect(w.settingsRepo.ensureSettingsRow.mock.calls[0][0]).toEqual({ tx: true });
    expect(w.settingsRepo.shareLockEmbeddingsEnabled.mock.calls[0]).toEqual([{ tx: true }, "t1"]);
  });

  it("a tenant disabled while the port was called gets no vector written back", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.setBehavior((i) => {
      if (i === 2) w.settings.set("t1", { enabled: false, used: 0 });
      return ok();
    });
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("embed_deferred");
    expect(w.embeddedOf("p1")).toBe(0);
    expect(w.chunks.storeEmbeddings).not.toHaveBeenCalled(); // the locked flag read short-circuits the write
    expect(page.attempts).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_1); // the next run sees the disable and clears it
    await w.service.processBatch([{ tenantId: "t1", pageId: "p1" }]);
    expect(page.dirtyAt).toBeNull();
  });
});

describe("daily budget and held pages (AC-03, C5)", () => {
  it("AC-03: the budget caps the calls; the tenant's pages are held (dirty, no attempt) and other tenants continue", async () => {
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET - 2, day: "2026-10-12" });
    const a = w.addPage("a", 3);
    const b = w.addPage("b", 2);
    const c = w.addPage("c", 1, { tenantId: "t2" });
    const tick = await w.service.processBatch([
      { tenantId: "t1", pageId: "a" },
      { tenantId: "t1", pageId: "b" },
      { tenantId: "t2", pageId: "c" },
    ]);
    expect(KB_EMBED_DAILY_BUDGET).toBe(5_000);
    expect(w.calls.filter((x) => x.o.tenantId === "t1")).toHaveLength(2);
    expect(w.settings.get("t1")!.used).toBe(KB_EMBED_DAILY_BUDGET); // never overshoots
    expect([a.dirtyAt, b.dirtyAt, c.dirtyAt]).toEqual([DIRTY_1, DIRTY_1, null]);
    expect([a.attempts, b.attempts]).toEqual([0, 0]);
    expect(w.chunksOf("b")).toHaveLength(2); // full text is current
    expect(tick).toMatchObject({ failed: 0, embedDeferred: 2 });
  });

  it("medic: tx1 stamps 'chunks written for this mark' (in tx1) only when it keeps the flag", async () => {
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET, day: "2026-10-12" });
    const held = w.addPage("h", 2);
    await w.service.reindexPage("t1", "h");
    expect(held.stamp).toBe(DIRTY_1);
    expect(w.probe.stampDb[0]).toEqual({ tx: true });
    // a rename/move cascade re-marks (same revision): the stamp no longer equals the mark -> not held
    w.remark(held);
    expect(held.stamp).not.toBe(held.dirtyAt);
    // a page whose flag tx1 clears (embeddings off for the tenant) is never stamped
    const w2 = createWorld();
    w2.settings.set("t1", { enabled: false, used: 0 });
    w2.addPage("c", 1);
    await w2.service.reindexPage("t1", "c");
    expect(w2.chunks.markChunksWritten).not.toHaveBeenCalled();
  });

  it("medic/multi-tick: a failed page whose tenant then exhausts the budget is held (not reselected, out of the oldest age, counted) until the next UTC day", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET - 1, day: "2026-10-12" });
    const p = w.addPage("p", 3);
    w.setBehavior(() => {
      throw new KbEmbedError("unavailable");
    });
    const first = await w.sweeper.runOnce(); // AC-02 failure; the one call spends the last unit
    expect(first).toMatchObject({ selected: 1, failed: 1 });
    expect([p.attempts, w.settings.get("t1")!.used]).toEqual([1, KB_EMBED_DAILY_BUDGET]);

    w.setBehavior(() => ok());
    for (let i = 0; i < 3; i += 1) {
      now += 3_600_000; // backoff long elapsed: only the held predicate keeps it out
      expect(await w.sweeper.runOnce()).toMatchObject({ selected: 0 });
    }
    expect(w.calls).toHaveLength(1);
    expect(await w.service.dirtyStats()).toEqual({ oldestAgeSeconds: null, dirtyPages: 1, exhaustedPages: 0, heldPages: 1, reembedBacklog: expect.any(Number) });

    // a rename/move cascade re-marks it (attempts 0, stamp != mark): selectable, chunks refresh, then held again
    w.remark(p);
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 1, embedDeferred: 1 });
    expect(w.calls).toHaveLength(1);
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 0 });
    expect((await w.service.dirtyStats()).heldPages).toBe(1);

    w.clock.day = "2026-10-13"; // next UTC day: selected again and embedded
    now += 3_600_000;
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 1, indexed: 1, chunksEmbedded: 3 });
    expect(p.dirtyAt).toBeNull();
    expect(w.embeddedOf("p")).toBe(3);
  });

  it("medic: a page whose last failure was the CHUNK WRITE is never held (stays selectable after its backoff so its text refreshes)", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET, day: "2026-10-12" });
    const p = w.addPage("p", 2);
    await w.sweeper.runOnce(); // chunks written, budget exhausted: held (attempts 0, stamp = mark)
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 0 });
    w.remark(p); // rename cascade: same revision, attempts 0
    w.failNextLock(new Error("chunk write failed"));
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 1, failed: 1 });
    expect([p.attempts, p.lastFailure]).toEqual([1, "chunk"]);
    expect((await w.service.dirtyStats()).heldPages).toBe(0);
    now += 3_600_000; // backoff elapsed: selected again, chunk text refreshed, then held by the stamp rule
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 1 });
    expect(w.calls).toHaveLength(0);
  });

  it("CI 38510689760: a never-stamped dirty page (last attempt NULL, attempts 0) of a tenant at its budget is selected, not held, and counts in the oldest age", async () => {
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET, day: "2026-10-12" });
    const p = w.addPage("p", 1);
    // chunks at the page revision that still need embedding; the page was just marked and never stamped
    w.state.chunks.push({
      id: "c-pre", tenantId: "t1", pageId: "p", ordinal: 0, contentHash: "h-pre", pageRevision: 1,
      breadcrumb: "", text: "pre", embedding: null, model: null, dims: null,
    });
    expect([p.attempts, p.stamp]).toEqual([0, null]);
    expect(await w.service.dirtyStats()).toMatchObject({ oldestAgeSeconds: 1, dirtyPages: 1, heldPages: 0 });
    expect(await w.sweeper.runOnce()).toMatchObject({ selected: 1 });
  });

  it("an exhausted page (attempts at the cap) is never held: it stays excluded and counts as exhausted", async () => {
    const w = createWorld();
    w.settings.set("t1", { enabled: true, used: KB_EMBED_DAILY_BUDGET, day: "2026-10-12" });
    w.addPage("p", 1);
    await w.service.reindexPage("t1", "p");
    w.state.pages.get("p")!.attempts = 8;
    expect(await w.service.dirtyStats()).toMatchObject({ exhaustedPages: 1, heldPages: 0 });
  });

  it("AC-03: selection and dirtyStats get the held spec (current model, dims, budget) when embeddings are active", async () => {
    const w = createWorld();
    await w.service.selectBatch({ tx: 1 } as never);
    await w.service.dirtyStats();
    const held = { model: MODEL, dimensions: DIMS, budget: KB_EMBED_DAILY_BUDGET };
    expect(w.chunks.listCandidates.mock.calls[0][2]).toEqual(held);
    expect(w.chunks.dirtyStats.mock.calls[0][2]).toEqual(held);
  });

  it("no held spec when embeddings are disabled (nothing can be held)", async () => {
    const w = createWorld({ KB_EMBEDDING_VERSION: "v1", KB_EMBEDDINGS_ENABLED: "false" });
    await w.service.selectBatch({ tx: 1 } as never);
    expect(w.chunks.listCandidates.mock.calls[0][2]).toBeNull();
  });

  it("AC-03: the metric exports the held-page count", () => {
    logIndexSnapshot({ oldestAgeSeconds: 5, dirtyPages: 4, exhaustedPages: 0, heldPages: 3 });
    const line = info.mock.calls.find(([m]) => m === "kb_index_oldest_dirty_age")!;
    expect(line[1].data).toMatchObject({ held_pages: 3, dirty_pages: 4 });
  });
});

describe("disabled embeddings (AC-04, AC-09, BR-03)", () => {
  it.each([
    ["tenant setting false", { KB_EMBEDDING_VERSION: "v1" }, false],
    ["global flag false", { KB_EMBEDDING_VERSION: "v1", KB_EMBEDDINGS_ENABLED: "false" }, true],
    ["version unset", { KB_EMBEDDING_VERSION: undefined }, true],
  ])("%s: chunks written, dirty cleared, ZERO port calls", async (_label, env, tenantEnabled) => {
    const w = createWorld(env);
    w.settings.set("t1", { enabled: tenantEnabled, used: 0 });
    const page = w.addPage("p1", 3);
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 3 });
    expect(page.dirtyAt).toBeNull();
    expect(w.embedder.embedDocument).not.toHaveBeenCalled();
    expect(w.settingsRepo.reserveEmbedBudget).not.toHaveBeenCalled();
  });
});

describe("startup sweep (AC-04, C6)", () => {
  it("the first tick with embeddings active marks pages under the sweeper lock BEFORE selection, once per process", async () => {
    const w = createWorld();
    const clean = w.addPage("p1", 2, { dirtyAt: null });
    w.state.chunks.push({ id: "x1", tenantId: "t1", pageId: "p1", ordinal: 0, contentHash: "h", pageRevision: 1, breadcrumb: "b", text: "t", embedding: null, model: null, dims: null });
    await w.sweeper.runOnce();
    expect(w.lock.runExclusive.mock.calls[0][0]).toBe(REINDEX_SWEEPER_LOCK);
    expect(w.probe.order.slice(0, 2)).toEqual(["mark", "listCandidates"]);
    expect(w.probe.markDb[0]).toBe(w.probe.lockTx);
    expect(w.chunks.markPagesNeedingEmbedding.mock.calls[0][1]).toEqual({ model: MODEL, dimensions: DIMS, after: null });
    expect(clean.dirtyAt).toBeNull(); // marked, then embedded in the same tick
    expect(w.calls).toHaveLength(2);
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1);
  });

  it("a failed sweep is logged, the selection still runs, and the sweep is retried on the next tick (done flag only on success)", async () => {
    const w = createWorld();
    w.chunks.markPagesNeedingEmbedding.mockRejectedValueOnce(Object.assign(new Error("statement timeout"), { code: "P2010" }));
    await expect(w.sweeper.runOnce()).resolves.not.toBeNull();
    expect(w.chunks.listCandidates).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.some(([, c]) => (c as { method: string; data: { code: string } }).method === "mark" && (c as { data: { code: string } }).data.code === "P2010")).toBe(true);
    await w.sweeper.runOnce();
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2);
  });

  it("no sweep when embeddings are not active", async () => {
    const w = createWorld({ KB_EMBEDDING_VERSION: undefined });
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).not.toHaveBeenCalled();
  });

  it("the step marks one tenant only when asked (PUT false -> true)", async () => {
    const w = createWorld();
    await expect(w.step.markPagesNeedingEmbedding(undefined, "t9")).resolves.toBe(0);
    expect(w.chunks.markPagesNeedingEmbedding.mock.calls[0][1]).toEqual({ model: MODEL, dimensions: DIMS, tenantId: "t9", after: null });
  });
});

describe("model change through dirty pages, batched marking and backlog (ALY-48.3: AC-08, C6, C8, D-114)", () => {
  const cleanPageWithChunks = (w: ReturnType<typeof createWorld>, id: string) => {
    w.addPage(id, 1, { dirtyAt: null });
    w.state.chunks.push({ id: `x-${id}`, tenantId: "t1", pageId: id, ordinal: 0, contentHash: `h-${id}`, pageRevision: 1, breadcrumb: "b", text: "t", embedding: null, model: null, dims: null });
  };
  const candidateLogs = () => warn.mock.calls.filter(([, c]) => (c as { data: { code: string } }).data.code === "KB_EMBED_MODEL_CANDIDATE");

  it("medic: bootstrap through dirty pages: startup sweep, 3 pending ticks, confirmation (short tx), the sweep marks 0 extra, the next tick stores the new model and clears; 3 wasted calls", async () => {
    const w = createWorld();
    const a = w.addPage("a", 2);
    w.setBehavior(() => ok({ model: "m-new" }));
    for (let tick = 1; tick <= 3; tick += 1) {
      const r = await w.sweeper.runOnce();
      expect(r).toMatchObject({ embedDeferred: 1, failed: 0 });
      expect(a.attempts).toBe(0);
      expect(w.embeddedOf("a")).toBe(0);
    }
    expect(w.calls).toHaveLength(3); // one counted result per tick
    expect(candidateLogs().map(([, c]) => (c as { data: { candidate_count: number } }).data.candidate_count)).toEqual([1, 2]);
    expect(w.embedState.row).toMatchObject({ model: "m-new", candidateCount: 0 });
    const marksBefore = w.chunks.markPagesNeedingEmbedding.mock.calls.length; // the startup sweep
    expect(marksBefore).toBe(1);

    await w.sweeper.runOnce(); // the sweep for m-new (a is already dirty: 0 marked), then a is embedded with m-new
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2);
    await expect(w.chunks.markPagesNeedingEmbedding.mock.results[1].value).resolves.toMatchObject({ marked: 0, done: true });
    expect(w.chunks.markPagesNeedingEmbedding.mock.calls[1][1]).toMatchObject({ model: "m-new", dimensions: DIMS });
    expect(w.chunksOf("a").every((c) => c.model === "m-new" && c.embedding !== null)).toBe(true);
    expect(a.dirtyAt).toBeNull();
    expect(w.calls.length - w.chunksOf("a").length).toBe(3); // wasted calls = the 3 counted results
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2);
  });

  it("another instance confirmed a new model after this tick's snapshot: tx2 stores nothing, no clear, no attempt", async () => {
    const w = createWorld();
    const page = w.addPage("p1", 2);
    w.setBehavior((i) => {
      if (i === 1) w.embedState.row!.model = "m-other"; // persisted elsewhere while our port call runs
      return ok(); // results of OUR snapshot's model: the fast path says "store"
    });
    const r = await w.service.reindexPage("t1", "p1");
    expect(r.status).toBe("embed_deferred");
    expect(w.embeddedOf("p1")).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_1);
    expect(page.attempts).toBe(0);
    expect(w.chunks.recordFailure).not.toHaveBeenCalled();
    expect(w.probe.order).not.toContain("store");
  });

  it("the marking pass runs in bounded batches, each its own sweeper-lock transaction, until a batch is not full", async () => {
    const w = createWorld();
    w.markLimit.value = 2;
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) cleanPageWithChunks(w, id);
    await w.sweeper.runOnce();
    const calls = w.chunks.markPagesNeedingEmbedding.mock.calls.map((c) => c[1].after);
    expect(calls).toEqual([null, "p2", "p4"]);
    expect(w.probe.markDb.every((db) => db === w.probe.lockTx)).toBe(true);
    expect(w.lock.runExclusive).toHaveBeenCalledTimes(4); // 3 marking batches + the selection
    expect(w.lock.runExclusive.mock.calls.every(([name]) => name === REINDEX_SWEEPER_LOCK)).toBe(true);
    expect(info.mock.calls.find(([m]) => m === "kb_embed_mark_sweep")![1].data).toEqual({ pages_marked: 5, pass_complete: true });
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(3); // pass complete: not due any more
  });

  it("the per-tick time bound stops the pass; the next tick resumes after the cursor; the sweep stays due until complete", async () => {
    let now = 7_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    w.markLimit.value = 2;
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) cleanPageWithChunks(w, id);
    const real = w.chunks.markPagesNeedingEmbedding.getMockImplementation()!;
    w.chunks.markPagesNeedingEmbedding.mockImplementation(async (db, a) => {
      now += KB_MARK_SWEEP_TICK_BUDGET_MS;
      return real(db, a);
    });
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(1);
    expect(w.step.sweepPending()).toBe(true);
    await w.sweeper.runOnce();
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding.mock.calls.map((c) => c[1].after)).toEqual([null, "p2", "p4"]);
    expect(w.step.sweepPending()).toBe(false);
  });

  it("a failed batch keeps the cursor of the last committed batch (resume, nothing skipped); a lock held elsewhere leaves the sweep due", async () => {
    const w = createWorld();
    w.markLimit.value = 2;
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) cleanPageWithChunks(w, id);
    const real = w.chunks.markPagesNeedingEmbedding.getMockImplementation()!;
    w.chunks.markPagesNeedingEmbedding
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error("lock"), { code: "P2010", meta: { code: "55P03" } });
      });
    await expect(w.sweeper.runOnce()).resolves.not.toBeNull(); // logged, the selection still runs
    expect(w.chunks.listCandidates).toHaveBeenCalledTimes(1);
    expect(w.step.sweepPending()).toBe(true);
    w.lock.runExclusive.mockResolvedValueOnce(null as never); // another instance holds the lock this tick
    await w.sweeper.runOnce();
    expect(w.step.sweepPending()).toBe(true);
    await w.sweeper.runOnce();
    expect(w.chunks.markPagesNeedingEmbedding.mock.calls.map((c) => c[1].after)).toEqual([null, "p2", "p2", "p4"]);
    expect(w.step.sweepPending()).toBe(false);
  });

  it("medic / D-114: the re-embed backlog (chunks not at the persisted model, enabled tenants) is exported in the tick metric", async () => {
    const w = createWorld();
    w.addPage("a", 3);
    w.setBehavior(() => {
      throw new KbEmbedError("unavailable");
    });
    await w.service.reindexPage("t1", "a");
    const stats = await w.service.dirtyStats();
    expect(stats.reembedBacklog).toBe(3);
    logIndexSnapshot(stats);
    const line = info.mock.calls.find(([m]) => m === "kb_index_oldest_dirty_age")!;
    expect(line[1].data).toMatchObject({ reembed_backlog_chunks: 3 });

    w.chunks.countReembedBacklog.mockRejectedValueOnce(new Error("statement timeout"));
    expect(await w.service.dirtyStats()).not.toHaveProperty("reembedBacklog"); // a failed bounded count is absent, not fatal
    info.mockClear();
    logIndexSnapshot({ oldestAgeSeconds: 1, dirtyPages: 1, exhaustedPages: 0, heldPages: 0 });
    expect(info.mock.calls[0][1].data).not.toHaveProperty("reembed_backlog_chunks");
  });

  it("medic / D-114: no backlog count when embeddings are off", async () => {
    const w = createWorld({ KB_EMBEDDING_VERSION: undefined });
    expect(await w.service.dirtyStats()).not.toHaveProperty("reembedBacklog");
    expect(w.chunks.countReembedBacklog).not.toHaveBeenCalled();
  });
});

describe("SQL of the embed step (C4, C5, C6, C8)", () => {
  function recorder(rows: unknown[] = []) {
    const log: Array<{ kind: "q" | "x"; sql: string; values: unknown[] }> = [];
    const take = (kind: "q" | "x") => async (q: Prisma.Sql) => {
      log.push({ kind, sql: q.text.replace(/\s+/g, " "), values: q.values });
      return kind === "x" ? 1 : rows;
    };
    return { log, db: { $queryRaw: jest.fn(take("q")), $executeRaw: jest.fn(take("x")) } };
  }
  const target = { model: MODEL, dimensions: DIMS };
  const held = { ...target, budget: 5000 };

  it("listChunksNeedingEmbedding / countChunksNeedingEmbedding: tenant scoped, null embedding or model/dims differ, counts cast ::int", async () => {
    const { log, db } = recorder([{ n: 2, id: "c1", content_hash: "h1 ", breadcrumb: "b", text: "t" }]);
    const repo = new KbChunksRepository();
    await expect(repo.listChunksNeedingEmbedding(db as never, "t1", "p1", target)).resolves.toEqual([{ id: "c1", contentHash: "h1", breadcrumb: "b", text: "t" }]);
    await expect(repo.countChunksNeedingEmbedding(db as never, "t1", "p1", target)).resolves.toBe(2);
    for (const l of log) {
      expect(l.sql).toContain("FROM kb_chunks c WHERE c.tenant_id = $1 AND c.page_id = $2");
      expect(l.sql).toMatch(/c\.embedding IS NULL OR c\.embedding_model IS DISTINCT FROM \$3::text OR c\.embedding_dim IS DISTINCT FROM \$4::int/);
      expect(l.values.slice(0, 4)).toEqual(["t1", "p1", MODEL, DIMS]);
    }
    expect(log[1].sql).toContain("COUNT(*)::int");
  });

  it("storeEmbeddings: ONE update, tenant/page/hash checked, and NOT EXISTS a disabled settings row", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().storeEmbeddings(db as never, "t1", "p1", [
      { id: "c1", contentHash: "h1", vector: [0.25, 0.5], model: MODEL, dimensions: 2 },
    ]);
    expect(log).toHaveLength(1);
    const { sql, values } = log[0];
    expect(sql).toContain("UPDATE kb_chunks c SET embedding = v.vec::vector");
    expect(sql).toContain("embedded_at = (clock_timestamp() AT TIME ZONE 'UTC')");
    expect(sql).toMatch(/WHERE c\.tenant_id = \$(\d+) AND c\.page_id = \$(\d+) AND c\.id = v\.id/);
    const [, t, p] = /c\.tenant_id = \$(\d+) AND c\.page_id = \$(\d+)/.exec(sql)!;
    expect([values[Number(t) - 1], values[Number(p) - 1]]).toEqual(["t1", "p1"]);
    expect(sql).toContain("c.content_hash::text = v.content_hash");
    expect(sql).toContain("NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = c.tenant_id AND s.embeddings_enabled = false)");
    expect(values).toContainEqual(["[0.25,0.5]"]);
  });

  it("markPagesNeedingEmbedding: ONE bounded keyset batch: idempotent (only index_dirty_at IS NULL), live pages of enabled tenants, optional tenant, local lock and statement bounds", async () => {
    const { log, db } = recorder([{ marked: 3, selected: 500, last_id: "p-500" }]);
    const repo = new KbChunksRepository();
    await expect(repo.markPagesNeedingEmbedding(db as never, target)).resolves.toEqual({ marked: 3, last: "p-500", done: false });
    await repo.markPagesNeedingEmbedding(db as never, { ...target, tenantId: "t9", after: "p-500", limit: 10 });
    expect(KB_MARK_BATCH_PAGES).toBe(500);
    const updates = log.filter((l) => l.sql.includes("UPDATE kb_pages"));
    expect(updates).toHaveLength(2);
    expect(log[0].sql).toContain("lock_timeout");
    expect(log[0].values).toEqual(["5000ms"]);
    expect(log[1].sql).toContain("statement_timeout");
    for (const l of updates) {
      expect(l.sql).toContain("UPDATE kb_pages p SET index_dirty_at = (clock_timestamp() AT TIME ZONE 'UTC'), index_attempts = 0");
      expect(l.sql).toContain("p.index_dirty_at IS NULL AND p.deleted_at IS NULL");
      expect(l.sql).toContain("AND p.index_dirty_at IS NULL RETURNING p.id");
      expect(l.sql).toContain("NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = p.tenant_id AND s.embeddings_enabled = false)");
      expect(l.sql).toMatch(/c\.embedding IS NULL OR c\.embedding_model IS DISTINCT FROM \$\d::text OR c\.embedding_dim IS DISTINCT FROM \$\d::int/);
      expect(l.sql).toContain("ORDER BY p.id LIMIT $");
    }
    expect(updates[0].sql).not.toContain("p.tenant_id = $");
    expect(updates[0].sql).not.toContain("p.id > $");
    expect(updates[0].values).toContain(500);
    expect(updates[1].sql).toContain("p.tenant_id = $");
    expect(updates[1].sql).toContain("p.id > $");
    expect(updates[1].values).toEqual(expect.arrayContaining(["t9", "p-500", 10]));
    const small = recorder([{ marked: 2, selected: 2, last_id: "p-2" }]);
    await expect(repo.markPagesNeedingEmbedding(small.db as never, target)).resolves.toEqual({ marked: 2, last: "p-2", done: true });
  });

  it("countReembedBacklog: ONE bounded COUNT of live chunks of enabled tenants not embedded at the target (::int)", async () => {
    const { log, db } = recorder([{ n: 42 }]);
    await expect(new KbChunksRepository().countReembedBacklog(db as never, target)).resolves.toBe(42);
    expect(log[0].sql).toContain("statement_timeout");
    expect(log[1].sql).toContain("SELECT COUNT(*)::int AS n FROM ( SELECT 1 FROM kb_chunks c");
    expect(log[1].sql).toContain(") backlog");
    expect(log[1].values).toContain(KB_BACKLOG_COUNT_CAP);
    expect(KB_BACKLOG_COUNT_CAP).toBe(100_000);
    expect(log[1].sql).toContain("p.deleted_at IS NULL");
    expect(log[1].sql).toContain("s.embeddings_enabled = false");
  });

  it("listCandidates excludes held pages only once their chunks are at the current revision", async () => {
    const { log, db } = recorder();
    const opts = { perTenant: 5, perTick: 20, maxAttempts: 8, backoffBaseSeconds: 30, backoffCapSeconds: 3600 };
    await new KbChunksRepository().listCandidates(db as never, opts, held);
    const { sql, values } = log[0];
    expect(sql).toContain("AND NOT COALESCE((p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = p.tenant_id AND s.embeddings_enabled = true AND s.embed_day = ((clock_timestamp() AT TIME ZONE 'UTC')::date) AND s.embed_chunks_day >=");
    expect(sql).toContain("c.page_revision <> p.revision");
    // medic: held only once the chunk write ran for the CURRENT mark (stamp = mark, attempts 0)
    // ...or a failed page (0 < attempts < cap) whose last failure was an EMBED failure (millisecond marker 999)
    const held2 = /\(\(p\.index_attempts = 0 AND p\.index_last_attempt_at = p\.index_dirty_at\) OR \(p\.index_attempts > 0 AND p\.index_attempts < \$(\d+)::int\) AND \(EXTRACT\(MILLISECONDS FROM p\.index_last_attempt_at\)::int % 1000\) = 999\)/.exec(sql);
    expect(held2).not.toBeNull();
    expect(values[Number(held2![1]) - 1]).toBe(8); // the attempts cap: exhausted pages are never held
    expect(values).toEqual(expect.arrayContaining([5000, MODEL, DIMS]));
  });

  it("ALY-377 AC-11: a paused tenant counts as one that spent its budget, and only in the first condition", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().listCandidates(db as never, { perTenant: 5, perTick: 20, maxAttempts: 8, backoffBaseSeconds: 30, backoffCapSeconds: 3600 }, { ...held, pausedTenants: ["t8", "t9"] });
    expect(log[0].sql).toMatch(/AND \(EXISTS \(SELECT 1 FROM kb_tenant_settings s WHERE .*? >= \$\d+::int\) OR p\.tenant_id = ANY\(\$\d+::text\[\]\)\) AND \(\(p\.index_attempts = 0/);
    expect(log[0].values).toContainEqual(["t8", "t9"]);
  });

  it("dirtyStats excludes held pages from the oldest age and returns heldPages (::int)", async () => {
    const { log, db } = recorder([{ age: 12, dirty: 4, exhausted: 0, held: 2 }]);
    const stats = await new KbChunksRepository().dirtyStats(db as never, 8, held);
    expect(stats).toEqual({ oldestAgeSeconds: 12, dirtyPages: 4, exhaustedPages: 0, heldPages: 2 });
    expect(log[0].sql).toMatch(/MIN\(p\.index_dirty_at\) FILTER \(WHERE p\.index_attempts < \$1::int AND NOT COALESCE\(\(p\.deleted_at IS NULL /);
    expect(log[0].sql).toMatch(/COUNT\(\*\) FILTER \(WHERE .*\)::int AS held/);
  });

  it("ALY-54 the oldest age covers live dirty pages only (a trashed page waiting behind live ones never raises KB_INDEX_LAGGING); trashed pages stay counted in dirty and exhausted", async () => {
    for (const spec of [held, null]) {
      const { log, db } = recorder([{ age: 3, dirty: 2, exhausted: 1, held: 0 }]);
      await new KbChunksRepository().dirtyStats(db as never, 8, spec);
      const sql = log[0].sql;
      // the liveness predicate closes the FILTER of the age, after the attempts cap and the held rule
      expect(sql).toMatch(/MIN\(p\.index_dirty_at\) FILTER \(WHERE p\.index_attempts < \$1::int AND NOT .* AND p\.deleted_at IS NULL\)\)\)::float8 AS age/);
      // ... and nowhere else: the dirty and exhausted counts and the scan keep trashed pages
      expect(sql).toContain("COUNT(*)::int AS dirty");
      expect(sql).toMatch(/COUNT\(\*\) FILTER \(WHERE p\.index_attempts >= \$\d+::int\)::int AS exhausted/);
      expect(sql).toMatch(/FROM kb_pages p WHERE p\.index_dirty_at IS NOT NULL\s*$/);
    }
  });

  it("CI 38510689760: the held predicate is two-valued (COALESCE(..., false)) in listCandidates and dirtyStats, so a NULL index_last_attempt_at never drops or misclassifies a page", async () => {
    const coalesced = /COALESCE\(\(p\.deleted_at IS NULL .*?c\.embedding_dim IS DISTINCT FROM \$\d+::int\)\)\), false\)/;
    const list = recorder();
    await new KbChunksRepository().listCandidates(list.db as never, { perTenant: 5, perTick: 20, maxAttempts: 8, backoffBaseSeconds: 30, backoffCapSeconds: 3600 }, held);
    expect(list.log[0].sql).toContain("AND NOT COALESCE((p.deleted_at IS NULL");
    expect(list.log[0].sql).toMatch(coalesced);
    const stats = recorder([{ age: 1, dirty: 1, exhausted: 0, held: 0 }]);
    await new KbChunksRepository().dirtyStats(stats.db as never, 8, held);
    const sql = stats.log[0].sql;
    expect(sql).toContain("AND NOT COALESCE((p.deleted_at IS NULL");
    expect(sql).toContain("COUNT(*) FILTER (WHERE COALESCE((p.deleted_at IS NULL");
    expect(sql.match(new RegExp(coalesced.source, "g"))).toHaveLength(2);
  });

  it("OPT-01: without a held spec dirtyStats is the same single query with a FALSE held predicate", async () => {
    const { log, db } = recorder([{ age: null, dirty: 0, exhausted: 0, held: 0 }]);
    await expect(new KbChunksRepository().dirtyStats(db as never, 8)).resolves.toEqual({ oldestAgeSeconds: null, dirtyPages: 0, exhaustedPages: 0, heldPages: 0 });
    expect(log).toHaveLength(1);
    expect(log[0].sql).toContain("FILTER (WHERE p.index_attempts < $1::int AND NOT FALSE AND p.deleted_at IS NULL)");
    expect(log[0].sql).toContain("COUNT(*) FILTER (WHERE FALSE)::int AS held");
  });

  it("medic: recordFailure marks an embed failure with millisecond 999 and keeps a chunk-write failure off it", async () => {
    const { log, db } = recorder([{ index_attempts: 1 }]);
    const repo = new KbChunksRepository();
    await repo.recordFailure(db as never, { tenantId: "t1", pageId: "p1", embed: true });
    await repo.recordFailure(db as never, { tenantId: "t1", pageId: "p1" });
    expect(log[0].sql).toContain("index_last_attempt_at = (SELECT date_trunc('second', x.t) + interval '999 milliseconds' FROM (SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS t) x)");
    expect(log[1].sql).toContain("index_last_attempt_at = (SELECT date_trunc('second', x.t) + LEAST(x.t - date_trunc('second', x.t), interval '998 milliseconds') FROM (SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS t) x)");
    for (const l of log) expect(l.sql).toContain("index_attempts = index_attempts + 1");
  });

  it("markChunksWritten: stamps index_last_attempt_at = index_dirty_at for the mark read, only while attempts = 0 (backoff untouched)", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().markChunksWritten(db as never, { tenantId: "t1", pageId: "p1", dirtyAt: DIRTY_1 });
    expect(log[0].sql).toContain("UPDATE kb_pages SET index_last_attempt_at = index_dirty_at WHERE tenant_id = $1 AND id = $2 AND index_dirty_at::text = $3 AND index_attempts = 0");
    expect(log[0].values).toEqual(["t1", "p1", DIRTY_1]);
  });

  it("reserveEmbedBudget: creates the row, then ONE update that resets on a new UTC day and never overshoots the budget", async () => {
    const { log, db } = recorder([{ granted: 3, day: "2026-10-12" }]);
    const repo = new KbTenantSettingsRepository(db as never);
    await expect(repo.reserveEmbedBudget("t1", 10, 5000)).resolves.toEqual({ granted: 3, day: "2026-10-12" });
    expect(log[0].sql).toContain("INSERT INTO kb_tenant_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING");
    const upd = log[1].sql;
    expect(upd).toContain("UPDATE kb_tenant_settings s SET embed_day = ((clock_timestamp() AT TIME ZONE 'UTC')::date)");
    expect(upd).toContain("CASE WHEN embed_day = ((clock_timestamp() AT TIME ZONE 'UTC')::date) THEN embed_chunks_day ELSE 0 END");
    expect(upd).toContain("FOR UPDATE");
    expect(upd).toContain("embeddings_enabled = true");
    expect(upd).toContain("::int AS granted");
    expect(upd).toContain("s.embed_day::text AS day");
    expect(log).toHaveLength(2);
  });

  it("releaseEmbedBudget only gives back on the reserved day", async () => {
    const { log, db } = recorder();
    await new KbTenantSettingsRepository(db as never).releaseEmbedBudget("t1", 2, "2026-10-12");
    expect(log[0].sql).toContain("SET embed_chunks_day = GREATEST(0, embed_chunks_day - $1::int) WHERE tenant_id = $2 AND embed_day = $3::date");
    expect(log[0].values).toEqual([2, "t1", "2026-10-12"]);
  });

  it("ensureSettingsRow inserts the default row; shareLockEmbeddingsEnabled reads the flag FOR SHARE", async () => {
    const { log, db } = recorder([{ embeddings_enabled: false }]);
    const repo = new KbTenantSettingsRepository({} as never);
    await repo.ensureSettingsRow(db as never, "t1");
    await expect(repo.shareLockEmbeddingsEnabled(db as never, "t1")).resolves.toBe(false);
    expect(log[0].sql).toContain("INSERT INTO kb_tenant_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING");
    expect(log[1].sql).toContain("SELECT embeddings_enabled FROM kb_tenant_settings WHERE tenant_id = $1 FOR SHARE");
  });

  it("reserveEmbedBudget returns 0 when nothing is granted (held or disabled), and skips the database for 0 wanted", async () => {
    const { log, db } = recorder([]);
    const repo = new KbTenantSettingsRepository(db as never);
    await expect(repo.reserveEmbedBudget("t1", 4, 5000)).resolves.toEqual({ granted: 0, day: null });
    log.length = 0;
    await expect(repo.reserveEmbedBudget("t1", 0, 5000)).resolves.toEqual({ granted: 0, day: null });
    expect(log).toHaveLength(0);
  });

  it("KbEmbeddingStateRepository.readCurrent reads the single row and casts numbers ::int", async () => {
    const { log, db } = recorder([{ model: MODEL, dimensions: 768, candidate_model: null, candidate_dimensions: null, candidate_count: 0 }]);
    const out = await new KbEmbeddingStateRepository(db as never).readCurrent();
    expect(out).toEqual({ model: MODEL, dimensions: 768, candidateModel: null, candidateDimensions: null, candidateCount: 0, changedAtMs: null });
    expect(log[0].sql).toContain("(EXTRACT(EPOCH FROM changed_at) * 1000)::float8 AS changed_at_ms");
    expect(log[0].sql).toContain("dimensions::int");
    expect(log[0].sql).toContain("candidate_count::int");
    expect(log[0].sql).toContain("FROM kb_embedding_state WHERE id = 1");
  });
});
