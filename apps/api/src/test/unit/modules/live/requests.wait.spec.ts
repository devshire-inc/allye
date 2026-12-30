import { LIVE_WIRE_SHAPES, wireShapeViolations } from "../../../../modules/live/requests/requests.types.js";
import { LiveRequestsController } from "../../../../modules/live/requests/requests.controller.js";
import { LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { LiveRequestsSweeper, LIVE_REQUESTS_SWEEPER_CRON, LIVE_REQUESTS_SWEEPER_LOCK } from "../../../../modules/live/requests/requests.sweeper.js";
import {
  LIVE_NO_AUDIENCE_MS,
  LIVE_WAIT_HOLD_MS,
  LIVE_WAIT_MAX_CONCURRENT,
  LIVE_WAIT_POLL_MS,
  LiveRequestsService,
  toWaitResult,
  type LiveRequestPrincipal,
} from "../../../../modules/live/requests/requests.service.js";
import type {
  LiveAuditEntry,
  LiveRequestRow,
  LiveRequestWaitRow,
  TransitionArgs,
} from "../../../../modules/live/infrastructure/live-requests.repository.js";

/*
 * Owed to slice 10 (real database, NOT executed here; checklist for the SQL of this slice):
 *  [ ] findForWait: past_expiry flips at expires_at by the database clock; foreign tenant/id reads nothing
 *  [ ] findPendingByRun: returns only the run's pending rows; a run of another tenant/user matches nothing
 *  [ ] transition requirePastExpiry: a request before expires_at is NOT expired; after it is (texts nulled, audit 'expired')
 *  [ ] createRequest stores decision = {openSeq} from agent_runs.last_seq; findOpenRun returns last_seq as a number
 *  [ ] listExpiredPending / listUnackedAnswered / nullStaleTexts / listPendingTextOwners / nullPendingTexts statements
 *  [ ] transition to delivered/undelivered strips decision.message and decision.answers[].other and keeps behavior, picks, q, reason
 *  [ ] stripStaleDecisionTexts on rows older than 24 h in every state (answered, delivered, undelivered, terminal, expired) keeps
 *      non-text keys, handles answers that are not objects, a decision without answers, and is idempotent (0 rows second run)
 *  [ ] purge inventory on the real table: after the backstop no live_requests.phrase, questions, decision.message, decision.answers[].other remain
 *  [ ] a decision handled through another API instance wakes wait within 1 s (NFR-01, two instances over one database)
 */
/**
 * ALY-268.5 (AC-06, AC-11, AC-20, AC-16 sweeper part, D-17, NFR-01): wait, terminal detection, no-audience expiry and the sweeper
 * over an in-memory repository that implements the conditional-UPDATE contract. A fake sleep advances a fake clock: nothing
 * here waits in real time and nothing asserts a wall-clock bound.
 */

const RUN = "11111111-1111-4111-8111-111111111111";
const REQ = "22222222-2222-4222-8222-222222222222";
const H = "b".repeat(64);
const principal: LiveRequestPrincipal = { userId: "u-1", tenantId: "t-1", hookCredentialId: "hc-1" };
const T0 = new Date("2026-10-30T12:00:00.000Z");

function row(over: Partial<LiveRequestRow> = {}): LiveRequestRow {
  return {
    id: REQ, tenant_id: "t-1", run_id: RUN, user_id: "u-1", credential_id: "hc-1", kind: "permission", tu: "toolu_1", h: H,
    hash: "a".repeat(64), risk: "normal", tool: "Bash", phrase: "Run a command", questions: null, state: "pending", answerable: true,
    decision: { openSeq: 5 }, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null, delivered_at: null,
    ...over,
  } as LiveRequestRow;
}

interface Opts {
  ownerSeen?: boolean;
  pushOk?: boolean;
  pushThrows?: boolean;
}

function setup(rows: LiveRequestRow[], opts: Opts = {}) {
  const store = new Map<string, LiveRequestRow & { pastExpiry?: boolean }>(rows.map((r) => [r.id, { ...r }]));
  const audits: LiveAuditEntry[] = [];
  const transitions: TransitionArgs[] = [];
  const reads: string[] = [];
  let seen = opts.ownerSeen ?? true;
  let pushOk = opts.pushOk ?? false;
  const repository = {
    findForWait: jest.fn(async (tenantId: string, id: string): Promise<LiveRequestWaitRow | null> => {
      reads.push(id);
      const r = store.get(id);
      return r && r.tenant_id === tenantId ? ({ ...r, past_expiry: r.pastExpiry === true } as LiveRequestWaitRow) : null;
    }),
    findById: jest.fn(async (tenantId: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === tenantId ? { ...r } : null;
    }),
    hasRecentPushSuccess: jest.fn(async () => {
      if (opts.pushThrows) throw new Error("db down");
      return pushOk;
    }),
    findPendingByRun: jest.fn(async (runId: string) => [...store.values()].filter((r) => r.run_id === runId && r.state === "pending").map((r) => ({ ...r }))),
    transitionWithAudit: jest.fn(async (args: TransitionArgs, build: (r: LiveRequestRow) => LiveAuditEntry) => {
      transitions.push(args);
      const r = store.get(args.id);
      if (!r || r.tenant_id !== args.tenantId || !args.from.includes(r.state)) return null;
      if (args.requirePastExpiry && r.pastExpiry !== true) return null;
      const next = {
        ...r,
        state: args.to,
        decision: args.decision ?? r.decision,
        phrase: r.state === "pending" ? null : r.phrase,
        questions: r.state === "pending" ? null : r.questions,
        resolved_at: ["answered", "terminal", "expired"].includes(args.to) ? T0 : r.resolved_at,
      };
      store.set(r.id, next);
      audits.push(build({ ...next }));
      return { ...next };
    }),
    listExpiredPending: jest.fn(async () => [...store.values()].filter((r) => r.state === "pending" && r.pastExpiry).map((r) => ({ tenant_id: r.tenant_id, id: r.id }))),
    listUnackedAnswered: jest.fn(async () => [...store.values()].filter((r) => r.state === "answered").map((r) => ({ tenant_id: r.tenant_id, id: r.id }))),
    nullStaleTexts: jest.fn(async () => 2),
    stripStaleDecisionTexts: jest.fn(async () => 4),
    listPendingTextOwners: jest.fn(async () => [{ tenant_id: "t-1", user_id: "u-1" }]),
    nullPendingTexts: jest.fn(async () => 1),
  };
  const events = { opened: jest.fn(), stateChanged: jest.fn() };
  const presence = { ownerSeenWithin: jest.fn(() => seen) };
  const texts = { textsAllowed: jest.fn(async () => true) };
  const service = new LiveRequestsService(repository as never, presence, texts as never, events);
  // The fake clock: sleeping advances it; `onSleep` lets a test change the world between two polls.
  const clock = { t: 0, sleeps: [] as number[], onSleep: undefined as undefined | ((n: number) => void) };
  service.waitRuntime = {
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.t += ms;
      clock.onSleep?.(clock.sleeps.length);
    },
  };
  return {
    service, repository, store, audits, transitions, reads, events, clock, texts, presence,
    setSeen: (v: boolean) => (seen = v),
    setPushOk: (v: boolean) => (pushOk = v),
    set: (patch: Partial<LiveRequestRow> & { pastExpiry?: boolean }) => store.set(REQ, { ...store.get(REQ)!, ...patch }),
  };
}

