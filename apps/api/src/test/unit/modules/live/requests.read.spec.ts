import "reflect-metadata";
import { ArgumentsHost, CanActivate, ExecutionContext, INestApplication, Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import { LiveRequestsController, LiveRunRequestsController } from "../../../../modules/live/requests/requests.controller.js";
import { LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { buildRequestEvent } from "../../../../modules/live/requests/requests.events.js";
import {
  LIVE_REQUEST_AUDIT_CAP,
  LIVE_REQUEST_LIST_CAP,
  LiveRequestsReadService,
  decisionSummary,
  toRequestListItem,
} from "../../../../modules/live/requests/requests.read.js";
import { LiveRequestsService, WAIT_REASONS, toWaitResult } from "../../../../modules/live/requests/requests.service.js";
import { LIVE_WIRE_SHAPES, wireShapeViolations, type LiveWireShapeName } from "../../../../modules/live/requests/requests.types.js";
import type { LiveAuditRow, LiveRequestRow } from "../../../../modules/live/infrastructure/live-requests.repository.js";

/**
 * ALY-268.8 (AC-12 owner read, AC-15, AC-23, D-02): the owner read of a run's requests and the wire schema tests of every D-02
 * shape. A schema test fails on a missing field, an extra field and a wrong type (see `wireShapeViolations`).
 *
 * Owed to slice 10 (real database, not executed here): ownsRun / listRecentByRun / listAuditForRequests SQL (tenant + user + run
 * predicates, LIMIT, the row_number() cap per request, ordering newest first / seq ascending, IN list of uuids against a uuid
 * column), and one real GET through the app with the real nonce key.
 * VAPID: this slice only owns the shape constant `LIVE_WIRE_SHAPES.vapidKey` ({key}) and its shape test. Slice 9 MUST assert the real
 * GET /api/live/push/vapid-key output against LIVE_WIRE_SHAPES.vapidKey (import it; do not redefine the shape).
 */

const T1 = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const RUN = "44444444-4444-4444-8444-444444444444";
const REQ = "55555555-5555-4555-8555-555555555555";
const KEY = "k".repeat(40);
const NONCE = new LiveRequestNonce({ get: () => KEY });
const NO_KEY = new LiveRequestNonce({ get: () => undefined });
const T0 = new Date("2026-10-30T12:00:00.000Z");
const HASH = "a".repeat(64);
const CANARY = "CANARY_SECRET_9f3a";
const QUESTIONS = [{ header: "DB", question: "Which?", options: [{ label: "A", description: "first" }] }];

function row(over: Partial<LiveRequestRow> = {}): LiveRequestRow {
  return {
    id: REQ, tenant_id: T1, run_id: RUN, user_id: OWNER, credential_id: `cred-${CANARY}`, kind: "permission", tu: "toolu_1", h: "h".repeat(64),
    hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file", questions: null, state: "pending", answerable: true,
    decision: { openSeq: 987654, openAfter: 876543, fp: `fp-${CANARY}` }, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0,
    resolved_at: null, delivered_at: null,
    ...over,
  } as LiveRequestRow;
}

function audit(over: Partial<LiveAuditRow> = {}): LiveAuditRow {
  return {
    id: "a-1", tenant_id: T1, request_id: REQ, run_id: RUN, seq: 1, event: "opened", actor_kind: "plugin", actor_user_id: OWNER,
    client_kind: "plugin", device: "Pixel", latency_ms: 12, tool: `Bash-${CANARY}`, risk: "normal", input_hash: `ih-${CANARY}`,
    phrase_hash: `ph-${CANARY}`, decision_summary: "allow", credential_id: `cred-${CANARY}`, at: T0,
    ...over,
  } as LiveAuditRow;
}

const ctx = { textsAllowed: true, nonce: NONCE };
const expectShape = (value: unknown, name: LiveWireShapeName) => expect(wireShapeViolations(value, LIVE_WIRE_SHAPES[name])).toEqual([]);

describe("wire schema validator (AC-23: fails on missing, extra and wrong type)", () => {
  const good = { code: "x", message: "m" };
  it("accepts the exact shape, with or without an optional field", () => {
    expect(wireShapeViolations(good, LIVE_WIRE_SHAPES.errorBody)).toEqual([]);
    expect(wireShapeViolations({ ...good, retryAfter: 3 }, LIVE_WIRE_SHAPES.errorBody)).toEqual([]);
  });
  it("fails on a missing required field", () => {
    expect(wireShapeViolations({ code: "x" }, LIVE_WIRE_SHAPES.errorBody)).toEqual(["missing field: message"]);
  });
  it("fails on an extra field", () => {
    expect(wireShapeViolations({ ...good, by: "terminal" }, LIVE_WIRE_SHAPES.errorBody)).toEqual(["extra field: by"]);
  });
  it("fails on a wrong type and on a non-object", () => {
    expect(wireShapeViolations({ ...good, retryAfter: "3" }, LIVE_WIRE_SHAPES.errorBody)).toEqual(["wrong type: retryAfter"]);
    expect(wireShapeViolations([], LIVE_WIRE_SHAPES.errorBody)).toEqual(["not an object"]);
  });
});

describe("request list item (D-02)", () => {
  it("pending + answerable permission: exactly the D-02 fields with a nonce", () => {
    const item = toRequestListItem(row(), [audit()], ctx);
    expectShape(item, "requestListItem");
    expectShape(item.decision, "decisionSummary");
    for (const a of item.audit) expectShape(a, "auditItem");
    expect(Object.keys(item).sort()).toEqual(
      ["answerable", "audit", "createdAt", "decision", "expiresAt", "hash", "id", "kind", "nonce", "options", "optionsPartial", "phrase", "questions", "risk", "state", "tool"].sort(),
    );
    expect(item).toMatchObject({ id: REQ, kind: "permission", tool: "Read", phrase: "Read a file", questions: null, risk: "normal", state: "pending", answerable: true });
    expect(item.nonce).toBe(NONCE.issue(row()));
    expect(item.hash).toBe(HASH);
    expect(item.decision).toEqual({ summary: null });
    expect(item.audit).toEqual([{ event: "opened", at: T0.toISOString(), actor: "plugin", clientKind: "plugin", device: "Pixel", latencyMs: 12 }]);
    expect(item.expiresAt).toBe(new Date(T0.getTime() + 100_000).toISOString());
    expect(item.createdAt).toBe(T0.toISOString());
  });

  it("a question carries its questions and no phrase", () => {
    const item = toRequestListItem(row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS as never }), [], ctx);
    expectShape(item, "requestListItem");
    expect(item.questions).toEqual(QUESTIONS);
    expect(item.phrase).toBeNull();
  });

  it("the schema fails on a wrong state, kind or risk value", () => {
    const item = toRequestListItem(row(), [], ctx) as unknown as Record<string, unknown>;
    for (const [k, v] of [["state", "bogus"], ["kind", "other"], ["risk", "low"]]) {
      expect(wireShapeViolations({ ...item, [k]: v }, LIVE_WIRE_SHAPES.requestListItem)).toEqual([`wrong value: ${k}`]);
    }
  });

  it("the schema fails when a field is dropped or added", () => {
    const item = toRequestListItem(row(), [], ctx) as unknown as Record<string, unknown>;
    const { id: _id, ...noId } = item;
    expect(wireShapeViolations(noId, LIVE_WIRE_SHAPES.requestListItem)).toContain("missing field: id");
    expect(wireShapeViolations({ ...item, credentialId: "x" }, LIVE_WIRE_SHAPES.requestListItem)).toContain("extra field: credentialId");
    expect(wireShapeViolations({ ...(item.audit as object[])[0], nonce: "x" }, LIVE_WIRE_SHAPES.auditItem)).toContain("extra field: nonce");
    expect(wireShapeViolations({ ...(item.audit as object[])[0], hash: HASH }, LIVE_WIRE_SHAPES.auditItem)).toContain("extra field: hash");
  });

  describe("nonce only for a pending, answerable request", () => {
    it.each(["answered", "delivered", "undelivered", "terminal", "expired"] as const)("no nonce when %s", (state) => {
      expect(toRequestListItem(row({ state }), [], ctx)).not.toHaveProperty("nonce");
    });
    it("no nonce when pending but not answerable", () => {
      expect(toRequestListItem(row({ answerable: false }), [], ctx)).not.toHaveProperty("nonce");
    });
    it("no nonce when Detailed Live is off", () => {
      expect(toRequestListItem(row(), [], { ...ctx, textsAllowed: false })).not.toHaveProperty("nonce");
    });
    it("no nonce when the server key is missing, or no nonce service exists", () => {
      expect(toRequestListItem(row(), [], { ...ctx, nonce: NO_KEY })).not.toHaveProperty("nonce");
      expect(toRequestListItem(row(), [], { ...ctx, nonce: null })).not.toHaveProperty("nonce");
    });
    it("the nonce is never inside audit", () => {
      const item = toRequestListItem(row(), [audit(), audit({ seq: 2, event: "answered" })], ctx);
      const nonce = item.nonce as string;
      expect(nonce).toBeTruthy();
      expect(JSON.stringify(item.audit)).not.toContain(nonce);
      for (const a of item.audit) expect(a).not.toHaveProperty("nonce");
    });
  });

  describe("hash is served under exactly the condition of the nonce (ALY-268.14)", () => {
    it("owner read: hash and nonce come together", () => {
      const item = toRequestListItem(row(), [], ctx);
      expect(item.hash).toBe(HASH);
      expect(item.nonce).toBe(NONCE.issue(row()));
    });
    it.each(["answered", "delivered", "undelivered", "terminal", "expired"] as const)("no hash when %s", (state) => {
      const item = toRequestListItem(row({ state }), [], ctx);
      expect(item).not.toHaveProperty("hash");
      expect(item).not.toHaveProperty("nonce");
    });
    it("no hash when pending but not answerable, Detailed Live is off, the key is missing or there is no nonce service", () => {
      for (const [r, c] of [
        [row({ answerable: false }), ctx],
        [row(), { ...ctx, textsAllowed: false }],
        [row(), { ...ctx, nonce: NO_KEY }],
        [row(), { ...ctx, nonce: null }],
      ] as const) {
        const item = toRequestListItem(r, [], c);
        expect(item).not.toHaveProperty("hash");
        expect(item).not.toHaveProperty("nonce");
      }
    });
    it("the hash is never inside audit", () => {
      const item = toRequestListItem(row(), [audit(), audit({ seq: 2, event: "answered" })], ctx);
      expect(JSON.stringify(item.audit)).not.toContain(HASH);
      for (const a of item.audit) expect(a).not.toHaveProperty("hash");
    });
    it("a decision round trip with the served hash and nonce succeeds", async () => {
      const pending = { ...row({ decision: { openSeq: 1 } }), past_expiry: false };
      const repository = {
        findForWait: jest.fn(async () => ({ ...pending })),
        findById: jest.fn(async () => ({ ...pending })),
        recordNonceFailure: jest.fn(),
        countRecentAnswers: jest.fn(async () => ({ count: 0, oldestAgeSeconds: 0 })),
        transitionWithAudit: jest.fn(async (args: { to: string }) => ({ ...pending, state: args.to, resolved_at: T0 })),
      };
      const served = toRequestListItem(pending, [], ctx);
      const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, { textsAllowed: async () => true } as never, undefined, NONCE);
      const result = await service.decide({ userId: OWNER, tenantId: T1 }, REQ, { hash: served.hash, nonce: served.nonce, decision: { behavior: "allow" } } as never, null);
      expect(result).toEqual({ id: REQ, state: "answered" });
    });
  });

  describe("texts only while held and Detailed Live is on", () => {
    it("Detailed Live off: phrase and questions are null", () => {
      const off = { ...ctx, textsAllowed: false };
      expect(toRequestListItem(row(), [], off)).toMatchObject({ phrase: null, questions: null });
      expect(toRequestListItem(row({ kind: "question", phrase: null, questions: QUESTIONS as never }), [], off)).toMatchObject({ phrase: null, questions: null });
    });
    it("a row that left pending reads null even if it still holds texts (defense in depth)", () => {
      for (const state of ["answered", "delivered", "undelivered", "terminal", "expired"] as const) {
        const item = toRequestListItem(row({ state, phrase: "stale phrase", questions: QUESTIONS as never }), [], ctx);
        expect(item).toMatchObject({ phrase: null, questions: null });
      }
    });
    it("a row that no longer holds them (left pending) reads null", () => {
      expect(toRequestListItem(row({ state: "answered", phrase: null, questions: null }), [], ctx)).toMatchObject({ phrase: null, questions: null });
    });
  });

  describe("decision with an option (ALY-289 AC-18)", () => {
    it.each(["answered", "delivered", "undelivered"] as const)("a %s permission serves {summary, option:{id,label,scope}} and no message", (state) => {
      const item = toRequestListItem(row({ state, decision: { behavior: "allow", option: "allow_session", message: CANARY, fp: "f" } }), [], ctx);
      expect(item.decision).toEqual({ summary: "allow", option: { id: "allow_session", label: "Yes, allow for this session", scope: "session" } });
      expectShape(item.decision, "decisionSummary");
      expectShape((item.decision as { option: unknown }).option, "decisionOption");
      expect(JSON.stringify(item.decision)).not.toContain(CANARY);
    });
    it("a stored decision without an option serves {summary} only", () => {
      const item = toRequestListItem(row({ state: "answered", decision: { behavior: "deny", message: CANARY } }), [], ctx);
      expect(item.decision).toEqual({ summary: "deny" });
    });
    it("a stored id outside the table serves {summary} only", () => {
      const item = toRequestListItem(row({ state: "answered", decision: { behavior: "allow", option: "made_up" } }), [], ctx);
      expect(item.decision).toEqual({ summary: "allow" });
    });
    it("a question decision never carries an option", () => {
      const item = toRequestListItem(row({ state: "answered", kind: "question", decision: { answers: [{ q: 0, picks: [0] }], option: "deny" } }), [], ctx);
      expect(item.decision).toEqual({ summary: "answered 1 question" });
    });
  });

  describe("decision is only {summary}", () => {
    it.each([
      [{ state: "answered", kind: "permission", decision: { behavior: "allow", message: CANARY } }, "allow"],
      [{ state: "delivered", kind: "permission", decision: { behavior: "deny" } }, "deny"],
      [{ state: "answered", kind: "question", decision: { answers: [{ q: 0, picks: [0], other: CANARY }, { q: 1, picks: [1] }] } }, "answered 2 questions"],
      [{ state: "undelivered", kind: "question", decision: { answers: [{ q: 0, picks: [0] }] } }, "answered 1 question"],
      [{ state: "pending", kind: "permission", decision: { openSeq: 5 } }, null],
      [{ state: "terminal", kind: "permission", decision: { reason: "plugin_cancel" } }, null],
      [{ state: "answered", kind: "permission", decision: { behavior: "always" } }, null],
      [{ state: "answered", kind: "question", decision: null }, null],
    ] as const)("%j -> %j", (input, summary) => {
      expect(decisionSummary(input as never)).toBe(summary);
    });

    it("nothing of the stored decision, hash, credential or audit tool texts is serialized (canaries)", () => {
      const rows = [
        row({ state: "answered", decision: { behavior: "allow", message: CANARY, openSeq: 4242, fp: `fp-${CANARY}` } }),
        row({ id: "66666666-6666-4666-8666-666666666666", state: "answered", kind: "question", phrase: null, questions: null, decision: { answers: [{ q: 0, picks: [0], other: CANARY }], fp: CANARY } }),
        row({ id: "77777777-7777-4777-8777-777777777777", decision: { openSeq: 31337, fp: CANARY } }),
      ];
      const json = JSON.stringify(rows.map((r) => toRequestListItem(r, [audit({ request_id: r.id })], ctx)).map(({ hash: _served, ...rest }) => rest));
      for (const forbidden of [CANARY, "openSeq", "31337", "4242", "fp", HASH, "credential", "input_hash", "inputHash", "phraseHash", "decision_summary", "message"]) {
        // "fp" is checked as a key, not as a substring of other words.
        if (forbidden === "fp") expect(json).not.toContain('"fp"');
        else expect(json).not.toContain(forbidden);
      }
      expect(json).not.toContain("openSeq");
    });
  });

  it("audit entries serve clientKind (ALY-268.15, AC-12, AC-23), null when the row has none", () => {
    expect(toRequestListItem(row(), [audit({ client_kind: "interactive" })], ctx).audit[0].clientKind).toBe("interactive");
    expect(toRequestListItem(row(), [audit({ client_kind: null })], ctx).audit[0].clientKind).toBeNull();
  });

  it("audit entries expose the stored actor kind and nothing else of the row", () => {
    const [a] = toRequestListItem(row(), [audit({ actor_kind: "system", device: null, latency_ms: null })], ctx).audit;
    expect(a).toEqual({ event: "opened", at: T0.toISOString(), actor: "system", clientKind: "plugin", device: null, latencyMs: null });
  });
});

