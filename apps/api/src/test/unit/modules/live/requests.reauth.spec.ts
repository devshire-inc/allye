import { LoggerService } from "../../../../common/logging/logger.service.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { freshReauthRefusal } from "../../../../access/permissions/fresh-reauth.js";
import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import { OPTION_TABLE } from "../../../../modules/live/requests/options.js";
import { LIVE_REQUEST_ERRORS, LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { LiveRequestsService } from "../../../../modules/live/requests/requests.service.js";
import type { LiveAuditEntry, LiveRequestRow, TransitionArgs } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import type { DecisionRequestDto } from "../../../../modules/live/requests/dto/decision-request.dto.js";

/*
 * ALY-289.6 (BR-07, AC-25..AC-28): a fresh confirmation for every allow except allow_once at risk exactly `normal`.
 */

const KEY = "k".repeat(40);
const nonce = new LiveRequestNonce({ get: () => KEY });
const REQ = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);
const T0 = new Date("2026-10-30T12:00:00.000Z");
const NOW_S = 1_800_000_000;
const MESSAGE = "Confirm your password or MFA code again to continue.";
const ALL_IDS = OPTION_TABLE.map((o) => o.id);

function row(over: Partial<LiveRequestRow & { past_expiry: boolean }> = {}): LiveRequestRow & { past_expiry: boolean } {
  return {
    id: REQ, tenant_id: "t-1", run_id: "run-1", user_id: "u-1", credential_id: "hc-1", kind: "permission", tu: "toolu_1", h: HASH,
    hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file", questions: null, state: "pending", answerable: true,
    decision: { openSeq: 3 }, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null,
    delivered_at: null, past_expiry: false, options: ALL_IDS, ...over,
  } as LiveRequestRow & { past_expiry: boolean };
}

function setup(initial: LiveRequestRow & { past_expiry: boolean }) {
  const store = new Map([[initial.id, initial]]);
  const audits: LiveAuditEntry[] = [];
  const repository = {
    findForWait: jest.fn(async (t: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === t ? { ...r } : null;
    }),
    findById: jest.fn(async (t: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === t ? { ...r } : null;
    }),
    recordNonceFailure: jest.fn(async () => 1),
    countRecentAnswers: jest.fn(async () => ({ count: 0, oldestAgeSeconds: 20 })),
    transitionWithAudit: jest.fn(async (args: TransitionArgs, build: (r: LiveRequestRow) => LiveAuditEntry) => {
      const r = store.get(args.id);
      if (!r || r.state !== "pending") return null;
      const next = { ...r, state: args.to, decision: args.decision, phrase: null, questions: null, resolved_at: new Date(T0.getTime() + 4_000) } as typeof r;
      store.set(r.id, next);
      audits.push(build(next));
      return { ...next };
    }),
  };
  const events = { opened: jest.fn(), stateChanged: jest.fn() };
  const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, { textsAllowed: async () => true } as never, events, new LiveRequestNonce({ get: () => KEY }));
  return { service, repository, audits };
}

const body = (decision: Record<string, unknown>, r = row()): DecisionRequestDto => ({ hash: HASH, nonce: nonce.issue(r) as string, decision }) as DecisionRequestDto;
const caller = (authTime: unknown, principal: unknown = "jwt") => ({ userId: "u-1", tenantId: "t-1", principal, authTime }) as never;

const AUTH_TIMES: Array<[string, unknown, boolean]> = [
  ["fresh", NOW_S - 10, true],
  ["stale", NOW_S - 3600, false],
  ["missing", undefined, false],
  ["future", NOW_S + 60, false],
];

let nowSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
beforeEach(() => {
  nowSpy = jest.spyOn(Date, "now").mockReturnValue(NOW_S * 1000);
  warnSpy = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
});
afterEach(() => {
  nowSpy.mockRestore();
  warnSpy.mockRestore();
});

async function outcome(p: Promise<unknown>): Promise<"ok" | string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof LiveRequestError ? e.code : "other";
  }
}

