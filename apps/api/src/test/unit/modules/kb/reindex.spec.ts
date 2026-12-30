import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { chunkPage } from "../../../../modules/kb/search/chunker.js";
import type { ChunkDraft } from "../../../../modules/kb/search/chunker.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KB_INDEX_AGE_WARN_SECONDS, KB_INDEX_OLDEST_DIRTY_METRIC } from "../../../../modules/kb/search/reindex.metric.js";
import { ReindexService, REINDEX_LIMITS } from "../../../../modules/kb/search/reindex.service.js";
import { KbReindexSweeper, REINDEX_SWEEPER_LOCK } from "../../../../modules/kb/search/reindex.sweeper.js";
import { pageLockKey } from "../../../../modules/kb/trash/kb-trash.repository.js";

jest.mock("../../../../modules/kb/search/chunker.js", () => {
  const actual = jest.requireActual("../../../../modules/kb/search/chunker.js");
  return { ...actual, chunkPage: jest.fn(actual.chunkPage) };
});

const realChunkPage = jest.requireActual("../../../../modules/kb/search/chunker.js").chunkPage as typeof chunkPage;
const chunkPageMock = chunkPage as jest.Mock;

const DIRTY_1 = "2026-10-12 10:00:00";
const DIRTY_2 = "2026-10-12 11:00:00";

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
  ancestors: string[];
}
interface FakeChunk {
  id: string;
  tenantId: string;
  pageId: string;
  ordinal: number;
  contentHash: string;
  pageRevision: number;
  embedding: string | null;
  headingPath: string[];
  /** NULL for a row written before ALY-54.16 (the backfill writes it). */
  headingIndex: number | null;
}