describe("the `request` stream event (D-02)", () => {
  it("pending + answerable permission: exactly this object, so dropping phrase or nonce fails", () => {
    const r = row();
    const e = buildRequestEvent(r, NONCE);
    expectShape(e, "requestEvent");
    expect(e).toEqual({
      id: REQ, runId: RUN, state: "pending", expiresAt: r.expires_at.toISOString(), answerable: true, kind: "permission", tool: "Read",
      risk: "normal", phrase: "Read a file", hash: HASH, nonce: NONCE.issue(r),
    });
    expect(Object.keys(e).sort()).toEqual(["answerable", "expiresAt", "hash", "id", "kind", "nonce", "phrase", "risk", "runId", "state", "tool"]);
  });
  it("pending + answerable question: exactly this object, so dropping questions or nonce fails", () => {
    const r = row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS as never });
    const e = buildRequestEvent(r, NONCE);
    expectShape(e, "requestEvent");
    expect(e).toEqual({
      id: REQ, runId: RUN, state: "pending", expiresAt: r.expires_at.toISOString(), answerable: true, kind: "question", tool: "AskUserQuestion",
      risk: "normal", questions: QUESTIONS, hash: HASH, nonce: NONCE.issue(r),
    });
    expect(Object.keys(e).sort()).toEqual(["answerable", "expiresAt", "hash", "id", "kind", "nonce", "questions", "risk", "runId", "state", "tool"]);
  });
  it("a row that left pending, or is not answerable, carries no texts and no nonce", () => {
    for (const r of [row({ state: "answered" }), row({ state: "terminal" }), row({ answerable: false })]) {
      const e = buildRequestEvent(r, NONCE);
      expectShape(e, "requestEvent");
      expect(Object.keys(e).sort()).toEqual(["answerable", "expiresAt", "id", "kind", "risk", "runId", "state", "tool"]);
      for (const k of ["phrase", "questions", "nonce", "hash"]) expect(e).not.toHaveProperty(k);
    }
  });
  it("fails on an extra field, a wrong enum value and a dropped required field", () => {
    const e = { ...buildRequestEvent(row(), NONCE) } as Record<string, unknown>;
    expect(wireShapeViolations({ ...e, credentialId: "x" }, LIVE_WIRE_SHAPES.requestEvent)).toEqual(["extra field: credentialId"]);
    expect(wireShapeViolations({ ...e, state: "bogus" }, LIVE_WIRE_SHAPES.requestEvent)).toEqual(["wrong value: state"]);
    expect(wireShapeViolations({ ...e, risk: "low" }, LIVE_WIRE_SHAPES.requestEvent)).toEqual(["wrong value: risk"]);
    const { tool: _t, ...noTool } = e;
    expect(wireShapeViolations(noTool, LIVE_WIRE_SHAPES.requestEvent)).toEqual(["missing field: tool"]);
  });
});

