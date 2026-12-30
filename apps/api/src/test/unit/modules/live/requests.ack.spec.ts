import { of } from "rxjs";
import { TeamRequiredInterceptor } from "../../../../access/permissions/interceptors/team-required.interceptor.js";
import { ParseUUIDPipe } from "@nestjs/common";
import { LiveRequestsRepository } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import { LiveRequestsController } from "../../../../modules/live/requests/requests.controller.js";
import { LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { LIVE_UNDELIVERED_GRACE_SECONDS, LiveRequestsService, type LiveRequestPrincipal } from "../../../../modules/live/requests/requests.service.js";
import type { LiveAuditEntry, LiveRequestRow, LiveRequestState, TransitionArgs } from "../../../../modules/live/infrastructure/live-requests.repository.js";

/*
 * Owed to slice 10 (real database, NOT implemented here; checklist for the DB-clock and SQL cases):
 *  [ ] markUndelivered grace boundaries: expires_at 14 s ago stays answered, 16 s ago becomes undelivered (db clock)
 *  [ ] an answered request whose expires_at is in the future is never undelivered
 *  [ ] a delivered request is untouched by the undelivered transition (0 rows, no audit)
 *  [ ] concurrent ack vs sweeper (markUndelivered): exactly one wins, exactly one audit row
 *  [ ] after cancel, phrase and questions are NULL in the same statement and decision.reason = plugin_cancel
 *  [ ] resolved_at and delivered_at are set from the database clock (no JS Date sent)
 */
/**
 * ALY-268.4 (AC-18, D-02, AC-12 audit): ack, cancel and the undelivered transition over an in-memory repository that
 * implements the conditional-UPDATE contract (`transition` returns null when the row is not in a `from` state).
 */

const RUN = "11111111-1111-4111-8111-111111111111";
const REQ = "22222222-2222-4222-8222-222222222222";
const principal: LiveRequestPrincipal = { userId: "u-1", tenantId: "t-1", hookCredentialId: "hc-1" };
const T0 = new Date("2026-10-30T12:00:00.000Z");

function row(over: Partial<LiveRequestRow> = {}): LiveRequestRow {
  return {
    id: REQ, tenant_id: "t-1", run_id: RUN, user_id: "u-1", credential_id: "hc-1", kind: "permission", tu: "toolu_1", h: "h".repeat(64),
    hash: "a".repeat(64), risk: "normal", tool: "Read", phrase: "Read a file", questions: null, state: "pending", answerable: true,
    decision: null, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null, delivered_at: null,
    ...over,
  } as LiveRequestRow;
}

function setup(initial: LiveRequestRow, opts: { raceLoses?: boolean } = {}) {
  const store = new Map<string, LiveRequestRow>([[initial.id, initial]]);
  const audits: Array<Record<string, unknown>> = [];
  const transitions: TransitionArgs[] = [];
  const repository = {
    findById: jest.fn(async (tenantId: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === tenantId ? { ...r } : null;
    }),
    transitionWithAudit: jest.fn(async (args: TransitionArgs, build: (r: LiveRequestRow) => LiveAuditEntry) => {
      transitions.push(args);
      const r = store.get(args.id);
      if (opts.raceLoses || !r || r.tenant_id !== args.tenantId || !args.from.includes(r.state)) return null;
      const next: LiveRequestRow = {
        ...r,
        state: args.to,
        decision: args.decision ?? r.decision,
        phrase: r.state === "pending" ? null : r.phrase,
        questions: r.state === "pending" ? null : r.questions,
        resolved_at: ["answered", "terminal", "expired"].includes(args.to) ? T0 : r.resolved_at,
        delivered_at: args.to === "delivered" ? new Date(T0.getTime() + 4_000) : r.delivered_at,
      };
      store.set(r.id, next);
      audits.push(build({ ...next }) as unknown as Record<string, unknown>);
      return { ...next };
    }),
  };
  const events = { opened: jest.fn(), stateChanged: jest.fn() };
  const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, undefined, events);
  return { service, repository, store, audits, transitions, events };
}

