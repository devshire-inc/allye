import { LoggerService } from "../../../../../common/logging/logger.service.js";
import { PurgeContributorRegistry } from "../../../../../modules/kb/purge/purge-contributor.js";
import { builtinPurgeContributors } from "../../../../../modules/kb/trash/builtin-purge-contributors.js";
import {
  KB_PURGE_BACKOFF_MAX_ENTRIES,
  KB_PURGE_MAX_BUSY_PER_SPACE,
  KB_PURGE_MAX_SKIP_IDS,
  KB_PURGE_ATTEMPTS_PER_TICK,
  KB_PURGE_MAX_BACKOFF_TICKS,
  KB_PURGE_MIN_SLICE,
  KB_PURGE_PAGES_PER_BATCH,
  KB_PURGE_RUNS_PER_TICK,
  KB_PURGE_SWEEPER_LOCK,
  KbPurgeSweeper,
} from "../../../../../modules/kb/trash/purge.sweeper.js";

/** Scripted repository: every method records its call in `calls`, in order. */
function build(
  script: {
    roots?: Array<{ id: string; tenantId: string; spaceId: string } | null>;
    spaces?: Array<{ id: string; tenantId: string } | null>;
    spaceLock?: boolean[];
    pageLock?: boolean[];
    expired?: boolean[];
    spaceExpired?: boolean[];
    slice?: string[][];
    spaceSlice?: string[][];
    deleted?: number[];
    spaceHasPages?: boolean[];
    lockHeld?: boolean;
    config?: unknown;
  } = {},
) {
  const calls: string[] = [];
  const next = <T>(list: T[] | undefined, fallback: T): T => (list && list.length > 0 ? (list.shift() as T) : fallback);
  const tx = { __tx: true };
  const repo: Record<string, jest.Mock> = {
    setLockTimeout: jest.fn(async (_tx: unknown, v: string) => calls.push(`lockTimeout:${v}`)),
    nextExpiredRoot: jest.fn(async (_tx: unknown, a: { retentionDays: number; skip: string[] }) => {
      calls.push(`nextRoot:${a.retentionDays}:${a.skip.join(",")}`);
      return next(script.roots, null);
    }),
    tryLockSpaceTree: jest.fn(async () => (calls.push("tryLockSpace"), next(script.spaceLock, true))),
    tryLockPage: jest.fn(async () => (calls.push("tryLockPage"), next(script.pageLock, true))),
    isExpiredTrashed: jest.fn(async () => (calls.push("isExpired"), next(script.expired, true))),
    collectSubtreeSlice: jest.fn(async () => (calls.push("slice"), next(script.slice, ["p1", "p2"]))),
    enablePurgeFlag: jest.fn(async () => calls.push("purgeFlag")),
    deletePages: jest.fn(async (_tx: unknown, a: { ids: string[] }) => (calls.push("deletePages"), next(script.deleted, a.ids.length))),
    nextExpiredSpace: jest.fn(async (_tx: unknown, a: { skip: string[] }) => {
      calls.push(`nextSpace:${a.skip.join(",")}`);
      return next(script.spaces, null);
    }),
    isExpiredSpace: jest.fn(async () => (calls.push("isExpiredSpace"), next(script.spaceExpired, true))),
    collectSpaceSlice: jest.fn(async () => (calls.push("spaceSlice"), next(script.spaceSlice, ["x1"]))),
    spaceHasPages: jest.fn(async () => (calls.push("hasPages"), next(script.spaceHasPages, false))),
    releaseSpaceReferences: jest.fn(async () => calls.push("releaseRefs")),
    deleteSpace: jest.fn(async () => (calls.push("deleteSpace"), true)),
  };
  const lock = {
    runExclusive: jest.fn(async (name: string, fn: (tx: unknown) => Promise<unknown>, opts?: { timeoutMs?: number }) => {
      calls.push(`lock:${name}`);
      if (script.lockHeld) return null;
      const out = await fn(tx);
      calls.push("commit");
      void opts;
      return out;
    }),
  };
  const registry = new PurgeContributorRegistry();
  const contributorCalls: string[] = [];
  const mk = (name: string, withAfter = false, failAfter = false) =>
    registry.register({
      name,
      purge: jest.fn(async (_tx: unknown, ids: readonly string[]) => {
        calls.push(`contrib:${name}:${ids.join(",")}`);
        contributorCalls.push(name);
      }),
      ...(withAfter
        ? {
            afterCommit: jest.fn(async (ids: readonly string[]) => {
              calls.push(`after:${name}:${ids.join(",")}`);
              if (failAfter) throw Object.assign(new Error("storage down"), { code: "STORAGE_DOWN" });
            }),
          }
        : {}),
    });
  mk("versions");
  mk("attachments", true, false);
  const config = { get: jest.fn(() => script.config) };
  const sweeper = new KbPurgeSweeper(lock as never, repo as never, registry, config as never);
  return { sweeper, repo, lock, calls, registry, config, mk, contributorCalls };
}

