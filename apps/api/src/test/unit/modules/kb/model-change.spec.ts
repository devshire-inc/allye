import { Prisma } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { EmbedStep } from "../../../../modules/kb/search/embed.step.js";
import { KbEmbeddingStateRepository } from "../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import type { KbEmbeddingStateRow } from "../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import type { KbEmbedding } from "../../../../modules/kb/search/kb-embedder.js";
import { KbEmbeddingConfig } from "../../../../modules/kb/search/kb-embedding-config.js";
import { KB_MODEL_CHANGE_CONFIRMATIONS, KbModelChangeDetector, KbModelStateError } from "../../../../modules/kb/search/model-change.js";
import {
  KB_BACKLOG_EVERY_TICKS,
  KB_BACKLOG_RECENT_CHANGE_MS,
  KB_EMBED_PROBE_BACKOFF_MS,
  KB_EMBED_PROBE_CANDIDATE_CAP,
  KB_REENABLE_MARK_BUDGET_MS,
} from "../../../../modules/kb/search/embed.step.js";
import { KbEmbedError } from "../../../../modules/kb/search/kb-embedder.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbReindexSweeper } from "../../../../modules/kb/search/reindex.sweeper.js";

/**
 * ALY-48.3 (AC-08, D-112, D-114, C8): model-change detection from embed-step results. An in-memory
 * model of the single `kb_embedding_state` row (locked FOR UPDATE inside a fake transaction) and of the
 * batched marking sweep; a fake port that alternates models proves the marks are bounded.
 */

const A = "model-a";
const B = "model-b";
const C = "model-c";
const DIMS = 768;
const vec = (n = DIMS) => Array.from({ length: n }, () => 0.5);
const res = (model: string, dimensions = DIMS, vector = vec(dimensions)): KbEmbedding => ({ model, dimensions, vector });

function createWorld(initial: Partial<KbEmbeddingStateRow> = {}) {
  const row: KbEmbeddingStateRow & { changedAt: number } = {
    model: A, dimensions: DIMS, candidateModel: null, candidateDimensions: null, candidateCount: 0, changedAt: 0, ...initial,
  };
  const probe = { tx: 0, inTx: 0, locked: 0, writes: 0, marks: [] as Array<{ db: unknown; model: string; dimensions: number }>, txOps: [] as string[] };
  const snapshot = (): KbEmbeddingStateRow => ({
    model: row.model, dimensions: row.dimensions, candidateModel: row.candidateModel,
    candidateDimensions: row.candidateDimensions, candidateCount: row.candidateCount, changedAtMs: row.changedAt,
  });
  const stateRepo = {
    readCurrent: jest.fn(async () => snapshot()),
    lockForChange: jest.fn(async (db: unknown) => {
      expect(probe.inTx).toBe(1); // only inside the short transaction
      void db;
      probe.locked += 1;
      probe.txOps.push("lock");
      return snapshot();
    }),
    shareLockCurrent: jest.fn(async () => ({ model: row.model, dimensions: row.dimensions })),
    writeCandidate: jest.fn(async (_db: unknown, candidate: { model: string; dimensions: number } | null, count: number) => {
      probe.writes += 1;
      probe.txOps.push("candidate");
      row.candidateModel = candidate?.model ?? null;
      row.candidateDimensions = candidate?.dimensions ?? null;
      row.candidateCount = count;
    }),
    persistModel: jest.fn(async (_db: unknown, t: { model: string; dimensions: number }) => {
      probe.writes += 1;
      probe.txOps.push("persist");
      row.model = t.model;
      row.dimensions = t.dimensions;
      row.candidateModel = null;
      row.candidateDimensions = null;
      row.candidateCount = 0;
      row.changedAt += 1;
    }),
  };
  const chunks = {
    // One marking batch of the sweep: always a complete pass here.
    markPagesNeedingEmbedding: jest.fn(async (db: unknown, t: { model: string; dimensions: number }) => {
      probe.marks.push({ db, model: t.model, dimensions: t.dimensions });
      return { marked: 7, last: null as string | null, done: true };
    }),
    listCandidates: jest.fn(async () => []),
    countReembedBacklog: jest.fn(async () => 11),
    findProbeChunk: jest.fn(async () => ({ tenantId: "t1", breadcrumb: "b", text: "t" }) as { tenantId: string; breadcrumb: string; text: string } | null),
  };
  const prisma = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      probe.tx += 1;
      probe.inTx += 1;
      const before = { ...row };
      try {
        return await fn({ tx: probe.tx });
      } catch (error) {
        Object.assign(row, before);
        throw error;
      } finally {
        probe.inTx -= 1;
      }
    }),
  };
  const detector = new KbModelChangeDetector(prisma as never, stateRepo as never);
  return { row, probe, stateRepo, chunks, prisma, detector, snapshot };
}