const state = (s: ReturnType<typeof setup>): LiveRequestState => s.store.get(REQ)!.state;

describe("LiveRequestsService.ack (AC-18)", () => {
  it("marks an answered request delivered, sets delivered_at and audits with latency", async () => {
    const s = setup(row({ state: "answered", resolved_at: T0 }));
    await expect(s.service.ack(principal, REQ)).resolves.toEqual({ id: REQ, state: "delivered" });
    expect(state(s)).toBe("delivered");
    expect(s.store.get(REQ)!.delivered_at).not.toBeNull();
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ event: "delivered", requestId: REQ, runId: RUN, actorKind: "plugin", credentialId: "hc-1", tool: "Read" });
    expect(typeof s.audits[0].latencyMs).toBe("number");
    expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: RUN, state: "delivered" }));
  });

  it("is idempotent: a second ack is 200 with the same result and writes nothing", async () => {
    const s = setup(row({ state: "answered", resolved_at: T0 }));
    await s.service.ack(principal, REQ);
    await expect(s.service.ack(principal, REQ)).resolves.toEqual({ id: REQ, state: "delivered" });
    expect(s.audits).toHaveLength(1);
    expect(s.events.stateChanged).toHaveBeenCalledTimes(1);
  });

  it("ack before the answer is a coded 409 and changes nothing", async () => {
    const s = setup(row({ state: "pending" }));
    await expect(s.service.ack(principal, REQ)).rejects.toMatchObject({ code: "not_answered", status: 409 });
    expect(state(s)).toBe("pending");
    expect(s.audits).toHaveLength(0);
  });

  it.each(["terminal", "expired", "undelivered"] as const)("ack on a %s request is a no-op 200 returning its state", async (st) => {
    const s = setup(row({ state: st }));
    await expect(s.service.ack(principal, REQ)).resolves.toEqual({ id: REQ, state: st });
    expect(state(s)).toBe(st);
    expect(s.audits).toHaveLength(0);
  });

  it("a lost race (conditional update returns 0 rows) re-reads and answers with the winner's state", async () => {
    const s = setup(row({ state: "answered" }));
    s.repository.transitionWithAudit.mockImplementationOnce(async () => {
      s.store.set(REQ, { ...s.store.get(REQ)!, state: "delivered" });
      return null;
    });
    await expect(s.service.ack(principal, REQ)).resolves.toEqual({ id: REQ, state: "delivered" });
    expect(s.audits).toHaveLength(0);
  });

  it("a lost race whose winner left the request answered returns answered and never flips it", async () => {
    const s = setup(row({ state: "answered" }), { raceLoses: true });
    await expect(s.service.ack(principal, REQ)).resolves.toEqual({ id: REQ, state: "answered" });
    expect(state(s)).toBe("answered");
  });

  describe.each([
    ["other credential", { ...principal, hookCredentialId: "hc-2" }],
    ["other user (other run owner)", { ...principal, userId: "u-2" }],
    ["other tenant", { ...principal, tenantId: "t-2" }],
  ])("%s", (_name, other) => {
    it("ack and cancel are not_found and change nothing", async () => {
      const s = setup(row({ state: "answered" }));
      await expect(s.service.ack(other, REQ)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(s.service.cancel(other, REQ)).rejects.toBeInstanceOf(LiveRequestError);
      expect(state(s)).toBe("answered");
      expect(s.repository.transitionWithAudit).not.toHaveBeenCalled();
      expect(s.audits).toHaveLength(0);
    });
  });

  it("an unknown request id is not_found", async () => {
    const s = setup(row());
    await expect(s.service.ack(principal, "33333333-3333-4333-8333-333333333333")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("LiveRequestsService.cancel (AC-18)", () => {
  it("makes a pending request terminal with reason plugin_cancel, texts nulled, and audits", async () => {
    const s = setup(row());
    await expect(s.service.cancel(principal, REQ)).resolves.toEqual({ id: REQ, state: "terminal" });
    expect(s.transitions[0]).toMatchObject({ from: ["pending"], to: "terminal", decision: { reason: "plugin_cancel" } });
    expect(s.store.get(REQ)!.phrase).toBeNull();
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ event: "terminal", actorKind: "plugin", credentialId: "hc-1" });
    expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: RUN, state: "terminal" }));
  });

  it("is idempotent: a second cancel is 200 and writes nothing", async () => {
    const s = setup(row());
    await s.service.cancel(principal, REQ);
    await expect(s.service.cancel(principal, REQ)).resolves.toEqual({ id: REQ, state: "terminal" });
    expect(s.audits).toHaveLength(1);
  });

  it("cancel after answered keeps answered and returns its state", async () => {
    const s = setup(row({ state: "answered" }));
    await expect(s.service.cancel(principal, REQ)).resolves.toEqual({ id: REQ, state: "answered" });
    expect(state(s)).toBe("answered");
    expect(s.repository.transitionWithAudit).not.toHaveBeenCalled();
    expect(s.audits).toHaveLength(0);
  });

  it("a lost race to an answer returns the answered state", async () => {
    const s = setup(row());
    s.repository.transitionWithAudit.mockImplementationOnce(async () => {
      s.store.set(REQ, { ...s.store.get(REQ)!, state: "answered" });
      return null;
    });
    await expect(s.service.cancel(principal, REQ)).resolves.toEqual({ id: REQ, state: "answered" });
    expect(s.audits).toHaveLength(0);
  });

  it("an expired request stays expired (200)", async () => {
    const s = setup(row({ state: "expired" }));
    await expect(s.service.cancel(principal, REQ)).resolves.toEqual({ id: REQ, state: "expired" });
  });
});