const ROOT = { id: "root-1", tenantId: "t1", spaceId: "s1" };

describe("KbPurgeSweeper.purgeNextRoot (AC-24, D-15)", () => {
  it("purges one slice in order: bounded lock timeout, pick, space lock, page lock, re-read, slice, flag, contributors, delete, afterCommit", async () => {
    const w = build({ roots: [ROOT], slice: [["c1", "c2", "root-1"]] });
    const out = await w.sweeper.purgeNextRoot();
    expect(out).toEqual({ kind: "purged", id: "root-1", pages: 3, spaceDeleted: false });
    expect(w.calls).toEqual([
      `lock:${KB_PURGE_SWEEPER_LOCK}`,
      "lockTimeout:2s",
      "nextRoot:30:",
      "tryLockSpace",
      "tryLockPage",
      "isExpired",
      "slice",
      "purgeFlag",
      "contrib:versions:c1,c2,root-1",
      "contrib:attachments:c1,c2,root-1",
      "deletePages",
      "commit",
      "after:attachments:c1,c2,root-1",
    ]);
    expect(w.repo.collectSubtreeSlice).toHaveBeenCalledWith(expect.anything(), {
      tenantId: "t1",
      spaceId: "s1",
      rootId: "root-1",
      limit: KB_PURGE_PAGES_PER_BATCH,
    });
    expect(w.repo.deletePages).toHaveBeenCalledWith(expect.anything(), {
      tenantId: "t1",
      spaceId: "s1",
      ids: ["c1", "c2", "root-1"],
      trashedOnly: true,
    });
  });

  it("sets the kb.purge flag only when it purges (never on an idle, busy or stale run)", async () => {
    const idle = build({ roots: [null] });
    expect(await idle.sweeper.purgeNextRoot()).toEqual({ kind: "idle" });
    const busy = build({ roots: [ROOT], pageLock: [false] });
    await busy.sweeper.purgeNextRoot();
    const stale = build({ roots: [ROOT], expired: [false] });
    await stale.sweeper.purgeNextRoot();
    for (const w of [idle, busy, stale]) expect(w.repo.enablePurgeFlag).not.toHaveBeenCalled();
  });

  it("skips when a tree write or a restore holds the space lock or the page lock (restore wins)", async () => {
    const spaceBusy = build({ roots: [ROOT], spaceLock: [false] });
    await expect(spaceBusy.sweeper.purgeNextRoot()).resolves.toEqual({ kind: "busy", id: "root-1", spaceId: "s1" });
    expect(spaceBusy.repo.tryLockPage).not.toHaveBeenCalled();
    const pageBusy = build({ roots: [ROOT], pageLock: [false] });
    await expect(pageBusy.sweeper.purgeNextRoot()).resolves.toEqual({ kind: "busy", id: "root-1", spaceId: "s1" });
    for (const w of [spaceBusy, pageBusy]) {
      expect(w.repo.collectSubtreeSlice).not.toHaveBeenCalled();
      expect(w.repo.deletePages).not.toHaveBeenCalled();
      expect(w.contributorCalls).toEqual([]);
    }
  });

  it("a restore that committed before the locks leaves the page live: nothing is purged", async () => {
    const w = build({ roots: [ROOT], expired: [false] });
    await expect(w.sweeper.purgeNextRoot()).resolves.toEqual({ kind: "stale", id: "root-1", spaceId: "s1" });
    expect(w.repo.deletePages).not.toHaveBeenCalled();
    expect(w.contributorCalls).toEqual([]);
  });

  it("returns null when another instance holds the sweeper lock", async () => {
    const w = build({ lockHeld: true });
    await expect(w.sweeper.purgeNextRoot()).resolves.toBeNull();
    expect(w.repo.nextExpiredRoot).not.toHaveBeenCalled();
  });

  it("a short delete count rolls the batch back (failed outcome, no afterCommit)", async () => {
    const w = build({ roots: [ROOT], slice: [["a", "b"]], deleted: [1] });
    const out = await w.sweeper.purgeNextRoot();
    expect(out).toEqual({ kind: "failed", id: "root-1", code: "KB_PURGE_COUNT_MISMATCH" });
    expect(w.calls.some((c) => c.startsWith("after:"))).toBe(false);
    expect(w.calls).not.toContain("commit");
  });

  it("a contributor failure fails only that candidate (rolled back, reported by code)", async () => {
    const w = build({ roots: [ROOT] });
    w.registry.register({
      name: "boom",
      purge: async () => {
        throw Object.assign(new Error("fk"), { code: "P2010", meta: { code: "23503" } });
      },
    });
    const out = await w.sweeper.purgeNextRoot();
    expect(out).toEqual({ kind: "failed", id: "root-1", code: "23503" });
    expect(w.repo.deletePages).not.toHaveBeenCalled();
  });

  it("a failing afterCommit never undoes the purge and logs the code only", async () => {
    const w = build({ roots: [ROOT], slice: [["a"]] });
    w.mk("storage", true, true);
    const log = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    try {
      await expect(w.sweeper.purgeNextRoot()).resolves.toMatchObject({ kind: "purged", pages: 1 });
      expect(JSON.stringify(log.mock.calls)).toContain("AFTER_COMMIT_STORAGE_DOWN");
      expect(JSON.stringify(log.mock.calls)).not.toContain('"a"');
    } finally {
      log.mockRestore();
    }
  });

  it("reads the retention from config at call time: default 30, configured value, invalid ignored", async () => {
    const dflt = build({ roots: [null] });
    await dflt.sweeper.purgeNextRoot();
    expect(dflt.calls).toContain("nextRoot:30:");
    const set = build({ roots: [null], config: "7" });
    await set.sweeper.purgeNextRoot();
    expect(set.calls).toContain("nextRoot:7:");
    expect(set.config.get).toHaveBeenCalledWith("KB_TRASH_RETENTION_DAYS");
    const bad = build({ roots: [null], config: "0" });
    expect(bad.sweeper.retentionDays()).toBe(30);
  });
});

