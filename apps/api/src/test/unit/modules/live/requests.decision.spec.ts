import * as crypto from "node:crypto";

jest.mock("node:crypto", () => {
  const actual = jest.requireActual("node:crypto");
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) };
});

import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import { assertInteractiveSession, classifyLiveCaller } from "../../../../modules/live/requests/session-class.guard.js";
import { LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { LiveRequestsService } from "../../../../modules/live/requests/requests.service.js";
import type { LiveAuditEntry, LiveRequestRow, TransitionArgs } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import type { DecisionRequestDto } from "../../../../modules/live/requests/dto/decision-request.dto.js";

/*
 * Owed to slice 10 (real database, NOT executed here):
 *  [ ] decision UPDATE: state='pending' AND expires_at > db now AND nonce_failures < 3 matches one row, writes decision + resolved_at
 *  [ ] AC-09 concurrent decision vs decision / decision vs plugin cancel: exactly one wins, one audit row, loser 409 already_answered
 *  [ ] recordNonceFailure concurrent mismatches get distinct counts 1,2,3 and the 4th returns no row
 *  [ ] countRecentAnswers counts only 'answered' audit rows of the user in the last 60 s (db clock)
 *  [ ] audit 'answered' row: actor_user_id, client_kind 'interactive', device, latency_ms, decision_summary without texts
 */

const KEY = "k".repeat(40);
const nonce = new LiveRequestNonce({ get: () => KEY });
const REQ = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);
const T0 = new Date("2026-10-30T12:00:00.000Z");
// ALY-289.6: a first-party session with a fresh sign-in (auth_time in seconds), so the allow paths reach the update.
const FRESH_AUTH_TIME = Math.floor(Date.now() / 1000);
const owner = { userId: "u-1", tenantId: "t-1", principal: "jwt", authTime: FRESH_AUTH_TIME };

function row(over: Partial<LiveRequestRow & { past_expiry: boolean }> = {}): LiveRequestRow & { past_expiry: boolean } {
  return {
    id: REQ, tenant_id: "t-1", run_id: "run-1", user_id: "u-1", credential_id: "hc-1", kind: "permission", tu: "toolu_1", h: HASH,
    hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file", questions: null, state: "pending", answerable: true,
    decision: { openSeq: 3 }, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null,
    delivered_at: null, past_expiry: false, ...over,
  } as LiveRequestRow & { past_expiry: boolean };
}

const QUESTIONS = [
  { question: "Which one?", options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
  { question: "Which many?", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
];

function setup(initial: LiveRequestRow & { past_expiry: boolean }, opts: { raceLoses?: boolean; recent?: number; texts?: boolean; key?: string | undefined; device?: string } = {}) {
  const store = new Map([[initial.id, initial]]);
  const audits: LiveAuditEntry[] = [];
  const transitions: TransitionArgs[] = [];
  const repository = {
    findForWait: jest.fn(async (t: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === t ? { ...r } : null;
    }),
    findById: jest.fn(async (t: string, id: string) => {
      const r = store.get(id);
      return r && r.tenant_id === t ? { ...r } : null;
    }),
    recordNonceFailure: jest.fn(async (t: string, id: string, max: number) => {
      const r = store.get(id);
      if (!r || r.tenant_id !== t || r.state !== "pending" || r.nonce_failures >= max) return null;
      r.nonce_failures += 1;
      return r.nonce_failures;
    }),
    countRecentAnswers: jest.fn(async () => ({ count: opts.recent ?? 0, oldestAgeSeconds: 20 })),
    transitionWithAudit: jest.fn(async (args: TransitionArgs, build: (r: LiveRequestRow) => LiveAuditEntry) => {
      transitions.push(args);
      const r = store.get(args.id);
      if (opts.raceLoses && r) store.set(r.id, { ...r, state: "answered", decision: { behavior: "deny", fp: "someone-else" } });
      if (opts.raceLoses || !r || r.state !== "pending" || r.nonce_failures >= (args.maxNonceFailures ?? 99)) return null;
      const next = { ...r, state: args.to, decision: args.decision, phrase: null, questions: null, resolved_at: new Date(T0.getTime() + 4_000) } as typeof r;
      store.set(r.id, next);
      audits.push(build(next));
      return { ...next };
    }),
  };
  const events = { opened: jest.fn(), stateChanged: jest.fn() };
  const n = new LiveRequestNonce({ get: () => ("key" in opts ? opts.key : KEY) });
  const service = new LiveRequestsService(
    repository as never,
    { ownerSeenWithin: () => true },
    { textsAllowed: async () => opts.texts !== false } as never,
    events,
    n,
  );
  return { service, repository, store, audits, transitions, events };
}

const goodNonce = (r = row()) => nonce.issue(r) as string;
function body(decision: Record<string, unknown>, over: Record<string, unknown> = {}): DecisionRequestDto {
  return { hash: HASH, nonce: goodNonce(), decision, ...over } as DecisionRequestDto;
}
const allow = { behavior: "allow" };
async function code(p: Promise<unknown>): Promise<LiveRequestError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(LiveRequestError);
    return e as LiveRequestError;
  }
  throw new Error("expected a rejection");
}