describe("LiveRequestsService.markUndelivered (sweeper seam)", () => {
  it("moves an answered request past expiresAt + grace to undelivered and audits", async () => {
    const s = setup(row({ state: "answered", resolved_at: T0 }));
    await expect(s.service.markUndelivered("t-1", REQ)).resolves.toBe(true);
    expect(s.transitions[0]).toMatchObject({ from: ["answered"], to: "undelivered", expiredForSeconds: LIVE_UNDELIVERED_GRACE_SECONDS });
    expect(state(s)).toBe("undelivered");
    expect(s.audits[0]).toMatchObject({ event: "undelivered", actorKind: "system", credentialId: null });
    expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: RUN, state: "undelivered" }));
  });

  it("does nothing when the conditional update matches no row (already delivered or inside the grace)", async () => {
    const s = setup(row({ state: "delivered" }));
    await expect(s.service.markUndelivered("t-1", REQ)).resolves.toBe(false);
    expect(s.audits).toHaveLength(0);
  });

  it("the grace is a small positive constant", () => {
    expect(LIVE_UNDELIVERED_GRACE_SECONDS).toBeGreaterThan(0);
    expect(LIVE_UNDELIVERED_GRACE_SECONDS).toBeLessThanOrEqual(60);
  });
});

describe("team-required interceptor exemption", () => {
  const prisma = { team: { findMany: async () => [] } } as never;
  function pass(method: string, path: string): boolean {
    let reached = false;
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ method, path, user: { userId: "u", teamIds: ["a", "b"] } }) }) };
    const out = new TeamRequiredInterceptor(prisma).intercept(ctx as never, { handle: () => { reached = true; return of(null); } });
    // A gated route returns a pipeline that rejects with the team-selection error; consume it so nothing is left unhandled.
    out.subscribe({ error: () => undefined });
    return reached;
  }
  it("ack and cancel (exact method and shape) pass without a team", () => {
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/ack")).toBe(true);
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/cancel")).toBe(true);
  });
  it("open and decision (exact method and shape) pass without a team", () => {
    expect(pass("POST", "/api/live/requests")).toBe(true);
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/decision")).toBe(true);
  });
  it("open and decision other shapes stay behind the gate", () => {
    expect(pass("PUT", "/api/live/requests")).toBe(false);
    expect(pass("POST", "/api/live/requests/extra/segments/here")).toBe(false);
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/decision/x")).toBe(false);
    expect(pass("PUT", "/api/live/requests/33333333-3333-4333-8333-333333333333/decision")).toBe(false);
  });
  it("other shapes stay behind the gate", () => {
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/other")).toBe(false);
    expect(pass("POST", "/api/live/requests/33333333-3333-4333-8333-333333333333/ack/x")).toBe(false);
    expect(pass("DELETE", "/api/live/requests/33333333-3333-4333-8333-333333333333/cancel")).toBe(false);
  });
});