describe("KbPurgeSweeper.purgeNextSpace (AC-04, D-20, D-127)", () => {
  it("purges the pages of the space, and the space row only when none is left", async () => {
    const w = build({ spaces: [{ id: "sp1", tenantId: "t1" }], spaceSlice: [["a", "b"]], spaceHasPages: [true] });
    expect(await w.sweeper.purgeNextSpace()).toEqual({ kind: "purged", id: "sp1", pages: 2, spaceDeleted: false });
    expect(w.repo.deleteSpace).not.toHaveBeenCalled();
    expect(w.repo.deletePages).toHaveBeenCalledWith(expect.anything(), { tenantId: "t1", spaceId: "sp1", ids: ["a", "b"], trashedOnly: false });

    const last = build({ spaces: [{ id: "sp1", tenantId: "t1" }], spaceSlice: [["a"]], spaceHasPages: [false] });
    expect(await last.sweeper.purgeNextSpace()).toEqual({ kind: "purged", id: "sp1", pages: 1, spaceDeleted: true });
    expect(last.calls.slice(-6, -1)).toEqual(["hasPages", "purgeFlag", "releaseRefs", "deleteSpace", "commit"]);
  });

  it("an empty space is deleted at once; a restored project (not expired anymore) is left alone", async () => {
    const empty = build({ spaces: [{ id: "sp1", tenantId: "t1" }], spaceSlice: [[]], spaceHasPages: [false] });
    expect(await empty.sweeper.purgeNextSpace()).toEqual({ kind: "purged", id: "sp1", pages: 0, spaceDeleted: true });
    expect(empty.repo.deletePages).not.toHaveBeenCalled();
    const back = build({ spaces: [{ id: "sp1", tenantId: "t1" }], spaceExpired: [false] });
    expect(await back.sweeper.purgeNextSpace()).toEqual({ kind: "stale", id: "sp1" });
    expect(back.repo.collectSpaceSlice).not.toHaveBeenCalled();
    expect(back.repo.deleteSpace).not.toHaveBeenCalled();
  });

  it("skips a space whose tree lock is held", async () => {
    const w = build({ spaces: [{ id: "sp1", tenantId: "t1" }], spaceLock: [false] });
    expect(await w.sweeper.purgeNextSpace()).toEqual({ kind: "busy", id: "sp1" });
    expect(w.repo.deletePages).not.toHaveBeenCalled();
  });
});