describe("AC-28 matrix through decide: id x risk x auth_time", () => {
  const cases: Array<[string, string, string, unknown, boolean]> = [];
  for (const id of ALL_IDS) for (const risk of ["normal", "high"]) for (const [label, at, fresh] of AUTH_TIMES) cases.push([id, risk, label, at, fresh]);
  it.each(cases)("%s at %s risk with a %s auth_time", async (id, risk, _label, authTime, fresh) => {
    const r = row({ risk } as never);
    const s = setup(r);
    const exempt = id === "deny" || (id === "allow_once" && risk === "normal");
    const result = await outcome(s.service.decide(caller(authTime), REQ, body({ option: id }, r), null));
    expect(result).toBe(exempt || fresh ? "ok" : "REAUTH_REQUIRED");
    expect(s.audits).toHaveLength(exempt || fresh ? 1 : 0);
  });

  it("an unknown or empty risk counts as high", async () => {
    // stored options offer allow_once and allow_always: any risk other than exactly "normal" is high, so both need a fresh token
    for (const risk of ["", "weird", "NORMAL"]) {
      const r = row({ risk } as never);
      expect(await outcome(setup(r).service.decide(caller(NOW_S - 3600), REQ, body({ option: "allow_once" }, r), null))).toBe("REAUTH_REQUIRED");
      expect(await outcome(setup(r).service.decide(caller(NOW_S - 5), REQ, body({ option: "allow_once" }, r), null))).toBe("ok");
    }
    // allow_always is offered by the stored list and needs fresh at any risk other than the exempt pair
    const r = row({ risk: "" } as never);
    expect(await outcome(setup(r).service.decide(caller(NOW_S - 3600), REQ, body({ option: "allow_always" }, r), null))).toBe("REAUTH_REQUIRED");
    expect(await outcome(setup(r).service.decide(caller(NOW_S - 3600), REQ, body({ option: "allow_once" }, r), null))).toBe("REAUTH_REQUIRED");
  });

  it("a deny never needs it, even for a PAT-less odd principal", async () => {
    const r = row({ risk: "high" } as never);
    expect(await outcome(setup(r).service.decide(caller(undefined), REQ, body({ option: "deny" }, r), null))).toBe("ok");
  });

  it("a question answer never needs it", async () => {
    const q = row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: [{ question: "Q?", options: [{ label: "A" }] }], risk: "high", options: null } as never);
    expect(await outcome(setup(q).service.decide(caller(undefined), REQ, body({ answers: [{ q: 0, picks: [0] }] }, q), null))).toBe("ok");
  });

  it("legacy {behavior:allow} maps to allow_once: normal passes stale, high needs fresh", async () => {
    const normal = row({ risk: "normal", options: null } as never);
    expect(await outcome(setup(normal).service.decide(caller(NOW_S - 3600), REQ, body({ behavior: "allow" }, normal), null))).toBe("ok");
    const high = row({ risk: "high", options: ["allow_once", "deny"] } as never);
    expect(await outcome(setup(high).service.decide(caller(NOW_S - 3600), REQ, body({ behavior: "allow" }, high), null))).toBe("REAUTH_REQUIRED");
    expect(await outcome(setup(high).service.decide(caller(NOW_S - 5), REQ, body({ behavior: "allow" }, high), null))).toBe("ok");
  });

  it("the audit row carries the caller auth_time only when it is a finite positive number", async () => {
    const run = async (authTime: unknown) => {
      const s = setup(row());
      await s.service.decide(caller(authTime), REQ, body({ option: "allow_once" }), null);
      return s.audits[0].authTime;
    };
    expect(await run(NOW_S - 10)).toBe(NOW_S - 10);
    for (const bad of [undefined, null, 0, -5, NaN, Infinity, "123"]) expect(await run(bad)).toBeNull();
  });
});

