import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../../../../common/logging/logger.service.js";
import {
  closeIdleBatch,
  KB_SESSION_SWEEPER_BATCH,
  KB_SESSION_SWEEPER_LOCK,
  KbSessionSweeper,
} from "../../../../../modules/kb/versions/kb-session-sweeper.js";
import { IDLE_WINDOW_MS } from "../../../../../modules/kb/versions/kb-versions.service.js";

interface Row { id: string; tenantId: string; pageId: string; lastSaveAt: number; closedAt: number | null; pageGone?: boolean }

/** Models the SQL: list idle open rows, lock the page, close only if still open and idle. */
function fakeRepo(rows: Row[], clock = { now: 1_000_000_000 }) {
  const events: string[] = [];
  return {
    clock,
    events,
    listIdleSessions: jest.fn(async (_tx: unknown, a: { idleMs: number; limit: number; now?: Date }) => {
      const now = a.now ? a.now.getTime() : clock.now;
      return rows
        .filter((r) => r.closedAt === null && r.lastSaveAt < now - a.idleMs)
        .sort((x, y) => x.lastSaveAt - y.lastSaveAt)
        .slice(0, a.limit)
        .map((r) => ({ id: r.id, tenantId: r.tenantId, pageId: r.pageId }));
    }),
    lockPageRow: jest.fn(async (_tx: unknown, _t: string, pageId: string) => {
      events.push(`lock:${pageId}`);
      return !rows.find((r) => r.pageId === pageId)?.pageGone;
    }),
    closeIdleSession: jest.fn(async (_tx: unknown, a: { id: string; idleMs: number; now?: Date }) => {
      const now = a.now ? a.now.getTime() : clock.now;
      const r = rows.find((x) => x.id === a.id)!;
      if (r.closedAt !== null || !(r.lastSaveAt < now - a.idleMs)) return false;
      r.closedAt = Math.min(r.lastSaveAt, now);
      events.push(`close:${r.id}`);
      return true;
    }),
  };
}

const tx = { $executeRaw: jest.fn(async () => 1) };