describe("LiveRequestsService.wait (AC-06, D-17)", () => {
  it("returns pending after 25 s when nothing changes, polling every 500 ms (fake sleep, exact counts)", async () => {
    const s = setup([row()]);
    await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "pending" });
    expect(LIVE_WAIT_HOLD_MS).toBe(25_000);
    expect(LIVE_WAIT_POLL_MS).toBe(500);
    expect(s.clock.sleeps).toHaveLength(50);
    expect(new Set(s.clock.sleeps)).toEqual(new Set([500]));
    // one row read at the start plus one per poll, each its own short query
    expect(s.reads).toHaveLength(51);
  });

  it("returns as soon as the row changes (a decision handled elsewhere is seen at the next poll)", async () => {
    const s = setup([row()]);
    s.clock.onSleep = (n) => {
      if (n === 3) s.set({ state: "answered", decision: { behavior: "allow" } });
    };
    await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "answered", decision: { behavior: "allow" } });
    expect(s.clock.sleeps).toHaveLength(3);
  });

  it("stops when the client aborts", async () => {
    const s = setup([row()]);
    const abort = new AbortController();
    s.clock.onSleep = (n) => {
      if (n === 2) abort.abort();
    };
    await expect(s.service.wait(principal, REQ, abort.signal)).resolves.toEqual({ status: "pending" });
    expect(s.clock.sleeps).toHaveLength(2);
  });

  it.each([
    ["foreign credential", { ...principal, hookCredentialId: "hc-2" }],
    ["foreign user", { ...principal, userId: "u-2" }],
    ["foreign tenant", { ...principal, tenantId: "t-2" }],
  ])("%s gets not_found and no state", async (_n, p) => {
    const s = setup([row()]);
    await expect(s.service.wait(p, REQ)).rejects.toMatchObject({ code: "not_found" });
    expect(s.clock.sleeps).toHaveLength(0);
  });

  it("an unknown id is not_found", async () => {
    const s = setup([row()]);
    await expect(s.service.wait(principal, "33333333-3333-4333-8333-333333333333")).rejects.toBeInstanceOf(LiveRequestError);
  });

  it("allows at most two concurrent waits per request; the third is 429 rate_limited with retryAfter", async () => {
    const s = setup([row()]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    s.service.waitRuntime = { now: () => s.clock.t, sleep: () => gate };
    const a = s.service.wait(principal, REQ);
    const b = s.service.wait(principal, REQ);
    await new Promise((r) => setImmediate(r));
    expect(LIVE_WAIT_MAX_CONCURRENT).toBe(2);
    const third = await s.service.wait(principal, REQ).catch((e) => e);
    expect(third).toBeInstanceOf(LiveRequestError);
    expect(third.getStatus()).toBe(429);
    expect(third.getResponse()).toMatchObject({ code: "rate_limited", retryAfter: expect.any(Number) });
    release();
    s.service.waitRuntime = { now: () => s.clock.t, sleep: async (ms) => void (s.clock.t += ms) };
    await Promise.all([a, b]).catch(() => undefined);
    // slots are free again
    await expect(s.service.wait(principal, REQ)).resolves.toBeDefined();
  });

  describe("response allow-list", () => {
    it("permission answer: exactly {status, decision:{behavior, message?}}, no stored extras", async () => {
      const s = setup([
        row({
          state: "answered",
          phrase: "SECRET",
          decision: { behavior: "deny", message: "no thanks", nonce: "n-1", by: "u-1", summary: "x", openSeq: 5, answerer: "device" },
        }),
      ]);
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "answered", decision: { behavior: "deny", message: "no thanks" } });
      expect(Object.keys(out)).toEqual(["status", "decision"]);
      expect(JSON.stringify(out)).not.toMatch(/n-1|SECRET|openSeq|u-1/);
    });

    it("AC-12 a row with stored options returns {behavior, option, message?} with the behavior of the table", async () => {
      const s = setup([row({ state: "answered", options: ["allow_session", "deny"], decision: { behavior: "deny", option: "allow_session", message: "m", fp: "f", openSeq: 1 } } as never)]);
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "answered", decision: { behavior: "allow", option: "allow_session", message: "m" } });
      expect(wireShapeViolations(out.decision, LIVE_WIRE_SHAPES.waitPermissionDecision)).toEqual([]);
    });
    it("AC-12 a stored id outside the table serves no decision key", async () => {
      const s = setup([row({ state: "answered", options: ["deny"], decision: { behavior: "allow", option: "made_up", fp: "f" } } as never)]);
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "answered" });
      expect(Object.keys(out)).toEqual(["status"]);
    });
    it("AC-12 a legacy row (no stored options) returns exactly {behavior, message?} even with an option stored", async () => {
      const s = setup([row({ state: "answered", options: null, decision: { behavior: "allow", option: "allow_once", fp: "f" } } as never)]);
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "answered", decision: { behavior: "allow" } });
      expect(wireShapeViolations(out.decision, LIVE_WIRE_SHAPES.waitPermissionDecision)).toEqual([]);
    });
    it("AC-12 waitPermissionDecision pins the keys: option present or absent, nothing else", () => {
      expect(wireShapeViolations({ behavior: "allow", option: "allow_once", message: "m" }, LIVE_WIRE_SHAPES.waitPermissionDecision)).toEqual([]);
      expect(wireShapeViolations({ behavior: "deny" }, LIVE_WIRE_SHAPES.waitPermissionDecision)).toEqual([]);
      expect(wireShapeViolations({ behavior: "deny", fp: "x" }, LIVE_WIRE_SHAPES.waitPermissionDecision)).not.toEqual([]);
      expect(wireShapeViolations({ option: "deny" }, LIVE_WIRE_SHAPES.waitPermissionDecision)).not.toEqual([]);
    });

    it("an unknown behavior fails closed to deny", async () => {
      const s = setup([row({ state: "answered", decision: { behavior: "yolo" } })]);
      await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "answered", decision: { behavior: "deny" } });
    });

    it("question answer: {answers:[{q, picks, other?}]} and nothing else", async () => {
      const s = setup([
        row({
          kind: "question",
          tool: "AskUserQuestion",
          h: "a".repeat(64),
          state: "delivered",
          decision: { answers: [{ q: 0, picks: [1, 2], other: "free", label: "L", extra: 1 }, { q: 1, picks: [0] }], nonce: "n-2" },
        }),
      ]);
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "answered", decision: { answers: [{ q: 0, picks: [1, 2], other: "free" }, { q: 1, picks: [0] }] } });
    });

    it("terminal and expired carry only a known reason; an unknown reason is dropped", async () => {
      const t = setup([row({ state: "terminal", decision: { reason: "cmd_end", secret: "x" } })]);
      await expect(t.service.wait(principal, REQ)).resolves.toEqual({ status: "terminal", reason: "cmd_end" });
      const e = setup([row({ state: "expired", decision: { reason: "no_audience" } })]);
      await expect(e.service.wait(principal, REQ)).resolves.toEqual({ status: "expired", reason: "no_audience" });
      const u = setup([row({ state: "expired", decision: { reason: "<script>" } })]);
      await expect(u.service.wait(principal, REQ)).resolves.toEqual({ status: "expired" });
    });
  });

  describe("expiry by the database clock", () => {
    it("a pending request past expires_at is expired on read (audit expired, texts nulled, event published)", async () => {
      const s = setup([row()]);
      s.set({ pastExpiry: true });
      await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "expired", reason: "expired" });
      expect(s.store.get(REQ)).toMatchObject({ state: "expired", phrase: null });
      expect(s.transitions[0]).toMatchObject({ from: ["pending"], to: "expired", requirePastExpiry: true });
      expect(s.audits).toHaveLength(1);
      expect(s.audits[0]).toMatchObject({ event: "expired", actorKind: "system", requestId: REQ });
      expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: RUN, state: "expired" }));
    });

    it("losing the race to an answer returns the answer, with no second audit", async () => {
      const s = setup([row()]);
      s.set({ pastExpiry: true });
      const original = s.repository.transitionWithAudit.getMockImplementation()!;
      s.repository.transitionWithAudit.mockImplementationOnce(async (...a: [TransitionArgs, (r: LiveRequestRow) => LiveAuditEntry]) => {
        s.set({ state: "answered", decision: { behavior: "allow" } });
        return original(...a);
      });
      await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "answered", decision: { behavior: "allow" } });
      expect(s.audits).toHaveLength(0);
    });
  });

  describe("no_audience (AC-20)", () => {
    it("expires with reason no_audience after 15 s continuous absence (no live client, no recent push)", async () => {
      const s = setup([row()], { ownerSeen: false, pushOk: false });
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "expired", reason: "no_audience" });
      expect(LIVE_NO_AUDIENCE_MS).toBe(15_000);
      expect(s.clock.sleeps).toHaveLength(30);
      expect(s.transitions[0]).toMatchObject({ from: ["pending"], to: "expired", decision: { reason: "no_audience" } });
      expect(s.transitions[0].requirePastExpiry).toBeUndefined();
      expect(s.audits[0]).toMatchObject({ event: "expired" });
    });

    it("a client seen again resets the 15 s window", async () => {
      const s = setup([row()], { ownerSeen: false });
      s.clock.onSleep = (n) => {
        if (n === 20) s.setSeen(true);
        if (n === 21) s.setSeen(false);
      };
      const out = await s.service.wait(principal, REQ);
      // absent 0..10 s, present at 10 s, absent again from 10.5 s: expires at 10.5 + 15 s = poll 51 > the 25 s hold
      expect(out).toEqual({ status: "pending" });
      expect(s.store.get(REQ)!.state).toBe("pending");
    });

    it("the absence clock survives across wait calls of the same request", async () => {
      const s = setup([row()], { ownerSeen: false });
      const abort = new AbortController();
      s.clock.onSleep = (n) => {
        if (n === 20) abort.abort(); // first call ends at 10 s
      };
      await expect(s.service.wait(principal, REQ, abort.signal)).resolves.toEqual({ status: "pending" });
      s.clock.onSleep = undefined;
      const out = await s.service.wait(principal, REQ);
      expect(out).toEqual({ status: "expired", reason: "no_audience" });
      expect(s.clock.sleeps.length - 20).toBe(10); // 5 s more reach the 15 s
    });

    it("a push subscription confirmed in the last 30 days counts as an audience", async () => {
      const s = setup([row()], { ownerSeen: false, pushOk: true });
      await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "pending" });
    });

    it("a failing presence lookup does not expire the request", async () => {
      const s = setup([row()], { ownerSeen: false, pushThrows: true });
      await expect(s.service.wait(principal, REQ)).resolves.toEqual({ status: "pending" });
    });
  });
});

