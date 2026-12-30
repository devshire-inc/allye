import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import { LIVE_WIRE_SHAPES, wireShapeViolations } from "../../../../modules/live/requests/requests.types.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { OpenRequestDto } from "../../../../modules/live/requests/dto/open-request.dto.js";
import type { LiveRequestRow, OpenLimitsSnapshot } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import { PresenceRegistry } from "../../../../modules/live/requests/presence.js";
import { LiveRequestError, LIVE_REQUEST_ERRORS } from "../../../../modules/live/requests/requests.errors.js";
import {
  ALLYE_MCP_TOOL,
  LiveRequestsService,
  recomputeRisk,
  type LiveRequestPrincipal,
} from "../../../../modules/live/requests/requests.service.js";

/**
 * ALY-268.3 (AC-03, AC-04, AC-05 open part, AC-19, AC-21, BR-01, BR-03, D-11, D-16). The service runs over an in-memory
 * repository and a fake presence port; the DTO runs through the real global validation pipe.
 */

const HASH = "a".repeat(64);
const RUN = "11111111-1111-4111-8111-111111111111";
const KEY = new LiveRequestNonce({ get: () => "k".repeat(40) });
const principal: LiveRequestPrincipal = { userId: "u-1", tenantId: "t-1", hookCredentialId: "hc-1" };
const NOW = new Date("2026-10-30T12:00:00.000Z");

const QUIET: OpenLimitsSnapshot = {
  opensInWindow: 0,
  oldestOpenAgeSeconds: 0,
  pendingOnRun: 0,
  pendingForUser: 0,
  soonestPendingExpirySeconds: 0,
  recentlyExpired: 0,
};

const SESSION = "b".repeat(64);

function setup(opts: { limits?: Partial<OpenLimitsSnapshot>; runs?: Array<{ id: string }>; sessions?: Record<string, { id: string }>; push?: boolean; texts?: boolean | "throws" | "absent" } = {}) {
  const rows: LiveRequestRow[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const state = { limits: { ...QUIET, ...opts.limits }, push: opts.push ?? false, seen: true, locked: true };
  const repository = {
    withUserOpenLock: jest.fn(async (_t: string, _u: string, fn: (tx: object) => Promise<unknown>) => fn({})),
    findOpenRun: jest.fn(async (_t: string, _u: string, runId: string) => (opts.runs ?? [{ id: RUN }]).find((r) => r.id === runId) ?? null),
    findOpenRunBySession: jest.fn(async (_t: string, _u: string, _c: string, hash: string) => (opts.sessions ?? { [SESSION]: { id: RUN } })[hash] ?? null),
    findPendingByKey: jest.fn(async (_t: string, runId: string, tu: string | null, kind: string) =>
      [...rows].reverse().find((r) => r.run_id === runId && r.kind === kind && r.tu === tu && r.state === "pending") ?? null),
    lockDetailedLive: jest.fn(async () => state.locked),
    openLimits: jest.fn(async () => state.limits),
    hasRecentPushSuccess: jest.fn(async () => state.push),
    createRequest: jest.fn(async (input: Record<string, unknown>) => {
      const row = {
        id: input.id, tenant_id: input.tenantId, run_id: input.runId, user_id: input.userId, credential_id: input.credentialId,
        kind: input.kind, tu: input.tu, h: input.h, hash: input.hash, risk: input.risk, tool: input.tool, phrase: input.phrase,
        questions: input.questions, state: "pending", answerable: input.answerable, decision: null, nonce_failures: 0,
        expires_at: new Date(NOW.getTime() + (input.ttlSeconds as number) * 1000), created_at: NOW, resolved_at: null, delivered_at: null,
        options: input.options ?? null, options_partial: input.optionsPartial === true,
      } as unknown as LiveRequestRow;
      rows.push(row);
      return row;
    }),
    appendAudit: jest.fn(async (entry: Record<string, unknown>) => {
      audits.push(entry);
      return audits.length;
    }),
  };
  const registry = new PresenceRegistry();
  registry.now = () => NOW.getTime();
  const presence = { ownerSeenWithin: jest.fn((_u: string, _ms: number) => state.seen) };
  const textsPort =
    opts.texts === "absent"
      ? undefined
      : { textsAllowed: jest.fn(async () => { if (opts.texts === "throws") throw new Error("db"); return opts.texts !== false; }) };
  const events = { opened: jest.fn(), stateChanged: jest.fn() };
  const service = new LiveRequestsService(repository as never, presence, textsPort as never, events, KEY);
  return { service, repository, rows, audits, state, presence, events };
}

function permission(extra: Record<string, unknown> = {}): OpenRequestDto {
  return { run_id: RUN, kind: "permission", tu: "toolu_1", hash: HASH, risk: "normal", tool: "Read", phrase: "Read a project file", ...extra } as OpenRequestDto;
}
function question(extra: Record<string, unknown> = {}): OpenRequestDto {
  return {
    run_id: RUN, kind: "question", tu: "toolu_q", hash: HASH, risk: "normal", tool: "AskUserQuestion",
    questions: [{ header: "Database", question: "Which database should we use?", options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }] }],
    ...extra,
  } as OpenRequestDto;
}

