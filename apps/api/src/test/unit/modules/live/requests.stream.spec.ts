import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventsService } from "../../../../modules/events/events.service.js";
import { LiveBus } from "../../../../modules/live/live-bus.js";
import { LiveCoalescer } from "../../../../modules/live/live-coalescer.js";
import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";
import { LiveRequestEventsPublisher, buildRequestEvent } from "../../../../modules/live/requests/requests.events.js";
import { LiveRequestsService, type LiveRequestPrincipal } from "../../../../modules/live/requests/requests.service.js";
import { LIVE_DECISION_TEXT_KEYS, LIVE_TEXT_COLUMNS, type LiveAuditEntry, type LiveRequestRow, type OpenLimitsSnapshot, type TransitionArgs } from "../../../../modules/live/infrastructure/live-requests.repository.js";
import type { OpenRequestDto } from "../../../../modules/live/requests/dto/open-request.dto.js";

/**
 * ALY-268.7 (AC-13, AC-15, AC-24, BR-03, D-02): the `request` event on the owner's stream, the text gate on the stream,
 * the purge inventory against the Prisma schema, and the AC-24 cross-check of the paths that null texts.
 *
 * Owed to slice 10 (real database, not executed here):
 *  [ ] race: open (lockDetailedLive FOR SHARE) vs upsertWithDetailedLive(false) concurrently, 2 sessions, both orders: no
 *      committed answerable row keeps texts after the off commits, and no deadlock (lock order runs -> settings -> live_requests)
 *  [ ] findOpenRun FOR KEY SHARE does not block ingest (FOR UPDATE waits for the open's short transaction only)
 *  [ ] nullPendingTexts sets answerable=false (sweeper path) and leaves non-pending rows alone
 *  the Detailed-Live-off purge statements in ONE transaction
 * (UPDATE live_requests SET phrase/questions NULL + answerable FALSE for pending rows; decision text strip), and a user with a
 * pending request that turns Detailed Live off: the row stays pending, answerable=false, audit rows untouched.
 */

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "99999999-9999-4999-8999-999999999999";
const OWNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const RUN = "44444444-4444-4444-8444-444444444444";
const REQ = "55555555-5555-4555-8555-555555555555";
const NONCE = new LiveRequestNonce({ get: () => "k".repeat(40) });
const NO_KEY = new LiveRequestNonce({ get: () => undefined });
const T0 = new Date("2026-10-30T12:00:00.000Z");
const HASH = "a".repeat(64);

function row(over: Partial<LiveRequestRow> = {}): LiveRequestRow {
  return {
    id: REQ, tenant_id: T1, run_id: RUN, user_id: OWNER, credential_id: "hc-1", kind: "permission", tu: "toolu_1", h: "h".repeat(64),
    hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file", questions: null, state: "pending", answerable: true,
    decision: { openSeq: 7 }, nonce_failures: 0, expires_at: new Date(T0.getTime() + 100_000), created_at: T0, resolved_at: null, delivered_at: null,
    ...over,
  } as LiveRequestRow;
}
const QUESTIONS = [{ header: "DB", question: "Which?", options: [{ label: "A" }] }];