describe("closeIdleBatch (AC-04, AC-08)", () => {
  const mk = (n: number, lastSaveAt: number): Row[] =>
    Array.from({ length: n }, (_, i) => ({ id: `v${i}`, tenantId: "t", pageId: `p${i}`, lastSaveAt: lastSaveAt + i, closedAt: null }));

  it("closes only rows idle for more than the window, at their last save, and marks pages dirty", async () => {
    const clock = { now: 10_000_000 };
    const rows: Row[] = [
      { id: "idle", tenantId: "t", pageId: "p1", lastSaveAt: clock.now - IDLE_WINDOW_MS - 1, closedAt: null },
      { id: "fresh", tenantId: "t", pageId: "p2", lastSaveAt: clock.now - IDLE_WINDOW_MS, closedAt: null },
    ];
    const repo = fakeRepo(rows, clock);
    const n = await closeIdleBatch(tx as never, repo as never);
    expect(n).toBe(1);
    expect(rows[0].closedAt).toBe(rows[0].lastSaveAt);
    expect(rows[1].closedAt).toBeNull();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("is bounded to 200 rows per call and idempotent", async () => {
    const rows = mk(450, 1);
    const repo = fakeRepo(rows);
    expect(KB_SESSION_SWEEPER_BATCH).toBe(200);
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(200);
    expect(rows.filter((r) => r.closedAt !== null)).toHaveLength(200);
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(200);
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(50);
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(0);
  });

  it("skips a row a save refreshed while the sweeper waited for the page lock (race with a save)", async () => {
    const rows = mk(1, 1);
    const repo = fakeRepo(rows);
    repo.lockPageRow.mockImplementationOnce(async () => {
      rows[0].lastSaveAt = repo.clock.now; // the save won the lock and moved last_save_at
      return true;
    });
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(0);
    expect(rows[0].closedAt).toBeNull();
  });

  it("skips a row another transaction already closed and a purged page", async () => {
    const rows = mk(2, 1);
    rows[1].pageGone = true;
    const repo = fakeRepo(rows);
    repo.lockPageRow.mockImplementationOnce(async () => {
      rows[0].closedAt = 5; // a save closed the session and inserted n+1
      return true;
    });
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(0);
  });

  it("skips a page whose lock a writer holds (SKIP LOCKED) and closes it on the next tick", async () => {
    const rows = mk(2, 1);
    const repo = fakeRepo(rows);
    repo.lockPageRow.mockImplementationOnce(async () => false); // first candidate: page locked by a save
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(1);
    expect(rows[0].closedAt).toBeNull();
    expect(rows[1].closedAt).not.toBeNull();
    expect(await closeIdleBatch(tx as never, repo as never)).toBe(1); // next tick picks it up
    expect(rows[0].closedAt).not.toBeNull();
  });

  it("does not look at spaces or projects, so archived projects keep closing (AC-04)", async () => {
    const rows = mk(1, 1);
    const repo = fakeRepo(rows);
    await closeIdleBatch(tx as never, repo as never);
    expect(Object.keys(repo).sort()).toEqual(["clock", "closeIdleSession", "events", "listIdleSessions", "lockPageRow"]);
    expect(rows[0].closedAt).not.toBeNull();
  });

  it("accepts an explicit clock", async () => {
    const rows = mk(1, 1_000);
    const repo = fakeRepo(rows, { now: 0 });
    expect(await closeIdleBatch(tx as never, repo as never, new Date(1_000 + IDLE_WINDOW_MS + 1))).toBe(1);
  });
});

describe("KbSessionSweeper wrapper", () => {
  const lockFor = (fn: (name: string) => unknown) => ({
    runExclusive: jest.fn(async (name: string, run: (t: unknown) => Promise<number>, o?: { timeoutMs?: number }) => {
      const out = fn(name);
      if (out === null) return null;
      return run(tx);
    }),
  });

  it("runs under the named exclusive lock with a 30 s timeout", async () => {
    const rows: Row[] = [{ id: "v", tenantId: "t", pageId: "p", lastSaveAt: 1, closedAt: null }];
    const lock = lockFor(() => true);
    const sweeper = new KbSessionSweeper(lock as never, fakeRepo(rows) as never);
    expect(await sweeper.closeIdleSessions()).toBe(1);
    expect(lock.runExclusive).toHaveBeenCalledWith(KB_SESSION_SWEEPER_LOCK, expect.any(Function), { timeoutMs: 30_000 });
    expect(KB_SESSION_SWEEPER_LOCK).toBe("kb-session-close");
  });

  it("returns null when another instance holds the lock", async () => {
    const sweeper = new KbSessionSweeper(lockFor(() => null) as never, fakeRepo([]) as never);
    expect(await sweeper.closeIdleSessions()).toBeNull();
  });

  it("is scheduled at most every 60 seconds", () => {
    const meta = Reflect.getMetadata("SCHEDULE_CRON_OPTIONS", KbSessionSweeper.prototype.tick);
    expect(meta?.cronTime).toBe("*/1 * * * *");
    void Cron;
  });

  it("tick drains full batches, never throws and logs codes only", async () => {
    const rows: Row[] = Array.from({ length: 250 }, (_, i) => ({ id: `v${i}`, tenantId: "t", pageId: `p${i}`, lastSaveAt: i + 1, closedAt: null }));
    const sweeper = new KbSessionSweeper(lockFor(() => true) as never, fakeRepo(rows) as never);
    await sweeper.tick();
    expect(rows.every((r) => r.closedAt !== null)).toBe(true);

    const boom = Object.assign(new Error("secret page title leaked"), { code: "P2010" });
    const failing = new KbSessionSweeper({ runExclusive: jest.fn(async () => { throw boom; }) } as never, fakeRepo([]) as never);
    const spy = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    await expect(failing.tick()).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(spy.mock.calls)).not.toContain("secret page title");
    expect(spy.mock.calls[0][1]).toMatchObject({ data: { code: "P2010" } });
    spy.mockRestore();
  });
});