/** An EmbedStep over the world, with a scripted port; the tick probe embeds one chunk when due. */
function createStep(w: ReturnType<typeof createWorld>, port: (i: number) => KbEmbedding) {
  let n = 0;
  const embedder = { embedQuery: jest.fn(), embedDocument: jest.fn(async () => port(++n)) };
  const settings = {
    findEmbeddingsEnabled: jest.fn(async () => true),
    reserveEmbedBudget: jest.fn(async (_t: string, wanted: number) => ({ granted: wanted, day: "2026-10-13" })),
    releaseEmbedBudget: jest.fn(async () => undefined),
  };
  const config = new KbEmbeddingConfig({ get: (k: string) => ({ KB_EMBEDDING_VERSION: "v1" } as Record<string, string>)[k] } as unknown as ConfigService);
  const step = new EmbedStep(w.prisma as never, w.chunks as never, settings as never, w.stateRepo as never, config, embedder as never, w.detector);
  const service = new ReindexService(w.prisma as never, w.chunks as never, step);
  const lockTx = { lockTx: true };
  const lock = { runExclusive: jest.fn(async (_n: string, fn: (tx: unknown) => Promise<unknown>) => fn(lockTx)) };
  const sweeper = new KbReindexSweeper(lock as never, service);
  /** One sweeper tick with nothing dirty: the marking sweep when due, then only the probe can call the port. */
  const tick = () => sweeper.runOnce();
  return { step, service, embedder, settings, tick, lockTx };
}

let warn: jest.SpyInstance;
let error: jest.SpyInstance;
let info: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
  warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
  error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
const codes = (spy: jest.SpyInstance) => spy.mock.calls.map(([, c]) => (c as { data?: { code?: string } }).data?.code);

