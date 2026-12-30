import { KB_STAGING_TOKEN_MAX_LIFETIME_MS } from "../../../../modules/kb/attachments/attachment-config.js";
import { extractAttachmentIds } from "../../../../modules/kb/content-guard/attachment-refs.js";
import { KbOrphanCandidate, KbSweepCandidate } from "../../../../modules/kb/attachments/attachments.repository.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import {
  KB_ORPHAN_AGE_SECONDS,
  KB_ORPHAN_BATCH,
  KB_ORPHAN_DOCUMENTS_PER_TICK,
  KB_ORPHAN_MAX_VERSIONS_PER_PAGE,
  KB_ORPHAN_SCAN_BATCH,
  KB_ORPHAN_SCAN_PER_TICK,
  KB_ORPHAN_MAX_BATCHES_PER_PHASE,
  KB_ORPHAN_SWEEPER_LOCK,
  KB_PENDING_OBJECT_AGE_SECONDS,
  KB_PENDING_ROW_AGE_SECONDS,
  KB_READY_STAGING_MAX_AGE_SECONDS,
  KB_READY_STAGING_MIN_AGE_SECONDS,
  KbAttachmentOrphanSweeper,
} from "../../../../modules/kb/attachments/orphans.sweeper.js";
import { FakeStorage, Trace } from "./attachments/fakes.js";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const P1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
let n = 0;
const id = () => `cccccccc-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const cand = (over: Partial<KbSweepCandidate> = {}): KbSweepCandidate => ({ id: id(), tenantId: T1, pageId: P1, rowExpired: false, ...over });

const orphan = (over: Partial<KbOrphanCandidate> = {}): KbOrphanCandidate => ({
  id: id(), tenantId: T1, pageId: P1, createdAtText: "2026-01-01 00:00:00.000", ...over,
});

interface PageScript {
  current: string | null;
  versions?: string[];
}

function build(
  script: {
    pending?: KbSweepCandidate[][];
    ready?: KbSweepCandidate[][];
    orphans?: KbOrphanCandidate[][];
    pages?: Record<string, PageScript>;
    held?: boolean;
    heldAfter?: number;
    extractFails?: boolean;
  } = {},
) {
  const trace: Trace = { events: [], inTx: false };
  const storage = new FakeStorage(trace);
  const calls: string[] = [];
  const params: Record<string, any> = { pending: [], ready: [], orphans: [], deleteExpired: [] };
  const queue = { pending: [...(script.pending ?? [])], ready: [...(script.ready ?? [])], orphans: [...(script.orphans ?? [])] };
  const repo = {
    pickPendingForSweep: jest.fn(async (_tx: unknown, p: unknown) => (params.pending.push(p), queue.pending.shift() ?? [])),
    deleteExpiredPending: jest.fn(async (_tx: unknown, p: { rows: Array<{ id: string }> }) => (params.deleteExpired.push(p), p.rows.map((r) => r.id))),
    pickReadyForStagingSweep: jest.fn(async (_tx: unknown, p: unknown) => (params.ready.push(p), queue.ready.shift() ?? [])),
    pickOrphanCandidates: jest.fn(async (_tx: unknown, p: unknown) => (params.orphans.push(p), queue.orphans.shift() ?? [])),
    deleteOrphanRows: jest.fn(async (_tx: unknown, p: { rows: Array<{ id: string; tenantId: string }> }) => {
      params.deleteOrphans = (params.deleteOrphans ?? []).concat([p]);
      return p.rows.map((r) => ({ id: r.id, tenantId: r.tenantId, pageId: pageOf.get(r.id) ?? P1 }));
    }),
    loadPageContent: jest.fn(async (_t: string, pageId: string) => script.pages?.[pageId]?.current ?? (script.pages ? null : "")),
    listVersionContents: jest.fn(async (_t: string, pageId: string, i: { afterVersion: number; limit: number }) => {
      const all = script.pages?.[pageId]?.versions ?? [];
      return all.map((contentMd, n) => ({ version: n + 1, contentMd })).filter((v) => v.version > i.afterVersion).slice(0, i.limit);
    }),
  };
  const pageOf = new Map<string, string>();
  for (const batch of script.orphans ?? []) for (const c of batch) pageOf.set(c.id, c.pageId);
  const gate = {
    extractAttachmentIdsBackground: jest.fn(async (text: string) => {
      if (script.extractFails) throw new Error("pool unavailable secret.pdf");
      return extractAttachmentIds(text);
    }),
  };
  let locks = 0;
  const lock = {
    runExclusive: jest.fn(async (name: string, fn: (tx: unknown) => Promise<unknown>) => {
      calls.push(`lock:${name}`);
      locks += 1;
      if (script.held && locks > (script.heldAfter ?? 0)) return null;
      trace.inTx = true;
      try {
        return await fn({});
      } finally {
        trace.inTx = false;
      }
    }),
  };
  const sweeper = new KbAttachmentOrphanSweeper(lock as never, repo as never, storage, gate as never);
  return { sweeper, repo, lock, storage, trace, params, calls, gate };
}

describe("attachment orphan sweeper (AC-33)", () => {
  it("pins the ages: objects at 1 h, rows at the 2 h token lifetime, ready staging window 1-3 h, orphans 30 days", () => {
    expect(KB_PENDING_OBJECT_AGE_SECONDS).toBe(3600);
    expect(KB_PENDING_ROW_AGE_SECONDS).toBe(KB_STAGING_TOKEN_MAX_LIFETIME_MS / 1000);
    expect(KB_PENDING_ROW_AGE_SECONDS).toBe(7200);
    expect(KB_READY_STAGING_MIN_AGE_SECONDS).toBe(3600);
    expect(KB_READY_STAGING_MAX_AGE_SECONDS).toBe(3 * 3600);
    expect(KB_ORPHAN_AGE_SECONDS).toBe(30 * 86400);
  });

  it("pending: objects of every picked row go at 1 h, the ROW is deleted only when it is past the token lifetime", async () => {
    const young = cand({ rowExpired: false });
    const old = cand({ rowExpired: true, tenantId: T2, pageId: P2 });
    const { sweeper, storage, params, repo } = build({ pending: [[young, old]] });
    const summary = await sweeper.runOnce();
    expect(summary).toMatchObject({ pendingObjects: 2, pendingRows: 1, failedRemovals: 0, lockHeld: false });
    // each row's objects come from ITS OWN tenant and page
    expect(storage.objects.size).toBe(0);
    expect(repo.deleteExpiredPending).toHaveBeenCalledTimes(1);
    expect(params.deleteExpired[0]).toEqual({ rows: [old], rowAgeSeconds: 7200 });
    expect(params.pending[0]).toMatchObject({ after: "", limit: KB_ORPHAN_BATCH, objectAgeSeconds: 3600, rowAgeSeconds: 7200 });
  });

  it("removes the derived staging AND ready keys with the prefix asserted of the row's tenant and page", async () => {
    const row = cand({ tenantId: T2, pageId: P2, rowExpired: true });
    const { sweeper, storage } = build({ pending: [[row]] });
    const removed: string[][] = [];
    const original = (storage as any).doRemove.bind(storage);
    (storage as any).doRemove = async (keys: string[]) => {
      removed.push([...keys]);
      return original(keys);
    };
    await sweeper.runOnce();
    expect(removed).toEqual([
      [kbObjectKey({ tenantId: T2, pageId: P2 }, "staging", row.id), kbObjectKey({ tenantId: T2, pageId: P2 }, "ready", row.id)],
    ]);
  });

  it("a row whose object removal failed is NOT deleted (its key stays derivable) and the failure is counted; others proceed", async () => {
    const bad = cand({ rowExpired: true });
    const good = cand({ rowExpired: true });
    const { sweeper, storage, params } = build({ pending: [[bad, good]] });
    let call = 0;
    (storage as any).doRemove = async () => {
      call += 1;
      if (call === 1) throw new Error("boom");
    };
    const summary = await sweeper.runOnce();
    expect(summary).toMatchObject({ pendingObjects: 1, pendingRows: 1, failedRemovals: 1 });
    expect(params.deleteExpired[0].rows.map((r: { id: string }) => r.id)).toEqual([good.id]);
  });

  it("never touches storage inside a transaction", async () => {
    const { sweeper, trace } = build({
      pending: [[cand({ rowExpired: true })]],
      ready: [[cand()]],
      orphans: [[orphan()]],
    });
    await sweeper.runOnce();
    expect(trace.events.filter((e) => e.startsWith("storage:"))).not.toHaveLength(0);
    expect(trace.events.filter((e) => e.includes("IN_TX"))).toEqual([]);
  });

  it("ready rows: only the derived staging key is removed again, never the ready object", async () => {
    const row = cand();
    const { sweeper, storage, params } = build({ ready: [[row]] });
    const ready = kbObjectKey({ tenantId: T1, pageId: P1 }, "ready", row.id);
    storage.put(ready, new Uint8Array([9]));
    storage.put(kbObjectKey({ tenantId: T1, pageId: P1 }, "staging", row.id), new Uint8Array([1]));
    const summary = await sweeper.runOnce();
    expect(summary.stagingRechecked).toBe(1);
    expect(storage.objects.has(ready)).toBe(true);
    expect(storage.objects.size).toBe(1);
    expect(params.ready[0]).toMatchObject({ minAgeSeconds: 3600, maxAgeSeconds: 10800, limit: KB_ORPHAN_BATCH });
  });

  describe("30-day orphans: references are decided by the guard's extractor, not by SQL", () => {
    const ref = (att: string, how = "image") => (how === "image" ? `![x](kb-attachment:${att})` : `[f](kb-attachment:${att})`);
    const run = async (candidate: KbOrphanCandidate, page: PageScript, over: Record<string, unknown> = {}) => {
      const s = build({ orphans: [[candidate]], pages: { [candidate.pageId]: page }, ...over });
      const summary = await s.sweeper.runOnce();
      return { ...s, summary, deleted: summary.orphans === 1 };
    };

    it("an attachment no content mentions is deleted, objects removed after the commit, own tenant and page only", async () => {
      const row = orphan({ tenantId: T2, pageId: P2 });
      const s = build({ orphans: [[row]], pages: { [P2]: { current: "hello", versions: ["older"] } } });
      const scope = { tenantId: T2, pageId: P2 };
      s.storage.put(kbObjectKey(scope, "ready", row.id), new Uint8Array([1]));
      s.storage.put(kbObjectKey(scope, "staging", row.id), new Uint8Array([2]));
      const other = kbObjectKey({ tenantId: T1, pageId: P1 }, "ready", row.id);
      s.storage.put(other, new Uint8Array([3]));
      const summary = await s.sweeper.runOnce();
      expect(summary.orphans).toBe(1);
      expect([...s.storage.objects.keys()]).toEqual([other]);
      expect(s.params.orphans[0]).toMatchObject({ limit: KB_ORPHAN_SCAN_BATCH, ageSeconds: 30 * 86400, after: null });
      expect(s.params.deleteOrphans[0].ageSeconds).toBe(30 * 86400);
    });

    it.each([
      ["plain image reference in the current content", (a: string) => ({ current: ref(a) })],
      ["plain link reference", (a: string) => ({ current: ref(a, "link") })],
      ["upper case id", (a: string) => ({ current: ref(a.toUpperCase()) })],
      ["percent-encoded hyphen in the id", (a: string) => ({ current: `![x](kb-attachment:${a.replace(/-/g, "%2D")})` })],
      ["percent-encoded hyphen in the scheme", (a: string) => ({ current: `![x](kb%2Dattachment:${a})` })],
      ["double percent-encoding", (a: string) => ({ current: `![x](kb-attachment:${a.replace(/-/g, "%252D")})` })],
      ["embedded tab and space inside the id", (a: string) => ({ current: `![x](kb-attachment:${a.slice(0, 8)}%09${a.slice(8, 13)}%20${a.slice(13)})` })],
      ["only an OLD version references it", (a: string) => ({ current: "now clean", versions: ["v1", ref(a), "v3"] })],
      ["only the open session version references it", (a: string) => ({ current: "removed yesterday", versions: ["a", "b", ref(a, "link")] })],
    ])("keeps the attachment: %s", async (_name, make) => {
      const row = orphan();
      const { deleted, repo } = await run(row, make(row.id));
      expect(deleted).toBe(false);
      expect(repo.deleteOrphanRows).not.toHaveBeenCalled();
    });

    it("a reference in ANOTHER page does not protect (only the page's own content and versions are read)", async () => {
      const row = orphan({ pageId: P1 });
      const s = build({
        orphans: [[row]],
        pages: { [P1]: { current: "clean" }, [P2]: { current: ref(row.id) } },
      });
      const summary = await s.sweeper.runOnce();
      expect(summary.orphans).toBe(1);
      expect(s.repo.loadPageContent).toHaveBeenCalledTimes(1);
      expect(s.repo.loadPageContent.mock.calls[0]).toEqual([T1, P1]);
    });

    it("fails closed: an extraction failure keeps the row, a vanished page keeps it, more versions than the cap keep it", async () => {
      const failing = await run(orphan(), { current: "clean" }, { extractFails: true });
      expect(failing.deleted).toBe(false);
      const vanished = build({ orphans: [[orphan()]], pages: {} });
      expect((await vanished.sweeper.runOnce()).orphans).toBe(0);
      const many = Array.from({ length: KB_ORPHAN_MAX_VERSIONS_PER_PAGE + 1 }, () => "clean");
      const big = await run(orphan(), { current: "clean", versions: many });
      expect(big.deleted).toBe(false);
    });

    it("an extractor failure is logged by code only (no text, no ids)", async () => {
      const { LoggerService } = await import("../../../../common/logging/logger.service.js");
      const err = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined as never);
      await run(orphan(), { current: "SECRET BODY" }, { extractFails: true });
      const text = JSON.stringify(err.mock.calls);
      expect(text).toContain("REFERENCE_SCAN_");
      expect(text).not.toMatch(/SECRET|secret\.pdf|cccccccc/);
      err.mockRestore();
    });

    it("references are computed ONCE per page of a batch: the page and its versions are read a single time", async () => {
      const a = orphan();
      const b = orphan();
      const c = orphan();
      const s = build({ orphans: [[a, b, c]], pages: { [P1]: { current: ref(b.id), versions: ["x", ref(c.id)] } } });
      const summary = await s.sweeper.runOnce();
      expect(summary.orphans).toBe(1); // only a
      expect(s.repo.loadPageContent).toHaveBeenCalledTimes(1);
      expect(s.repo.listVersionContents).toHaveBeenCalledTimes(1);
      expect(s.gate.extractAttachmentIdsBackground).toHaveBeenCalledTimes(3);
      expect(s.params.deleteOrphans[0].rows.map((r: { id: string }) => r.id)).toEqual([a.id]);
    });

    it("the cursor persists across ticks (keyset on created_at and id) and resets at the end of a pass", async () => {
      const first = Array.from({ length: KB_ORPHAN_SCAN_BATCH }, (_, i) => orphan({ createdAtText: `2026-01-01 00:00:00.${String(i).padStart(3, "0")}` }));
      const s = build({
        orphans: Array.from({ length: 6 }, () => first.map((c) => ({ ...c, id: id() }))),
        pages: { [P1]: { current: "x" } },
      });
      await s.sweeper.runOnce();
      // 500 scanned per tick: five batches of 100, then the tick stops
      expect(s.repo.pickOrphanCandidates).toHaveBeenCalledTimes(KB_ORPHAN_SCAN_PER_TICK / KB_ORPHAN_SCAN_BATCH);
      const lastSeen = s.params.orphans[4].after;
      expect(lastSeen).not.toBeNull();
      // the next tick resumes after the last decided candidate (the 6th batch is still queued)
      await s.sweeper.runOnce();
      expect(s.params.orphans[5].after).toEqual(expect.objectContaining({ createdAt: expect.any(String), id: expect.any(String) }));
      // a short batch ends the pass: the following tick starts over
      await s.sweeper.runOnce();
      expect(s.params.orphans[s.params.orphans.length - 1].after).toBeNull();
    });

    it("the per-tick document budget stops the tick; the undecided candidates stay for the next one", async () => {
      const pages: Record<string, PageScript> = {};
      const rows: KbOrphanCandidate[] = [];
      for (let i = 0; i < KB_ORPHAN_DOCUMENTS_PER_TICK + 20; i += 1) {
        const pageId = `dddddddd-0000-4000-8000-${String(i).padStart(12, "0")}`;
        pages[pageId] = { current: "clean" };
        rows.push(orphan({ pageId, createdAtText: `2026-01-01 00:00:${String(i % 60).padStart(2, "0")}.000` }));
      }
      const batches = [];
      for (let i = 0; i < rows.length; i += KB_ORPHAN_SCAN_BATCH) batches.push(rows.slice(i, i + KB_ORPHAN_SCAN_BATCH));
      const s = build({ orphans: batches, pages });
      const summary = await s.sweeper.runOnce();
      expect(s.gate.extractAttachmentIdsBackground).toHaveBeenCalledTimes(KB_ORPHAN_DOCUMENTS_PER_TICK);
      expect(summary.orphans).toBe(KB_ORPHAN_DOCUMENTS_PER_TICK);
    });
  });

  it("batches are bounded: a full batch continues with the keyset cursor up to the per-phase cap, then stops", async () => {
    const batch = () => Array.from({ length: KB_ORPHAN_BATCH }, () => cand());
    const pending = Array.from({ length: KB_ORPHAN_MAX_BATCHES_PER_PHASE + 3 }, batch);
    const { sweeper, repo, params } = build({ pending });
    await sweeper.runOnce();
    expect(repo.pickPendingForSweep).toHaveBeenCalledTimes(KB_ORPHAN_MAX_BATCHES_PER_PHASE);
    // the cursor moves to the last id of the previous batch
    expect(params.pending[1].after).toBe(pending[0][KB_ORPHAN_BATCH - 1].id);
    // a short batch ends the phase
    const short = build({ pending: [[cand()]] });
    await short.sweeper.runOnce();
    expect(short.repo.pickPendingForSweep).toHaveBeenCalledTimes(1);
  });

  it("every batch runs inside the named sweeper lock; a held lock stops the run without removing anything", async () => {
    const free = build({ pending: [[cand({ rowExpired: true })]], orphans: [[orphan()]] });
    await free.sweeper.runOnce();
    expect(new Set(free.calls)).toEqual(new Set([`lock:${KB_ORPHAN_SWEEPER_LOCK}`]));
    const held = build({ held: true, pending: [[cand()]] });
    const summary = await held.sweeper.runOnce();
    expect(summary).toMatchObject({ lockHeld: true, pendingObjects: 0, pendingRows: 0, orphans: 0 });
    expect(held.repo.pickReadyForStagingSweep).not.toHaveBeenCalled();
    expect(held.repo.pickOrphanCandidates).not.toHaveBeenCalled();
    expect(held.storage.objects.size).toBe(0);
    expect(held.trace.events.filter((e) => e.startsWith("storage:"))).toEqual([]);
  });

  it("tenant scope: `tenantIds` reaches every query; undefined is the global sweep", async () => {
    const scoped = build();
    await scoped.sweeper.runOnce({ tenantIds: [T1] });
    expect(scoped.params.pending[0].tenantIds).toEqual([T1]);
    expect(scoped.params.ready[0].tenantIds).toEqual([T1]);
    expect(scoped.params.orphans[0].tenantIds).toEqual([T1]);
    const global = build();
    await global.sweeper.runOnce();
    expect("tenantIds" in global.params.pending[0]).toBe(false);
  });

  it("a failing phase is logged by code and does not stop the others; tick never throws", async () => {
    const s = build({ ready: [[cand()]] });
    s.repo.pickPendingForSweep.mockRejectedValueOnce(Object.assign(new Error("secret filename.pdf"), { code: "P2028" }));
    const summary = await s.sweeper.runOnce();
    expect(summary.stagingRechecked).toBe(1);
    s.repo.pickOrphanCandidates.mockRejectedValue(new Error("down"));
    await expect(s.sweeper.tick()).resolves.toBeUndefined();
  });

  it("log lines carry counts, ids and codes only", async () => {
    const { LoggerService } = await import("../../../../common/logging/logger.service.js");
    const info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined as never);
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined as never);
    const s = build({ pending: [[cand({ rowExpired: true })]] });
    (s.storage as any).doRemove = async () => {
      throw new Error("kb/tenant/page/ready/secret-key.pdf");
    };
    await s.sweeper.tick();
    const text = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(text).toContain("ATTACHMENT_OBJECTS_ORPHANED");
    expect(text).not.toMatch(/secret-key|kb\/tenant|\.pdf|staging\/|ready\//);
    info.mockRestore();
    warn.mockRestore();
  });
});