describe("the wait result (D-02)", () => {
  const ANSWERS = [{ q: 0, picks: [1], other: "x" }, { q: 1, picks: [0, 2] }];
  it.each([
    ["pending", { state: "pending", kind: "permission", decision: { openSeq: 1 } }, { status: "pending" }],
    ["answered permission with message", { state: "answered", kind: "permission", decision: { behavior: "allow", message: "ok", fp: "f", openSeq: 2 } }, { status: "answered", decision: { behavior: "allow", message: "ok" } }],
    ["delivered permission reads as answered", { state: "delivered", kind: "permission", decision: { behavior: "deny" } }, { status: "answered", decision: { behavior: "deny" } }],
    ["undelivered permission reads as answered", { state: "undelivered", kind: "permission", decision: { behavior: "allow" } }, { status: "answered", decision: { behavior: "allow" } }],
    ["unknown behavior reads as deny", { state: "answered", kind: "permission", decision: { behavior: "always" } }, { status: "answered", decision: { behavior: "deny" } }],
    ["answered question", { state: "answered", kind: "question", decision: { answers: ANSWERS, fp: "f" } }, { status: "answered", decision: { answers: ANSWERS } }],
    ["delivered question reads as answered", { state: "delivered", kind: "question", decision: { answers: ANSWERS } }, { status: "answered", decision: { answers: ANSWERS } }],
    ["undelivered question reads as answered", { state: "undelivered", kind: "question", decision: { answers: [{ q: 0, picks: [0] }] } }, { status: "answered", decision: { answers: [{ q: 0, picks: [0] }] } }],
    ["terminal without a stored reason", { state: "terminal", kind: "permission", decision: null }, { status: "terminal" }],
    ["terminal with an unknown reason drops it", { state: "terminal", kind: "permission", decision: { reason: "secret" } }, { status: "terminal" }],
    ...Array.from(WAIT_REASONS).flatMap((reason) => [
      [`terminal with reason ${reason}`, { state: "terminal", kind: "permission", decision: { reason } }, { status: "terminal", reason }],
      [`expired with reason ${reason}`, { state: "expired", kind: "question", decision: { reason } }, { status: "expired", reason }],
    ]),
  ] as Array<[string, unknown, unknown]>)("%s: the full output", (_name, input, expected) => {
    const result = toWaitResult(input as never);
    expect(result).toEqual(expected);
    expectShape(result, "waitResult");
  });
  it("the reason set includes no_audience and the plugin-facing reasons", () => {
    for (const r of ["plugin_cancel", "cmd_end", "stop", "sub_stop", "session_end", "left_waiting_input", "expired", "no_audience"]) expect(WAIT_REASONS.has(r)).toBe(true);
  });
  it("fails on an extra, missing or wrong-valued field", () => {
    expect(wireShapeViolations({ status: "pending", nonce: "x" }, LIVE_WIRE_SHAPES.waitResult)).toEqual(["extra field: nonce"]);
    expect(wireShapeViolations({}, LIVE_WIRE_SHAPES.waitResult)).toEqual(["missing field: status"]);
    expect(wireShapeViolations({ status: "delivered" }, LIVE_WIRE_SHAPES.waitResult)).toEqual(["wrong value: status"]);
  });
});