/** In-memory model of the SQL of KbChunksRepository, including the NON deferrable UNIQUE(page_id, ordinal). */
function createFakeWorld() {
  const state = { pages: new Map<string, FakePage>(), chunks: [] as FakeChunk[], seq: 0 };
  const writes: string[] = [];
  const calls: Array<{ name: string; db: unknown }> = [];
  const txs: unknown[] = [];
  const probe = { open: false, inFlight: 0, maxInFlight: 0, lockOpenDuringTx: false, chunkWhileTxOpen: false };
  let beforeClear: (() => void) | null = null;
  let lockFailure: unknown = null;
  const note = (name: string, db: unknown) => calls.push({ name, db });
  const pageOf = (id: string) => state.pages.get(id);
  const asIndexPage = (p: FakePage) => ({
    id: p.id, tenantId: p.tenantId, spaceId: p.spaceId, title: p.title, contentMd: p.contentMd, revision: p.revision,
    deletedAt: p.deletedAt, indexDirtyAt: p.dirtyAt, spaceKind: "project" as const, projectName: "Proj",
  });

  const repo = {
    listCandidates: jest.fn(async (db: unknown) => (note("listCandidates", db), [] as Array<{ tenantId: string; pageId: string }>)),
    readPage: jest.fn(async (db: unknown, tenantId: string, pageId: string) => {
      note("readPage", db);
      const p = pageOf(pageId);
      return p && p.tenantId === tenantId ? asIndexPage(p) : null;
    }),
    lockAndLoadPage: jest.fn(async (db: unknown, tenantId: string, pageId: string) => {
      note("lockAndLoadPage", db);
      if (lockFailure) throw lockFailure;
      const p = pageOf(pageId);
      return p && p.tenantId === tenantId ? asIndexPage(p) : null;
    }),
    ancestorTitles: jest.fn(async (db: unknown, _t: string, pageId: string) => (note("ancestorTitles", db), pageOf(pageId)?.ancestors ?? [])),
    listChunks: jest.fn(async (db: unknown, tenantId: string, pageId: string) => {
      note("listChunks", db);
      return state.chunks.filter((c) => c.pageId === pageId && c.tenantId === tenantId).sort((a, b) => a.ordinal - b.ordinal)
        .map((c) => ({ id: c.id, ordinal: c.ordinal, contentHash: c.contentHash, pageRevision: c.pageRevision, headingPath: [...c.headingPath], headingIndex: c.headingIndex }));
    }),
    deleteChunks: jest.fn(async (db: unknown, _t: string, _p: string, ids: readonly string[]) => {
      note("deleteChunks", db);
      writes.push("delete");
      state.chunks = state.chunks.filter((c) => !ids.includes(c.id));
      return ids.length;
    }),
    deleteAllChunks: jest.fn(async (db: unknown, _t: string, pageId: string) => {
      note("deleteAllChunks", db);
      writes.push("deleteAll");
      const n = state.chunks.filter((c) => c.pageId === pageId).length;
      state.chunks = state.chunks.filter((c) => c.pageId !== pageId);
      return n;
    }),
    parkChunks: jest.fn(async (db: unknown, _t: string, _p: string, ids: readonly string[]) => {
      note("parkChunks", db);
      writes.push("park");
      for (const c of state.chunks) if (ids.includes(c.id)) c.ordinal = -1 - c.ordinal;
      return ids.length;
    }),
    updateChunks: jest.fn(async (
      db: unknown,
      _t: string,
      pageId: string,
      rows: ReadonlyArray<{ id: string; ordinal: number; pageRevision: number; headingPath?: string[]; headingIndex?: number }>,
    ) => {
      note("updateChunks", db);
      writes.push("update");
      for (const r of rows) {
        const c = state.chunks.find((x) => x.id === r.id)!;
        if (state.chunks.some((x) => x !== c && x.pageId === pageId && x.ordinal === r.ordinal)) throw new Error("unique violation kb_chunks_page_id_ordinal_key");
        c.ordinal = r.ordinal;
        c.pageRevision = r.pageRevision;
        if (r.headingPath !== undefined) c.headingPath = [...r.headingPath];
        if (r.headingIndex !== undefined) c.headingIndex = r.headingIndex;
      }
      return rows.length;
    }),
    insertChunks: jest.fn(async (db: unknown, page: { tenantId: string; pageId: string }, drafts: readonly ChunkDraft[], revision: number) => {
      note("insertChunks", db);
      writes.push("insert");
      for (const d of drafts) {
        if (state.chunks.some((x) => x.pageId === page.pageId && x.ordinal === d.ordinal)) throw new Error("unique violation kb_chunks_page_id_ordinal_key");
        state.chunks.push({
          id: `c${++state.seq}`, tenantId: page.tenantId, pageId: page.pageId, ordinal: d.ordinal, contentHash: d.contentHash, pageRevision: revision,
          embedding: null, headingPath: [...d.headingPath], headingIndex: (d as { headingIndex?: number }).headingIndex ?? null,
        });
      }
      return drafts.length;
    }),
    clearDirty: jest.fn(async (db: unknown, a: { pageId: string; dirtyAt: string; revision: number }) => {
      note("clearDirty", db);
      beforeClear?.();
      const p = pageOf(a.pageId)!;
      if (p.dirtyAt !== a.dirtyAt || p.revision !== a.revision) return false;
      p.dirtyAt = null;
      p.attempts = 0;
      return true;
    }),
    recordFailure: jest.fn(async (db: unknown, a: { pageId: string }) => {
      note("recordFailure", db);
      const p = pageOf(a.pageId)!;
      if (!p.dirtyAt) return null;
      p.attempts += 1;
      return p.attempts;
    }),
    failClosed: jest.fn(async (db: unknown, a: { pageId: string; maxAttempts: number }) => {
      note("failClosed", db);
      pageOf(a.pageId)!.attempts = a.maxAttempts;
    }),
    dirtyStats: jest.fn(async () => ({ oldestAgeSeconds: null as number | null, dirtyPages: 0, exhaustedPages: 0 })),
  };

  const prisma = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      if (probe.open) probe.lockOpenDuringTx = true;
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      const snapshot = state.chunks.map((c) => ({ ...c }));
      const tx = { tx: txs.length };
      txs.push(tx);
      try {
        return await fn(tx);
      } catch (error) {
        state.chunks = snapshot; // rollback of the chunk writes
        throw error;
      } finally {
        probe.inFlight -= 1;
      }
    }),
  };
  const lock: { held: boolean; runExclusive: jest.Mock } = {
    held: false,
    runExclusive: jest.fn(async (_name: string, fn: (tx: unknown) => Promise<unknown>) => {
      if (lock.held) return null;
      probe.open = true;
      try {
        return await fn({ lockTx: true });
      } finally {
        probe.open = false;
      }
    }),
  };
  const service = new ReindexService(prisma as never, repo as never);
  const sweeper = new KbReindexSweeper(lock as never, service);

  const addPage = (id: string, content: string, over: Partial<FakePage> = {}) => {
    const p: FakePage = {
      id, tenantId: "t1", spaceId: "s1", title: `Title ${id}`, contentMd: content, revision: 1, deletedAt: null,
      dirtyAt: DIRTY_1, attempts: 0, ancestors: [], ...over,
    };
    state.pages.set(id, p);
    return p;
  };
  const chunksOf = (pageId: string) => state.chunks.filter((c) => c.pageId === pageId).sort((a, b) => a.ordinal - b.ordinal);
  const markDirty = (p: FakePage, at = DIRTY_2) => {
    p.dirtyAt = at;
    p.attempts = 0;
  };
  return {
    state, repo, prisma, lock, service, sweeper, writes, calls, txs, probe, addPage, chunksOf, markDirty,
    setBeforeClear: (fn: (() => void) | null) => (beforeClear = fn),
    setLockFailure: (e: unknown) => (lockFailure = e),
    resetWrites: () => (writes.length = 0),
  };
}

const para = (word: string) => `${word} `.repeat(30).trim();
const doc = (...sections: string[]) => sections.map((s, i) => `# S${i}-${s}\n\n${para(s)}\n`).join("\n");

let warn: jest.SpyInstance;
beforeEach(() => {
  chunkPageMock.mockReset();
  chunkPageMock.mockImplementation(realChunkPage);
  jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
  jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  chunkPageMock.mockReset();
  chunkPageMock.mockImplementation(realChunkPage);
});

