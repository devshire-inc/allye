import "reflect-metadata";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { LivePushRepository } from "../../../../modules/live/infrastructure/live-push.repository.js";
import type { LiveRequestRow, OpenLimitsSnapshot } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import { LivePushController } from "../../../../modules/live/push/push.controller.js";
import { LIVE_PUSH_CIRCUIT_TRIP_METRIC, LIVE_PUSH_RETENTION_SECONDS, LIVE_PUSH_WINDOW_SECONDS, LIVE_UNSEEN_EXPIRY_METRIC } from "../../../../modules/live/push/push-window.js";
import { LivePushService, buildPushPayload } from "../../../../modules/live/push/push.service.js";
import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import {
  LIVE_PRESENCE_WINDOW_MS,
  LIVE_PUSH_WINDOW_SECONDS as SERVICE_REEXPORT,
  LiveRequestsService,
  type LiveRequestPrincipal,
} from "../../../../modules/live/requests/requests.service.js";
import { LiveRequestsSweeper } from "../../../../modules/live/requests/requests.sweeper.js";
import { LIVE_WIRE_SHAPES, wireShapeViolations } from "../../../../modules/live/requests/requests.types.js";
import type { OpenRequestDto } from "../../../../modules/live/requests/dto/open-request.dto.js";

/**
 * ALY-274.4 (AC-08, AC-09, AC-12, AC-15, BR-03, BR-04, D-02, D-12), live side. No database and no wall-clock assertion: ages are
 * numbers handed to an in-memory repository, time in the wait loop is an injected fake clock, and the SQL contract is read from the
 * statement the repository builds.
 */

const DAY = 24 * 60 * 60;
const RUN = "11111111-1111-4111-8111-111111111111";
const REQ = "22222222-2222-4222-8222-222222222222";
const USER = "user-canary-1";
const TENANT = "tenant-canary-1";
const CRED = "cred-canary-1";
const HASH = "a".repeat(64);
const T0 = new Date("2026-11-03T12:00:00.000Z");
const principal: LiveRequestPrincipal = { userId: USER, tenantId: TENANT, hookCredentialId: CRED };
// The DB-clock instant of the newest counted unseen expiry (a Date read from a timestamp(3) UTC column)
const EXPIRY = new Date("2026-11-03T11:59:30.000Z");
const QUIET: OpenLimitsSnapshot = { opensInWindow: 0, oldestOpenAgeSeconds: 0, pendingOnRun: 0, pendingForUser: 0, soonestPendingExpirySeconds: 0, recentlyExpired: 0 };

function permission(): OpenRequestDto {
  return { run_id: RUN, kind: "permission", tu: "toolu_1", hash: HASH, risk: "normal", tool: "Read", phrase: "Read a project file" } as OpenRequestDto;
}

function pendingRow(over: Partial<LiveRequestRow> = {}): LiveRequestRow {
  return {
    id: REQ, tenant_id: TENANT, run_id: RUN, user_id: USER, credential_id: CRED, kind: "permission", tu: "toolu_1", h: HASH, hash: HASH,
    risk: "normal", tool: "Read", phrase: "Read a project file", questions: null, state: "pending", answerable: true, decision: { openSeq: 1 },
    nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null, delivered_at: null, options: null, options_partial: false,
    ...over,
  } as LiveRequestRow;
}

/** Subscriptions as ages (seconds since last_ok_at; null = never confirmed): the fake applies the window it is asked for. */
function pushStore(ages: Array<number | null>) {
  return { reachable: (withinSeconds: number) => ages.some((a) => a !== null && a < withinSeconds) };
}