describe("the error body and the 409 body (D-02) as the client receives them", () => {
  /** Renders an exception with the real GlobalExceptionsFilter, as main.ts registers it. */
  function render(exception: unknown) {
    const out: { status?: number; body?: Record<string, unknown>; headers: Record<string, string> } = { headers: {} };
    const res = {
      setHeader: (k: string, v: string) => (out.headers[k] = v),
      status: (s: number) => ({ json: (b: Record<string, unknown>) => ((out.status = s), (out.body = b)) }),
    };
    const host = { switchToHttp: () => ({ getRequest: () => ({ method: "GET", path: "/api/live/x", url: "/api/live/x" }), getResponse: () => res }) };
    new GlobalExceptionsFilter().catch(exception, host as unknown as ArgumentsHost);
    return out;
  }

  it("renders {code, message} inside error.message, with the HTTP status in error.statusCode", () => {
    const out = render(new LiveRequestError("not_found"));
    expect(out.status).toBe(404);
    expect(Object.keys(out.body ?? {}).sort()).toEqual(["correlationId", "error", "path", "requestId", "timestamp"]);
    const error = out.body?.error as { statusCode: number; message: unknown };
    expect(error.statusCode).toBe(404);
    expectShape(error.message, "errorBody");
    expect(error.message).toEqual({ code: "not_found", message: "Request not found." });
  });

  it("a 429 carries retryAfter in the body and the Retry-After header", () => {
    const out = render(new LiveRequestError("rate_limited", { retryAfter: 7 }));
    const error = out.body?.error as { message: unknown };
    expectShape(error.message, "errorBody");
    expect(error.message).toMatchObject({ code: "rate_limited", retryAfter: 7 });
    expect(out.headers["Retry-After"]).toBe("7");
  });

  it.each(["terminal", "allye"] as const)("the 409 already_answered carries by=%s and nothing else", (by) => {
    const out = render(new LiveRequestError("already_answered", { by }));
    expect(out.status).toBe(409);
    const error = out.body?.error as { message: unknown };
    expectShape(error.message, "alreadyAnsweredBody");
    expect(error.message).toEqual({ code: "already_answered", message: "This request was already answered.", by });
  });

  it("every code of the table renders {code, message, retryAfter?} only (no hash, text or id)", () => {
    const codes = [
      "invalid_request", "not_found", "run_not_found", "interactive_session_required", "expired", "hash_mismatch", "nonce_mismatch", "request_locked",
      "invalid_answer", "option_not_offered", "not_answered", "hash_conflict", "not_answerable", "invalid_subscription",
    ] as const;
    for (const code of codes) {
      const body = new LiveRequestError(code).getResponse();
      expectShape(body, "errorBody");
    }
  });

  it("fails on an extra field", () => {
    expect(wireShapeViolations({ code: "x", message: "m", hash: HASH }, LIVE_WIRE_SHAPES.errorBody)).toEqual(["extra field: hash"]);
    expect(wireShapeViolations({ code: "already_answered", message: "m" }, LIVE_WIRE_SHAPES.alreadyAnsweredBody)).toEqual(["missing field: by"]);
  });
});