describe("session class (AC-07, D-15)", () => {
  const cases: Array<[string, Record<string, unknown> | undefined, string]> = [
    ["MCP delegation", { principal: "delegation", isMcpDelegation: true }, "MCP"],
    ["hook credential", { principal: "hook", isHookCredential: true }, "paired device"],
    ["PAT", { principal: "pat", patScopes: ["agent_runs:write"] }, "personal access token"],
    ["execution token", { principal: "execution" }, "execution token"],
    ["unknown principal (CLI, device code and API key do not exist as principals)", { principal: "api-key" }, "This credential"],
    ["no principal", undefined, "This credential"],
  ];
  it.each(cases)("%s is refused with interactive_session_required and its own message", (_n, user, fragment) => {
    let error: unknown;
    try {
      assertInteractiveSession(user);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LiveRequestError);
    expect((error as LiveRequestError).code).toBe("interactive_session_required");
    expect((error as LiveRequestError).getStatus()).toBe(403);
    expect(JSON.stringify((error as LiveRequestError).getResponse())).toContain(fragment);
  });
  it("the five messages are distinct", () => {
    const msgs = new Set(cases.map(([, user]) => {
      try { assertInteractiveSession(user); } catch (e) { return JSON.stringify((e as LiveRequestError).getResponse()); }
      return "";
    }));
    expect(msgs.size).toBe(5);
  });
  it("only the jwt principal is an interactive session", () => {
    expect(classifyLiveCaller({ principal: "jwt" })).toBe("interactive");
    expect(() => assertInteractiveSession({ principal: "jwt" })).not.toThrow();
    expect(classifyLiveCaller({ principal: "JWT" })).toBe("unknown");
  });
});