describe("KbModelChangeDetector (AC-08, D-112, C8)", () => {
  it("needs exactly 3 consecutive results of the same new model", () => {
    expect(KB_MODEL_CHANGE_CONFIRMATIONS).toBe(3);
  });

  it("a result matching the persisted model with no candidate makes NO database call", async () => {
    const w = createWorld();
    await expect(w.detector.observe(w.snapshot(), res(A))).resolves.toMatchObject({ kind: "current" });
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
    expect(w.probe.writes).toBe(0);
  });

  it("AC-08 bounded marks: alternating the current and a new model never confirms and never marks", async () => {
    const w = createWorld();
    for (let i = 0; i < 20; i += 1) {
      const out = await w.detector.observe(w.snapshot(), res(i % 2 === 0 ? B : A));
      expect(out.kind).toBe(i % 2 === 0 ? "candidate" : "current");
      expect(w.row.candidateCount).toBe(i % 2 === 0 ? 1 : 0);
    }
    expect(w.probe.marks).toHaveLength(0);
    expect(w.row.model).toBe(A);
    expect(w.row.changedAt).toBe(0);
  });

  it("AC-08 bounded marks: alternating two NEW models restarts the candidate every time, never confirms", async () => {
    const w = createWorld();
    for (let i = 0; i < 20; i += 1) {
      const model = i % 2 === 0 ? B : C;
      await expect(w.detector.observe(w.snapshot(), res(model))).resolves.toMatchObject({ kind: "candidate" });
      expect([w.row.candidateModel, w.row.candidateCount]).toEqual([model, 1]);
    }
    expect(w.probe.marks).toHaveLength(0);
    expect(w.row.model).toBe(A);
  });

  it("AC-08: 3 x B confirms exactly once; the confirming tx only locks the row and persists (no marking inside)", async () => {
    const w = createWorld();
    await expect(w.detector.observe(w.snapshot(), res(B))).resolves.toMatchObject({ kind: "candidate" });
    await expect(w.detector.observe(w.snapshot(), res(B))).resolves.toMatchObject({ kind: "candidate" });
    expect(w.row.candidateCount).toBe(2);
    w.probe.txOps.length = 0;
    const third = await w.detector.observe(w.snapshot(), res(B));
    expect(third).toMatchObject({ kind: "confirmed", state: { model: B, dimensions: DIMS, candidateCount: 0, candidateModel: null } });
    expect(w.row).toMatchObject({ model: B, dimensions: DIMS, candidateModel: null, candidateDimensions: null, candidateCount: 0, changedAt: 1 });
    expect(w.probe.txOps).toEqual(["lock", "persist"]);
    expect(w.probe.marks).toHaveLength(0);
    expect(w.probe.locked).toBe(3);

    // more B results are now the current model: stored, no write
    for (let i = 0; i < 5; i += 1) await expect(w.detector.observe(w.snapshot(), res(B))).resolves.toMatchObject({ kind: "current" });
    expect(w.stateRepo.persistModel).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.length + warn.mock.calls.length).toBeGreaterThan(0);
    expect([...codes(warn), ...codes(info)]).toContain("KB_EMBED_MODEL_CHANGED");
  });

  it("AC-08: a result matching the persisted model resets the count (B, B, A, B, B does not confirm)", async () => {
    const w = createWorld();
    for (const m of [B, B]) await w.detector.observe(w.snapshot(), res(m));
    await expect(w.detector.observe(w.snapshot(), res(A))).resolves.toMatchObject({ kind: "current" });
    expect([w.row.candidateModel, w.row.candidateCount]).toEqual([null, 0]);
    for (const m of [B, B]) await w.detector.observe(w.snapshot(), res(m));
    expect(w.stateRepo.persistModel).not.toHaveBeenCalled();
    await expect(w.detector.observe(w.snapshot(), res(B))).resolves.toMatchObject({ kind: "confirmed" });
  });

  it("AC-08: a different new model resets the candidate to that model with count 1 (B, B, C)", async () => {
    const w = createWorld();
    for (const m of [B, B, C]) await w.detector.observe(w.snapshot(), res(m));
    expect([w.row.candidateModel, w.row.candidateDimensions, w.row.candidateCount]).toEqual([C, DIMS, 1]);
    expect(w.stateRepo.persistModel).not.toHaveBeenCalled();
  });

  it("decides on the LOCKED row, not the caller's snapshot: another instance already confirmed B -> current, no second mark", async () => {
    const w = createWorld();
    const stale = w.snapshot(); // model A
    w.row.model = B; // the other instance persisted B (and marked once)
    await expect(w.detector.observe(stale, res(B))).resolves.toMatchObject({ kind: "current", state: { model: B } });
    expect(w.probe.writes).toBe(0);
  });

  it("a stale snapshot with count 0 still resets a candidate another instance counted (count > 0 on the locked row)", async () => {
    const w = createWorld();
    const snap = w.snapshot();
    w.row.candidateModel = B;
    w.row.candidateDimensions = DIMS;
    w.row.candidateCount = 2;
    // the caller's snapshot says count 0: the fast path skips the DB; the next tick's fresh read sees it
    await w.detector.observe(snap, res(A));
    expect(w.row.candidateCount).toBe(2);
    await w.detector.observe(w.snapshot(), res(A));
    expect(w.row.candidateCount).toBe(0);
  });

  it("a database error of the detector (lock timeout) is tagged KbModelStateError and rolls back", async () => {
    const w = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 2 });
    w.stateRepo.persistModel.mockRejectedValueOnce(Object.assign(new Error("lock"), { code: "P2010", meta: { code: "55P03" } }));
    const err = await w.detector.observe(w.snapshot(), res(B)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KbModelStateError);
    expect((err as KbModelStateError).code).toBe("P2010");
    expect(w.row).toMatchObject({ model: A, candidateModel: B, candidateCount: 2 });
  });

  it("a missing state row counts nothing", async () => {
    const w = createWorld();
    w.stateRepo.lockForChange.mockResolvedValueOnce(null as never);
    await expect(w.detector.observe(w.snapshot(), res(B))).resolves.toEqual({ kind: "missing" });
    expect(w.probe.writes).toBe(0);
  });
});