describe("controller id validation", () => {
  const pipe = new ParseUUIDPipe();
  it("ParseUUIDPipe rejects a non-UUID id and accepts a UUID", async () => {
    await expect(pipe.transform("not-a-uuid", { type: "param" })).rejects.toMatchObject({ status: 400 });
    await expect(pipe.transform(REQ, { type: "param" })).resolves.toBe(REQ);
  });
  it("the ack and cancel handlers declare the pipe on :id", () => {
    for (const name of ["ack", "cancel"]) {
      const types = Reflect.getMetadata("design:paramtypes", LiveRequestsController.prototype, name) as unknown[];
      expect(types).toHaveLength(2);
      const args = Reflect.getMetadata("__routeArguments__", LiveRequestsController, name) as Record<string, { pipes: unknown[] }>;
      const pipes = Object.values(args).flatMap((a) => a.pipes ?? []);
      expect(pipes).toContain(ParseUUIDPipe);
    }
  });
});

describe("transitionWithAudit (real repository over a fake transaction)", () => {
  const entry = { id: "a-1", tenantId: "t-1", requestId: REQ, runId: RUN, event: "delivered" } as unknown as LiveAuditEntry;
  const args: TransitionArgs = { tenantId: "t-1", id: REQ, from: ["answered"], to: "delivered" };
  function fakePrisma(queryResults: unknown[][], failOnInsert = false) {
    const log: string[] = [];
    const tx = {
      $executeRaw: jest.fn(async () => { log.push("lock"); return 1; }),
      $queryRaw: jest.fn(async () => {
        const next = queryResults.shift() ?? [];
        log.push(next.length ? "row" : "none");
        if (log.length > 2 && failOnInsert) throw new Error("audit insert failed");
        return next;
      }),
    };
    let committed = false;
    const prisma = {
      $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
        const out = await fn(tx);
        committed = true;
        return out;
      }),
    };
    return { prisma, tx, log, committed: () => committed };
  }

  it("a lost race (0 rows) writes no audit and takes no audit lock", async () => {
    const f = fakePrisma([[]]);
    const repo = new LiveRequestsRepository(f.prisma as never);
    await expect(repo.transitionWithAudit(args, () => entry)).resolves.toBeNull();
    expect(f.tx.$executeRaw).not.toHaveBeenCalled();
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("the update and the audit insert run on ONE transaction client", async () => {
    const f = fakePrisma([[{ id: REQ, state: "delivered" }], [{ seq: 1 }]]);
    const repo = new LiveRequestsRepository(f.prisma as never);
    await expect(repo.transitionWithAudit(args, () => entry)).resolves.toMatchObject({ id: REQ });
    expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(f.committed()).toBe(true);
  });

  it("an audit failure rejects the transaction callback, so nothing commits (rollback)", async () => {
    const f = fakePrisma([[{ id: REQ, state: "delivered" }], [{ seq: 1 }]], true);
    const repo = new LiveRequestsRepository(f.prisma as never);
    await expect(repo.transitionWithAudit(args, () => entry)).rejects.toThrow("audit insert failed");
    expect(f.committed()).toBe(false);
  });

  it("the service does not publish when the transition+audit throws", async () => {
    const s = setup(row({ state: "answered", resolved_at: T0 }));
    s.repository.transitionWithAudit.mockImplementationOnce(async () => { throw new Error("audit insert failed"); });
    await expect(s.service.ack(principal, REQ)).rejects.toThrow("audit insert failed");
    expect(s.events.stateChanged).not.toHaveBeenCalled();
  });
});