describe("ReindexService.reindexPage (ALY-43.2)", () => {
  it("AC-02: writes the chunks of a dirty page with page_revision, a null embedding, and clears the flag", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha", "beta"), { revision: 3, ancestors: ["Parent"] });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 2, deleted: 0 });
    const rows = w.chunksOf("p1");
    expect(rows.map((r) => r.ordinal)).toEqual([0, 1]);
    expect(rows.every((r) => r.pageRevision === 3 && r.embedding === null)).toBe(true);
    expect(page.dirtyAt).toBeNull();
    expect(chunkPageMock.mock.calls[0][0]).toMatchObject({ spaceName: "Proj", ancestorTitles: ["Parent"], pageTitle: "Title p1" });
  });

  it("AC-02: a rerun on the same content changes no chunk row (zero chunk writes)", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha", "beta"));
    await w.service.reindexPage("t1", "p1");
    const before = JSON.stringify(w.chunksOf("p1"));
    w.markDirty(page);
    w.resetWrites();
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 0, deleted: 0, moved: 0, revisionTouched: 0, unchanged: 2 });
    expect(w.writes).toEqual([]);
    expect(JSON.stringify(w.chunksOf("p1"))).toBe(before);
    expect(page.dirtyAt).toBeNull();
  });

  it("AC-02: keeps rows whose hash is unchanged (same id), inserts the new one and deletes the vanished one", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha", "beta", "gamma"));
    await w.service.reindexPage("t1", "p1");
    const [a, b, c] = w.chunksOf("p1");
    page.contentMd = doc("alpha", "BETA2", "gamma");
    page.revision = 2;
    w.markDirty(page);
    const result = await w.service.reindexPage("t1", "p1");
    const rows = w.chunksOf("p1");
    expect(result).toMatchObject({ inserted: 1, deleted: 1 });
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([a.id, c.id]));
    expect(rows.map((r) => r.id)).not.toContain(b.id);
    expect(rows.every((r) => r.pageRevision === 2)).toBe(true);
    expect(rows.map((r) => r.ordinal)).toEqual([0, 1, 2]);
  });

  it("handles an ordinal shift without a unique violation and keeps the shifted rows", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha", "beta"));
    await w.service.reindexPage("t1", "p1");
    const kept = w.chunksOf("p1").map((c) => c.id);
    page.contentMd = `# Intro\n\n${para("intro")}\n\n` + page.contentMd;
    page.revision = 2;
    w.markDirty(page);
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("indexed");
    const rows = w.chunksOf("p1");
    expect(rows.map((r) => r.ordinal)).toEqual([0, 1, 2]);
    expect(rows.filter((r) => kept.includes(r.id)).map((r) => r.ordinal)).toEqual([1, 2]);
    expect(result.moved).toBe(2);
  });

  it("matches duplicated sections as a multiset (equal hashes on one page)", async () => {
    const w = createFakeWorld();
    const dup = `# Same\n\n${para("x")}\n\n# Same\n\n${para("x")}\n`;
    const page = w.addPage("p1", dup);
    await w.service.reindexPage("t1", "p1");
    expect(w.chunksOf("p1")).toHaveLength(2);
    page.contentMd = `# Same\n\n${para("x")}\n`;
    page.revision = 2;
    w.markDirty(page);
    await expect(w.service.reindexPage("t1", "p1")).resolves.toMatchObject({ inserted: 0, deleted: 1 });
    expect(w.chunksOf("p1")).toHaveLength(1);
    page.contentMd = dup;
    page.revision = 3;
    w.markDirty(page);
    await expect(w.service.reindexPage("t1", "p1")).resolves.toMatchObject({ inserted: 1, deleted: 0 });
    expect(w.chunksOf("p1").map((c) => c.ordinal)).toEqual([0, 1]);
  });

  it("ALY-54 D-04: kept rows get the heading index of the new outline without a new hash, so they keep their id and embedding", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", `# Dup\n\n${para("x")}\n\n# Other\n\n${para("y")}\n`);
    await w.service.reindexPage("t1", "p1");
    const before = w.chunksOf("p1").map((c) => ({ ...c }));
    expect(before.map((c) => [c.headingPath, c.headingIndex])).toEqual([[["Dup"], 0], [["Other"], 0]]);
    for (const c of w.chunksOf("p1")) c.embedding = `vec-${c.id}`;
    // a new section with the same heading on top: the old `# Dup` chunk is unchanged text, but now the second `Dup`
    page.contentMd = `# Dup\n\n${para("z")}\n\n` + page.contentMd;
    page.revision = 2;
    w.markDirty(page);
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 1, deleted: 0, moved: 2 });
    const rows = w.chunksOf("p1");
    expect(rows.map((c) => [c.headingPath, c.headingIndex])).toEqual([[["Dup"], 0], [["Dup"], 1], [["Other"], 0]]);
    expect(rows[1]).toMatchObject({ id: before[0].id, contentHash: before[0].contentHash, embedding: `vec-${before[0].id}` });
    expect(rows[2]).toMatchObject({ id: before[1].id, embedding: `vec-${before[1].id}` });
  });

  it("ALY-54 D-04 backfill: a re-mark without a new revision writes path and index into rows indexed before the column, nothing else", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", `# **Bold** one\n\n${para("x")}\n\n# Other\n\n${para("y")}\n`);
    await w.service.reindexPage("t1", "p1");
    const ids = w.chunksOf("p1").map((c) => c.id);
    const hashes = w.chunksOf("p1").map((c) => c.contentHash);
    // what the build before ALY-54.16 stored: the lexer heading text and no index
    for (const c of w.chunksOf("p1")) {
      c.headingIndex = null;
      c.embedding = `vec-${c.id}`;
    }
    w.chunksOf("p1")[0].headingPath = ["**Bold** one"];
    w.markDirty(page);
    w.resetWrites();
    const result = await w.service.reindexPage("t1", "p1");
    expect(result).toMatchObject({ status: "indexed", inserted: 0, deleted: 0, moved: 0, revisionTouched: 0, headingTouched: 2, unchanged: 0 });
    expect(w.writes).toEqual(["update"]);
    const rows = w.chunksOf("p1");
    expect(rows.map((c) => [c.id, c.contentHash, c.embedding, c.headingPath, c.headingIndex])).toEqual([
      [ids[0], hashes[0], `vec-${ids[0]}`, ["Bold one"], 0],
      [ids[1], hashes[1], `vec-${ids[1]}`, ["Other"], 0],
    ]);
    expect(page.dirtyAt).toBeNull();
    // and a rerun writes nothing again (AC-02)
    w.markDirty(page);
    w.resetWrites();
    await expect(w.service.reindexPage("t1", "p1")).resolves.toMatchObject({ unchanged: 2, headingTouched: 0 });
    expect(w.writes).toEqual([]);
  });

  it("compare-and-clear: a mark set during the write leaves the page dirty and rolls the chunks back, no attempt", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    w.setBeforeClear(() => {
      page.dirtyAt = DIRTY_2;
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("superseded");
    expect(page.dirtyAt).toBe(DIRTY_2);
    expect(w.chunksOf("p1")).toHaveLength(0);
    expect(page.attempts).toBe(0);
  });

  it("chunkPage runs OUTSIDE every transaction and lock", async () => {
    const w = createFakeWorld();
    w.addPage("p1", doc("alpha"));
    let inFlightAtChunking = -1;
    let lockedBeforeChunking = true;
    chunkPageMock.mockImplementation((input: Parameters<typeof realChunkPage>[0]) => {
      inFlightAtChunking = w.probe.inFlight;
      lockedBeforeChunking = w.calls.some((c) => c.name === "lockAndLoadPage");
      return realChunkPage(input);
    });
    await w.service.reindexPage("t1", "p1");
    expect(inFlightAtChunking).toBe(0);
    expect(lockedBeforeChunking).toBe(false);
  });

  it("a revision that changed between the read and the lock is superseded, nothing written", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    chunkPageMock.mockImplementation((input: Parameters<typeof realChunkPage>[0]) => {
      page.revision = 2; // a save committed while the page was being chunked
      return realChunkPage(input);
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("superseded");
    expect(w.writes).toEqual([]);
    expect(page.dirtyAt).toBe(DIRTY_1);
    expect(page.attempts).toBe(0);
  });

  it("five consecutive superseded results on one page count as a failed attempt", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    w.setBeforeClear(() => {
      page.dirtyAt = `${page.dirtyAt}x`; // always re-marked mid-flight
    });
    const statuses: string[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await w.service.reindexPage("t1", "p1")).status);
    expect(statuses).toEqual(["superseded", "superseded", "superseded", "superseded", "failed"]);
    expect(page.attempts).toBe(1);
  });

  it("AC-03: a chunking failure keeps the page dirty, bumps attempts, and never throws", async () => {
    const w = createFakeWorld();
    w.addPage("p1", doc("alpha"));
    chunkPageMock.mockImplementationOnce(() => {
      throw new Error("MarkdownComplexityError");
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("failed");
    expect(w.state.pages.get("p1")!.dirtyAt).not.toBeNull();
    expect(w.state.pages.get("p1")!.attempts).toBe(1);
    expect(w.chunksOf("p1")).toHaveLength(0);
  });

  it("AC-03: a write failure rolls the chunks back, then the attempt is recorded outside that transaction", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha", "beta"));
    w.repo.insertChunks.mockImplementationOnce(async (_db: unknown, p: { pageId: string; tenantId: string }, drafts: readonly ChunkDraft[]) => {
      w.state.chunks.push({ id: "partial", tenantId: p.tenantId, pageId: p.pageId, ordinal: drafts[0].ordinal, contentHash: "h", pageRevision: 1, embedding: null, headingPath: [], headingIndex: 0 });
      throw new Error("boom");
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("failed");
    expect(w.chunksOf("p1")).toHaveLength(0);
    expect(page.attempts).toBe(1);
    expect(w.prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it("A1: lock timeout, deadlock and pool timeout are busy and count no attempt", async () => {
    for (const error of [{ code: "P2010", meta: { code: "55P03" } }, { code: "P2034" }, { code: "P2024" }]) {
      const w = createFakeWorld();
      const page = w.addPage("p1", doc("alpha"));
      w.setLockFailure(error);
      const result = await w.service.reindexPage("t1", "p1");
      expect({ error, status: result.status }).toEqual({ error, status: "busy" });
      expect(page.attempts).toBe(0);
      expect(page.dirtyAt).not.toBeNull();
    }
  });

  it("more chunks than the cap fails closed: chunks deleted, attempts at the cap, no retry, ids-only log", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    await w.service.reindexPage("t1", "p1");
    expect(w.chunksOf("p1")).toHaveLength(1);
    w.markDirty(page);
    chunkPageMock.mockImplementation(() =>
      Array.from({ length: 5001 }, (_, i) => ({ ordinal: i, headingPath: [], headingIndex: 0, breadcrumb: "b", text: "t", contentHash: `h${i}` })),
    );
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("unindexable");
    expect(w.chunksOf("p1")).toHaveLength(0);
    expect(page.attempts).toBe(REINDEX_LIMITS.maxAttempts);
    expect(page.dirtyAt).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ data: { code: "KB_INDEX_UNINDEXABLE", tenant_id: "t1", page_id: "p1" } }));
  });

  it("SQLSTATE 54000 (tsvector limit) on the write fails closed and deletes the stale chunks", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    await w.service.reindexPage("t1", "p1");
    w.markDirty(page);
    page.revision = 2;
    page.contentMd = doc("changed");
    w.repo.insertChunks.mockImplementationOnce(async () => {
      throw { code: "P2010", meta: { code: "54000" } };
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("unindexable");
    expect(w.chunksOf("p1")).toHaveLength(0);
    expect(page.attempts).toBe(REINDEX_LIMITS.maxAttempts);
    expect(w.repo.recordFailure).not.toHaveBeenCalled();
  });

  it("an expired transaction (P2028) is a soft failed attempt, so backoff applies", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    w.setLockFailure({ code: "P2028" });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("failed");
    expect(page.attempts).toBe(1);
    expect(page.dirtyAt).not.toBeNull();
  });

  it("a P2028 that could not START a transaction (pool pressure) is busy and counts no attempt", async () => {
    for (const message of [
      "Transaction API error: Unable to start a transaction in the given time.",
      "Unable to start a transaction in the given time",
    ]) {
      const w = createFakeWorld();
      const page = w.addPage("p1", doc("alpha"));
      w.setLockFailure({ code: "P2028", message });
      const result = await w.service.reindexPage("t1", "p1");
      expect({ message, status: result.status }).toEqual({ message, status: "busy" });
      expect(page.attempts).toBe(0);
    }
  });

  it("a P2028 for an expired transaction stays a soft failed attempt", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    w.setLockFailure({
      code: "P2028",
      message: "Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 25000 ms.",
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("failed");
    expect(page.attempts).toBe(1);
  });

  it("medic: a new dirty mark with the SAME revision between read and lock (rename cascade) is superseded", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    chunkPageMock.mockImplementation((input: Parameters<typeof realChunkPage>[0]) => {
      page.dirtyAt = DIRTY_2; // an ancestor rename re-marked the page; its revision is unchanged
      return realChunkPage(input);
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("superseded");
    expect(w.writes).toEqual([]);
    expect(page.dirtyAt).toBe(DIRTY_2);
    expect(page.attempts).toBe(0);
  });

  it("medic: the fail-closed path also yields to a mark set between read and lock (chunks kept, attempts untouched)", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    await w.service.reindexPage("t1", "p1");
    w.markDirty(page);
    const kept = w.chunksOf("p1").length;
    chunkPageMock.mockImplementation(() => {
      page.dirtyAt = DIRTY_2 + "x"; // re-marked, same revision
      return Array.from({ length: 5001 }, (_, i) => ({ ordinal: i, headingPath: [], headingIndex: 0, breadcrumb: "b", text: "t", contentHash: `h${i}` }));
    });
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("superseded");
    expect(w.chunksOf("p1")).toHaveLength(kept);
    expect(page.attempts).toBe(0);
    expect(page.dirtyAt).toBe(DIRTY_2 + "x");
  });

  it("medic: the fail-closed path also yields to a newer revision", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    await w.service.reindexPage("t1", "p1");
    w.markDirty(page);
    chunkPageMock.mockImplementation(() => {
      page.revision = 9;
      return Array.from({ length: 5001 }, (_, i) => ({ ordinal: i, headingPath: [], headingIndex: 0, breadcrumb: "b", text: "t", contentHash: `h${i}` }));
    });
    expect((await w.service.reindexPage("t1", "p1")).status).toBe("superseded");
    expect(w.chunksOf("p1")).toHaveLength(1);
    expect(page.attempts).toBe(0);
  });

  it("the failure that exhausts a page logs page id and code KB_INDEX_EXHAUSTED once", async () => {
    const w = createFakeWorld();
    w.addPage("p1", doc("alpha"), { attempts: REINDEX_LIMITS.maxAttempts - 1 });
    chunkPageMock.mockImplementation(() => {
      throw new Error("x");
    });
    await w.service.reindexPage("t1", "p1");
    const exhausted = warn.mock.calls.filter(([, ctx]) => (ctx as { data: { code: string } }).data.code === "KB_INDEX_EXHAUSTED");
    expect(exhausted).toHaveLength(1);
    expect((exhausted[0][1] as { data: unknown }).data).toEqual({ code: "KB_INDEX_EXHAUSTED", tenant_id: "t1", page_id: "p1" });
  });

  it("a trashed page: its chunks are deleted and the flag cleared (restore marks it dirty again)", async () => {
    const w = createFakeWorld();
    const page = w.addPage("p1", doc("alpha"));
    await w.service.reindexPage("t1", "p1");
    page.deletedAt = new Date();
    w.markDirty(page);
    const result = await w.service.reindexPage("t1", "p1");
    expect(result.status).toBe("trashed");
    expect(w.chunksOf("p1")).toHaveLength(0);
    expect(page.dirtyAt).toBeNull();
    expect(chunkPageMock).toHaveBeenCalledTimes(1);
  });

  it("an unknown or purged page is a no-op that is not retried", async () => {
    const w = createFakeWorld();
    await expect(w.service.reindexPage("t1", "ghost")).resolves.toMatchObject({ status: "gone" });
    expect(w.writes).toEqual([]);
  });

  it("every locked repo call receives the transaction handed to the callback and the lock is taken first", async () => {
    const w = createFakeWorld();
    w.addPage("p1", doc("alpha", "beta"));
    await w.service.reindexPage("t1", "p1");
    const locked = w.calls.filter((c) => !["readPage", "ancestorTitles"].includes(c.name));
    expect(locked[0].name).toBe("lockAndLoadPage");
    for (const c of locked) expect(w.txs).toContain(c.db);
    for (const c of w.calls.filter((x) => ["readPage", "ancestorTitles"].includes(x.name))) expect(c.db).toBe(w.prisma);
  });
});