describe("open, ack, cancel and decision results (D-02), from the real service", () => {
  const principal = { userId: OWNER, tenantId: T1, hookCredentialId: row().credential_id };

  it("open returns exactly {id, expiresAt, answerable}", async () => {
    const repository = {
      withUserOpenLock: jest.fn(async (_t: string, _u: string, fn: (tx: object) => Promise<unknown>) => fn({})),
      findOpenRun: jest.fn(async () => ({ id: RUN, last_seq: 3 })),
      findPendingByKey: jest.fn(async () => null),
      lockDetailedLive: jest.fn(async () => true),
      openLimits: jest.fn(async () => ({ opensInWindow: 0, oldestOpenAgeSeconds: 0, pendingOnRun: 0, pendingForUser: 0, soonestPendingExpirySeconds: 0, recentlyExpired: 0 })),
      hasRecentPushSuccess: jest.fn(async () => false),
      createRequest: jest.fn(async (input: Record<string, unknown>) =>
        row({ id: input.id as string, answerable: input.answerable as boolean, expires_at: new Date(T0.getTime() + 100_000) })),
      appendAudit: jest.fn(async () => 1),
    };
    const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, { textsAllowed: async () => true } as never, undefined, NONCE);
    const result = await service.open(principal, { run_id: RUN, kind: "permission", tu: "toolu_1", hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file" } as never);
    expectShape(result, "openResult");
    expect(wireShapeViolations({ ...result, hash: HASH }, LIVE_WIRE_SHAPES.openResult)).toEqual(["extra field: hash"]);
  });

  it("ack and cancel return exactly {id, state}", async () => {
    const stored = row({ state: "answered", resolved_at: T0 });
    const repository = { findById: jest.fn(async () => ({ ...stored })), transitionWithAudit: jest.fn(async () => null) };
    const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true });
    const acked = await service.ack(principal, REQ);
    expectShape(acked, "stateResult");
    expectShape(await service.cancel(principal, REQ), "stateResult");
    expect(wireShapeViolations({ ...acked, decision: {} }, LIVE_WIRE_SHAPES.stateResult)).toEqual(["extra field: decision"]);
  });

  it("decision returns exactly {id, state}", async () => {
    const pending = { ...row({ decision: { openSeq: 1 } }), past_expiry: false };
    const repository = {
      findForWait: jest.fn(async () => ({ ...pending })),
      findById: jest.fn(async () => ({ ...pending })),
      recordNonceFailure: jest.fn(),
      countRecentAnswers: jest.fn(async () => ({ count: 0, oldestAgeSeconds: 0 })),
      transitionWithAudit: jest.fn(async (args: { to: string }) => ({ ...pending, state: args.to, resolved_at: T0 })),
    };
    const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, { textsAllowed: async () => true } as never, undefined, NONCE);
    const result = await service.decide({ userId: OWNER, tenantId: T1 }, REQ, { hash: HASH, nonce: NONCE.issue(pending) as string, decision: { behavior: "allow" } } as never, null);
    expectShape(result, "stateResult");
    expect(result).toEqual({ id: REQ, state: "answered" });
  });
});