function openHarness(opts: { ages?: Array<number | null>; ownerSeen?: boolean; limits?: Partial<OpenLimitsSnapshot>; cleared?: number | Error; clear?: (userId: string, notAfter: Date) => Promise<number> } = {}) {
  const store = pushStore(opts.ages ?? []);
  const order: string[] = [];
  const rows: LiveRequestRow[] = [];
  const repository = {
    withUserOpenLock: jest.fn(async (_t: string, _u: string, fn: (tx: object) => Promise<unknown>) => {
      order.push("lock:start");
      try {
        return await fn({});
      } finally {
        order.push("lock:end");
      }
    }),
    findOpenRun: jest.fn(async () => ({ id: RUN, last_seq: 1 })),
    findPendingByKey: jest.fn(async () => null),
    lockDetailedLive: jest.fn(async () => true),
    openLimits: jest.fn(async () => ({ ...QUIET, ...opts.limits })),
    hasRecentPushSuccess: jest.fn(async (_u: string, withinSeconds: number) => store.reachable(withinSeconds)),
    createRequest: jest.fn(async (input: Record<string, unknown>) => {
      const row = pendingRow({ answerable: input.answerable === true, id: input.id as string });
      rows.push(row);
      return row;
    }),
    appendAudit: jest.fn(async () => 1),
  };
  const push = {
    clearHeartbeat: jest.fn(async (userId: string, notAfter: Date) => {
      order.push("clear");
      if (opts.clear) return opts.clear(userId, notAfter);
      if (opts.cleared instanceof Error) throw opts.cleared;
      return opts.cleared ?? 2;
    }),
  };
  const presence = { ownerSeenWithin: jest.fn((_u: string, _ms: number) => opts.ownerSeen ?? false) };
  const texts = { textsAllowed: jest.fn(async () => true) };
  const service = new LiveRequestsService(repository as never, presence, texts as never, { opened: jest.fn(), stateChanged: jest.fn() }, new LiveRequestNonce({ get: () => "k".repeat(40) }), push as never);
  return { service, repository, push, presence, order };
}

let info: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
  jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const metricCalls = (name: string) => info.mock.calls.filter((c) => c[0] === name);

describe("D-02: one window constant, one retention constant", () => {
  it("the window is 30 days and the retention 60 days, defined in push-window and re-exported by the requests service", () => {
    expect(LIVE_PUSH_WINDOW_SECONDS).toBe(30 * DAY);
    expect(LIVE_PUSH_RETENTION_SECONDS).toBe(60 * DAY);
    expect(SERVICE_REEXPORT).toBe(LIVE_PUSH_WINDOW_SECONDS);
    expect(LIVE_PRESENCE_WINDOW_MS).toBe(60_000);
  });
});

describe("AC-08, BR-03: the audience of the open (answerable)", () => {
  it("a subscription confirmed 29 days ago is audience: the open is answerable", async () => {
    const h = openHarness({ ages: [29 * DAY] });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    expect(h.repository.hasRecentPushSuccess).toHaveBeenCalledWith(USER, 30 * DAY);
  });

  it("one confirmed 31 days ago, or never confirmed, is not audience: the open is not answerable", async () => {
    for (const ages of [[31 * DAY], [null], [31 * DAY, null]]) {
      const h = openHarness({ ages });
      await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: false });
    }
  });

  it("a stale row does not hide a fresh one of the same user", async () => {
    const h = openHarness({ ages: [31 * DAY, 2 * DAY] });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
  });

  it("the 60 s live client rule is unchanged: a live owner client is audience with no subscription at all", async () => {
    const h = openHarness({ ages: [], ownerSeen: true });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    expect(h.presence.ownerSeenWithin).toHaveBeenCalledWith(USER, 60_000);
  });
});

describe("AC-08: the audience of wait (no_audience)", () => {
  function waitHarness(ages: Array<number | null>) {
    const store = pushStore(ages);
    const current = { value: pendingRow() };
    const repository = {
      findForWait: jest.fn(async () => ({ ...current.value, past_expiry: false })),
      findById: jest.fn(async () => ({ ...current.value })),
      hasRecentPushSuccess: jest.fn(async (_u: string, withinSeconds: number) => store.reachable(withinSeconds)),
      transitionWithAudit: jest.fn(async (args: { to: LiveRequestRow["state"]; decision?: unknown }) => {
        current.value = pendingRow({ state: args.to, decision: args.decision, phrase: null, resolved_at: T0 });
        return { ...current.value };
      }),
    };
    const presence = { ownerSeenWithin: jest.fn(() => false) };
    const service = new LiveRequestsService(repository as never, presence, { textsAllowed: async () => true } as never, { opened: jest.fn(), stateChanged: jest.fn() });
    const clock = { t: 0 };
    service.waitRuntime = { now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; } };
    return { service, repository };
  }

  it("31 days of silence is no audience: the wait ends expired with reason no_audience", async () => {
    const h = waitHarness([31 * DAY]);
    await expect(h.service.wait(principal, REQ)).resolves.toMatchObject({ status: "expired", reason: "no_audience" });
    expect(h.repository.hasRecentPushSuccess).toHaveBeenCalledWith(USER, 30 * DAY);
  });

  it("29 days of silence is still audience: the wait goes on until its hold ends", async () => {
    const h = waitHarness([29 * DAY]);
    await expect(h.service.wait(principal, REQ)).resolves.toEqual({ status: "pending" });
    expect(h.repository.transitionWithAudit).not.toHaveBeenCalled();
  });
});