describe("LiveRequestsService.terminate (AC-11, D-01)", () => {
  const state = (s: ReturnType<typeof setup>) => s.store.get(REQ)!.state;

  it("cmd_end with the same tu ends the request (reason in the decision, texts nulled, audit terminal, event)", async () => {
    const s = setup([row()]);
    await s.service.terminate(RUN, "cmd_end", "toolu_1");
    expect(state(s)).toBe("terminal");
    expect(s.store.get(REQ)).toMatchObject({ decision: { reason: "cmd_end" }, phrase: null });
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ event: "terminal", runId: RUN });
    expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: RUN, state: "terminal" }));
  });

  it("cmd_end with another tu does not", async () => {
    const s = setup([row()]);
    await s.service.terminate(RUN, "cmd_end", "toolu_other");
    expect(state(s)).toBe("pending");
  });

  const AFTER = T0.toISOString();
  const BEFORE_OPEN = new Date(T0.getTime() - 60_000).toISOString();

  it("cmd_end with the same h ends a permission request when its seq is above the open seq (openSeq 5)", async () => {
    const s = setup([row({ tu: null })]);
    await s.service.terminate(RUN, "cmd_end", undefined, H, 6, AFTER);
    expect(state(s)).toBe("terminal");
  });

  it("cmd_end with neither tu nor h, or an h that does not match, ends nothing", async () => {
    const s = setup([row({ tu: null })]);
    await s.service.terminate(RUN, "cmd_end");
    await s.service.terminate(RUN, "cmd_end", undefined, "c".repeat(64), 9, AFTER);
    expect(state(s)).toBe("pending");
  });

  describe("question requests are matched by cmd_end.h (ALY-268.5 gap 2)", () => {
    const QH = "d".repeat(64);
    const question = (over: Partial<LiveRequestRow> = {}) => row({ kind: "question", tool: "AskUserQuestion", tu: null, h: QH, hash: QH, ...over });

    it("ends a question by h; a different h does not", async () => {
      const s = setup([question()]);
      await s.service.terminate(RUN, "cmd_end", undefined, "e".repeat(64), 9, AFTER);
      expect(state(s)).toBe("pending");
      await s.service.terminate(RUN, "cmd_end", undefined, QH, 9, AFTER);
      expect(state(s)).toBe("terminal");
      expect(s.store.get(REQ)!.decision).toEqual({ reason: "cmd_end" });
    });

    it("ends a question by tu when the plugin sent one", async () => {
      const s = setup([question({ tu: "toolu_q" })]);
      await s.service.terminate(RUN, "cmd_end", "toolu_q");
      expect(state(s)).toBe("terminal");
    });

    it("another run's question is never ended", async () => {
      const s = setup([question({ run_id: "99999999-9999-4999-8999-999999999999" })]);
      await s.service.terminate(RUN, "cmd_end", undefined, QH, 9, AFTER);
      expect(state(s)).toBe("pending");
    });
  });

  describe("an h match needs to be after the open (ALY-268.5 gap 1)", () => {
    it("seq at or below the open seq does not end it (event committed before the open)", async () => {
      const s = setup([row({ tu: null })]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 5, AFTER);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 2, AFTER);
      expect(state(s)).toBe("pending");
    });

    it("an at older than the open (beyond the skew allowance) does not end it, even with a greater seq", async () => {
      const s = setup([row({ tu: null })]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 9, BEFORE_OPEN);
      expect(state(s)).toBe("pending");
    });

    it("an at slightly before created_at (within the allowance) still ends it", async () => {
      const s = setup([row({ tu: null })]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 9, new Date(T0.getTime() - 1000).toISOString());
      expect(state(s)).toBe("terminal");
    });

    it("an unparseable or missing at skips only the at check", async () => {
      const a = setup([row({ tu: null })]);
      await a.service.terminate(RUN, "cmd_end", undefined, H, 9, "not-a-date");
      expect(state(a)).toBe("terminal");
      const b = setup([row({ tu: null })]);
      await b.service.terminate(RUN, "cmd_end", undefined, H, 9);
      expect(state(b)).toBe("terminal");
    });

    it("no seq, or a request without a recorded open seq, is never ended by h (fail safe)", async () => {
      const a = setup([row({ tu: null })]);
      await a.service.terminate(RUN, "cmd_end", undefined, H);
      expect(state(a)).toBe("pending");
      const b = setup([row({ tu: null, decision: null })]);
      await b.service.terminate(RUN, "cmd_end", undefined, H, 99, AFTER);
      expect(state(b)).toBe("pending");
    });

    it("a tu match needs no seq or at (a tool_use_id names one call), also without a recorded open seq", async () => {
      const s = setup([row({ decision: null })]);
      await s.service.terminate(RUN, "cmd_end", "toolu_1");
      expect(state(s)).toBe("terminal");
    });
  });

  describe("an explicit `after` is the exact ordering point for h matches (ALY-268.12)", () => {
    const withAfter = (after: number, over: Partial<LiveRequestRow> = {}) => row({ tu: null, decision: { openSeq: 5, openAfter: after }, ...over });

    it("seq at or below after does NOT end it, even when seq is above openSeq and at is fresh", async () => {
      const s = setup([withAfter(20)]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 20, AFTER);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 12, AFTER);
      expect(state(s)).toBe("pending");
    });

    it("seq above after ends it regardless of at skew (old at, missing at, unparseable at)", async () => {
      for (const at of [BEFORE_OPEN, undefined, "not-a-date"]) {
        const s = setup([withAfter(20)]);
        await s.service.terminate(RUN, "cmd_end", undefined, H, 21, at);
        expect(state(s)).toBe("terminal");
      }
    });

    it("after REPLACES the openSeq check: seq above after but not above openSeq still ends it", async () => {
      const s = setup([row({ tu: null, decision: { openSeq: 50, openAfter: 3 } })]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 4, AFTER);
      expect(state(s)).toBe("terminal");
    });

    it("after 0 is honoured: seq 0 does not end, seq 1 ends", async () => {
      const s = setup([withAfter(0)]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 0, AFTER);
      expect(state(s)).toBe("pending");
      await s.service.terminate(RUN, "cmd_end", undefined, H, 1, AFTER);
      expect(state(s)).toBe("terminal");
    });

    it("no seq never ends by h, even with after present (fail safe)", async () => {
      const s = setup([withAfter(0)]);
      await s.service.terminate(RUN, "cmd_end", undefined, H);
      expect(state(s)).toBe("pending");
    });

    it("tu matches stay unconditional with after present", async () => {
      const s = setup([withAfter(1000, { tu: "toolu_1" })]);
      await s.service.terminate(RUN, "cmd_end", "toolu_1");
      expect(state(s)).toBe("terminal");
    });

    it("after absent: the old rule applies exactly (seq>openSeq and the at skew)", async () => {
      const a = setup([row({ tu: null })]);
      await a.service.terminate(RUN, "cmd_end", undefined, H, 5, AFTER);
      await a.service.terminate(RUN, "cmd_end", undefined, H, 9, BEFORE_OPEN);
      expect(state(a)).toBe("pending");
      await a.service.terminate(RUN, "cmd_end", undefined, H, 6, AFTER);
      expect(state(a)).toBe("terminal");
    });

    it("a non-numeric stored openAfter is ignored (old rule)", async () => {
      const s = setup([row({ tu: null, decision: { openSeq: 5, openAfter: "9" } })]);
      await s.service.terminate(RUN, "cmd_end", undefined, H, 6, BEFORE_OPEN);
      expect(state(s)).toBe("pending");
    });

    it("the wait result of a pending request never shows after/openAfter", async () => {
      const s = setup([withAfter(20)]);
      const out = await s.service.wait(principal, REQ);
      expect(JSON.stringify(out)).not.toMatch(/after|openSeq/i);
    });

    it("an answered result drops them too", () => {
      const out = toWaitResult({ state: "answered", kind: "permission", decision: { behavior: "allow", openSeq: 5, openAfter: 20 } } as never);
      expect(JSON.stringify(out)).not.toMatch(/after|openSeq/i);
    });
  });

  it.each(["stop", "sub_stop", "session_end"] as const)("%s ends every pending request of the run, not another run's", async (reason) => {
    const s = setup([row(), row({ id: "44444444-4444-4444-8444-444444444444", tu: "toolu_2" }), row({ id: "55555555-5555-4555-8555-555555555555", run_id: "99999999-9999-4999-8999-999999999999" })]);
    await s.service.terminate(RUN, reason);
    expect(s.store.get(REQ)!.state).toBe("terminal");
    expect(s.store.get("44444444-4444-4444-8444-444444444444")!.state).toBe("terminal");
    expect(s.store.get("55555555-5555-4555-8555-555555555555")!.state).toBe("pending");
    expect(s.store.get(REQ)!.decision).toEqual({ reason });
  });

  it("left_waiting_input with seq greater than the open seq ends the request", async () => {
    const s = setup([row({ decision: { openSeq: 5 } })]);
    await s.service.terminate(RUN, "left_waiting_input", undefined, undefined, 6);
    expect(state(s)).toBe("terminal");
    expect(s.store.get(REQ)!.decision).toEqual({ reason: "left_waiting_input" });
  });

  it("a state event at or before the open seq does NOT end it (waiting_input sent right after the open)", async () => {
    const s = setup([row({ decision: { openSeq: 5 } })]);
    await s.service.terminate(RUN, "left_waiting_input", undefined, undefined, 5);
    await s.service.terminate(RUN, "left_waiting_input", undefined, undefined, 3);
    expect(state(s)).toBe("pending");
  });

  it("left_waiting_input without a seq, or a request without a recorded open seq, ends nothing", async () => {
    const s = setup([row({ decision: null })]);
    await s.service.terminate(RUN, "left_waiting_input", undefined, undefined, 9);
    await s.service.terminate(RUN, "left_waiting_input");
    expect(state(s)).toBe("pending");
  });

  it("is idempotent: a second call writes nothing; answered requests are never touched", async () => {
    const s = setup([row()]);
    await s.service.terminate(RUN, "stop");
    await s.service.terminate(RUN, "stop");
    expect(s.audits).toHaveLength(1);
    const a = setup([row({ state: "answered", decision: { behavior: "allow" } })]);
    await a.service.terminate(RUN, "stop");
    expect(a.store.get(REQ)!.state).toBe("answered");
    expect(a.repository.transitionWithAudit).not.toHaveBeenCalled();
  });

  it("a failing repository never throws into the ingest", async () => {
    const s = setup([row()]);
    s.repository.findPendingByRun.mockRejectedValueOnce(new Error("db down"));
    await expect(s.service.terminate(RUN, "stop")).resolves.toBeUndefined();
    s.repository.transitionWithAudit.mockRejectedValueOnce(new Error("audit failed"));
    await expect(s.service.terminate(RUN, "stop")).resolves.toBeUndefined();
  });
});