describe("EmbedStep.classify is the single seam to the detector (AC-08)", () => {
  it("candidate and confirming results are never stored; after confirmation the new model is stored (next tick)", async () => {
    const w = createWorld();
    const { step } = createStep(w, () => res(B));
    step.beginTick();
    await expect(step.classify(res(B))).resolves.toBe("pending");
    step.beginTick();
    await expect(step.classify(res(B))).resolves.toBe("pending");
    expect(step.sweepPending()).toBe(true); // the startup sweep of this process is still due
    step.sweepCompleted();
    step.beginTick();
    await expect(step.classify(res(B))).resolves.toBe("pending"); // the confirming result itself is not stored
    expect(step.sweepPending()).toBe(true); // the confirmation makes the batched marking sweep due
    step.beginTick();
    await expect(step.classify(res(B))).resolves.toBe("store");
    await expect(step.classify(res(A))).resolves.toBe("pending"); // A is now the candidate
    expect(w.stateRepo.persistModel).toHaveBeenCalledTimes(1);
  });

  it("a non-768 result is rejected before the detector and never counted", async () => {
    const w = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 2 });
    const { step } = createStep(w, () => res(B));
    const observe = jest.spyOn(w.detector, "observe");
    step.beginTick();
    await expect(step.classify(res(B, 1536))).resolves.toBe("reject_dimension");
    await expect(step.classify(res(B, DIMS, vec(10)))).resolves.toBe("reject_dimension");
    expect(observe).not.toHaveBeenCalled();
    expect(w.row.candidateCount).toBe(2);
  });

  it("a 768 vector whose float4 norm underflows or overflows is rejected before the detector", async () => {
    const w = createWorld();
    const { step } = createStep(w, () => res(B));
    step.beginTick();
    await expect(step.classify(res(A, DIMS, vec().map(() => 1e-25)))).resolves.toBe("reject_dimension");
    await expect(step.classify(res(A, DIMS, vec().map((x, i) => (i === 0 ? 3.5e38 : x))))).resolves.toBe("reject_dimension");
    await expect(step.classify(res(A))).resolves.toBe("store");
  });

  it("a matching result after candidates resets the persisted count once; further matches make no write", async () => {
    const w = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 2 });
    const { step } = createStep(w, () => res(A));
    step.beginTick();
    await expect(step.classify(res(A))).resolves.toBe("store");
    expect(w.row.candidateCount).toBe(0);
    const writes = w.probe.writes;
    for (let i = 0; i < 5; i += 1) await expect(step.classify(res(A))).resolves.toBe("store");
    expect(w.probe.writes).toBe(writes);
    expect(w.prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("ticks: bounded time to confirm and bounded marks with a fake port (AC-08, C8)", () => {
  const markCalls = (w: ReturnType<typeof createWorld>) => w.probe.marks.length;

  it("a port that always answers B confirms in exactly 3 ticks (start probe, then one probe per tick while a candidate exists); the sweep marks once for B", async () => {
    const w = createWorld();
    const s = createStep(w, () => res(B));
    await s.tick(); // startup sweep (A), process start probe -> candidate 1
    expect(markCalls(w)).toBe(1);
    expect(w.row.candidateCount).toBe(1);
    await s.tick(); // candidate exists -> probe -> 2
    expect(w.row.candidateCount).toBe(2);
    await s.tick(); // 3 -> confirmed (short tx), the sweep becomes due
    expect(w.row.model).toBe(B);
    expect(markCalls(w)).toBe(1);
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(3);
    await s.tick(); // the batched sweep marks for B, under the sweeper lock
    expect(markCalls(w)).toBe(2);
    expect(w.probe.marks[1]).toEqual({ db: s.lockTx, model: B, dimensions: DIMS });
    for (let i = 0; i < 5; i += 1) await s.tick(); // no candidate, not the first tick: no probe, no mark
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(3);
    expect(markCalls(w)).toBe(2);
    expect(codes(warn)).toContain("KB_EMBED_MODEL_CANDIDATE");
    expect(codes(warn)).toContain("KB_EMBED_MODEL_CHANGED");
  });

  it("a port alternating A and B over many ticks never confirms and never marks beyond the startup sweep", async () => {
    const w = createWorld();
    const s = createStep(w, (i) => res(i % 2 === 1 ? B : A));
    for (let i = 0; i < 30; i += 1) await s.tick();
    expect(markCalls(w)).toBe(1); // the startup sweep only
    expect(w.row.model).toBe(A);
    expect(w.stateRepo.persistModel).not.toHaveBeenCalled();
    // the probe stops as soon as the current model answers (count back to 0)
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(2);
  });

  it("a port answering 1536 dims never counts: rejected with a logged error, nothing persisted, no extra mark", async () => {
    const w = createWorld();
    const s = createStep(w, () => res(B, 1536));
    for (let i = 0; i < 5; i += 1) await s.tick();
    expect(w.row).toMatchObject({ model: A, candidateModel: null, candidateCount: 0 });
    expect(markCalls(w)).toBe(1);
    expect(codes(error)).toContain("KB_EMBED_DIMENSION_REJECTED");
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(1);
  });

  it("the probe respects the budget and does nothing without a probe chunk", async () => {
    const w = createWorld();
    const s = createStep(w, () => res(B));
    s.settings.reserveEmbedBudget.mockResolvedValueOnce({ granted: 0, day: null } as never);
    await s.tick();
    expect(s.embedder.embedDocument).not.toHaveBeenCalled();
    w.chunks.findProbeChunk.mockResolvedValueOnce(null);
    await s.tick();
    expect(s.embedder.embedDocument).not.toHaveBeenCalled();
  });

  it("medic: a failing port over 40 ticks (1/min) with a counted candidate: at most one probe call per KB_EMBED_PROBE_BACKOFF_MS", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 1 });
    const s = createStep(w, () => {
      throw new KbEmbedError("unavailable");
    });
    for (let i = 0; i < 40; i += 1) {
      await s.tick();
      now += 60_000;
    }
    // ticks at minutes 0..39, backoff 15 min: probes at 0, 15, 30
    expect(KB_EMBED_PROBE_BACKOFF_MS).toBe(15 * 60_000);
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(3);
    expect(w.row.candidateCount).toBe(1); // a failure counts nothing
  });

  it("medic: the start probe is spent by any sent call (a failed first probe is not repeated on the next tick)", async () => {
    const w = createWorld();
    const s = createStep(w, () => {
      throw new KbEmbedError("unavailable");
    });
    await s.tick();
    await s.tick();
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(1);
  });

  it("a busy model state during the probe stops the tick, counts nothing and backs the probe off", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 1 });
    const s = createStep(w, () => res(B));
    w.stateRepo.lockForChange.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "P2028" }));
    await s.tick();
    expect(w.row.candidateCount).toBe(1);
    expect(codes(warn)).toContain("P2028");
    now += 60_000;
    await s.tick(); // backed off: no probe
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(1);
    now += KB_EMBED_PROBE_BACKOFF_MS;
    await s.tick(); // after the backoff the probe counts again
    expect(w.row.candidateCount).toBe(2);
  });

  it("a port alternating two NEW models: the probe stops after KB_EMBED_PROBE_CANDIDATE_CAP candidate answers, then backs off (12 calls in 40 ticks)", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const s = createStep(w, (i) => res(i % 2 === 1 ? B : C));
    for (let i = 0; i < 40; i += 1) {
      await s.tick();
      now += 60_000;
    }
    expect(KB_EMBED_PROBE_CANDIDATE_CAP).toBe(6);
    // minutes 0-5: 6 candidate answers -> backoff 15 min -> minutes 20-25: 6 more -> backoff until minute 40
    expect(s.embedder.embedDocument).toHaveBeenCalledTimes(12);
    expect(w.stateRepo.persistModel).not.toHaveBeenCalled();
    expect(w.probe.marks).toHaveLength(1); // the startup sweep only
  });

  it("a failing probe read backs the probe off and consumes the start probe", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const s = createStep(w, () => res(A));
    w.chunks.findProbeChunk.mockRejectedValueOnce(Object.assign(new Error("canceling statement due to statement timeout"), { code: "P2010" }));
    await s.tick();
    expect(codes(warn)).toContain("P2010");
    now += KB_EMBED_PROBE_BACKOFF_MS;
    await s.tick(); // no candidate and the start probe is spent: nothing
    expect(w.chunks.findProbeChunk).toHaveBeenCalledTimes(1);
    expect(s.embedder.embedDocument).not.toHaveBeenCalled();

    const w2 = createWorld({ candidateModel: B, candidateDimensions: DIMS, candidateCount: 1 });
    const s2 = createStep(w2, () => res(B));
    w2.chunks.findProbeChunk.mockRejectedValueOnce(new Error("down"));
    await s2.tick();
    now += 60_000;
    await s2.tick(); // a candidate is counted, but the probe is backed off
    expect(w2.chunks.findProbeChunk).toHaveBeenCalledTimes(1);
    now += KB_EMBED_PROBE_BACKOFF_MS;
    await s2.tick();
    expect(s2.embedder.embedDocument).toHaveBeenCalledTimes(1);
  });

  it("two instances: A confirms the change, B makes its marking sweep due from the newer changed_at in its tick snapshot", async () => {
    const w = createWorld();
    const a = createStep(w, () => res(B));
    const b = createStep(w, () => {
      throw new KbEmbedError("unavailable"); // B never sees a result of its own
    });
    await b.tick(); // B: startup sweep (model A)
    await a.tick(); // A: startup sweep, start probe -> candidate 1
    await a.tick(); // 2
    await a.tick(); // 3 -> confirmed by A
    expect(w.row.model).toBe(B);
    await a.tick(); // A's sweep for B
    const forB = () => w.probe.marks.filter((m) => m.model === B);
    expect(forB().map((m) => m.db)).toEqual([a.lockTx]);
    await b.tick(); // B's snapshot shows changed_at newer than its last pass: due
    expect(b.step.sweepPending()).toBe(true);
    await b.tick(); // B sweeps for B (idempotent marking), under its lock
    expect(forB().map((m) => m.db)).toEqual([a.lockTx, b.lockTx]);
    await b.tick();
    await a.tick();
    expect(forB()).toHaveLength(2); // once per instance per confirmed change
  });

  it("the re-enable marking stops after KB_REENABLE_MARK_BUDGET_MS and makes the sweeper's pass due", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const s = createStep(w, () => res(A));
    s.step.sweepCompleted();
    let n = 0;
    w.chunks.markPagesNeedingEmbedding.mockImplementation(async () => {
      now += 10_000;
      n += 1;
      return { marked: 500, last: `p-${n}`, done: false };
    });
    await expect(s.step.markPagesNeedingEmbedding(undefined, "t1")).resolves.toBe(1000);
    expect(KB_REENABLE_MARK_BUDGET_MS).toBe(20_000);
    expect(w.chunks.markPagesNeedingEmbedding).toHaveBeenCalledTimes(2);
    expect(s.step.sweepPending()).toBe(true);
  });

  it("the backlog is counted every tick while useful, otherwise every KB_BACKLOG_EVERY_TICKS; a failure logs KB_EMBED_BACKLOG_UNAVAILABLE", async () => {
    let now = 9_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const w = createWorld();
    const s = createStep(w, () => res(A));
    s.step.beginTick();
    // sweep due (startup): useful
    for (let i = 0; i < 3; i += 1) await expect(s.step.reembedBacklog()).resolves.toBe(11);
    s.step.sweepCompleted(); // nothing useful any more (changed_at = 0, no candidate)
    const counted: number[] = [];
    for (let i = 1; i <= 31; i += 1) if ((await s.step.reembedBacklog()) !== null) counted.push(i);
    expect(KB_BACKLOG_EVERY_TICKS).toBe(15);
    expect(counted).toEqual([15, 30]); // the skip counter started at the last count
    // within KB_BACKLOG_RECENT_CHANGE_MS of changed_at: every tick again
    w.row.changedAt = now - KB_BACKLOG_RECENT_CHANGE_MS + 60_000;
    s.step.beginTick();
    for (let i = 0; i < 3; i += 1) await expect(s.step.reembedBacklog()).resolves.toBe(11);
    w.chunks.countReembedBacklog.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "P2010" }));
    await expect(s.step.reembedBacklog()).resolves.toBeNull();
    expect(codes(warn)).toContain("KB_EMBED_BACKLOG_UNAVAILABLE");
  });
});