describe("KbReindexSweeper.runOnce / ReindexService.processBatch (AC-04, BR-07, D-42)", () => {
  it("asks for at most 5 per tenant and 20 per tick under attempts < 8 and processes the candidates", async () => {
    const w = createFakeWorld();
    w.addPage("a1", doc("a"));
    w.addPage("b1", doc("b"), { tenantId: "t2" });
    w.repo.listCandidates.mockResolvedValueOnce([
      { tenantId: "t1", pageId: "a1" },
      { tenantId: "t2", pageId: "b1" },
    ]);
    const result = await w.sweeper.runOnce();
    // no embed step (built by hand): no held spec (ALY-48 AC-03 is covered in embed-step.spec)
    expect(w.repo.listCandidates).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ perTenant: 5, perTick: 20, maxAttempts: 8 }), null);
    expect(result).toMatchObject({ selected: 2, indexed: 2, failed: 0, chunksInserted: 2 });
    expect(w.lock.runExclusive).toHaveBeenCalledWith(REINDEX_SWEEPER_LOCK, expect.any(Function), expect.anything());
  });

  it("the lock transaction is closed before page work and one transaction is in flight at a time", async () => {
    const w = createFakeWorld();
    for (const id of ["p1", "p2", "p3"]) w.addPage(id, doc(id));
    w.repo.listCandidates.mockResolvedValueOnce(["p1", "p2", "p3"].map((pageId) => ({ tenantId: "t1", pageId })));
    const result = await w.sweeper.runOnce();
    expect(result).toMatchObject({ selected: 3, indexed: 3 });
    expect(w.probe.lockOpenDuringTx).toBe(false);
    expect(w.probe.open).toBe(false);
    expect(w.probe.maxInFlight).toBe(1);
    expect(w.lock.runExclusive).toHaveBeenCalledTimes(1);
  });

  it("a poison page never blocks the others in the same tick", async () => {
    const w = createFakeWorld();
    w.addPage("bad", doc("a"));
    w.addPage("good", doc("b"));
    chunkPageMock.mockImplementation((input: Parameters<typeof realChunkPage>[0]) => {
      if (input.pageTitle === "Title bad") throw new Error("poison");
      return realChunkPage(input);
    });
    w.repo.listCandidates.mockResolvedValueOnce([
      { tenantId: "t1", pageId: "bad" },
      { tenantId: "t1", pageId: "good" },
    ]);
    const result = await w.sweeper.runOnce();
    expect(result).toMatchObject({ selected: 2, indexed: 1, failed: 1 });
    expect(w.chunksOf("good")).toHaveLength(1);
    expect(w.state.pages.get("bad")!.attempts).toBe(1);
  });

  it("returns null when another instance holds the sweeper lock", async () => {
    const w = createFakeWorld();
    w.lock.held = true;
    await expect(w.sweeper.runOnce()).resolves.toBeNull();
    expect(w.repo.listCandidates).not.toHaveBeenCalled();
  });

  it("the per-tick CPU budget defers the remaining pages to the next tick", async () => {
    const w = createFakeWorld();
    for (const id of ["p1", "p2", "p3"]) w.addPage(id, doc(id));
    let clock = 0;
    jest.spyOn(Date, "now").mockImplementation(() => clock);
    chunkPageMock.mockImplementation((input: Parameters<typeof realChunkPage>[0]) => {
      clock += 1000; // each page costs 1 s
      return realChunkPage(input);
    });
    w.repo.listCandidates.mockResolvedValueOnce(["p1", "p2", "p3"].map((pageId) => ({ tenantId: "t1", pageId })));
    const result = await w.sweeper.runOnce();
    expect(result).toMatchObject({ selected: 3, indexed: 2, deferred: 1 });
    expect(w.state.pages.get("p3")!.dirtyAt).toBe(DIRTY_1);
  });
});