describe("LiveRequestsSweeper (AC-11, AC-16, AC-18, AC-24)", () => {
  function sweeper(s: ReturnType<typeof setup>, textsAllowed = true) {
    const lock = { runExclusive: jest.fn(async (_name: string, fn: (tx: unknown) => Promise<unknown>) => fn({})) };
    s.texts.textsAllowed.mockResolvedValue(textsAllowed);
    return { sweeper: new LiveRequestsSweeper(lock as never, s.repository as never, s.service, s.texts as never), lock };
  }

  it("runs every 30 s under its own lock with a timeout", async () => {
    expect(LIVE_REQUESTS_SWEEPER_CRON).toBe("*/30 * * * * *");
    const s = setup([row()]);
    const w = sweeper(s);
    await w.sweeper.runOnce();
    expect(w.lock.runExclusive).toHaveBeenCalledWith(LIVE_REQUESTS_SWEEPER_LOCK, expect.any(Function), { timeoutMs: expect.any(Number) });
    expect(LIVE_REQUESTS_SWEEPER_LOCK).toBe("live:requests");
  });

  it("expires pending rows past expires_at (audit expired, texts nulled) and leaves live ones", async () => {
    const live = "44444444-4444-4444-8444-444444444444";
    const s = setup([row(), row({ id: live, tu: "toolu_2" })]);
    s.set({ pastExpiry: true });
    const out = await sweeper(s).sweeper.runOnce();
    expect(out.expired).toBe(1);
    expect(s.store.get(REQ)).toMatchObject({ state: "expired", phrase: null, decision: { reason: "expired" } });
    expect(s.store.get(live)!.state).toBe("pending");
    expect(s.audits.map((a) => a.event)).toEqual(["expired"]);
  });

  it("marks answered-without-ack requests undelivered through markUndelivered (only when the grace passed)", async () => {
    const s = setup([row({ state: "answered", decision: { behavior: "allow" } })]);
    const spy = jest.spyOn(s.service, "markUndelivered");
    const out = await sweeper(s).sweeper.runOnce();
    expect(spy).toHaveBeenCalledWith("t-1", REQ);
    expect(out.undelivered).toBe(1);
    expect(s.store.get(REQ)!.state).toBe("undelivered");
    expect(s.transitions[0]).toMatchObject({ from: ["answered"], to: "undelivered", expiredForSeconds: 15 });
  });

  it("nulls stale texts and the pending texts of an owner with Detailed Live off", async () => {
    const off = setup([row()]);
    const out = await sweeper(off, false).sweeper.runOnce();
    expect(off.repository.nullStaleTexts).toHaveBeenCalledWith(24 * 60 * 60, expect.anything());
    expect(off.repository.nullPendingTexts).toHaveBeenCalledWith("t-1", "u-1");
    expect(out.textsCleared).toBe(2 + 4 + 1);
    expect(off.repository.stripStaleDecisionTexts).toHaveBeenCalledWith(24 * 60 * 60, expect.anything());
    const on = setup([row()]);
    await sweeper(on, true).sweeper.runOnce();
    expect(on.repository.nullPendingTexts).not.toHaveBeenCalled();
  });

  it("fails closed when the Detailed Live lookup throws (texts are nulled)", async () => {
    const s = setup([row()]);
    const w = sweeper(s);
    s.texts.textsAllowed.mockRejectedValue(new Error("down"));
    await w.sweeper.runOnce();
    expect(s.repository.nullPendingTexts).toHaveBeenCalled();
  });

  it("is idempotent and deletes nothing (the repository has no delete here)", async () => {
    const s = setup([row()]);
    s.set({ pastExpiry: true });
    const w = sweeper(s);
    await w.sweeper.runOnce();
    const second = await w.sweeper.runOnce();
    expect(second.expired).toBe(0);
    expect(s.audits).toHaveLength(1);
    expect(Object.keys(s.repository).some((k) => /delete|retention/i.test(k))).toBe(false);
  });

  it("a held lock skips the tick", async () => {
    const s = setup([row()]);
    const w = sweeper(s);
    w.lock.runExclusive.mockResolvedValueOnce(null);
    await expect(w.sweeper.runOnce()).resolves.toMatchObject({ lockHeld: true, expired: 0 });
  });

  it("one failing row does not stop the others", async () => {
    const other = "44444444-4444-4444-8444-444444444444";
    const s = setup([row(), row({ id: other, tu: "toolu_2" })]);
    s.set({ pastExpiry: true });
    s.store.set(other, { ...s.store.get(other)!, pastExpiry: true });
    s.repository.transitionWithAudit.mockRejectedValueOnce(new Error("boom"));
    const out = await sweeper(s).sweeper.runOnce();
    expect(out.expired).toBe(1);
  });
});

describe("LiveRequestsController.wait", () => {
  it("passes the verified principal and an abort signal tied to the response close", async () => {
    const service = { wait: jest.fn(async () => ({ status: "pending" })) };
    const controller = new LiveRequestsController(service as never);
    const handlers: Record<string, () => void> = {};
    const req = { user: { userId: "u-1", tenantId: "t-1", hookCredentialId: "hc-1" } };
    const res = { on: (e: string, f: () => void) => (handlers[e] = f) };
    await expect(controller.wait(req, res as never, REQ)).resolves.toEqual({ status: "pending" });
    const [p, id, signal] = service.wait.mock.calls[0] as unknown as [LiveRequestPrincipal, string, AbortSignal];
    expect(p).toEqual(principal);
    expect(id).toBe(REQ);
    expect(signal.aborted).toBe(false);
    handlers.close();
    expect(signal.aborted).toBe(true);
  });
});