describe("AC-08: the send audience (listForUser)", () => {
  function repoWith(rows: unknown[] = []) {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const prisma = { $queryRaw: jest.fn(async (q: { sql: string; values: unknown[] }) => { queries.push({ sql: q.sql.replace(/\s+/g, " "), values: q.values }); return rows; }) };
    return { repo: new LivePushRepository(prisma as never), queries };
  }

  it("selects only confirmed rows inside the window by the database clock, with bound parameters", async () => {
    const { repo, queries } = repoWith();
    await repo.listForUser(USER, 30 * DAY);
    const q = queries[0];
    expect(q.sql).toContain("last_ok_at IS NOT NULL");
    expect(q.sql).toMatch(/last_ok_at > timezone\('utc', now\(\)\) - make_interval\(secs => \?\)/);
    expect(q.sql).toMatch(/user_id = \?/);
    expect(q.values).toEqual(expect.arrayContaining([USER, 30 * DAY]));
    expect(q.sql).not.toContain(String(30 * DAY));
  });

  it("the send asks for the window constant, and a row outside it is neither sent to nor counted", async () => {
    const sent: string[] = [];
    const ages: Record<string, number | null> = { fresh: 29 * DAY, old: 31 * DAY, never: null };
    const repo = {
      claimPush: jest.fn(async () => ({ claimed: true as const, shortId: "ab12cd34", expiresAt: new Date(T0.getTime() + 60_000) })),
      listForUser: jest.fn(async (_u: string, withinSeconds: number) =>
        Object.entries(ages).filter(([, a]) => a !== null && a < withinSeconds).map(([id]) => ({ id, user_id: USER, endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: "x", auth: "y" } }))),
      markOk: jest.fn(async () => undefined),
      deleteById: jest.fn(async () => undefined),
    };
    const transport = { send: jest.fn(async (s: { endpoint: string }) => { sent.push(s.endpoint); return { statusCode: 201 }; }) };
    const { generateVAPIDKeys } = await import("web-push");
    const pair = generateVAPIDKeys();
    const cfg = { VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: "mailto:ops@example.com", LIVE_REQUEST_NONCE_KEY: "k".repeat(40) } as Record<string, string>;
    const service = new LivePushService(repo as never, { get: (k: string) => cfg[k] } as never, transport, async () => [{ address: "142.250.1.1", family: 4 }], () => T0.getTime());
    await service.notifyRequestOpened({ tenantId: TENANT, userId: USER, requestId: REQ, runId: RUN });
    expect(repo.listForUser).toHaveBeenCalledWith(USER, 30 * DAY, expect.any(Number));
    expect(sent).toEqual(["https://fcm.googleapis.com/fcm/send/fresh"]);
  });
});