describe("SQL of the model-change state (C8)", () => {
  function recorder(rows: unknown[] = []) {
    const log: Array<{ sql: string; values: unknown[] }> = [];
    const take = (ret: unknown) => async (q: Prisma.Sql) => {
      log.push({ sql: q.text.replace(/\s+/g, " "), values: q.values });
      return ret;
    };
    return { log, db: { $queryRaw: jest.fn(take(rows)), $executeRaw: jest.fn(take(1)) } };
  }

  it("lockForChange bounds the lock wait and reads the single row FOR UPDATE (casts ::int)", async () => {
    const { log, db } = recorder([{ model: A, dimensions: 768, candidate_model: B, candidate_dimensions: 768, candidate_count: 2 }]);
    const out = await new KbEmbeddingStateRepository({} as never).lockForChange(db as never);
    expect(out).toEqual({ model: A, dimensions: 768, candidateModel: B, candidateDimensions: 768, candidateCount: 2, changedAtMs: null });
    expect(log[0].sql).toContain("lock_timeout");
    expect(log[1].sql).toContain("statement_timeout");
    const select = log.find((l) => l.sql.includes("FROM kb_embedding_state"))!;
    expect(select.sql).toContain("WHERE id = 1 FOR UPDATE");
    expect(select.sql).toContain("candidate_count::int");
  });

  it("writeCandidate and persistModel update the single row; persistModel resets the candidate and sets changed_at", async () => {
    const { log, db } = recorder();
    const repo = new KbEmbeddingStateRepository({} as never);
    await repo.writeCandidate(db as never, { model: B, dimensions: 768 }, 2);
    await repo.writeCandidate(db as never, null, 0);
    await repo.persistModel(db as never, { model: B, dimensions: 768 });
    expect(log.every((l) => l.sql.includes("UPDATE kb_embedding_state") && l.sql.includes("WHERE id = 1"))).toBe(true);
    expect(log[0].values).toEqual(expect.arrayContaining([B, 768, 2]));
    expect(log[2].sql).toMatch(/candidate_model = NULL.*candidate_dimensions = NULL.*candidate_count = 0.*changed_at =/);
    expect(log[2].values).toEqual(expect.arrayContaining([B, 768]));
  });

  it("findProbeChunk bounds the statement time and reads ONE live chunk in primary-key order (current revision, enabled tenants)", async () => {
    const { KbChunksRepository } = await import("../../../../modules/kb/search/infrastructure/kb-chunks.repository.js");
    const { log, db } = recorder([{ tenant_id: "t1", breadcrumb: "b", text: "x" }]);
    await expect(new KbChunksRepository().findProbeChunk(db as never)).resolves.toEqual({ tenantId: "t1", breadcrumb: "b", text: "x" });
    expect(log).toHaveLength(2);
    expect(log[0].sql).toContain("statement_timeout");
    expect(log[1].sql).toContain("p.deleted_at IS NULL AND c.page_revision = p.revision");
    expect(log[1].sql).toContain("s.embeddings_enabled = false");
    expect(log[1].sql).toContain("ORDER BY c.id LIMIT 1");
    expect(log[1].sql).not.toContain("embedding IS NULL"); // no unindexed needs-embedding read
    const none = recorder([]);
    await expect(new KbChunksRepository().findProbeChunk(none.db as never)).resolves.toBeNull();
  });

  it("shareLockCurrent reads the persisted model FOR SHARE", async () => {
    const { log, db } = recorder([{ model: B, dimensions: 768 }]);
    await expect(new KbEmbeddingStateRepository({} as never).shareLockCurrent(db as never)).resolves.toEqual({ model: B, dimensions: 768 });
    expect(log[0].sql).toContain("FROM kb_embedding_state WHERE id = 1 FOR SHARE");
  });
});