async function validate(body: unknown): Promise<unknown> {
  return createValidationPipe().transform(body, { type: "body", metatype: OpenRequestDto });
}

describe("LiveRequestsService.open", () => {
  describe("AC-03 shape (DTO through the real pipe)", () => {
    it("accepts a valid permission and a valid question", async () => {
      await expect(validate(permission())).resolves.toBeDefined();
      await expect(validate(question())).resolves.toBeDefined();
    });

    it.each([
      ["a hash that is not 64 hex", { hash: "abc" }],
      ["a non-hex hash of 64 characters", { hash: "z".repeat(64) }],
      ["a tu with a forbidden character", { tu: "bad id!" }],
      ["a tu longer than 64", { tu: "t".repeat(65) }],
      ["a tool name with a forbidden charset", { tool: "Read; rm -rf" }],
      ["a tool name longer than 64", { tool: "t".repeat(65) }],
      ["an unknown risk", { risk: "low" }],
      ["an unknown kind", { kind: "other" }],
      ["a run id that is not a uuid", { run_id: "nope" }],
      ["a null run_id", { run_id: null }],
      ["a session_hash with uppercase hex", { run_id: undefined, session_hash: "B".repeat(64) }],
      ["a session_hash of 63 chars", { run_id: undefined, session_hash: "b".repeat(63) }],
      ["a session_hash of 65 chars", { run_id: undefined, session_hash: "b".repeat(65) }],
      ["a non-hex session_hash", { run_id: undefined, session_hash: "z".repeat(64) }],
      ["a null session_hash", { run_id: undefined, session_hash: null }],
      ["an extra field (the raw tool input, BR-01)", { tool_input: { command: "ls" } }],
      ["a phrase over the cap", { phrase: "x".repeat(301) }],
    ])("rejects %s", async (_name, patch) => {
      await expect(validate({ ...permission(), ...patch })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects 5 questions, 5 options, and over-long header, question, label and description", async () => {
      const q = (over: Record<string, unknown> = {}) => ({ question: "Which one?", options: [{ label: "A" }], ...over });
      for (const questions of [
        Array.from({ length: 5 }, () => q()),
        [q({ options: Array.from({ length: 5 }, (_v, i) => ({ label: `L${i}` })) })],
        [q({ options: [] })],
        [q({ header: "h".repeat(41) })],
        [q({ question: "q".repeat(401) })],
        [q({ options: [{ label: "l".repeat(101) }] })],
        [q({ options: [{ label: "A", description: "d".repeat(301) }] })],
        [q({ extra: 1 })],
      ]) {
        await expect(validate(question({ questions }))).rejects.toMatchObject({ status: 400 });
      }
    });

    it("accepts exactly 4 questions with 4 options", async () => {
      const four = Array.from({ length: 4 }, () => ({ question: "Which one?", options: Array.from({ length: 4 }, (_v, i) => ({ label: `L${i}` })) }));
      await expect(validate(question({ questions: four }))).resolves.toBeDefined();
    });

    it("rejects, and stores nothing, a question without questions, with a phrase, or with another tool; a permission with questions", async () => {
      const t = setup();
      for (const dto of [
        question({ questions: undefined }),
        question({ phrase: "Ask something please" }),
        question({ tool: "Bash" }),
        permission({ questions: question().questions }),
      ]) {
        await expect(t.service.open(principal, dto)).rejects.toMatchObject({ code: "invalid_request" });
      }
      expect(t.rows).toHaveLength(0);
      expect(t.audits).toHaveLength(0);
    });
  });

  describe("optional `after` (ALY-268.12): the plugin's own ordering point", () => {
    it("accepts 0, a positive integer and MAX_SAFE_INTEGER through the real pipe", async () => {
      for (const after of [0, 7, Number.MAX_SAFE_INTEGER]) await expect(validate(permission({ after }))).resolves.toBeDefined();
      await expect(validate(question({ after: 3 }))).resolves.toBeDefined();
    });

    it.each([
      ["negative", -1],
      ["a float", 1.5],
      ["a string", "5"],
      ["too big", Number.MAX_SAFE_INTEGER + 1],
      ["null", null],
      ["NaN", Number.NaN],
    ])("rejects an `after` that is %s (400)", async (_n, after) => {
      await expect(validate(permission({ after }))).rejects.toMatchObject({ status: 400 });
    });

    it("still rejects unknown fields next to `after`", async () => {
      await expect(validate(permission({ after: 1, openAfter: 1 }))).rejects.toMatchObject({ status: 400 });
    });

    it("stores after as openAfter next to openSeq-from-the-run; absent => no openAfter", async () => {
      const t = setup();
      await t.service.open(principal, permission({ after: 12 }));
      expect(t.repository.createRequest).toHaveBeenLastCalledWith(expect.objectContaining({ openAfter: 12, openSeq: expect.any(Number) }), expect.anything());
      const t2 = setup();
      await t2.service.open(principal, permission());
      const input = t2.repository.createRequest.mock.calls[0][0] as Record<string, unknown>;
      expect(input.openAfter).toBeUndefined();
    });

    it("an invalid after that reaches the service (pipe bypassed) is invalid_request and nothing is stored", async () => {
      const t = setup();
      for (const after of [-1, 1.5, "5", Number.MAX_SAFE_INTEGER + 1, null, Number.NaN]) {
        await expect(t.service.open(principal, permission({ after }))).rejects.toMatchObject({ code: "invalid_request" });
      }
      expect(t.rows).toHaveLength(0);
      expect(t.audits).toHaveLength(0);
      expect(t.repository.createRequest).not.toHaveBeenCalled();
    });

    it("an identical replay while pending keeps the first request's after (nothing is overwritten)", async () => {
      const t = setup();
      const first = await t.service.open(principal, permission({ after: 4 }));
      const again = await t.service.open(principal, permission({ after: 99 }));
      expect(again.id).toBe(first.id);
      expect(t.repository.createRequest).toHaveBeenCalledTimes(1);
    });

    it("the open result never carries after/openAfter", async () => {
      const t = setup();
      const res = await t.service.open(principal, permission({ after: 12 }));
      expect(JSON.stringify(res)).not.toMatch(/after|openAfter|openSeq/i);
    });
  });

  describe("AC-03 result", () => {
    it("returns {id, expiresAt, answerable} with expiresAt 100 s after opening and stores the credential id", async () => {
      const t = setup();
      const res = await t.service.open(principal, permission());
      expect(Object.keys(res).sort()).toEqual(["answerable", "created", "expiresAt", "id"]);
      expect(res.created).toBe(true);
      expect(res.answerable).toBe(true);
      expect(new Date(res.expiresAt).getTime() - NOW.getTime()).toBe(100_000);
      expect(t.repository.createRequest).toHaveBeenCalledWith(expect.objectContaining({ ttlSeconds: 100, credentialId: "hc-1", tenantId: "t-1", userId: "u-1" }), expect.anything());
      expect(t.rows[0].hash).toBe(HASH);
    });

    it("scrubs display texts: a path and a secret are removed, the rest stays", async () => {
      const t = setup();
      await t.service.open(principal, permission({ phrase: "Read the file /home/bento/secret/app.ts please" }));
      expect(t.rows[0].phrase).not.toContain("/home");
      expect(t.rows[0].phrase).toContain("Read");
    });

    it("stores scrubbed question texts and keeps the structure", async () => {
      const t = setup();
      await t.service.open(principal, question());
      const stored = t.rows[0].questions as Array<{ header: string; question: string; options: Array<{ label: string }> }>;
      expect(stored[0].header).toBe("Database");
      expect(stored[0].options.map((o) => o.label)).toEqual(["Postgres", "SQLite"]);
      expect(t.rows[0].phrase).toBeNull();
    });

    it("writes the 'opened' audit row with metadata only", async () => {
      const t = setup();
      const res = await t.service.open(principal, permission());
      expect(t.audits).toHaveLength(1);
      expect(t.audits[0]).toMatchObject({ event: "opened", requestId: res.id, runId: RUN, tool: "Read", risk: "normal", inputHash: HASH, credentialId: "hc-1", tenantId: "t-1" });
      expect(JSON.stringify(t.audits[0])).not.toContain("project file");
    });

    it("publishes the opened event through the port, only for an answerable request, and survives a failing port", async () => {
      const t = setup();
      await t.service.open(principal, permission());
      expect(t.events.opened).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ runId: RUN, answerable: true, kind: "permission", phrase: expect.any(String) }));
      t.events.opened.mockRejectedValueOnce(new Error("bus down"));
      await expect(t.service.open(principal, permission({ tu: "toolu_2" }))).resolves.toMatchObject({ answerable: true });
      const quiet = setup({ texts: false });
      await quiet.service.open(principal, permission());
      expect(quiet.events.opened).not.toHaveBeenCalled();
    });
  });

  describe("ALY-268.13 session_hash selector (exactly one of run_id / session_hash)", () => {
    const bySession = (extra: Record<string, unknown> = {}) => permission({ run_id: undefined, session_hash: SESSION, ...extra });

    it("the pipe accepts run_id alone and session_hash alone", async () => {
      await expect(validate(permission())).resolves.toBeDefined();
      await expect(validate(bySession())).resolves.toBeDefined();
    });

    it.each([
      ["both fields", { run_id: RUN, session_hash: SESSION }],
      ["neither field", { run_id: undefined, session_hash: undefined }],
    ])("400 invalid_request for %s, before any lookup or write", async (_n, patch) => {
      const t = setup();
      await expect(t.service.open(principal, permission(patch))).rejects.toMatchObject({ code: "invalid_request", status: 400 });
      expect(t.repository.findOpenRun).not.toHaveBeenCalled();
      expect(t.repository.findOpenRunBySession).not.toHaveBeenCalled();
      expect(t.rows).toHaveLength(0);
    });

    it("resolves the caller's open run by hash (tenant, user, credential, lowercase hash) and binds everything to the resolved run id", async () => {
      const t = setup();
      const res = await t.service.open(principal, bySession());
      expect(t.repository.findOpenRunBySession).toHaveBeenCalledWith("t-1", "u-1", "hc-1", SESSION, expect.anything());
      expect(t.repository.findOpenRun).not.toHaveBeenCalled();
      expect(t.rows[0]).toMatchObject({ run_id: RUN });
      expect(t.audits[0]).toMatchObject({ runId: RUN });
      expect(t.events.opened).toHaveBeenCalledWith("t-1", "u-1", expect.objectContaining({ runId: RUN }));
      expect(res).toEqual({ id: expect.any(String), expiresAt: expect.any(String), answerable: true, created: true });
      expect(JSON.stringify([res, t.rows, t.audits, t.events.opened.mock.calls])).not.toContain(SESSION);
    });

    it("an unknown or foreign hash is the same 404 run_not_found as an unknown run id", async () => {
      const t = setup({ sessions: {}, runs: [] });
      const bySess = await t.service.open(principal, bySession()).catch((e) => e);
      const byRun = await t.service.open(principal, permission()).catch((e) => e);
      expect(bySess).toMatchObject({ code: "run_not_found", status: 404 });
      expect(JSON.stringify(bySess.getResponse?.() ?? bySess)).toEqual(JSON.stringify(byRun.getResponse?.() ?? byRun));
      expect(bySess.message).toEqual(byRun.message);
      expect(t.rows).toHaveLength(0);
      expect(t.audits).toHaveLength(0);
    });

    it("replay by session_hash resolves to the same run and returns the same request", async () => {
      const t = setup();
      const first = await t.service.open(principal, bySession());
      const again = await t.service.open(principal, bySession());
      expect(again.id).toBe(first.id);
      expect(t.rows).toHaveLength(1);
    });

    it("run_id still works and does not use the session lookup", async () => {
      const t = setup();
      await t.service.open(principal, permission());
      expect(t.repository.findOpenRun).toHaveBeenCalledWith("t-1", "u-1", RUN, expect.anything());
      expect(t.repository.findOpenRunBySession).not.toHaveBeenCalled();
    });
  });

  describe("AC-21 run, credential, idempotency", () => {
    it("404 run_not_found for a missing, foreign-tenant, foreign-user or ended run (repository finds no open run of the principal)", async () => {
      const t = setup({ runs: [] });
      await expect(t.service.open(principal, permission())).rejects.toMatchObject({ code: "run_not_found", status: 404 });
      expect(t.repository.findOpenRun).toHaveBeenCalledWith("t-1", "u-1", RUN, expect.anything());
      expect(t.rows).toHaveLength(0);
      expect(t.audits).toHaveLength(0);
    });

    it("returns the same request for the same (run, tu, kind) with the same hash, creating nothing new", async () => {
      const t = setup();
      const first = await t.service.open(principal, permission());
      const second = await t.service.open(principal, permission());
      expect(second).toEqual({ ...first, created: false });
      expect(first.created).toBe(true);
      expect(t.rows).toHaveLength(1);
      expect(t.audits).toHaveLength(1);
      expect(t.events.opened).toHaveBeenCalledTimes(1);
    });

    it("answers the replay before any rate limit", async () => {
      const t = setup();
      await t.service.open(principal, permission());
      t.state.limits = { ...QUIET, opensInWindow: 6, pendingOnRun: 3, pendingForUser: 3 };
      await expect(t.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    });

    it("409 hash_conflict for a different hash on the same (run, tu, kind), creating nothing", async () => {
      const t = setup();
      await t.service.open(principal, permission());
      await expect(t.service.open(principal, permission({ hash: "b".repeat(64) }))).rejects.toMatchObject({ code: "hash_conflict", status: 409 });
      expect(t.rows).toHaveLength(1);
      expect(t.audits).toHaveLength(1);
    });

    it("treats the same tu with another kind as another request, and a tu-less different hash as another request", async () => {
      const t = setup();
      await t.service.open(principal, permission({ tu: undefined }));
      await t.service.open(principal, permission({ tu: undefined, hash: "c".repeat(64) }));
      expect(t.rows).toHaveLength(2);
    });

    it("stores the hash as h for a question too (cmd_end.h matches it), and replays an identical question open as the same request", async () => {
      const t = setup();
      const a = await t.service.open(principal, question({ tu: undefined }));
      const b = await t.service.open(principal, question({ tu: undefined }));
      expect(b.id).toBe(a.id);
      expect(t.rows).toHaveLength(1);
      expect(t.rows[0].h).toBe(HASH);
      const p = await t.service.open(principal, permission({ tu: undefined, hash: "c".repeat(64) }));
      expect(t.rows.find((r) => r.id === p.id)!.h).toBe("c".repeat(64));
    });

    it("lowercases the hash", async () => {
      const t = setup();
      await t.service.open(principal, permission({ hash: "A".repeat(64) }));
      expect(t.rows[0].hash).toBe("a".repeat(64));
    });
  });

  describe("AC-04 answerable", () => {
    const notAnswerable = async (t: ReturnType<typeof setup>, dto: OpenRequestDto = permission()) => {
      const res = await t.service.open(principal, dto);
      expect(res.answerable).toBe(false);
      const row = t.rows[0];
      expect(row.phrase).toBeNull();
      expect(row.questions).toBeNull();
      expect(row.answerable).toBe(false);
      // stored for audit
      expect(t.audits).toHaveLength(1);
      expect(t.audits[0]).toMatchObject({ event: "opened", phraseHash: null });
    };

    it("is answerable when every condition holds, with a live owner stream", async () => {
      const t = setup();
      await expect(t.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
      expect(t.presence.ownerSeenWithin).toHaveBeenCalledWith("u-1", 60_000);
    });

    it("is answerable on a push success within the 30 day window alone", async () => {
      const t = setup({ push: true });
      t.state.seen = false;
      await expect(t.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
      expect(t.repository.hasRecentPushSuccess).toHaveBeenCalledWith("u-1", 2_592_000);
    });

    it("Detailed Live off: not answerable, no texts stored", async () => {
      await notAnswerable(setup({ texts: false }));
    });
    it("Detailed Live lookup throws: fails closed", async () => {
      await notAnswerable(setup({ texts: "throws" }));
    });
    it("no Detailed Live port wired: fails closed", async () => {
      await notAnswerable(setup({ texts: "absent" }));
    });
    it("texts that do not survive the scrub: not answerable (permission phrase, question label)", async () => {
      await notAnswerable(setup(), permission({ phrase: "/home/bento/secret.txt" }));
      await notAnswerable(setup(), question({ questions: [{ question: "Which one?", options: [{ label: "/etc/passwd" }] }] }));
    });
    it("a permission without a phrase is never answerable (BR-03)", async () => {
      await notAnswerable(setup(), permission({ phrase: undefined }));
    });
    it("no presence and no push: not answerable", async () => {
      const t = setup();
      t.state.seen = false;
      await notAnswerable(t);
    });
    it("a registry miss in the real registry (another instance holds the stream) is not answerable", async () => {
      const t = setup();
      const registry = new PresenceRegistry();
      registry.now = () => NOW.getTime();
      const service = new LiveRequestsService(t.repository as never, registry, { textsAllowed: async () => true } as never, undefined, KEY);
      await expect(service.open(principal, permission())).resolves.toMatchObject({ answerable: false });
    });
    it("the presence lookup throwing reads as not answerable", async () => {
      const t = setup();
      t.presence.ownerSeenWithin.mockImplementation(() => { throw new Error("boom"); });
      await notAnswerable(t);
    });
    it("three requests expired unseen in the last 10 minutes open the circuit", async () => {
      await notAnswerable(setup({ limits: { recentlyExpired: 3 } }));
      const ok = setup({ limits: { recentlyExpired: 2 } });
      await expect(ok.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    });
  });

  describe("AC-05 open limits", () => {
    it("429 rate_limited after 6 opens in the minute, with retryAfter and the Retry-After header", async () => {
      const t = setup({ limits: { opensInWindow: 6, oldestOpenAgeSeconds: 45.2 } });
      const err = await t.service.open(principal, permission()).catch((e) => e);
      expect(err).toBeInstanceOf(LiveRequestError);
      expect(err.getStatus()).toBe(429);
      expect(err.getResponse()).toEqual({ code: "rate_limited", message: LIVE_REQUEST_ERRORS.rate_limited.message, retryAfter: 15 });
      expect(err.headers).toEqual({ "Retry-After": "15" });
      expect(t.rows).toHaveLength(0);
    });
    it("allows the 6th open (5 before)", async () => {
      const t = setup({ limits: { opensInWindow: 5 } });
      await expect(t.service.open(principal, permission())).resolves.toBeDefined();
    });
    it("3 pending on the run, or 3 for the user: the open succeeds, stored not answerable with no texts and an audit row (AC-04)", async () => {
      for (const limits of [{ pendingOnRun: 3 }, { pendingForUser: 3 }]) {
        const t = setup({ limits });
        await expect(t.service.open(principal, permission())).resolves.toMatchObject({ answerable: false });
        expect(t.rows).toHaveLength(1);
        expect(t.rows[0].phrase).toBeNull();
        expect(t.rows[0].questions).toBeNull();
        expect(t.audits).toHaveLength(1);
        expect(t.audits[0]).toMatchObject({ event: "opened", phraseHash: null });
      }
      const ok = setup({ limits: { pendingOnRun: 2, pendingForUser: 2 } });
      await expect(ok.service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
    });
    it("no collaborator call (settings, presence, push) runs inside the lock callback", async () => {
      const t = setup();
      let inside = false;
      const calls: string[] = [];
      t.repository.withUserOpenLock.mockImplementation(async (_t: string, _u: string, fn: (tx: object) => Promise<unknown>) => {
        inside = true;
        try {
          return await fn({});
        } finally {
          inside = false;
        }
      });
      t.presence.ownerSeenWithin.mockImplementation(() => { if (inside) calls.push("presence"); return false; });
      t.repository.hasRecentPushSuccess.mockImplementation(async () => { if (inside) calls.push("push"); return true; });
      const texts = { textsAllowed: jest.fn(async () => { if (inside) calls.push("texts"); return true; }) };
      const service = new LiveRequestsService(t.repository as never, t.presence, texts as never, t.events, KEY);
      await expect(service.open(principal, permission())).resolves.toMatchObject({ answerable: true });
      expect(calls).toEqual([]);
      expect(texts.textsAllowed).toHaveBeenCalledTimes(1);
      expect(t.repository.hasRecentPushSuccess).toHaveBeenCalledTimes(1);
    });
    it("clamps retryAfter to at least 1 second", async () => {
      const t = setup({ limits: { opensInWindow: 6, oldestOpenAgeSeconds: 60.5 } });
      await expect(t.service.open(principal, permission())).rejects.toMatchObject({ response: { retryAfter: 1 } });
    });
  });

  describe("AC-19 / D-16 risk", () => {
    it.each(["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "MultiEdit"])("%s is normal", (tool) => {
      expect(recomputeRisk("permission", tool, "normal")).toBe("normal");
    });
    it.each(["Bash", "WebFetch", "Task", "mcp__other__thing", "mcp__plugin_allye_allye", "mcp__plugin_allye_allye__", "read", "Unknown", "mcp__allyeX__a", "mcp__allye__x", "mcp__allye__tasks", "mcp__evil__x", "mcp__plugin_allye_allye_evil__x", "mcp__plugin_allye_allye_x__y", "MCP__PLUGIN_ALLYE_ALLYE__X", "mcp__Plugin_Allye_Allye__x", "mcp__plugin_Allye_allye__x", "xmcp__plugin_allye_allye__x", "mcp__plugin_allye_allye__x y"])("%s is high", (tool) => {
      expect(recomputeRisk("permission", tool, "normal")).toBe("high");
    });
    it("Allye MCP tools are normal", () => {
      for (const tool of ["mcp__plugin_allye_allye__projects", "mcp__plugin_allye_allye__specs"]) {
        expect(ALLYE_MCP_TOOL.test(tool)).toBe(true);
        expect(recomputeRisk("permission", tool, "normal")).toBe("normal");
      }
    });
    it("keeps a higher risk sent by the plugin (protected paths) and never lowers it", () => {
      expect(recomputeRisk("permission", "Edit", "high")).toBe("high");
      expect(recomputeRisk("permission", "mcp__plugin_allye_allye__kb", "high")).toBe("high");
      expect(recomputeRisk("question", "AskUserQuestion", "high")).toBe("high");
    });
    it("stores the recomputed risk: a plugin claiming normal for Bash is stored high", async () => {
      const t = setup();
      await t.service.open(principal, permission({ tool: "Bash", risk: "normal" }));
      expect(t.rows[0].risk).toBe("high");
      expect(t.audits[0]).toMatchObject({ risk: "high" });
    });
    it("a question carries normal risk unless the plugin sent high", async () => {
      const t = setup();
      await t.service.open(principal, question());
      expect(t.rows[0].risk).toBe("normal");
    });
  });
});

describe("PresenceRegistry (D-11)", () => {
  it("sees a connected stream within the window, loses it after, and refreshes on touch", () => {
    const registry = new PresenceRegistry();
    let now = 1_000_000;
    registry.now = () => now;
    const handle = registry.register("u-1");
    now += 59_000;
    expect(registry.ownerSeenWithin("u-1", 60_000)).toBe(true);
    now += 2_000;
    expect(registry.ownerSeenWithin("u-1", 60_000)).toBe(false);
    handle.touch();
    expect(registry.ownerSeenWithin("u-1", 60_000)).toBe(true);
    handle.release();
    expect(registry.ownerSeenWithin("u-1", 60_000)).toBe(false);
  });
  it("keeps users apart and survives a double release", () => {
    const registry = new PresenceRegistry();
    const a = registry.register("u-1");
    expect(registry.ownerSeenWithin("u-2", 60_000)).toBe(false);
    a.release();
    a.release();
    a.touch();
    expect(registry.ownerSeenWithin("u-1", 60_000)).toBe(false);
  });
});

describe("error table", () => {
  it("has a distinct code, status and message for every code of the spec", () => {
    const codes = ["not_found", "interactive_session_required", "already_answered", "expired", "hash_mismatch", "nonce_mismatch", "request_locked", "invalid_answer", "option_not_offered", "run_not_found", "hash_conflict", "rate_limited", "not_answerable", "invalid_subscription"];
    for (const c of codes) expect(Object.keys(LIVE_REQUEST_ERRORS)).toContain(c);
    expect(new Set(Object.values(LIVE_REQUEST_ERRORS).map((e) => e.message)).size).toBe(Object.keys(LIVE_REQUEST_ERRORS).length);
    expect(new LiveRequestError("already_answered", { by: "terminal" }).getResponse()).toEqual({ code: "already_answered", message: LIVE_REQUEST_ERRORS.already_answered.message, by: "terminal" });
    expect(new LiveRequestError("expired").getStatus()).toBe(410);
    expect((new LiveRequestError("hash_conflict").getResponse() as Record<string, unknown>).retryAfter).toBeUndefined();
  });
});

describe("ALY-289.2 options on the open (AC-01, AC-02, AC-03, AC-23, AC-24)", () => {
  const OK = [{ id: "allow_once", label: "Yes" }, { id: "allow_always", label: "Yes, always allow" }, { id: "deny", label: "No" }];
  const AC24 = JSON.parse(
    '{"session_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","kind":"permission","hash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","risk":"high","tool":"Bash","phrase":"Run a command","options":[{"id":"allow_once","label":"Yes"},{"id":"allow_always","label":"Yes, always allow"},{"id":"deny","label":"No"}],"options_partial":true}',
  );

  it("AC-24 vector: the literal open body passes the strict DTO through the real pipe, unchanged", async () => {
    const out = (await validate(AC24)) as Record<string, unknown>;
    expect(out.options).toEqual(AC24.options);
    expect(out.options_partial).toBe(true);
  });

  it("the AC-24 body opens, stores the ids and the partial flag, and answers created: true", async () => {
    const t = setup({ sessions: { ["a".repeat(64)]: { id: RUN } } });
    const res = await t.service.open(principal, AC24);
    expect(res).toMatchObject({ answerable: true, created: true });
    expect(t.repository.createRequest).toHaveBeenCalledWith(expect.objectContaining({ options: ["allow_once", "allow_always", "deny"], optionsPartial: true }), expect.anything());
  });

  it("an open with no options passes the strict DTO and stores none", async () => {
    await expect(validate(permission())).resolves.toBeDefined();
    const t = setup();
    await t.service.open(principal, permission());
    expect(t.rows[0].options).toBeNull();
    expect(t.rows[0].options_partial).toBe(false);
  });

  it("options without partial store partial false", async () => {
    const t = setup();
    await t.service.open(principal, permission({ options: OK }));
    expect(t.rows[0].options).toEqual(["allow_once", "allow_always", "deny"]);
    expect(t.rows[0].options_partial).toBe(false);
  });

  it("the pipe never gives another code: invalid option values pass the DTO and are refused by the service as invalid_request", async () => {
    for (const options of ["x", 1, [1], [{ id: "allow_once", label: "Yes", rule: "x" }], null]) {
      await expect(validate(permission({ options }))).resolves.toBeDefined();
    }
  });

  it.each([
    ["a non-array value", { options: "allow_once" }],
    ["an object instead of an array", { options: { id: "allow_once", label: "Yes" } }],
    ["null", { options: null }],
    ["a non-object entry", { options: [...OK, "deny"] }],
    ["a null entry", { options: [...OK, null] }],
    ["an array entry", { options: [...OK, []] }],
    ["an unknown id", { options: [...OK, { id: "allow_forever", label: "Yes" }] }],
    ["a known id with another label", { options: [{ id: "allow_once", label: "Yes please" }, { id: "deny", label: "No" }] }],
    ["a duplicate id", { options: [...OK, { id: "deny", label: "No" }] }],
    ["a missing allow_once", { options: [{ id: "deny", label: "No" }, { id: "allow_always", label: "Yes, always allow" }] }],
    ["a missing deny", { options: [{ id: "allow_once", label: "Yes" }] }],
    ["an empty array", { options: [] }],
    ["an extra key scope", { options: [{ id: "allow_once", label: "Yes", scope: "once" }, { id: "deny", label: "No" }] }],
    ["an extra key rule", { options: [{ id: "allow_once", label: "Yes" }, { id: "deny", label: "No", rule: "Bash(*)" }] }],
    ["a missing label", { options: [{ id: "allow_once" }, { id: "deny", label: "No" }] }],
    ["a question with options", { ...question(), options: OK }],
    ["a question with options_partial", { ...question(), options_partial: true }],
    ["options_partial without options", { options_partial: true }],
    ["options_partial false", { options: OK, options_partial: false }],
    ["options_partial a string", { options: OK, options_partial: "true" }],
    ["options_partial null", { options: OK, options_partial: null }],
  ])("rejects %s as 400 invalid_request and stores nothing", async (_n, patch) => {
    const t = setup();
    const dto = { ...(("kind" in patch ? {} : permission()) as object), ...patch } as OpenRequestDto;
    await expect(t.service.open(principal, dto)).rejects.toMatchObject({ code: "invalid_request" });
    expect(t.rows).toHaveLength(0);
    expect(t.audits).toHaveLength(0);
    expect(t.repository.createRequest).not.toHaveBeenCalled();
  });

  it("a not-answerable request stores no options and no partial flag", async () => {
    const t = setup({ limits: { pendingOnRun: 3 } });
    const res = await t.service.open(principal, permission({ options: OK, options_partial: true }));
    expect(res.answerable).toBe(false);
    expect(t.rows[0].options).toBeNull();
    expect(t.rows[0].options_partial).toBe(false);
  });

  it("AC-03: created is false and the row is unchanged on a join of the same hash", async () => {
    const t = setup();
    const first = await t.service.open(principal, permission({ options: OK }));
    const again = await t.service.open(principal, permission({ options: [{ id: "allow_once", label: "Yes" }, { id: "deny", label: "No" }], options_partial: true }));
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ id: first.id, created: false });
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].options).toEqual(["allow_once", "allow_always", "deny"]);
    expect(t.rows[0].options_partial).toBe(false);
    expect(t.repository.createRequest).toHaveBeenCalledTimes(1);
  });

  it("AC-03: A, B, A' with tu null: the newest pending row is B, so A' does not join A and is inserted as its own row", async () => {
    const t = setup();
    const A = "a".repeat(64);
    const B = "b".repeat(64);
    const a1 = await t.service.open(principal, permission({ tu: undefined, hash: A }));
    const b = await t.service.open(principal, permission({ tu: undefined, hash: B }));
    const a2 = await t.service.open(principal, permission({ tu: undefined, hash: A }));
    expect([a1.created, b.created, a2.created]).toEqual([true, true, true]);
    expect(new Set([a1.id, a2.id]).size).toBe(2);
    expect(t.rows.filter((r) => r.hash === A)).toHaveLength(2);
    expect(t.rows).toHaveLength(3);
  });

  it("AC-23: an other-MCP permission with options still meets the pending cap and the 3-expired breaker", async () => {
    const tool = "mcp__other__thing";
    for (const limits of [{ pendingOnRun: 3 }, { pendingForUser: 3 }, { recentlyExpired: 3 }]) {
      const t = setup({ limits });
      const res = await t.service.open(principal, permission({ tool, options: OK }));
      expect(res.answerable).toBe(false);
      expect(t.rows[0].options).toBeNull();
    }
    const ok = setup({ limits: { pendingOnRun: 2, pendingForUser: 2, recentlyExpired: 2 } });
    const res = await ok.service.open(principal, permission({ tool, options: OK }));
    expect(res.answerable).toBe(true);
    expect(ok.rows[0].risk).toBe("high");
    expect(ok.rows[0].options).toEqual(["allow_once", "allow_always", "deny"]);
    const rate = setup({ limits: { opensInWindow: 6, oldestOpenAgeSeconds: 10 } });
    await expect(rate.service.open(principal, permission({ tool, options: OK }))).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("the open result matches LIVE_WIRE_SHAPES.openResult", async () => {
    const t = setup();
    expect(wireShapeViolations(await t.service.open(principal, permission()), LIVE_WIRE_SHAPES.openResult)).toEqual([]);
  });
});