describe("selection SQL, locks and compare-and-clear (AC-03, AC-04, B1-B3)", () => {
  const options = { perTenant: 5, perTick: 20, maxAttempts: 8, backoffBaseSeconds: 30, backoffCapSeconds: 3600 };

  function recorder() {
    const log: Array<{ kind: "q" | "x"; sql: string; values: unknown[] }> = [];
    const take = (kind: "q" | "x") => async (q: Prisma.Sql) => {
      log.push({ kind, sql: q.text.replace(/\s+/g, " "), values: q.values });
      return kind === "x" ? 1 : [];
    };
    return { log, db: { $queryRaw: jest.fn(take("q")), $executeRaw: jest.fn(take("x")) } };
  }

  it("B1: placeholders map positionally to attempts cap, backoff base and cap, per tenant and per tick", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().listCandidates(db as never, options);
    const { sql, values } = log[0];
    expect(values).toEqual([8, 30, 3600, 5, 20]);
    expect(sql).toContain("p.index_dirty_at IS NOT NULL");
    expect(sql).toContain("p.index_attempts < $1::int");
    expect(sql).toContain("LEAST($2::float8 * power(2, p.index_attempts - 1), $3::float8)");
    expect(sql).toContain("row_number() OVER (PARTITION BY p.tenant_id ORDER BY (p.deleted_at IS NOT NULL) ASC, p.index_dirty_at ASC, p.id ASC) AS rn");
    expect(sql).toContain("WHERE rn <= $4::int");
    expect(sql).toContain("ORDER BY rn ASC, index_dirty_at ASC, tenant_id ASC, id ASC LIMIT $5::int");
  });

  it("ALY-54 within a tenant, live dirty pages rank before trashed ones (a large trash never takes the per-tenant slots of later saves); fairness across tenants is unchanged", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().listCandidates(db as never, options);
    const { sql, values } = log[0];
    // the rank inside the tenant: liveness first (false sorts before true), then age, then id
    const window = /row_number\(\) OVER \(PARTITION BY p\.tenant_id ORDER BY (.*?)\) AS rn/.exec(sql);
    expect(window?.[1]).toBe("(p.deleted_at IS NOT NULL) ASC, p.index_dirty_at ASC, p.id ASC");
    // trashed pages are still candidates (their chunks must go): no liveness filter in the eligibility
    expect(sql).not.toMatch(/WHERE[^)]*p\.deleted_at IS NULL/);
    // per-tenant cap, round-robin order across tenants and per-tick cap as before
    expect(sql).toContain("WHERE rn <= $4::int ORDER BY rn ASC, index_dirty_at ASC, tenant_id ASC, id ASC LIMIT $5::int");
    expect(values).toEqual([8, 30, 3600, 5, 20]);
  });

  it("B2: backoff elapsed means last_attempt + min(base * 2^(attempts-1), cap) <= now; attempts 0 has no backoff", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().listCandidates(db as never, options);
    const sql = log[0].sql;
    expect(sql).toMatch(/\(p\.index_attempts = 0 OR p\.index_last_attempt_at IS NULL OR p\.index_last_attempt_at \+ make_interval\(secs => LEAST\(.*\)\) <= \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)\)/);
  });

  it("B3: lockAndLoadPage sets lock_timeout and statement_timeout, takes the page advisory key, then the row lock", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().lockAndLoadPage(db as never, "t1", "p-9", { lockTimeoutMs: 5000, statementTimeoutMs: 15000 });
    expect(log.map((l) => l.kind)).toEqual(["x", "x", "x", "q"]);
    expect(log[0].sql).toContain("set_config('lock_timeout'");
    expect(log[0].values).toEqual(["5000ms"]);
    expect(log[1].sql).toContain("set_config('statement_timeout'");
    expect(log[1].values).toEqual(["15000ms"]);
    expect(log[2].sql).toContain("pg_advisory_xact_lock(hashtextextended($1::text, 0))");
    expect(log[2].values).toEqual([pageLockKey("p-9")]);
    expect(log[3].sql).toContain("FOR NO KEY UPDATE OF p");
    expect(log[3].values).toEqual(["t1", "p-9"]);
  });

  it("B3: clearDirty compares the flag as database text and the revision, tenant scoped", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().clearDirty(db as never, { tenantId: "t1", pageId: "p1", dirtyAt: DIRTY_1, revision: 7 });
    expect(log[0].sql).toContain("index_dirty_at::text = $3");
    expect(log[0].sql).toContain("revision = $4");
    expect(log[0].sql).toContain("tenant_id = $1 AND id = $2");
    expect(log[0].values).toEqual(["t1", "p1", DIRTY_1, 7]);
  });

  it("every kb_chunks statement is tenant scoped", async () => {
    const { log, db } = recorder();
    const repo = new KbChunksRepository();
    await repo.listChunks(db as never, "t1", "p1");
    await repo.deleteChunks(db as never, "t1", "p1", ["c1"]);
    await repo.deleteAllChunks(db as never, "t1", "p1");
    await repo.parkChunks(db as never, "t1", "p1", ["c1"]);
    await repo.updateChunks(db as never, "t1", "p1", [{ id: "c1", ordinal: 1, pageRevision: 2, headingPath: [], headingIndex: 0 }]);
    expect(log).toHaveLength(5);
    for (const l of log) {
      expect(l.sql).toMatch(/tenant_id = \$\d/);
      expect(l.values).toContain("t1");
    }
  });

  it("ALY-54 D-04: listChunks reads, insertChunks and updateChunks write the heading path and index; the content hash is never rewritten", async () => {
    const { log, db } = recorder();
    const repo = new KbChunksRepository();
    await repo.listChunks(db as never, "t1", "p1");
    await repo.insertChunks(db as never, { tenantId: "t1", spaceId: "s", pageId: "p1" }, [
      { ordinal: 0, headingPath: ["A", "B"], headingIndex: 2, breadcrumb: "b", text: "x", contentHash: "h" },
    ], 1);
    await repo.updateChunks(db as never, "t1", "p1", [{ id: "c1", ordinal: 1, pageRevision: 2, headingPath: ["A"], headingIndex: 3 }]);
    expect(log[0].sql).toContain("heading_path");
    expect(log[0].sql).toContain("heading_index");
    expect(log[1].sql).toMatch(/INSERT INTO kb_chunks \(id, tenant_id, space_id, page_id, ordinal, heading_path, heading_index, breadcrumb, text, content_hash, page_revision\)/);
    expect(log[1].values).toEqual(expect.arrayContaining([[2], [JSON.stringify(["A", "B"])]]));
    expect(log[2].sql).toContain("heading_path = ARRAY(SELECT jsonb_array_elements_text(v.heading_path::jsonb))");
    expect(log[2].sql).toContain("heading_index = v.heading_index");
    expect(log[2].sql).not.toContain("content_hash");
    expect(log[2].values).toEqual(expect.arrayContaining([["c1"], [1], [2], [JSON.stringify(["A"])], [3]]));
  });

  it("the write path of the repository never writes tsv or embedding", async () => {
    const { log, db } = recorder();
    const repo = new KbChunksRepository();
    await repo.insertChunks(db as never, { tenantId: "t", spaceId: "s", pageId: "p" }, [{ ordinal: 0, headingPath: [], headingIndex: 0, breadcrumb: "b", text: "x", contentHash: "h" }], 1);
    await repo.updateChunks(db as never, "t", "p", [{ id: "c", ordinal: 1, pageRevision: 2, headingPath: [], headingIndex: 0 }]);
    for (const l of log) expect(l.sql).not.toMatch(/\b(tsv|embedding)\b/);
  });

  it("the oldest age ignores pages at the attempts cap (and trashed pages, ALY-54)", async () => {
    const { log, db } = recorder();
    await new KbChunksRepository().dirtyStats(db as never, 8);
    expect(log[0].sql).toContain("MIN(p.index_dirty_at) FILTER (WHERE p.index_attempts < $1::int AND NOT FALSE AND p.deleted_at IS NULL)");
  });
});