describe("buildRequestEvent (D-02 shape)", () => {
  it("pending + answerable: exactly the D-02 keys with phrase and nonce", () => {
    const e = buildRequestEvent(row(), NONCE);
    expect(Object.keys(e).sort()).toEqual(["answerable", "expiresAt", "hash", "id", "kind", "nonce", "phrase", "risk", "runId", "state", "tool"]);
    expect(e.hash).toBe(row().hash);
    expect(e).toMatchObject({ id: REQ, runId: RUN, state: "pending", answerable: true, kind: "permission", tool: "Read", risk: "normal", phrase: "Read a file" });
    expect(e.expiresAt).toBe(new Date(T0.getTime() + 100_000).toISOString());
    expect(e.nonce).toBe(NONCE.issue(row()));
    expect(e.nonce).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a question carries questions and no phrase", () => {
    const e = buildRequestEvent(row({ kind: "question", tool: "AskUserQuestion", phrase: null, questions: QUESTIONS as never }), NONCE);
    expect(e.questions).toEqual(QUESTIONS);
    expect(e).not.toHaveProperty("phrase");
  });

  it.each(["answered", "delivered", "undelivered", "terminal", "expired"] as const)("%s: no nonce and no texts, even if the row still holds them", (state) => {
    const e = buildRequestEvent(row({ state, phrase: "leftover", questions: QUESTIONS as never }), NONCE);
    expect(Object.keys(e).sort()).toEqual(["answerable", "expiresAt", "id", "kind", "risk", "runId", "state", "tool"]);
    expect(JSON.stringify(e)).not.toContain("leftover");
  });

  it("pending but not answerable: no texts and no nonce (never offered)", () => {
    const e = buildRequestEvent(row({ answerable: false }), NONCE);
    expect(e).not.toHaveProperty("nonce");
    expect(e).not.toHaveProperty("hash");
    expect(e).not.toHaveProperty("phrase");
  });

  it("no usable nonce key: no nonce key at all (not null)", () => {
    expect(buildRequestEvent(row(), NO_KEY)).not.toHaveProperty("nonce");
    expect(buildRequestEvent(row(), null)).not.toHaveProperty("nonce");
    expect(buildRequestEvent(row(), NO_KEY)).not.toHaveProperty("hash");
    expect(buildRequestEvent(row(), null)).not.toHaveProperty("hash");
  });

  it("never leaks decision.openSeq or other row columns", () => {
    const { hash: _served, ...served } = buildRequestEvent(row({ decision: { openSeq: 7, openAfter: 4242, message: "secret" } }), NONCE);
    expect(JSON.stringify(served)).not.toMatch(/openSeq|openAfter|4242|secret|nonce_failures|credential|hash"/);
  });
});

describe("LiveRequestEventsPublisher and the owner-only fan-out (AC-13, AC-15)", () => {
  function stack() {
    const events = new EventsService({} as never);
    // No URL: the bus delivers in process through EventsService.broadcastEphemeral (same path as the NOTIFY listener).
    const bus = new LiveBus(events, { query: jest.fn() }, jest.fn() as never, { url: undefined, production: false }, { list: () => [] });
    const publisher = new LiveRequestEventsPublisher(bus);
    const streams: Array<{ tenant: string; user: string; sent: Array<{ event: string; data: Record<string, unknown> }>; coalescer: LiveCoalescer }> = [];
    const open = (tenant: string, user: string, allow: boolean) => {
      const sent: Array<{ event: string; data: Record<string, unknown> }> = [];
      const coalescer = new LiveCoalescer((event, data) => sent.push({ event, data }), { allowTexts: async () => allow });
      events.subscribeUser(tenant, user, (e) => coalescer.push(e.event_type, e.payload as Record<string, unknown>), () => undefined);
      const s = { tenant, user, sent, coalescer };
      streams.push(s);
      return s;
    };
    return { publisher, open, streams, bus };
  }
  const settle = () => new Promise((r) => setImmediate(r));

  it("publishes event name `request` with the D-02 data, to the owner's stream only", async () => {
    const { publisher, open, streams } = stack();
    const owner = open(T1, OWNER, true);
    const sameTenantOther = open(T1, OTHER, true);
    const otherTenantSameUserId = open(T2, OWNER, true);
    await publisher.opened(T1, OWNER, buildRequestEvent(row(), NONCE));
    await settle();
    expect(owner.sent).toHaveLength(1);
    expect(owner.sent[0].event).toBe("request");
    expect(owner.sent[0].data).toMatchObject({ id: REQ, state: "pending", phrase: "Read a file", nonce: expect.any(String), hash: row().hash });
    expect(sameTenantOther.sent).toEqual([]);
    expect(otherTenantSameUserId.sent).toEqual([]);
    streams.forEach((s) => s.coalescer.dispose());
  });

  it("a state change reaches the owner and nobody else, without texts or nonce", async () => {
    const { publisher, open, streams } = stack();
    const owner = open(T1, OWNER, true);
    const other = open(T1, OTHER, true);
    await publisher.stateChanged(T1, OWNER, buildRequestEvent(row({ state: "answered" }), NONCE));
    await settle();
    expect(owner.sent).toHaveLength(1);
    expect(owner.sent[0].data).not.toHaveProperty("nonce");
    expect(owner.sent[0].data).not.toHaveProperty("hash");
    expect(other.sent).toEqual([]);
    streams.forEach((s) => s.coalescer.dispose());
  });

  it("Detailed Live off on the stream: phrase, questions and nonce are stripped and the request is not answerable (D-23)", async () => {
    const { publisher, open, streams } = stack();
    const off = open(T1, OWNER, false);
    await publisher.opened(T1, OWNER, buildRequestEvent(row({ kind: "question", questions: QUESTIONS as never, phrase: null }), NONCE));
    await settle();
    expect(off.sent).toHaveLength(1);
    expect(off.sent[0].data).toEqual(expect.objectContaining({ id: REQ, state: "pending", answerable: false }));
    for (const k of ["phrase", "questions", "nonce", "hash"]) expect(off.sent[0].data).not.toHaveProperty(k);
    streams.forEach((s) => s.coalescer.dispose());
  });

  it("fails closed when the text lookup throws", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const c = new LiveCoalescer((_e, d) => sent.push(d), { allowTexts: async () => { throw new Error("db"); } });
    c.push("request", { ...buildRequestEvent(row(), NONCE) });
    await settle();
    expect(sent[0]).not.toHaveProperty("nonce");
    expect(sent[0]).not.toHaveProperty("hash");
    expect(sent[0]).not.toHaveProperty("phrase");
    c.dispose();
  });

  it("request events are never coalesced or reordered", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const c = new LiveCoalescer((_e, d) => sent.push(d), { allowTexts: async () => true });
    for (const state of ["pending", "answered", "delivered"] as const) c.push("request", { ...buildRequestEvent(row({ state }), NONCE) });
    await settle();
    expect(sent.map((d) => d.state)).toEqual(["pending", "answered", "delivered"]);
    c.dispose();
  });

  it("the bus carries one recipient per publish: the envelope names exactly the owner (no tenant or team fan-out)", async () => {
    const { bus } = stack();
    const executor = { query: jest.fn().mockResolvedValue({}) };
    const real = new LiveBus({ broadcastEphemeral: jest.fn() } as never, executor, jest.fn() as never, { url: "postgresql://x/y", production: false }, { list: () => [] });
    await new LiveRequestEventsPublisher(real).opened(T1, OWNER, buildRequestEvent(row(), NONCE));
    expect(executor.query).toHaveBeenCalledTimes(1);
    const env = JSON.parse(executor.query.mock.calls[0][1][1] as string);
    expect(env).toMatchObject({ v: 1, tenantId: T1, userId: OWNER, event: "request" });
    expect(Object.keys(env).sort()).toEqual(["data", "event", "tenantId", "userId", "v"]);
    expect(bus).toBeDefined();
  });
});