describe("KbPurgeSweeper.runOnce / tick (bounded, NFR-05)", () => {
  it("drains roots until idle, then spaces, passing the skip lists, and counts only", async () => {
    const w = build({
      roots: [ROOT, { id: "root-2", tenantId: "t1", spaceId: "s1" }, { id: "root-3", tenantId: "t2", spaceId: "s9" }, null],
      pageLock: [true, false, true],
      spaces: [{ id: "sp1", tenantId: "t1" }, null],
      spaceHasPages: [false],
    });
    const summary = await w.sweeper.runOnce();
    expect(summary).toEqual({ runs: 5, lockHeld: false, pages: 2 + 2 + 1, roots: 2, spaces: 1, skipped: 1, failed: 0, failureCodes: {} });
    const nextRootCalls = w.calls.filter((c) => c.startsWith("nextRoot:"));
    expect(nextRootCalls).toEqual([
      "nextRoot:30:",
      "nextRoot:30:",
      "nextRoot:30:root-2",
      "nextRoot:30:root-2",
      "nextRoot:30:root-2",
    ]);
  });

  it("is bounded per tick: at most KB_PURGE_RUNS_PER_TICK exclusive transactions", async () => {
    const roots = Array.from({ length: KB_PURGE_RUNS_PER_TICK + 20 }, (_, i) => ({ id: `r${i}`, tenantId: "t1", spaceId: "s1" }));
    const w = build({ roots });
    const summary = await w.sweeper.runOnce();
    expect(summary.runs).toBe(KB_PURGE_RUNS_PER_TICK);
    expect(w.lock.runExclusive).toHaveBeenCalledTimes(KB_PURGE_RUNS_PER_TICK);
  });

  it("a failing root is skipped and the others still run; a failure before any pick stops the tick", async () => {
    const w = build({ roots: [ROOT, { id: "root-2", tenantId: "t1", spaceId: "s1" }, null], deleted: [1, 2] });
    const log = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    try {
      const summary = await w.sweeper.runOnce();
      expect(summary).toMatchObject({ failed: 1, roots: 1, failureCodes: { KB_PURGE_COUNT_MISMATCH: 1 } });
      expect(JSON.stringify(log.mock.calls)).toContain("KB_PURGE_COUNT_MISMATCH");
    } finally {
      log.mockRestore();
    }
    const down = build();
    (down.lock.runExclusive as jest.Mock).mockRejectedValue(Object.assign(new Error("db down"), { code: "ECONNREFUSED" }));
    const summary = await down.sweeper.runOnce();
    expect(summary).toMatchObject({ runs: 1, failed: 1 });
  });

  it("stops quietly when another instance holds the sweeper lock", async () => {
    const w = build({ lockHeld: true });
    expect(await w.sweeper.runOnce()).toMatchObject({ runs: 1, pages: 0, failed: 0 });
  });

  it("tick is a @Cron, never throws and logs counts only", async () => {
    expect(Reflect.getMetadata("SCHEDULE_CRON_OPTIONS", KbPurgeSweeper.prototype.tick)?.cronTime).toBe("*/15 * * * *");
    const w = build({ roots: [ROOT, null], slice: [["secret-id-1"]] });
    const info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    try {
      await expect(w.sweeper.tick()).resolves.toBeUndefined();
      expect(info).toHaveBeenCalledWith("kb purge sweeper run", expect.objectContaining({ data: expect.objectContaining({ pages: 1, roots: 1 }) }));
      expect(JSON.stringify(info.mock.calls)).not.toContain("secret-id-1");
    } finally {
      info.mockRestore();
    }
    const boom = build();
    jest.spyOn(boom.sweeper, "runOnce").mockRejectedValue(new Error("x"));
    await expect(boom.sweeper.tick()).resolves.toBeUndefined();
  });
});