describe("KbReindexSweeper tick and metric", () => {
  const lock = { runExclusive: jest.fn(async (_n: string, fn: (tx: unknown) => Promise<unknown>) => fn({})) };
  const tickResult = { selected: 1, indexed: 1, failed: 0, busy: 0, skipped: 0, unindexable: 0, deferred: 0, chunksInserted: 4, chunksDeleted: 1, chunksUnchanged: 2, chunksEmbedded: 3, embedDeferred: 1 };
  const build = (stats: { oldestAgeSeconds: number | null; dirtyPages: number; exhaustedPages: number }) => {
    const service = {
      selectBatch: jest.fn(async () => []),
      processBatch: jest.fn(async () => tickResult),
      dirtyStats: jest.fn(async () => stats),
      sweepPending: jest.fn(() => false),
      sweepCompleted: jest.fn(),
      markSweepBatch: jest.fn(async () => ({ marked: 0, last: null, done: true })),
      sweepBatchCommitted: jest.fn(),
    };
    return { service, sweeper: new KbReindexSweeper(lock as never, service as never) };
  };

  it("logs the tick counters as one content-free line", async () => {
    const info = LoggerService.logInfo as jest.Mock;
    await build({ oldestAgeSeconds: 10, dirtyPages: 1, exhaustedPages: 0 }).sweeper.tick();
    const line = info.mock.calls.find(([m]) => m === "kb_reindex_tick")!;
    expect(line[1].data).toEqual({
      selected: 1, indexed: 1, failed: 0, busy: 0, skipped: 0, unindexable: 0, deferred: 0,
      chunks_inserted: 4, chunks_deleted: 1, chunks_unchanged: 2, chunks_embedded: 3, embed_deferred: 1,
    });
  });

  it("logs the oldest dirty age content-free and WARNs above one hour", async () => {
    await build({ oldestAgeSeconds: KB_INDEX_AGE_WARN_SECONDS + 1, dirtyPages: 3, exhaustedPages: 0 }).sweeper.tick();
    expect(warn).toHaveBeenCalledTimes(1);
    const [, ctx] = warn.mock.calls[0] as [string, { data: Record<string, unknown> }];
    expect(ctx.data).toMatchObject({ metric: KB_INDEX_OLDEST_DIRTY_METRIC, oldest_dirty_age_seconds: KB_INDEX_AGE_WARN_SECONDS + 1, dirty_pages: 3, exhausted_pages: 0, code: "KB_INDEX_LAGGING" });
    expect(JSON.stringify(ctx.data)).not.toMatch(/title|content|page_id/i);

    warn.mockClear();
    await build({ oldestAgeSeconds: 10, dirtyPages: 1, exhaustedPages: 0 }).sweeper.tick();
    expect(warn).not.toHaveBeenCalled();
  });

  it("exhausted pages raise their own WARN code KB_INDEX_EXHAUSTED", async () => {
    await build({ oldestAgeSeconds: 10, dirtyPages: 2, exhaustedPages: 2 }).sweeper.tick();
    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0][1] as { data: { code: string } }).data.code).toBe("KB_INDEX_EXHAUSTED");
  });

  it("a tick that starts while the previous one is still running is skipped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { service, sweeper } = build({ oldestAgeSeconds: null, dirtyPages: 0, exhaustedPages: 0 });
    service.processBatch.mockImplementationOnce(async () => {
      await gate;
      return tickResult;
    });
    const first = sweeper.tick();
    await new Promise((r) => setImmediate(r));
    await sweeper.tick(); // re-entrant call returns at once
    expect(service.selectBatch).toHaveBeenCalledTimes(1);
    release();
    await first;
    await sweeper.tick(); // the guard was reset in finally
    expect(service.selectBatch).toHaveBeenCalledTimes(2);
  });

  it("the guard is reset even when the tick fails", async () => {
    const { service, sweeper } = build({ oldestAgeSeconds: null, dirtyPages: 0, exhaustedPages: 0 });
    service.selectBatch.mockRejectedValueOnce(new Error("down"));
    await sweeper.tick();
    await sweeper.tick();
    expect(service.selectBatch).toHaveBeenCalledTimes(2);
  });

  it("the exhausted WARN is logged at most once per 15 minutes per instance", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const { sweeper } = build({ oldestAgeSeconds: 10, dirtyPages: 2, exhaustedPages: 2 });
    const exhaustedWarns = () => warn.mock.calls.filter(([, c]) => (c as { data: { code: string } }).data.code === "KB_INDEX_EXHAUSTED").length;
    await sweeper.tick();
    now += 60_000;
    await sweeper.tick();
    expect(exhaustedWarns()).toBe(1);
    now += 15 * 60_000;
    await sweeper.tick();
    expect(exhaustedWarns()).toBe(2);
  });

  it("tick never throws", async () => {
    const { service, sweeper } = build({ oldestAgeSeconds: null, dirtyPages: 0, exhaustedPages: 0 });
    service.processBatch.mockRejectedValueOnce(new Error("db down"));
    service.dirtyStats.mockRejectedValueOnce(new Error("db down"));
    await expect(sweeper.tick()).resolves.toBeUndefined();
  });
});