describe("LiveRequestsService publishes on every state path (AC-13)", () => {
  const principal: LiveRequestPrincipal = { userId: OWNER, tenantId: T1, hookCredentialId: "hc-1" };
  const QUIET: OpenLimitsSnapshot = { opensInWindow: 0, oldestOpenAgeSeconds: 0, pendingOnRun: 0, pendingForUser: 0, soonestPendingExpirySeconds: 0, recentlyExpired: 0 };

  function setup(opts: { texts?: boolean; locked?: boolean; stored?: LiveRequestRow } = {}) {
    const store = new Map<string, LiveRequestRow>();
    if (opts.stored) store.set(opts.stored.id, opts.stored);
    const published: Array<{ via: string; tenant: string; user: string; data: Record<string, unknown> }> = [];
    const repository = {
      withUserOpenLock: jest.fn(async (_t: string, _u: string, fn: (tx: object) => Promise<unknown>) => fn({})),
      findOpenRun: jest.fn(async () => ({ id: RUN })),
      lockDetailedLive: jest.fn(async () => opts.locked !== false),
      findPendingByKey: jest.fn(async () => null),
      openLimits: jest.fn(async () => QUIET),
      hasRecentPushSuccess: jest.fn(async () => false),
      appendAudit: jest.fn(async () => 1),
      createRequest: jest.fn(async (input: Record<string, unknown>) => {
        const r = row({ id: input.id as string, phrase: input.phrase as string | null, questions: input.questions as never, answerable: input.answerable as boolean, hash: input.hash as string, expires_at: new Date(T0.getTime() + 100_000) });
        store.set(r.id, r);
        return r;
      }),
      findById: jest.fn(async (_t: string, id: string) => (store.get(id) ? { ...store.get(id)! } : null)),
      transitionWithAudit: jest.fn(async (args: TransitionArgs, build: (r: LiveRequestRow) => LiveAuditEntry) => {
        const r = store.get(args.id);
        if (!r || !args.from.includes(r.state)) return null;
        const next = { ...r, state: args.to, phrase: r.state === "pending" ? null : r.phrase, questions: r.state === "pending" ? null : r.questions };
        store.set(r.id, next);
        build(next);
        return next;
      }),
    };
    const events = {
      opened: jest.fn(async (t: string, u: string, d: Record<string, unknown>) => void published.push({ via: "opened", tenant: t, user: u, data: d })),
      stateChanged: jest.fn(async (t: string, u: string, d: Record<string, unknown>) => void published.push({ via: "stateChanged", tenant: t, user: u, data: d })),
    };
    const textsPort = { textsAllowed: jest.fn(async () => opts.texts !== false) };
    const service = new LiveRequestsService(repository as never, { ownerSeenWithin: () => true }, textsPort as never, events as never, NONCE);
    return { service, repository, events, published, store };
  }
  const dto = (extra: Record<string, unknown> = {}) => ({ run_id: RUN, kind: "permission", tu: "toolu_1", hash: HASH, risk: "normal", tool: "Read", phrase: "Read a file", ...extra }) as OpenRequestDto;

  it("open (answerable): the owner's event carries the D-02 fields, phrase and the nonce issued for that row", async () => {
    const s = setup();
    const res = await s.service.open(principal, dto());
    expect(res.answerable).toBe(true);
    expect(s.published).toHaveLength(1);
    const { via, tenant, user, data } = s.published[0];
    expect([via, tenant, user]).toEqual(["opened", T1, OWNER]);
    expect(data).toMatchObject({ id: res.id, state: "pending", phrase: "Read a file", answerable: true });
    expect(data.nonce).toBe(NONCE.issue(s.store.get(res.id)!));
  });

  it("open (not answerable: Detailed Live off): nothing is published; not-answerable requests are never offered", async () => {
    const s = setup({ texts: false });
    const res = await s.service.open(principal, dto());
    expect(res.answerable).toBe(false);
    expect(s.events.opened).not.toHaveBeenCalled();
    expect(s.events.stateChanged).not.toHaveBeenCalled();
  });

  it("the decisive Detailed Live read is the locked read on the tx client, taken after the run and before the insert", async () => {
    const s = setup();
    const tx = { marker: "tx" };
    s.repository.withUserOpenLock.mockImplementation(async (_t: string, _u: string, fn: (t: object) => Promise<unknown>) => fn(tx));
    await s.service.open(principal, dto());
    expect(s.repository.lockDetailedLive).toHaveBeenCalledWith(OWNER, tx);
    const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
    expect(order(s.repository.findOpenRun)).toBeLessThan(order(s.repository.lockDetailedLive));
    expect(order(s.repository.lockDetailedLive)).toBeLessThan(order(s.repository.createRequest));
  });

  it("Detailed Live turned off after the pre-filter (locked read says off) stores no texts, not answerable, nothing published", async () => {
    const s = setup({ locked: false });
    const res = await s.service.open(principal, dto());
    expect(res.answerable).toBe(false);
    const stored = s.store.get(res.id)!;
    expect(stored.phrase).toBeNull();
    expect(stored.questions).toBeNull();
    expect(s.events.opened).not.toHaveBeenCalled();
  });

  it("a failing locked read closes the gate (fail closed)", async () => {
    const s = setup();
    s.repository.lockDetailedLive.mockRejectedValue(new Error("db"));
    const res = await s.service.open(principal, dto());
    expect(res.answerable).toBe(false);
    expect(s.store.get(res.id)!.phrase).toBeNull();
  });

  it("a closed pre-filter never takes the settings lock", async () => {
    const s = setup({ texts: false });
    await s.service.open(principal, dto());
    expect(s.repository.lockDetailedLive).not.toHaveBeenCalled();
  });

  it("cancel from pending publishes a state event with no texts and no nonce", async () => {
    const s = setup({ stored: row() });
    await s.service.cancel(principal, REQ);
    expect(s.published).toHaveLength(1);
    expect(s.published[0]).toMatchObject({ via: "stateChanged", tenant: T1, user: OWNER, data: { id: REQ, runId: RUN, state: "terminal" } });
    expect(s.published[0].data).not.toHaveProperty("nonce");
    expect(s.published[0].data).not.toHaveProperty("phrase");
  });

  it("a failing publisher never fails the request", async () => {
    const s = setup({ stored: row() });
    s.events.stateChanged.mockRejectedValue(new Error("bus"));
    await expect(s.service.cancel(principal, REQ)).resolves.toBeDefined();
  });
});