describe("VAPID key (slice 9 fills the endpoint test)", () => {
  it("the shape is exactly {key}", () => {
    expectShape({ key: "BPublicKey" }, "vapidKey");
    expect(wireShapeViolations({ key: "k", private: "p" }, LIVE_WIRE_SHAPES.vapidKey)).toEqual(["extra field: private"]);
    expect(wireShapeViolations({}, LIVE_WIRE_SHAPES.vapidKey)).toEqual(["missing field: key"]);
  });
});

/** In-memory repository that counts statements and applies the tenant + user + run predicates like the SQL. */
function fakeRepository(opts: { runs?: Array<{ id: string; tenant: string; user: string }>; rows?: LiveRequestRow[]; audit?: LiveAuditRow[] } = {}) {
  const runs = opts.runs ?? [{ id: RUN, tenant: T1, user: OWNER }];
  const rows = opts.rows ?? [];
  const audits = opts.audit ?? [];
  const calls: string[] = [];
  const repository = {
    ownsRun: jest.fn(async (tenant: string, user: string, runId: string) => {
      calls.push("ownsRun");
      return runs.some((r) => r.id === runId && r.tenant === tenant && r.user === user);
    }),
    listRecentByRun: jest.fn(async (tenant: string, user: string, runId: string, limit: number) => {
      calls.push("listRecentByRun");
      return rows
        .filter((r) => r.tenant_id === tenant && r.user_id === user && r.run_id === runId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, limit);
    }),
    listAuditForRequests: jest.fn(async (tenant: string, _user: string, runId: string, ids: readonly string[], perRequest: number) => {
      calls.push("listAuditForRequests");
      return ids.flatMap((id) => audits.filter((a) => a.request_id === id && a.tenant_id === tenant && a.run_id === runId).slice(0, perRequest));
    }),
  };
  return { repository, calls };
}