describe("KbPurgeSweeper back-off and starvation", () => {
  const quiet = () => jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);

  it("50 permanently failing roots do not starve a healthy younger root in the same tick", async () => {
    const bad = Array.from({ length: 50 }, (_, i) => ({ id: `bad-${i}`, tenantId: "t1", spaceId: "s1" }));
    const roots = [...bad, { id: "good", tenantId: "t1", spaceId: "s1" }, null];
    const slice = [...bad.map((b) => [b.id]), ["good"]];
    const w = build({ roots, slice });
    w.registry.register({
      name: "boom",
      purge: async (_tx, ids) => {
        if (ids[0].startsWith("bad-")) throw Object.assign(new Error("fk"), { code: "P2010", meta: { code: "23503" } });
      },
    });
    const log = quiet();
    try {
      const summary = await w.sweeper.runOnce();
      expect(summary).toMatchObject({ failed: 50, roots: 1, pages: 1, failureCodes: { "23503": 50 } });
      expect(summary.runs).toBe(52); // 50 failures, the healthy root, then the idle run
      expect(summary.runs).toBeLessThan(KB_PURGE_ATTEMPTS_PER_TICK);
    } finally {
      log.mockRestore();
    }
  });

  it("a failing root is skipped for 2^failures ticks, then retried with a halved slice (500, 250, 125 ... min 25)", async () => {
    const roots: Array<typeof ROOT | null> = [ROOT, null];
    const w = build({ roots, deleted: [0, 0] });
    const log = quiet();
    const limits = () => w.repo.collectSubtreeSlice.mock.calls.map((c) => (c[1] as { limit: number }).limit);
    const nextRootArgs = () => w.calls.filter((c) => c.startsWith("nextRoot:"));
    try {
      await w.sweeper.runOnce(); // tick 1: fails (1st failure), back off 2 ticks
      expect(limits()).toEqual([500]);
      await w.sweeper.runOnce(); // tick 2: skipped through the skip list
      expect(nextRootArgs()[nextRootArgs().length - 1]).toBe("nextRoot:30:root-1");
      roots.push(ROOT, null);
      await w.sweeper.runOnce(); // tick 3: retried with 250, fails again (back off 4 ticks)
      expect(limits()).toEqual([500, 250]);
      for (let i = 0; i < 3; i++) await w.sweeper.runOnce(); // ticks 4 to 6: still backed off
      expect(nextRootArgs().slice(-3)).toEqual(["nextRoot:30:root-1", "nextRoot:30:root-1", "nextRoot:30:root-1"]);
      roots.push(ROOT, null);
      await w.sweeper.runOnce(); // tick 7: 125 and now it succeeds
      expect(limits()).toEqual([500, 250, 125]);
      expect(w.repo.deletePages).toHaveBeenCalledTimes(3);
    } finally {
      log.mockRestore();
    }
    expect(KB_PURGE_MIN_SLICE).toBe(25);
    expect(KB_PURGE_MAX_BACKOFF_TICKS).toBe(96);
  });

  it("a successful purge clears the back-off of the candidate", async () => {
    const roots: Array<typeof ROOT | null> = [ROOT, null, ROOT, null];
    const w = build({ roots, deleted: [0] });
    const log = quiet();
    try {
      await w.sweeper.runOnce(); // fails
      await w.sweeper.runOnce(); // backed off
      await w.sweeper.runOnce(); // tick 3: purges with 250
      await w.sweeper.runOnce();
      const limits = w.repo.collectSubtreeSlice.mock.calls.map((c) => (c[1] as { limit: number }).limit);
      expect(limits).toEqual([500, 250]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("KbPurgeSweeper scope, busy spaces and back-off bounds", () => {
  const quiet = () => jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);

  it("passes the optional tenant scope to the pick queries and nothing by default", async () => {
    const w = build({ roots: [null], spaces: [null] });
    await w.sweeper.runOnce();
    expect(w.repo.nextExpiredRoot.mock.calls[0][1]).not.toHaveProperty("tenantIds");
    expect(w.repo.nextExpiredSpace.mock.calls[0][1]).not.toHaveProperty("tenantIds");
    const scoped = build({ roots: [null], spaces: [null] });
    await scoped.sweeper.runOnce({ tenantIds: ["t9"] });
    expect(scoped.repo.nextExpiredRoot.mock.calls[0][1]).toMatchObject({ tenantIds: ["t9"] });
    expect(scoped.repo.nextExpiredSpace.mock.calls[0][1]).toMatchObject({ tenantIds: ["t9"] });
  });

  it("a null from the sweeper lock is reported as lockHeld (nothing attempted)", async () => {
    const w = build({ lockHeld: true });
    expect(await w.sweeper.runOnce()).toMatchObject({ lockHeld: true, runs: 1, pages: 0 });
  });

  it("a busy or stale root takes its whole space out of the rest of the tick", async () => {
    const roots = [
      { id: "a1", tenantId: "t1", spaceId: "sp-a" },
      { id: "b1", tenantId: "t1", spaceId: "sp-b" },
      null,
    ];
    const w = build({ roots, spaceLock: [false, true] });
    await w.sweeper.runOnce();
    const calls = w.repo.nextExpiredRoot.mock.calls.map((c) => c[1] as { skipSpaces?: string[] });
    expect(calls[0].skipSpaces ?? []).toEqual([]);
    expect(calls[1].skipSpaces).toEqual(["sp-a"]);
    expect(calls[2].skipSpaces).toEqual(["sp-a"]);
  });

  it("more than 3 busy outcomes of one space end the root phase of the tick", async () => {
    // the fake ignores the skip list, so the same space keeps coming back busy: the tick must stop
    const roots = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, tenantId: "t1", spaceId: "sp-a" }));
    const w = build({ roots, spaceLock: Array.from({ length: 10 }, () => false) });
    const summary = await w.sweeper.runOnce();
    expect(summary.skipped).toBe(KB_PURGE_MAX_BUSY_PER_SPACE + 1);
    expect(summary.runs).toBe(KB_PURGE_MAX_BUSY_PER_SPACE + 1);
  });

  it("sends at most KB_PURGE_MAX_SKIP_IDS ids to the pick, only the not-yet-due ones", async () => {
    const roots: Array<{ id: string; tenantId: string; spaceId: string } | null> = [];
    const fail = Array.from({ length: 12 }, () => 0);
    const w = build({ roots, deleted: fail });
    const log = quiet();
    try {
      for (let i = 0; i < 12; i++) roots.push({ id: `r${i}`, tenantId: "t1", spaceId: `s${i}` });
      roots.push(null);
      await w.sweeper.runOnce(); // 12 failures recorded, all backed off
      roots.push(null);
      await w.sweeper.runOnce();
      const lastSkip = (w.repo.nextExpiredRoot.mock.calls.at(-1)![1] as { skip: string[] }).skip;
      expect(lastSkip.length).toBeLessThanOrEqual(KB_PURGE_MAX_SKIP_IDS);
      expect(lastSkip).toHaveLength(12);
      expect(w.sweeper.backoffSize()).toBe(12);
    } finally {
      log.mockRestore();
    }
  });

  it("the back-off map is capped: the entry due soonest is evicted", async () => {
    expect(KB_PURGE_BACKOFF_MAX_ENTRIES).toBe(5_000);
    const w = build();
    const sweeper = w.sweeper as unknown as {
      backoff: Map<string, { failures: number; retryAtTick: number; slice: number }>;
      recordFailure(id: string): void;
      tickNo: number;
    };
    for (let i = 0; i < KB_PURGE_BACKOFF_MAX_ENTRIES; i++) {
      sweeper.backoff.set(`id-${i}`, { failures: 1, retryAtTick: 1000 + i, slice: 250 });
    }
    sweeper.backoff.set("soonest", { failures: 1, retryAtTick: 1, slice: 250 });
    sweeper.backoff.delete("id-0");
    expect(sweeper.backoff.size).toBe(KB_PURGE_BACKOFF_MAX_ENTRIES);
    sweeper.recordFailure("brand-new");
    expect(sweeper.backoff.size).toBe(KB_PURGE_BACKOFF_MAX_ENTRIES);
    expect(sweeper.backoff.has("soonest")).toBe(false);
    expect(sweeper.backoff.has("brand-new")).toBe(true);
    // an existing entry is updated in place, nothing is evicted
    sweeper.recordFailure("id-5");
    expect(sweeper.backoff.size).toBe(KB_PURGE_BACKOFF_MAX_ENTRIES);
  });

  it("does not oscillate: a FULL slice keeps the halved size, only a short slice (candidate gone) resets it", async () => {
    const roots: Array<typeof ROOT | null> = [ROOT, null];
    const slice = [["a"]];
    const w = build({ roots, deleted: [0], slice });
    const log = quiet();
    const limits = () => w.repo.collectSubtreeSlice.mock.calls.map((c) => (c[1] as { limit: number }).limit);
    const entry = () =>
      (w.sweeper as unknown as { backoff: Map<string, { failures: number; slice: number }> }).backoff.get("root-1");
    try {
      await w.sweeper.runOnce(); // tick 1: fails, slice becomes 250, due at tick 3
      expect(entry()).toMatchObject({ failures: 1, slice: 250 });
      await w.sweeper.runOnce(); // tick 2: backed off
      // tick 3: purges a FULL slice of 250 rows: the entry stays with slice 250, failures step down
      roots.push(ROOT, null);
      slice.push(Array.from({ length: 250 }, (_, i) => `p${i}`));
      await w.sweeper.runOnce();
      expect(limits()).toEqual([500, 250]);
      expect(entry()).toMatchObject({ failures: 0, slice: 250 });
      // tick 4: a short slice (candidate gone) clears the entry
      roots.push(ROOT, null);
      slice.push(["last"]);
      await w.sweeper.runOnce();
      expect(limits()).toEqual([500, 250, 250]);
      expect(entry()).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });

  it("a stale outcome drops the back-off entry of that id", async () => {
    const roots: Array<typeof ROOT | null> = [ROOT, null];
    const w = build({ roots, deleted: [0], expired: [true, false] });
    const log = quiet();
    try {
      await w.sweeper.runOnce();
      const map = (w.sweeper as unknown as { backoff: Map<string, unknown> }).backoff;
      expect(map.has("root-1")).toBe(true);
      roots.push(ROOT, null);
      await w.sweeper.runOnce(); // tick 2 is still backed off, tick 3 sees it stale
      await w.sweeper.runOnce();
      expect(map.has("root-1")).toBe(false);
    } finally {
      log.mockRestore();
    }
  });
});

describe("KbPurgeSweeper and orphaned personal spaces (D-127, task notes)", () => {
  it("picks by TRASHED page only and never by space: live pages are untouched, an expired trashed page is purged; only project spaces age out", async () => {
    const { KbTrashRepository } = await import("../../../../../modules/kb/trash/kb-trash.repository.js");
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
    const repo = new KbTrashRepository({} as never);
    await repo.nextExpiredRoot(tx as never, { retentionDays: 30, skip: [] });
    const rootSql = String((tx.$queryRaw.mock.calls[0][0] as { text: string }).text);
    expect(rootSql).toContain("p.deleted_at IS NOT NULL");
    expect(rootSql).not.toMatch(/kb_spaces|orphaned_at|owner_user_id/);
    await repo.deletePages(tx as never, { tenantId: "t", spaceId: "s", ids: ["a"], trashedOnly: true });
    expect(String((tx.$executeRaw.mock.calls[0][0] as { text: string }).text)).toContain("deleted_at IS NOT NULL");
    await repo.nextExpiredSpace(tx as never, { retentionDays: 30, skip: [] });
    const spaceSql = String((tx.$queryRaw.mock.calls[1][0] as { text: string }).text);
    expect(spaceSql).toContain("s.kind = 'project'");
  });
});

describe("builtin purge contributors (AC-24)", () => {
  it("are versions, revisions, links, chunks and migration-refs, in that order, idempotent and page scoped", async () => {
    const contributors = builtinPurgeContributors();
    expect(contributors.map((c) => c.name)).toEqual(["versions", "revisions", "links", "chunks", "migration-refs"]);
    const tx = { $executeRaw: jest.fn(async () => 0) };
    for (const c of contributors) {
      await c.purge(tx as never, ["p1", "p2"]);
      await c.purge(tx as never, []);
    }
    const statements = tx.$executeRaw.mock.calls.map((c) => String((c as unknown[])[0] && ((c as unknown[])[0] as { text: string }).text).replace(/\s+/g, " "));
    expect(statements).toHaveLength(5);
    expect(statements[0]).toContain('DELETE FROM "kb_page_versions" WHERE "page_id" = ANY($1::text[])');
    expect(statements[1]).toContain('DELETE FROM "kb_page_revisions"');
    expect(statements[2]).toContain('"source_page_id" = ANY($1::text[]) OR "target_page_id" = ANY($2::text[])');
    expect(statements[3]).toContain('DELETE FROM "kb_chunks"');
    expect(statements[4]).toContain('UPDATE "kb_migration_items" SET "page_id" = NULL WHERE "page_id" = ANY($1::text[])');
  });
});