describe("purge inventory (AC-24)", () => {
  const schema = readFileSync(join(__dirname, "../../../../../prisma/schema.prisma"), "utf8");
  function fields(model: string): Array<{ name: string; type: string; attrs: string }> {
    const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
    return body
      .split("\n")
      .map((l) => /^\s+(\w+)\s+(\w+\??)\s*(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null && !m[3].startsWith("@relation") && m[2] !== "AgentRun")
      .map((m) => ({ name: m[1], type: m[2], attrs: m[3] }));
  }
  /**
   * An ALLOWLIST. Every String or Json column of the model must be classified here; a new one fails until it is
   * either added to the metadata list (not a text) or to the purge inventory (a text).
   */
  const METADATA = {
    LiveRequest: ["id", "tenant_id", "run_id", "user_id", "credential_id", "kind", "tu", "h", "hash", "risk", "tool", "state", "options"],
    LiveRequestAudit: ["id", "tenant_id", "request_id", "run_id", "event", "actor_kind", "actor_user_id", "client_kind", "device", "tool", "risk", "input_hash", "phrase_hash", "decision_summary", "credential_id", "option_id", "option_scope"],
  } as const;
  const stringLike = (model: string) => fields(model).filter((f) => f.type.startsWith("Json") || f.type.startsWith("String")).map((f) => f.name);

  it("classifies every String/Json column of live_requests: metadata or purge inventory, nothing else", () => {
    const classified = [...METADATA.LiveRequest, ...LIVE_TEXT_COLUMNS, "decision"];
    expect(stringLike("LiveRequest").sort()).toEqual([...classified].sort());
    expect([...LIVE_TEXT_COLUMNS]).toEqual(["phrase", "questions"]);
    expect([...LIVE_DECISION_TEXT_KEYS]).toEqual(["message", "answers[].other"]);
  });

  it("classifies every String/Json column of live_request_audit as metadata (no text lives there)", () => {
    expect(stringLike("LiveRequestAudit").sort()).toEqual([...METADATA.LiveRequestAudit].sort());
  });

  it("the Detailed Live off statements cover each inventory entry", () => {
    const src = readFileSync(join(__dirname, "../../../../modules/user-settings/infrastructure/user-settings.repository.ts"), "utf8");
    for (const column of LIVE_TEXT_COLUMNS) expect(src).toMatch(new RegExp(`${column} = NULL`));
    const repo = readFileSync(join(__dirname, "../../../../modules/live/infrastructure/live-requests.repository.ts"), "utf8");
    expect(repo).toMatch(/- 'message'/);
    expect(repo).toMatch(/a - 'other'/);
  });
});

describe("AC-24 cross-check: texts are nulled on every path out of pending and after 24 h", () => {
  const repo = readFileSync(join(__dirname, "../../../../modules/live/infrastructure/live-requests.repository.ts"), "utf8");
  it("the single transition statement nulls phrase and questions when the row leaves pending, and strips decision text on delivered/undelivered", () => {
    expect(repo).toMatch(/phrase = CASE WHEN state = 'pending' THEN NULL ELSE phrase END/);
    expect(repo).toMatch(/questions = CASE WHEN state = 'pending' THEN NULL ELSE questions END/);
    expect(repo).toMatch(/IN \('delivered', 'undelivered'\)\s*THEN \$\{stripDecisionText/);
  });
  it("the sweeper's nullPendingTexts also sets answerable=false, and the settings lock is FOR SHARE on the tx client", () => {
    expect(repo).toMatch(/UPDATE live_requests SET phrase = NULL, questions = NULL, answerable = FALSE\s+WHERE tenant_id/);
    expect(repo).toMatch(/SELECT detailed_live FROM user_settings WHERE user_id = \$\{userId\} FOR SHARE/);
    expect(repo).toMatch(/ended_at IS NULL FOR KEY SHARE/);
  });
  it("the 24 h sweeper backstop exists for phrases, questions and decision text", () => {
    const sweeper = readFileSync(join(__dirname, "../../../../modules/live/requests/requests.sweeper.ts"), "utf8");
    expect(sweeper).toMatch(/LIVE_REQUEST_TEXT_MAX_AGE_SECONDS = 24 \* 60 \* 60/);
    expect(sweeper).toMatch(/nullStaleTexts\(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS/);
    expect(sweeper).toMatch(/stripStaleDecisionTexts\(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS/);
  });
});