describe("LiveRequestsService.decide", () => {
  it("answers a permission: decision shape, audit without texts, event, original result", async () => {
    const s = setup(row());
    await expect(s.service.decide(owner, REQ, body({ behavior: "deny", message: "no thanks" }), "Laptop")).resolves.toEqual({ id: REQ, state: "answered" });
    const stored = s.transitions[0].decision as Record<string, unknown>;
    expect(stored).toMatchObject({ behavior: "deny", message: "no thanks" });
    expect(typeof stored.fp).toBe("string");
    expect(s.transitions[0]).toMatchObject({ from: ["pending"], to: "answered", requireUnexpired: true });
    expect(s.audits[0]).toMatchObject({ event: "answered", actorKind: "user", actorUserId: "u-1", clientKind: "interactive", device: "Laptop", latencyMs: 4000, decisionSummary: "deny" });
    expect(JSON.stringify(s.audits[0])).not.toContain("no thanks");
    expect(s.events.stateChanged).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ id: REQ, runId: "run-1", state: "answered" }));
  });

  it("answers a question and cleans other (bidi, tag, zero-width stripped, NFC)", async () => {
    const s = setup(row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS }));
    const other = "é‮​\u{E0041}x\u0007";
    await s.service.decide(owner, REQ, body({ answers: [{ q: 1, picks: [0, 1] }, { q: 0, picks: [], other }] }), null);
    const stored = s.transitions[0].decision as { answers: unknown[] };
    expect(stored.answers).toEqual([{ q: 0, picks: [], other: "éx" }, { q: 1, picks: [0, 1] }]);
    expect(s.audits[0].decisionSummary).toBe("answered 2 questions");
    expect(JSON.stringify(s.audits[0])).not.toContain("x");
  });

  describe("owner", () => {
    it("another user of the same tenant gets not_found", async () => {
      expect((await code(setup(row()).service.decide({ userId: "u-2", tenantId: "t-1" }, REQ, body(allow), null))).code).toBe("not_found");
    });
    it("a user of another tenant gets not_found", async () => {
      expect((await code(setup(row()).service.decide({ userId: "u-1", tenantId: "t-2" }, REQ, body(allow), null))).code).toBe("not_found");
    });
  });

  describe("state and gate", () => {
    it("expired by the database clock is 410 and nothing is written", async () => {
      const s = setup(row({ past_expiry: true }));
      expect((await code(s.service.decide(owner, REQ, body(allow), null))).getStatus()).toBe(410);
      expect(s.transitions).toHaveLength(0);
    });
    it("an expired-state row is 410; a terminal row is 409 already_answered by terminal", async () => {
      expect((await code(setup(row({ state: "expired" })).service.decide(owner, REQ, body(allow), null))).code).toBe("expired");
      const e = await code(setup(row({ state: "terminal" })).service.decide(owner, REQ, body(allow), null));
      expect(e.getResponse()).toMatchObject({ code: "already_answered", by: "terminal" });
    });
    it("Detailed Live off at decision time is 409 not_answerable (fail closed)", async () => {
      const s = setup(row(), { texts: false });
      expect((await code(s.service.decide(owner, REQ, body(allow), null))).code).toBe("not_answerable");
      expect(s.transitions).toHaveLength(0);
    });
    it("a request stored not answerable is 409 not_answerable", async () => {
      expect((await code(setup(row({ answerable: false })).service.decide(owner, REQ, body(allow), null))).code).toBe("not_answerable");
    });
    it("a missing or short nonce key rejects every decision, fail closed", async () => {
      for (const key of [undefined, "short"]) {
        const s = setup(row(), { key });
        expect((await code(s.service.decide(owner, REQ, body(allow), null))).code).toBe("not_answerable");
        expect(s.transitions).toHaveLength(0);
      }
    });
  });

  describe("hash and nonce (AC-25)", () => {
    it("a wrong hash is 409 hash_mismatch and is not counted", async () => {
      const s = setup(row());
      expect((await code(s.service.decide(owner, REQ, body(allow, { hash: "b".repeat(64) }), null))).code).toBe("hash_mismatch");
      expect(s.repository.recordNonceFailure).not.toHaveBeenCalled();
    });
    it("three wrong nonces: 403, 403, then 423; a correct nonce after the lock is still rejected", async () => {
      const s = setup(row());
      const wrong = () => s.service.decide(owner, REQ, body(allow, { nonce: "0".repeat(64) }), null);
      expect((await code(wrong())).code).toBe("nonce_mismatch");
      expect((await code(wrong())).code).toBe("nonce_mismatch");
      const third = await code(wrong());
      expect(third.code).toBe("request_locked");
      expect(third.getStatus()).toBe(423);
      const after = await code(s.service.decide(owner, REQ, body(allow), null));
      expect(after.code).toBe("request_locked");
      expect(s.transitions).toHaveLength(0);
      expect(s.store.get(REQ)!.nonce_failures).toBe(3);
    });
    it("the lock guard is part of the winning UPDATE", async () => {
      const s = setup(row());
      await s.service.decide(owner, REQ, body(allow), null);
      expect(s.transitions[0].maxNonceFailures).toBe(3);
    });
    it("the nonce is HMAC-SHA256 over id|owner|hash|expiresAt epoch ms and compared with timingSafeEqual", async () => {
      const r = row();
      const expected = crypto.createHmac("sha256", KEY).update(`${r.id}|${r.user_id}|${r.hash}|${r.expires_at.getTime()}`).digest("hex");
      expect(nonce.issue(r)).toBe(expected);
      expect(nonce.issue({ ...r, expires_at: new Date(r.expires_at.getTime() + 1) })).not.toBe(expected);
      const spy = crypto.timingSafeEqual as unknown as jest.Mock;
      spy.mockClear();
      expect(nonce.verify(r, expected)).toBe(true);
      expect(nonce.verify(r, "short")).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    });
    it("without a usable key issue returns null and verify is false", () => {
      const none = new LiveRequestNonce({ get: () => "x".repeat(31) });
      expect(none.issue(row())).toBeNull();
      expect(none.verify(row(), "anything")).toBe(false);
      expect(new LiveRequestNonce().usable()).toBe(false);
    });
    it("the nonce is never in the audit, the stored decision or the event", async () => {
      const s = setup(row());
      const b = body(allow);
      await s.service.decide(owner, REQ, b, null);
      const dump = JSON.stringify([s.audits, s.transitions, s.events.stateChanged.mock.calls, s.store.get(REQ)]);
      expect(dump).not.toContain(b.nonce);
    });
    it("a failed nonce attempt does not log or store the presented value", async () => {
      const s = setup(row());
      const bad = "f".repeat(64);
      await code(s.service.decide(owner, REQ, body(allow, { nonce: bad }), null));
      expect(JSON.stringify(s.repository.recordNonceFailure.mock.calls)).not.toContain(bad);
    });
  });

  describe("content (BR-05, AC-08)", () => {
    it("high risk: a legacy allow is 403 option_not_offered (implied set is deny only), a legacy deny is fine", async () => {
      const s = setup(row({ risk: "high" }));
      expect((await code(s.service.decide(owner, REQ, body(allow), null))).code).toBe("option_not_offered");
      expect(s.transitions).toHaveLength(0);
      await expect(s.service.decide(owner, REQ, body({ behavior: "deny" }), null)).resolves.toEqual({ id: REQ, state: "answered" });
    });
    it.each([
      ["always", { behavior: "allow", always: true }],
      ["remember", { behavior: "allow", remember: true }],
      ["updatedInput", { behavior: "allow", updatedInput: { command: "rm" } }],
      ["input edit", { behavior: "allow", input: {} }],
      ["unknown behavior", { behavior: "allow_always" }],
      ["no behavior", {}],
    ])("permission with %s is invalid_request", async (_n, decision) => {
      const s = setup(row());
      expect((await code(s.service.decide(owner, REQ, body(decision), null))).code).toBe("invalid_request");
      expect(s.transitions).toHaveLength(0);
    });
    it("message is capped at 200 characters", async () => {
      expect((await code(setup(row()).service.decide(owner, REQ, body({ behavior: "deny", message: "m".repeat(201) }), null))).code).toBe("invalid_request");
      await expect(setup(row()).service.decide(owner, REQ, body({ behavior: "deny", message: "m".repeat(200) }), null)).resolves.toBeDefined();
    });
    it("a question decision on a permission and a permission decision on a question are invalid", async () => {
      expect((await code(setup(row()).service.decide(owner, REQ, body({ answers: [] }), null))).code).toBe("invalid_request");
      const q = row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS });
      expect((await code(setup(q).service.decide(owner, REQ, body(allow), null))).code).toBe("invalid_request");
    });

    describe("question answers", () => {
      const q = () => setup(row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS }));
      const bad = (answers: unknown) => code(q().service.decide(owner, REQ, body({ answers: answers as never }), null));
      it.each([
        ["index out of range", [{ q: 0, picks: [3] }, { q: 1, picks: [0] }]],
        ["negative index", [{ q: 0, picks: [-1] }, { q: 1, picks: [0] }]],
        ["non-integer pick", [{ q: 0, picks: [0.5] }, { q: 1, picks: [0] }]],
        ["string pick", [{ q: 0, picks: ["0"] }, { q: 1, picks: [0] }]],
        ["missing question", [{ q: 0, picks: [0] }]],
        ["extra question", [{ q: 0, picks: [0] }, { q: 1, picks: [0] }, { q: 2, picks: [0] }]],
        ["duplicate question", [{ q: 0, picks: [0] }, { q: 0, picks: [1] }]],
        ["q out of range", [{ q: 0, picks: [0] }, { q: 5, picks: [0] }]],
        ["many picks on a single-select", [{ q: 0, picks: [0, 1] }, { q: 1, picks: [0] }]],
        ["nothing chosen or typed", [{ q: 0, picks: [] }, { q: 1, picks: [0] }]],
        ["other too long", [{ q: 0, picks: [], other: "o".repeat(501) }, { q: 1, picks: [0] }]],
        ["unknown key in an answer", [{ q: 0, picks: [0], always: true }, { q: 1, picks: [0] }]],
      ])("%s is invalid_answer", async (_n, answers) => {
        expect((await bad(answers)).code).toBe("invalid_answer");
      });
      it("answers that is not an array, and extra keys on the decision, are refused", async () => {
        expect((await bad("x")).code).toBe("invalid_answer");
        const e = await code(q().service.decide(owner, REQ, body({ answers: [], remember: true }), null));
        expect(e.code).toBe("invalid_request");
      });
      it("other of exactly 500 characters is accepted", async () => {
        await expect(q().service.decide(owner, REQ, body({ answers: [{ q: 0, picks: [], other: "o".repeat(500) }, { q: 1, picks: [1] }] }), null)).resolves.toBeDefined();
      });
    });
  });

  describe("decide by option id (ALY-289 AC-08..AC-13, AC-16, AC-17)", () => {
    const OPTS = ["allow_once", "allow_session", "allow_always", "deny"];
    const withOpts = (over: Partial<LiveRequestRow> = {}) => row({ options: OPTS, ...over } as never);
    const opt = (id: string, message?: string) => ({ option: id, ...(message === undefined ? {} : { message }) });
    const nonceFor = (r = withOpts()) => nonce.issue(r) as string;
    const bodyFor = (decision: Record<string, unknown>, r = withOpts()) => body(decision, { nonce: nonceFor(r) });

    it.each(["normal", "high"])("AC-08 an offered allow_always is accepted at %s risk and stored with the table behavior", async (risk) => {
      const r = withOpts({ risk } as never);
      const s = setup(r);
      await expect(s.service.decide(owner, REQ, bodyFor(opt("allow_always"), r), null)).resolves.toEqual({ id: REQ, state: "answered" });
      expect(s.transitions[0].decision).toMatchObject({ behavior: "allow", option: "allow_always" });
      expect(s.audits[0].decisionSummary).toBe("allow");
    });
    it("AC-09 an id the row does not offer is 403 option_not_offered with a constant message, nothing changes", async () => {
      const s = setup(withOpts());
      const e = await code(s.service.decide(owner, REQ, bodyFor(opt("allow_folder")), null));
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse()).toEqual({ code: "option_not_offered", message: expect.any(String) });
      expect(JSON.stringify(e.getResponse())).not.toContain("allow_folder");
      expect(s.transitions).toHaveLength(0);
      expect(s.audits).toHaveLength(0);
      expect((await code(setup(withOpts()).service.decide(owner, REQ, bodyFor(opt("nonsense")), null))).code).toBe("option_not_offered");
    });
    it("AC-09 the offered check comes after the hash and nonce checks", async () => {
      const s = setup(withOpts());
      expect((await code(s.service.decide(owner, REQ, { ...bodyFor(opt("allow_folder")), hash: "b".repeat(64) }, null))).code).toBe("hash_mismatch");
      expect((await code(s.service.decide(owner, REQ, body(opt("allow_folder"), { nonce: "f".repeat(64) }), null))).code).toBe("nonce_mismatch");
    });
    it("AC-09 a legacy row (no options) offers allow_once and deny at normal risk, only deny otherwise", async () => {
      await expect(setup(row()).service.decide(owner, REQ, body(opt("allow_once")), null)).resolves.toBeDefined();
      expect((await code(setup(row()).service.decide(owner, REQ, body(opt("allow_session")), null))).code).toBe("option_not_offered");
      const hi = row({ risk: "high" });
      expect((await code(setup(hi).service.decide(owner, REQ, body(opt("allow_once"), { nonce: nonce.issue(hi) as string }), null))).code).toBe("option_not_offered");
      await expect(setup(hi).service.decide(owner, REQ, body(opt("deny"), { nonce: nonce.issue(hi) as string }), null)).resolves.toBeDefined();
    });
    it.each([
      ["both option and behavior", { option: "deny", behavior: "deny" }],
      ["neither", {}],
      ["neither but a message", { message: "x" }],
      ["a non-string id", { option: 3 }],
      ["a null id", { option: null }],
      ["a message with an allow id", { option: "allow_folder", message: "x" }],
      ["a legacy allow with a message", { behavior: "allow", message: "x" }],
      ["extra key updatedPermissions", { option: "deny", updatedPermissions: [] }],
      ["extra key rules", { option: "deny", rules: [] }],
      ["extra key remember", { option: "deny", remember: true }],
      ["extra key on a legacy body", { behavior: "deny", remember: true }],
    ])("AC-10 %s is 400 invalid_request, before any offered check", async (_n, decision) => {
      const s = setup(withOpts());
      // the ids used here are not offered by the row: a shape failure must still win over option_not_offered.
      expect((await code(s.service.decide(owner, REQ, bodyFor(decision), null))).code).toBe("invalid_request");
      expect(s.transitions).toHaveLength(0);
    });
    it("AC-11 a legacy allow reads as allow_once and a legacy deny as deny, with the same offered check", async () => {
      const a = setup(withOpts());
      await a.service.decide(owner, REQ, bodyFor(allow), null);
      expect(a.transitions[0].decision).toMatchObject({ behavior: "allow", option: "allow_once" });
      const d = setup(withOpts());
      await d.service.decide(owner, REQ, bodyFor({ behavior: "deny", message: "no" }), null);
      expect(d.transitions[0].decision).toMatchObject({ behavior: "deny", option: "deny", message: "no" });
      const only = withOpts({ options: ["deny", "allow_session"] } as never);
      expect((await code(setup(only).service.decide(owner, REQ, bodyFor(allow, only), null))).code).toBe("option_not_offered");
    });
    it("AC-13 deny keeps a cleaned message capped at 200; a message that cleans to nothing is dropped and the option stays", async () => {
      const s = setup(withOpts());
      await s.service.decide(owner, REQ, bodyFor(opt("deny", "  too bad ")), null);
      expect(s.transitions[0].decision).toMatchObject({ option: "deny", message: "too bad" });
      expect((await code(setup(withOpts()).service.decide(owner, REQ, bodyFor(opt("deny", "m".repeat(201))), null))).code).toBe("invalid_request");
      const e = setup(withOpts());
      await e.service.decide(owner, REQ, bodyFor(opt("deny", "   ")), null);
      expect(e.transitions[0].decision).toMatchObject({ behavior: "deny", option: "deny" });
      expect(e.transitions[0].decision).not.toHaveProperty("message");
    });
    it("AC-16 the same actor and device repeating an option get 200 with the original result; another option is 409 by allye", async () => {
      const s = setup(withOpts());
      const first = await s.service.decide(owner, REQ, bodyFor(opt("allow_session")), "Phone");
      await expect(s.service.decide(owner, REQ, bodyFor(opt("allow_session")), "Phone")).resolves.toEqual(first);
      expect(s.transitions).toHaveLength(1);
      expect((await code(s.service.decide(owner, REQ, bodyFor(opt("allow_once")), "Phone"))).getResponse()).toMatchObject({ code: "already_answered", by: "allye" });
    });
    it("AC-16 {behavior:allow} then {option:allow_once} (an app update) is 409 by allye", async () => {
      const s = setup(withOpts());
      await s.service.decide(owner, REQ, bodyFor(allow), "Phone");
      expect((await code(s.service.decide(owner, REQ, bodyFor(opt("allow_once")), "Phone"))).getResponse()).toMatchObject({ code: "already_answered", by: "allye" });
    });
    it("AC-17 the answered audit row holds option id, scope, risk and the caller auth_time; no text", async () => {
      const r = withOpts({ risk: "high" } as never);
      const s = setup(r);
      await s.service.decide(owner, REQ, bodyFor(opt("allow_session"), r), null);
      expect(s.audits[0]).toMatchObject({ event: "answered", optionId: "allow_session", optionScope: "session", risk: "high", decisionSummary: "allow" });
      expect(s.audits[0].authTime).toBe(FRESH_AUTH_TIME);
      expect(JSON.stringify(s.audits[0])).not.toContain("Yes");
    });
    it("AC-17 a question answer leaves option_id and option_scope null", async () => {
      const q = row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS });
      const s = setup(q);
      await s.service.decide(owner, REQ, body({ answers: [{ q: 0, picks: [0] }, { q: 1, picks: [1] }] }, { nonce: nonce.issue(q) as string }), null);
      expect(s.audits[0].optionId ?? null).toBeNull();
      expect(s.audits[0].optionScope ?? null).toBeNull();
    });
  });

  describe("race and idempotency (AC-09, AC-26)", () => {
    it("two decisions: exactly one wins, the loser gets 409 already_answered by allye", async () => {
      const s = setup(row());
      const [a, b] = await Promise.allSettled([
        s.service.decide(owner, REQ, body(allow), null),
        s.service.decide(owner, REQ, body({ behavior: "deny" }), null),
      ]);
      const results = [a, b];
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(lost.reason.getResponse()).toMatchObject({ code: "already_answered", by: "allye" });
      expect(s.audits).toHaveLength(1);
    });
    it("a fake repository that returns 0 rows for the UPDATE makes the caller the loser", async () => {
      const s = setup(row(), { raceLoses: true });
      const e = await code(s.service.decide(owner, REQ, body(allow), null));
      expect(e.getStatus()).toBe(409);
      expect(s.audits).toHaveLength(0);
      expect(s.events.stateChanged).not.toHaveBeenCalled();
    });
    it("an identical repeat (same actor, device, body) returns 200 with the original result and writes nothing more", async () => {
      const s = setup(row());
      const b = body({ behavior: "deny", message: "no" });
      const first = await s.service.decide(owner, REQ, b, "Phone");
      await expect(s.service.decide(owner, REQ, b, "Phone")).resolves.toEqual(first);
      expect(s.transitions).toHaveLength(1);
    });
    it("a different body or device after the answer is 409 already_answered", async () => {
      const s = setup(row());
      await s.service.decide(owner, REQ, body({ behavior: "deny" }), "Phone");
      expect((await code(s.service.decide(owner, REQ, body({ behavior: "allow" }), "Phone"))).getResponse()).toMatchObject({ code: "already_answered", by: "allye" });
      expect((await code(s.service.decide(owner, REQ, body({ behavior: "deny" }), "Tablet"))).code).toBe("already_answered");
    });
    it("the fingerprint is ignored by wait (no key leaks into the plugin answer)", async () => {
      const { toWaitResult } = await import("../../../../modules/live/requests/requests.service.js");
      expect(toWaitResult({ state: "answered", kind: "permission", decision: { behavior: "deny", message: "m", fp: "x" } as never })).toEqual({
        status: "answered",
        decision: { behavior: "deny", message: "m" },
      });
      expect(toWaitResult({ state: "answered", kind: "question", decision: { answers: [{ q: 0, picks: [1] }], fp: "x" } as never })).toEqual({
        status: "answered",
        decision: { answers: [{ q: 0, picks: [1] }] },
      });
    });
  });

  it("the 11th decision of a user in a minute is 429 rate_limited with retryAfter", async () => {
    const s = setup(row(), { recent: 10 });
    const e = await code(s.service.decide(owner, REQ, body(allow), null));
    expect(e.getResponse()).toMatchObject({ code: "rate_limited", retryAfter: 40 });
    expect(s.transitions).toHaveLength(0);
    await expect(setup(row(), { recent: 9 }).service.decide(owner, REQ, body(allow), null)).resolves.toBeDefined();
  });
});