describe("AC-09, D-12: the circuit trip clears last_ok_at", () => {
  it("three unseen expiries: clears the user's heartbeat once, after the open transaction, and counts the trip", async () => {
    const h = openHarness({ ages: [1], limits: { recentlyExpired: 3, newestUnseenExpiryAt: EXPIRY }, cleared: 2 });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: false });
    expect(h.push.clearHeartbeat).toHaveBeenCalledTimes(1);
    expect(h.push.clearHeartbeat).toHaveBeenCalledWith(USER, EXPIRY);
    // Never another pool connection inside the interactive transaction
    expect(h.order).toEqual(["lock:start", "lock:end", "clear"]);
    expect(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC)).toHaveLength(1);
  });

  it("is idempotent: when nothing was left to clear there is no second metric", async () => {
    const h = openHarness({ limits: { recentlyExpired: 4, newestUnseenExpiryAt: EXPIRY }, cleared: 0 });
    await h.service.open(principal, permission());
    expect(h.push.clearHeartbeat).toHaveBeenCalledTimes(1);
    expect(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC)).toHaveLength(0);
  });

  it("two unseen expiries do not trip", async () => {
    const h = openHarness({ ages: [1], limits: { recentlyExpired: 2 } });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    expect(h.push.clearHeartbeat).not.toHaveBeenCalled();
  });

  it("a failing clear never fails the open and logs no id", async () => {
    const h = openHarness({ limits: { recentlyExpired: 3, newestUnseenExpiryAt: EXPIRY }, cleared: new Error(`db down for ${USER}`) });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: false, created: true });
    expect(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC)).toHaveLength(0);
    const warns = (LoggerService.logWarn as unknown as jest.SpyInstance).mock.calls;
    expect(JSON.stringify(warns)).not.toContain(USER);
  });

  it("the trip metric carries no user id, tenant, endpoint or key", async () => {
    const h = openHarness({ limits: { recentlyExpired: 3, newestUnseenExpiryAt: EXPIRY }, cleared: 5 });
    await h.service.open(principal, permission());
    const line = JSON.stringify(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC));
    for (const leak of [USER, TENANT, CRED, RUN, "endpoint", "p256dh"]) expect(line).not.toContain(leak);
    expect(line).toContain(LIVE_PUSH_CIRCUIT_TRIP_METRIC);
  });

  it("a heartbeat posted after the newest unseen expiry survives later opens; one at or before it is cleared once", async () => {
    // an in-memory subscription table applying the same predicate as the SQL: last_ok_at not null and <= notAfter
    const rows = [
      { id: "before", lastOk: new Date(EXPIRY.getTime() - 1_000) as Date | null },
      { id: "equal", lastOk: new Date(EXPIRY.getTime()) as Date | null },
      { id: "after", lastOk: new Date(EXPIRY.getTime() + 1_000) as Date | null },
      { id: "never", lastOk: null as Date | null },
    ];
    const clear = async (_u: string, notAfter: Date) => {
      let n = 0;
      for (const r of rows) if (r.lastOk !== null && r.lastOk.getTime() <= notAfter.getTime()) { r.lastOk = null; n++; }
      return n;
    };
    const h = openHarness({ limits: { recentlyExpired: 3, newestUnseenExpiryAt: EXPIRY }, clear });
    await h.service.open(principal, permission());
    expect(rows.map((r) => [r.id, r.lastOk === null])).toEqual([["before", true], ["equal", true], ["after", false], ["never", true]]);
    expect(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC)).toHaveLength(1);
    // the very same open again (the rule is still tripped): nothing is cleared, no second metric, the fresh heartbeat stays
    await h.service.open(principal, { ...permission(), tu: "toolu_2" } as OpenRequestDto);
    expect(rows.find((r) => r.id === "after")!.lastOk).not.toBeNull();
    expect(metricCalls(LIVE_PUSH_CIRCUIT_TRIP_METRIC)).toHaveLength(1);
    expect(h.push.clearHeartbeat).toHaveBeenCalledTimes(2);
    expect(h.push.clearHeartbeat).toHaveBeenLastCalledWith(USER, EXPIRY);
  });

  it("a tripped rule with no expiry instant clears nothing (the clear is always bounded by an instant)", async () => {
    const h = openHarness({ limits: { recentlyExpired: 3 } });
    await expect(h.service.open(principal, permission())).resolves.toMatchObject({ answerable: false });
    expect(h.push.clearHeartbeat).not.toHaveBeenCalled();
  });

  it("the repository statement clears only that user's confirmed rows up to the instant, as a bound UTC timestamp", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const prisma = { $executeRaw: jest.fn(async (q: { sql: string; values: unknown[] }) => { statements.push({ sql: q.sql.replace(/\s+/g, " "), values: q.values }); return 3; }) };
    const repo = new LivePushRepository(prisma as never);
    await expect(repo.clearHeartbeat(USER, EXPIRY)).resolves.toBe(3);
    const { sql, values } = statements[0];
    expect(sql).toMatch(/UPDATE live_push_subscriptions SET last_ok_at = NULL WHERE user_id = \? AND last_ok_at IS NOT NULL AND last_ok_at <= /);
    expect(sql).toMatch(/AT TIME ZONE 'UTC'/);
    expect(values).toEqual([USER, EXPIRY.toISOString()]);
    expect(sql).not.toContain(EXPIRY.toISOString());
  });

  it("openLimits returns the newest counted unseen expiry from the database clock columns (SQL contract)", async () => {
    const queries: string[] = [];
    const prisma = { $queryRaw: jest.fn(async (q: { sql: string }) => { queries.push(q.sql.replace(/\s+/g, " ")); return [{ opens: 0, oldest_open_age: null, pending_run: 0, pending_user: 0, soonest_expiry: null, expired: 3, newest_expired: EXPIRY }]; }) };
    const { LiveRequestsRepository } = await import("../../../../modules/live/infrastructure/live-requests.repository.js");
    const out = await new LiveRequestsRepository(prisma as never).openLimits(TENANT, USER, RUN, { opensSeconds: 60, unseenSeconds: 600 });
    expect(out.newestUnseenExpiryAt).toEqual(EXPIRY);
    expect(queries[0]).toMatch(/max\(CASE WHEN state = 'expired' THEN resolved_at ELSE expires_at END\) FILTER \(WHERE answerable AND/);
    expect(queries[0]).toMatch(/AS newest_expired/);
  });
});