describe("LiveRequestsReadService", () => {
  const principal = { userId: OWNER, tenantId: T1 };
  const texts = (on: boolean) => ({ textsAllowed: jest.fn(async () => on) });
  const make = (f: ReturnType<typeof fakeRepository>, on = true, nonce: LiveRequestNonce | undefined = NONCE) =>
    new LiveRequestsReadService(f.repository as never, texts(on) as never, nonce);

  it("owner: newest first, with nonce for the pending one and the audit grouped by request", async () => {
    const older = row({ id: "66666666-6666-4666-8666-666666666666", state: "answered", created_at: new Date(T0.getTime() - 60_000), decision: { behavior: "allow" } });
    const newer = row();
    const f = fakeRepository({
      rows: [older, newer],
      audit: [audit({ request_id: older.id, event: "opened" }), audit({ request_id: older.id, seq: 2, event: "answered" }), audit({ request_id: newer.id })],
    });
    const out = await make(f).list(principal, RUN);
    expect(out.requests.map((r) => r.id)).toEqual([newer.id, older.id]);
    expect(out.requests[0].nonce).toBe(NONCE.issue(newer));
    expect(out.requests[1]).not.toHaveProperty("nonce");
    expect(out.requests[1].decision).toEqual({ summary: "allow" });
    expect(out.requests[1].audit.map((a) => a.event)).toEqual(["opened", "answered"]);
    expect(out.requests[0].audit).toHaveLength(1);
    expect(Object.keys(out)).toEqual(["requests"]);
  });

  it("an owned run with no requests is an empty list, not an error", async () => {
    await expect(make(fakeRepository()).list(principal, RUN)).resolves.toEqual({ requests: [] });
  });

  it("no N+1: three statements whatever the number of requests", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => row({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, created_at: new Date(T0.getTime() + i) }));
    const f = fakeRepository({ rows, audit: rows.map((r) => audit({ request_id: r.id })) });
    const out = await make(f).list(principal, RUN);
    expect(out.requests).toHaveLength(30);
    expect(f.calls).toEqual(["ownsRun", "listRecentByRun", "listAuditForRequests"]);
    expect(f.repository.listAuditForRequests).toHaveBeenCalledWith(T1, OWNER, RUN, expect.any(Array), LIVE_REQUEST_AUDIT_CAP);
  });

  it("is bounded: the request list and the audit per request are capped", async () => {
    const rows = Array.from({ length: LIVE_REQUEST_LIST_CAP + 20 }, (_, i) => row({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, created_at: new Date(T0.getTime() + i) }));
    const many = Array.from({ length: LIVE_REQUEST_AUDIT_CAP + 5 }, (_, i) => audit({ request_id: rows[rows.length - 1].id, seq: i + 1 }));
    const f = fakeRepository({ rows, audit: many });
    const out = await make(f).list(principal, RUN);
    expect(out.requests).toHaveLength(LIVE_REQUEST_LIST_CAP);
    expect(f.repository.listRecentByRun).toHaveBeenCalledWith(T1, OWNER, RUN, LIVE_REQUEST_LIST_CAP);
    expect(out.requests[0].audit).toHaveLength(LIVE_REQUEST_AUDIT_CAP);
  });

  describe("AC-15: not found for everyone but the owner", () => {
    const rows = [row()];
    it.each([
      ["another user of the same tenant", { userId: "99999999-0000-4000-8000-000000000001", tenantId: T1 }, RUN],
      ["a user of another tenant", { userId: OWNER, tenantId: "99999999-0000-4000-8000-000000000002" }, RUN],
      ["an unknown run", principal, "99999999-0000-4000-8000-000000000003"],
    ])("%s", async (_n, who, runId) => {
      const f = fakeRepository({ rows, audit: [audit()] });
      await expect(make(f).list(who, runId)).rejects.toMatchObject({ code: "not_found", status: 404 });
      expect(f.repository.listRecentByRun).not.toHaveBeenCalled();
      expect(f.repository.listAuditForRequests).not.toHaveBeenCalled();
    });
    it("a foreign run's requests are not listed even when the id is guessed", async () => {
      const f = fakeRepository({ runs: [{ id: RUN, tenant: T1, user: "someone-else" }], rows, audit: [audit()] });
      await expect(make(f).list(principal, RUN)).rejects.toBeInstanceOf(LiveRequestError);
    });
  });

  it("Detailed Live off or a failing lookup: no texts and no nonce", async () => {
    const f = fakeRepository({ rows: [row()] });
    const off = await make(f, false).list(principal, RUN);
    expect(off.requests[0]).toMatchObject({ phrase: null, questions: null });
    expect(off.requests[0]).not.toHaveProperty("nonce");
    const failing = new LiveRequestsReadService(f.repository as never, { textsAllowed: async () => { throw new Error("db"); } } as never, NONCE);
    const out = await failing.list(principal, RUN);
    expect(out.requests[0]).toMatchObject({ phrase: null });
    expect(out.requests[0]).not.toHaveProperty("nonce");
  });

  it("no nonce key: answerable rows read without a nonce", async () => {
    const f = fakeRepository({ rows: [row()] });
    const out = await make(f, true, NO_KEY).list(principal, RUN);
    expect(out.requests[0]).not.toHaveProperty("nonce");
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it("the whole serialized body never carries openSeq, fp, the hash, a credential id or an audit text", async () => {
    const f = fakeRepository({ rows: [row()], audit: [audit()] });
    const json = JSON.stringify((await make(f).list(principal, RUN)).requests.map(({ hash: _served, ...rest }) => rest));
    for (const bad of [CANARY, "openSeq", "openAfter", "987654", "876543", '"fp"', HASH, "input", "phraseHash", "credential"]) expect(json).not.toContain(bad);
  });
});

/** Principals as AuthGuard leaves them on req.user, selected by a test header. */
const PRINCIPALS: Record<string, Record<string, unknown>> = {
  jwt: { userId: OWNER, tenantId: T1, teamIds: ["t"], principal: "jwt" },
  pat: { userId: OWNER, tenantId: T1, principal: "pat", isPat: true, patScopes: ["read:agent_runs"] },
  delegation: { userId: OWNER, tenantId: T1, principal: "delegation", isMcpDelegation: true },
  hook: { userId: OWNER, tenantId: T1, principal: "hook", isHookCredential: true, hookCredentialId: "hc" },
  execution: { userId: OWNER, tenantId: T1, principal: "execution" },
};

@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    req.user = { ...PRINCIPALS[String(req.headers["x-test-principal"] ?? "jwt")] };
    return true;
  }
}

describe("GET /api/live/runs/:id/requests (HTTP)", () => {
  let app: INestApplication;
  const list = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LiveRunRequestsController],
      providers: [{ provide: LiveRequestsReadService, useValue: { list } }],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    list.mockReset();
    list.mockResolvedValue({ requests: [] });
  });
  const get = (principal: string, id = RUN) => request(app.getHttpServer()).get(`/api/live/runs/${id}/requests`).set("X-Test-Principal", principal);

  it("the interactive owner session is served inside the envelope, with the verified principal only", async () => {
    const res = await get("jwt");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ requests: [] });
    expect(list).toHaveBeenCalledWith({ userId: OWNER, tenantId: T1 }, RUN);
  });

  it.each(["pat", "delegation", "hook", "execution"])("%s principal is refused with interactive_session_required and reads nothing", async (who) => {
    const res = await get(who);
    expect(res.status).toBe(403);
    expect(res.body.error.message.code).toBe("interactive_session_required");
    expect(list).not.toHaveBeenCalled();
  });

  it("a foreign run is 404 not_found through the real filter", async () => {
    list.mockRejectedValue(new LiveRequestError("not_found"));
    const res = await get("jwt");
    expect(res.status).toBe(404);
    expect(res.body.error.message).toEqual({ code: "not_found", message: "Request not found." });
  });

  it("a non-uuid id is a 400 and never reaches the service", async () => {
    expect((await get("jwt", "not-a-uuid")).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });

  it("the route is on the owner controller class, not the plugin one", () => {
    expect(Reflect.getMetadata("path", LiveRunRequestsController)).toBe("live/runs");
    expect(Reflect.getMetadata("path", LiveRunRequestsController.prototype.list)).toBe(":id/requests");
    expect(Reflect.getMetadata("path", LiveRequestsController)).toBe("live/requests");
  });
});