describe("AC-28 exact 300 s boundary and non-jwt principals", () => {
  it("passes at exactly 300 s and fails at 301 s (through decide)", async () => {
    const r = row({ risk: "high" } as never);
    expect(await outcome(setup(r).service.decide(caller(NOW_S - 300), REQ, body({ option: "allow_always" }, r), null))).toBe("ok");
    expect(await outcome(setup(r).service.decide(caller(NOW_S - 301), REQ, body({ option: "allow_always" }, r), null))).toBe("REAUTH_REQUIRED");
  });
  it("the pure function, same boundary", () => {
    expect(freshReauthRefusal("jwt", NOW_S - 300, NOW_S * 1000)).toBeNull();
    expect(freshReauthRefusal("jwt", NOW_S - 301, NOW_S * 1000)?.code).toBe("REAUTH_REQUIRED");
  });
  it.each(["pat", "delegation"])("a %s principal is refused whatever the auth_time", (principal) => {
    for (const [, at] of AUTH_TIMES) expect(freshReauthRefusal(principal, at, NOW_S * 1000)).toMatchObject({ reason: "reauth_principal_forbidden", code: "REAUTH_REQUIRED" });
  });
});

describe("AC-26 ordering and refusal logging", () => {
  it("a refused decision changes nothing: no rate-limit count, no update, no audit, no nonce failure; logs auth.rejected without text", async () => {
    const r = row({ risk: "high" } as never);
    const s = setup(r);
    const e = await s.service.decide(caller(NOW_S - 3600), REQ, body({ option: "allow_always" }, r), null).catch((x) => x);
    expect(e).toBeInstanceOf(LiveRequestError);
    expect(e.code).toBe("REAUTH_REQUIRED");
    expect(s.repository.countRecentAnswers).not.toHaveBeenCalled();
    expect(s.repository.transitionWithAudit).not.toHaveBeenCalled();
    expect(s.repository.recordNonceFailure).not.toHaveBeenCalled();
    expect(s.audits).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith("auth.rejected", expect.objectContaining({
      service: "LiveRequestsService",
      user: { id: "u-1" },
      data: expect.objectContaining({ event: "auth.rejected", reason: "reauth_required", principal: "jwt" }),
    }));
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("Read a file");
  });

  it("a wrong nonce is refused as before, even with a stale token (nonce check first)", async () => {
    const r = row({ risk: "high" } as never);
    const s = setup(r);
    const b = { ...body({ option: "allow_always" }, r), nonce: "0".repeat(64) };
    expect(await outcome(s.service.decide(caller(NOW_S - 3600), REQ, b, null))).toBe("nonce_mismatch");
  });

  it("an identical repeat of a settled decision with a stale token still returns 200", async () => {
    const r = row({ risk: "high" } as never);
    const s = setup(r);
    const first = await s.service.decide(caller(NOW_S - 10), REQ, body({ option: "allow_always" }, r), "Phone");
    await expect(s.service.decide(caller(NOW_S - 3600), REQ, body({ option: "allow_always" }, r), "Phone")).resolves.toEqual(first);
  });
});

describe("AC-27 contract through the global filter", () => {
  it("answers 403 with error.message.code REAUTH_REQUIRED and the exact message", async () => {
    const r = row({ risk: "high" } as never);
    const e = await setup(r).service.decide(caller(undefined), REQ, body({ option: "allow_always" }, r), null).catch((x) => x);
    expect(e).toBeInstanceOf(LiveRequestError);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    const host = { switchToHttp: () => ({ getRequest: () => ({ method: "POST", path: "/api/live/requests/x/decision", url: "/api/live/requests/x/decision" }), getResponse: () => res }) };
    new GlobalExceptionsFilter().catch(e, host as never);
    expect(res.status).toHaveBeenCalledWith(403);
    const sent = res.json.mock.calls[0][0];
    expect(sent.error.statusCode).toBe(403);
    expect(sent.error.message).toEqual({ code: "REAUTH_REQUIRED", message: MESSAGE });
  });
  it("is a row of the table with a message unique among the rows", () => {
    expect(LIVE_REQUEST_ERRORS.REAUTH_REQUIRED).toEqual({ status: 403, message: MESSAGE });
    const messages = Object.values(LIVE_REQUEST_ERRORS).map((v) => v.message);
    expect(new Set(messages).size).toBe(messages.length);
  });
});