describe("AC-09: unseen expiries are counted, once per transition", () => {
  function expiring(next: LiveRequestRow | null) {
    const repository = { transitionWithAudit: jest.fn(async () => next) };
    return new LiveRequestsService(repository as never, { ownerSeenWithin: () => false }, undefined, { opened: jest.fn(), stateChanged: jest.fn() });
  }

  it("an answerable request that expires counts once, with no ids", async () => {
    const service = expiring(pendingRow({ state: "expired" }));
    await service.expireStale(TENANT, REQ);
    const calls = metricCalls(LIVE_UNSEEN_EXPIRY_METRIC);
    expect(calls).toHaveLength(1);
    const line = JSON.stringify(calls);
    for (const leak of [USER, TENANT, CRED, RUN, REQ, HASH]) expect(line).not.toContain(leak);
  });

  it("a request that lost the race (null) counts nothing", async () => {
    await expiring(null).expireStale(TENANT, REQ);
    expect(metricCalls(LIVE_UNSEEN_EXPIRY_METRIC)).toHaveLength(0);
  });

  it("a request that was never answerable is not an unseen expiry", async () => {
    await expiring(pendingRow({ state: "expired", answerable: false })).expireStale(TENANT, REQ);
    expect(metricCalls(LIVE_UNSEEN_EXPIRY_METRIC)).toHaveLength(0);
  });
});

describe("AC-15: the retention sweep", () => {
  function sweeperHarness(prune: () => Promise<number>) {
    const order: string[] = [];
    const repository = {
      listExpiredPending: jest.fn(async () => [{ tenant_id: TENANT, id: REQ }]),
      listUnackedAnswered: jest.fn(async () => []),
      nullStaleTexts: jest.fn(async () => 0),
      stripStaleDecisionTexts: jest.fn(async () => 0),
      listPendingTextOwners: jest.fn(async () => []),
      nullPendingTexts: jest.fn(async () => 0),
    };
    const push = { deleteStale: jest.fn(async () => { order.push("prune"); return prune(); }) };
    const service = { undeliveredGraceSeconds: 15, expireStale: jest.fn(async () => { order.push("expire"); return pendingRow({ state: "expired" }); }), markUndelivered: jest.fn(async () => false) };
    const lock = {
      runExclusive: jest.fn(async (_n: string, fn: (tx: unknown) => Promise<unknown>) => {
        order.push("lock:start");
        const out = await fn({});
        order.push("lock:end");
        return out;
      }),
    };
    const sweeper = new LiveRequestsSweeper(lock as never, repository as never, service as never, { textsAllowed: async () => true } as never, push as never);
    return { sweeper, repository, push, order, lock };
  }

  it("prunes after the expiry loops and outside the lock transaction, and reports pushPruned", async () => {
    const h = sweeperHarness(async () => 4);
    await expect(h.sweeper.runOnce()).resolves.toMatchObject({ lockHeld: false, expired: 1, pushPruned: 4 });
    expect(h.order).toEqual(["lock:start", "lock:end", "expire", "prune"]);
    expect(h.push.deleteStale).toHaveBeenCalledTimes(1);
  });

  it("a failing prune does not fail the sweep and is logged without ids", async () => {
    const h = sweeperHarness(async () => { throw new Error(`down ${USER}`); });
    await expect(h.sweeper.runOnce()).resolves.toMatchObject({ expired: 1, pushPruned: 0 });
    expect(JSON.stringify((LoggerService.logWarn as unknown as jest.SpyInstance).mock.calls)).not.toContain(USER);
  });

  it("a held lock prunes nothing", async () => {
    const h = sweeperHarness(async () => 1);
    h.lock.runExclusive.mockResolvedValueOnce(null);
    await expect(h.sweeper.runOnce()).resolves.toMatchObject({ lockHeld: true, pushPruned: 0 });
    expect(h.push.deleteStale).not.toHaveBeenCalled();
  });

  it("the repository statement uses the database clock and the 60 day constant for both branches", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const prisma = { $executeRaw: jest.fn(async (q: { sql: string; values: unknown[] }) => { statements.push({ sql: q.sql.replace(/\s+/g, " "), values: q.values }); return 2; }) };
    const repo = new LivePushRepository(prisma as never);
    await expect(repo.deleteStale(LIVE_PUSH_RETENTION_SECONDS)).resolves.toBe(2);
    const { sql, values } = statements[0];
    expect(sql).toMatch(/DELETE FROM live_push_subscriptions/);
    expect(sql).toMatch(/last_ok_at IS NOT NULL AND last_ok_at < timezone\('utc', now\(\)\) - make_interval\(secs => \?\)/);
    expect(sql).toMatch(/last_ok_at IS NULL AND created_at < timezone\('utc', now\(\)\) - make_interval\(secs => \?\)/);
    expect(values).toEqual([60 * DAY, 60 * DAY]);
  });
});