describe("ALY-289.2 options on the owner read (AC-06, AC-07, AC-19)", () => {
  const stored = ["deny", "allow_always", "allow_once"];

  it("a pending answerable permission with Detailed Live on serves {id,label,scope} from the table in D-02 order, and the partial flag", () => {
    const item = toRequestListItem(row({ options: stored, options_partial: true } as never), [], ctx);
    expectShape(item, "requestListItem");
    expect(item.options).toEqual([
      { id: "allow_once", label: "Yes", scope: "once" },
      { id: "allow_always", label: "Yes, always allow", scope: "persistent" },
      { id: "deny", label: "No", scope: "once" },
    ]);
    expect(item.optionsPartial).toBe(true);
  });

  it("a stored id outside the table is ignored", () => {
    const item = toRequestListItem(row({ options: ["allow_once", "bogus", "deny"] } as never), [], ctx);
    expect(item.options?.map((o) => o.id)).toEqual(["allow_once", "deny"]);
  });

  it("a legacy row serves the implied set: allow_once and deny at normal risk, deny alone at high", () => {
    expect(toRequestListItem(row({ options: null } as never), [], ctx).options?.map((o) => o.id)).toEqual(["allow_once", "deny"]);
    expect(toRequestListItem(row({ options: null, risk: "high" } as never), [], ctx).options?.map((o) => o.id)).toEqual(["deny"]);
    expect(toRequestListItem(row({ options: null, risk: "high" } as never), [], ctx).optionsPartial).toBe(false);
  });

  it.each([
    ["answered", { state: "answered" }],
    ["terminal", { state: "terminal" }],
    ["expired", { state: "expired" }],
    ["not answerable", { answerable: false }],
    ["a question", { kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS }],
  ])("%s: options null and optionsPartial false even when options are stored", (_n, over) => {
    const item = toRequestListItem(row({ options: stored, options_partial: true, ...over } as never), [], ctx);
    expect(item.options).toBeNull();
    expect(item.optionsPartial).toBe(false);
    expectShape(item, "requestListItem");
  });

  it("Detailed Live off: options null and optionsPartial false", () => {
    const item = toRequestListItem(row({ options: stored, options_partial: true } as never), [], { ...ctx, textsAllowed: false });
    expect(item.options).toBeNull();
    expect(item.optionsPartial).toBe(false);
  });

  it("the served option object is pinned: a missing or extra field fails, and a missing options key fails", () => {
    const item = toRequestListItem(row({ options: stored } as never), [], ctx) as unknown as Record<string, unknown>;
    const first = (item.options as Array<Record<string, unknown>>)[0];
    const { scope: _s, ...noScope } = first;
    expect(wireShapeViolations({ ...item, options: [noScope] }, LIVE_WIRE_SHAPES.requestListItem)).toEqual(["options[0]: missing field: scope"]);
    expect(wireShapeViolations({ ...item, options: [{ ...first, rule: "x" }] }, LIVE_WIRE_SHAPES.requestListItem)).toEqual(["options[0]: extra field: rule"]);
    expect(wireShapeViolations({ ...item, options: [{ ...first, label: 3 }] }, LIVE_WIRE_SHAPES.requestListItem)).toEqual(["options[0]: wrong type: label"]);
    const { options: _o, ...noOptions } = item;
    expect(wireShapeViolations(noOptions, LIVE_WIRE_SHAPES.requestListItem)).toEqual(["missing field: options"]);
    const { optionsPartial: _p, ...noPartial } = item;
    expect(wireShapeViolations(noPartial, LIVE_WIRE_SHAPES.requestListItem)).toEqual(["missing field: optionsPartial"]);
  });

  it("AC-07: the stream request event carries no options, optionsPartial or created, even for a row with options", () => {
    const r = row({ options: stored, options_partial: true } as never);
    for (const e of [buildRequestEvent(r, NONCE), buildRequestEvent(row({ options: stored, state: "answered" } as never), NONCE)]) {
      expectShape(e, "requestEvent");
      for (const k of ["options", "optionsPartial", "options_partial", "created"]) expect(e).not.toHaveProperty(k);
    }
    for (const k of ["options", "optionsPartial", "created"]) expect(Object.keys(LIVE_WIRE_SHAPES.requestEvent)).not.toContain(k);
    expect(wireShapeViolations({ ...buildRequestEvent(r, NONCE), options: [] }, LIVE_WIRE_SHAPES.requestEvent)).toEqual(["extra field: options"]);
  });

  it("the open result shape pins created", () => {
    expect(wireShapeViolations({ id: "x", expiresAt: "y", answerable: true, created: true }, LIVE_WIRE_SHAPES.openResult)).toEqual([]);
    expect(wireShapeViolations({ id: "x", expiresAt: "y", answerable: true }, LIVE_WIRE_SHAPES.openResult)).toEqual(["missing field: created"]);
    expect(wireShapeViolations({ id: "x", expiresAt: "y", answerable: true, created: true, after: 1 }, LIVE_WIRE_SHAPES.openResult)).toEqual(["extra field: after"]);
  });
});