describe("AC-12, BR-04: the wire shapes", () => {
  it("the push payload is exactly {url, tag}: the sender's bytes pass, a missing or an extra field fails", () => {
    const sent = JSON.parse(buildPushPayload("ab12cd34", "T".repeat(32)));
    expect(wireShapeViolations(sent, LIVE_WIRE_SHAPES.pushPayload)).toEqual([]);
    expect(wireShapeViolations(JSON.parse(buildPushPayload(null, "tag")), LIVE_WIRE_SHAPES.pushPayload)).toEqual([]);
    expect(wireShapeViolations({ url: "/hq/live" }, LIVE_WIRE_SHAPES.pushPayload)).toEqual(["missing field: tag"]);
    expect(wireShapeViolations({ tag: "t" }, LIVE_WIRE_SHAPES.pushPayload)).toEqual(["missing field: url"]);
    expect(wireShapeViolations({ ...sent, title: "A session needs you" }, LIVE_WIRE_SHAPES.pushPayload)).toEqual(["extra field: title"]);
    expect(wireShapeViolations({ url: 1, tag: "t" }, LIVE_WIRE_SHAPES.pushPayload)).toEqual(["wrong type: url"]);
  });

  it("the open, wait, ack and cancel shapes of ALY-268 D-02 are unchanged (answerable stays a boolean)", () => {
    expect(Object.keys(LIVE_WIRE_SHAPES.openResult)).toEqual(["id", "expiresAt", "answerable", "created"]);
    expect(LIVE_WIRE_SHAPES.openResult.answerable).toEqual({ type: "boolean", required: true });
    expect(Object.keys(LIVE_WIRE_SHAPES.stateResult)).toEqual(["id", "state"]);
    expect(Object.keys(LIVE_WIRE_SHAPES.waitResult)).toEqual(["status", "reason", "decision"]);
    expect(Object.keys(LIVE_WIRE_SHAPES.waitPermissionDecision)).toEqual(["behavior", "option", "message"]);
  });

  it("the push routes answer 204 with an undefined body at the controller, whatever the service heartbeat does", async () => {
    const service = { subscribe: jest.fn(async () => undefined), unsubscribe: jest.fn(async () => undefined), vapidKey: jest.fn() };
    const controller = new LivePushController(service as never);
    const req = { user: { userId: USER } };
    const body = { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "a", auth: "b" } };
    await expect(controller.subscribe(req, body as never)).resolves.toBeUndefined();
    await expect(controller.unsubscribe(req, { endpoint: body.endpoint } as never)).resolves.toBeUndefined();
    for (const handler of [LivePushController.prototype.subscribe, LivePushController.prototype.unsubscribe]) {
      expect(Reflect.getMetadata("__httpCode__", handler)).toBe(204);
    }
  });
});
