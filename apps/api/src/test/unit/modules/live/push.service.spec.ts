import "reflect-metadata";
import * as crypto from "node:crypto";
import * as https from "node:https";
import { CanActivate, ExecutionContext, INestApplication, Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { of } from "rxjs";
import * as webpush from "web-push";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { TeamRequiredInterceptor } from "../../../../access/permissions/interceptors/team-required.interceptor.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { LivePushRepository, PUSH_THROTTLE, type PushClaim, type PushSubscriptionRow } from "../../../../modules/live/infrastructure/live-push.repository.js";
import {
  PUSH_ENDPOINT_MAX_LENGTH,
  isAllowedPushHost,
  isForbiddenAddress,
  normalizePushEndpoint,
  resolvePublicAddress,
  validatePushKeys,
  validatePushSubscriptionShape,
  type PushResolver,
} from "../../../../modules/live/push/endpoint-guard.js";
import { LivePushController } from "../../../../modules/live/push/push.controller.js";
import {
  LivePushService,
  buildPushPayload,
  createPinnedAgent,
  type PushSendOptions,
  type PushTransport,
} from "../../../../modules/live/push/push.service.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { LIVE_REQUEST_ERRORS, LiveRequestError } from "../../../../modules/live/requests/requests.errors.js";
import { runPushTag } from "../../../../modules/live/requests/nonce.js";
import { LiveRequestEventsPublisher } from "../../../../modules/live/requests/requests.events.js";
import { LIVE_WIRE_SHAPES, wireShapeViolations } from "../../../../modules/live/requests/requests.types.js";

/*
 * ALY-268.9 (AC-14, AC-22, AC-23 vapid key, D-05, D-10). No network: the push library is a fake transport, DNS is an injected resolver.
 *
 * Owed to slice 10 (real database, NOT executed here; SQL of live-push.repository.ts):
 *  [x] ALY-274.2: upsert, exclusivity, eviction and the unique-violation mapping run on real PostgreSQL in
 *      src/test/integration/modules/live/requests.integration.push-heartbeat.spec.ts
 *  [ ] claimPush: wins once per request (second call false); false when state <> pending / not answerable / expired; false when the
 *      user (or the run) already has a claim < 60 s old or 6 claims < 1 h old (database clock, boundary at 60 s / 3600 s);
 *      two concurrent claims for two requests of one user: exactly one wins
 *  [ ] markOk sets last_ok_at (hasRecentPushSuccess then sees it); deleteById / deleteAllForUser scoped to the user
 *  [ ] live_requests.pushed_at exists after the migration (verify.sql) and is not part of LiveRequestRow / any API output
 */

const USER = "user-1";
const OTHER = "user-2";
const TENANT = "tenant-1";
const RUN = "44444444-4444-4444-8444-444444444444";
const REQ = "55555555-5555-4555-8555-555555555555";

function validKeys(): { p256dh: string; auth: string } {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
}
const KEYS = validKeys();
const FCM = "https://fcm.googleapis.com/fcm/send/abc:DEF-123";
const PUBLIC_V4 = [{ address: "142.250.1.1", family: 4 }];

const NONCE_KEY = "n".repeat(40);
const SHORT_ID = "ab12cd34";
const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const runTag = (runId: string) => runPushTag(NONCE_KEY, runId);
const vapidPair = webpush.generateVAPIDKeys();
function config(over: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    VAPID_PUBLIC_KEY: vapidPair.publicKey,
    VAPID_PRIVATE_KEY: vapidPair.privateKey,
    VAPID_SUBJECT: "mailto:ops@example.com",
    LIVE_REQUEST_NONCE_KEY: NONCE_KEY,
    ...over,
  };
  return { get: (k: string) => values[k] };
}

// ---------------------------------------------------------------------------------------------------------------------------------
describe("endpoint-guard: host allow-list (AC-22)", () => {
  it.each([
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "api.push.apple.com",
    "web.push.apple.com",
    "a.b.push.apple.com",
    "wns2-par02p.notify.windows.com",
    "db5p.notify.windows.com",
  ])("%s is allowed", (host) => expect(isAllowedPushHost(host)).toBe(true));

  it.each([
    "push.apple.com", // the bare suffix is not a subdomain
    "evilpush.apple.com",
    "evilnotify.windows.com",
    "push.apple.com.attacker.com",
    "fcm.googleapis.com.attacker.com",
    "xfcm.googleapis.com",
    "fcm.googleapis.com.",
    "attacker.com",
    "googleapis.com",
    "mozilla.com",
    "-.push.apple.com",
    "a..push.apple.com",
    ".push.apple.com",
    "api.push.apple.com.evil",
    "xpush.apple.com", // ALY-274 AC-05 host-suffix lookalikes
    "web.push.apple.com.evil.test",
    "fcm.googleapis.com.evil.test",
    "",
    "localhost",
    "127.0.0.1",
  ])("%j is rejected", (host) => expect(isAllowedPushHost(host)).toBe(false));
});

describe("endpoint-guard: endpoint syntax (AC-22)", () => {
  const ok: [string, string][] = [
    [FCM, FCM],
    ["https://FCM.GoogleAPIs.com/fcm/send/x", "https://fcm.googleapis.com/fcm/send/x"],
    ["https://fcm.googleapis.com:443/fcm/send/x", "https://fcm.googleapis.com/fcm/send/x"],
    ["https://updates.push.services.mozilla.com/wpush/v2/abc", "https://updates.push.services.mozilla.com/wpush/v2/abc"],
    ["https://web.push.apple.com/QzE4", "https://web.push.apple.com/QzE4"],
    ["HTTPS://fcm.googleapis.com/x", "https://fcm.googleapis.com/x"],
  ];
  it.each(ok)("accepts and normalises %s", (raw, normalised) => expect(normalizePushEndpoint(raw).href).toBe(normalised));

  const bad: [string, string][] = [
    ["http scheme", "http://fcm.googleapis.com/x"],
    ["no scheme", "fcm.googleapis.com/x"],
    ["ftp scheme", "ftp://fcm.googleapis.com/x"],
    ["javascript scheme", "javascript:alert(1)"],
    ["userinfo", "https://user:pw@fcm.googleapis.com/x"],
    ["userinfo only user", "https://user@fcm.googleapis.com/x"],
    ["empty userinfo", "https://@fcm.googleapis.com/x"],
    ["userinfo host trick", "https://fcm.googleapis.com@attacker.com/x"],
    ["userinfo host trick 2", "https://attacker.com@fcm.googleapis.com/x"],
    ["port 8443", "https://fcm.googleapis.com:8443/x"],
    ["port 80", "https://fcm.googleapis.com:80/x"],
    ["port 0443", "https://fcm.googleapis.com:0443/x"],
    ["empty port", "https://fcm.googleapis.com:/x"],
    ["port non numeric", "https://fcm.googleapis.com:abc/x"],
    ["fragment", "https://fcm.googleapis.com/x#frag"],
    ["empty fragment", "https://fcm.googleapis.com/x#"],
    ["trailing dot host", "https://fcm.googleapis.com./x"],
    ["suffix attack", "https://push.apple.com.attacker.com/x"],
    ["label attack", "https://evilpush.apple.com/x"],
    ["attacker host", "https://attacker.com/x"],
    ["ip literal v4", "https://142.250.1.1/x"],
    ["ip literal v6", "https://[2607:f8b0::1]/x"],
    ["ip literal v6 port", "https://[2607:f8b0::1]:443/x"],
    ["loopback", "https://127.0.0.1/x"],
    ["backslash", "https://attacker.com\\@fcm.googleapis.com/x"],
    ["backslash 2", "https://fcm.googleapis.com\\.attacker.com/x"],
    ["space", "https://fcm.googleapis.com/x y"],
    ["newline", "https://fcm.googleapis.com/x\n"],
    ["tab", "https://fcm.googleapis.com/\tx"],
    ["unicode host", "https://fcm.goоgleapis.com/x"],
    ["unicode path", "https://fcm.googleapis.com/é"],
    ["empty", ""],
    ["too long", `https://fcm.googleapis.com/${"a".repeat(PUSH_ENDPOINT_MAX_LENGTH)}`],
    ["just scheme", "https://"],
  ];
  it.each(bad)("rejects %s", (_name, raw) => expect(() => normalizePushEndpoint(raw)).toThrow(expect.objectContaining({ code: "invalid_subscription" })));

  it.each([undefined, null, 5, {}, [], true])("rejects a non-string endpoint %j", (raw) => {
    expect(() => normalizePushEndpoint(raw)).toThrow(expect.objectContaining({ code: "invalid_subscription" }));
  });

  it("accepts the maximum length", () => {
    const raw = `https://fcm.googleapis.com/${"a".repeat(PUSH_ENDPOINT_MAX_LENGTH - "https://fcm.googleapis.com/".length)}`;
    expect(raw.length).toBe(PUSH_ENDPOINT_MAX_LENGTH);
    expect(normalizePushEndpoint(raw).hostname).toBe("fcm.googleapis.com");
  });

  it("without the allow-list (delete path) still refuses a non https or userinfo endpoint but accepts any host", () => {
    expect(normalizePushEndpoint("https://old.example.com/x", { allowListed: false }).hostname).toBe("old.example.com");
    expect(() => normalizePushEndpoint("http://old.example.com/x", { allowListed: false })).toThrow();
    expect(() => normalizePushEndpoint("https://u@old.example.com/x", { allowListed: false })).toThrow();
  });

  it("the error never echoes the input", () => {
    try {
      normalizePushEndpoint("https://u:secret-pw@attacker.com/x");
      throw new Error("no throw");
    } catch (error) {
      expect(JSON.stringify((error as { response?: unknown }).response)).not.toContain("secret-pw");
    }
  });
});

describe("endpoint-guard: keys (AC-22)", () => {
  it("accepts a real P-256 point and a 16 byte auth", () => expect(validatePushKeys(KEYS)).toEqual(KEYS));
  const point = crypto.createECDH("prime256v1");
  point.generateKeys();
  const good = point.getPublicKey();
  const b64 = (b: Buffer) => b.toString("base64url");
  const cases: [string, unknown][] = [
    ["no keys", undefined],
    ["null keys", null],
    ["array keys", []],
    ["missing auth", { p256dh: b64(good) }],
    ["missing p256dh", { auth: b64(crypto.randomBytes(16)) }],
    ["p256dh 64 bytes", { p256dh: b64(good.subarray(0, 64)), auth: b64(crypto.randomBytes(16)) }],
    ["p256dh 66 bytes", { p256dh: b64(Buffer.concat([good, Buffer.from([1])])), auth: b64(crypto.randomBytes(16)) }],
    ["p256dh compressed 33 bytes", { p256dh: b64(Buffer.from(point.getPublicKey(undefined, "compressed"))), auth: b64(crypto.randomBytes(16)) }],
    ["p256dh wrong prefix", { p256dh: b64(Buffer.concat([Buffer.from([2]), good.subarray(1)])), auth: b64(crypto.randomBytes(16)) }],
    ["p256dh not on the curve", { p256dh: b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)])), auth: b64(crypto.randomBytes(16)) }],
    ["auth 15 bytes", { p256dh: b64(good), auth: b64(crypto.randomBytes(15)) }],
    ["auth 17 bytes", { p256dh: b64(good), auth: b64(crypto.randomBytes(17)) }],
    ["auth 32 bytes", { p256dh: b64(good), auth: b64(crypto.randomBytes(32)) }],
    ["standard base64 chars", { p256dh: `${b64(good)}+/`, auth: b64(crypto.randomBytes(16)) }],
    ["padded", { p256dh: b64(good), auth: `${b64(crypto.randomBytes(16))}==` }],
    ["non string", { p256dh: 5, auth: b64(crypto.randomBytes(16)) }],
    ["empty", { p256dh: "", auth: "" }],
    ["huge", { p256dh: "A".repeat(10_000), auth: b64(crypto.randomBytes(16)) }],
  ];
  it.each(cases)("rejects %s", (_name, keys) => expect(() => validatePushKeys(keys)).toThrow(expect.objectContaining({ code: "invalid_subscription" })));
});

describe("endpoint-guard: addresses (AC-22)", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "100.127.255.255", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.7",
    "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "192.88.99.1",
    "::", "::1", "::2", "fe80::1", "fe80::abcd%eth0", "febf::1", "fc00::1", "fd12:3456::1", "fec0::1", "ff02::1", "ff00::", "100::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:192.168.0.1", "::ffff:0.0.0.0",
    "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b:1::1", "2001::1", "2001:0:abcd::1", "2001:db8::1", "2002:7f00:1::1",
    "2002:a00:1::", "not-an-ip", "", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4x", "1:2:3:4:5:6:7:8:9", "::g",
  ])("%j is refused", (address) => expect(isForbiddenAddress(address)).toBe(true));

  it.each([
    "142.250.1.1", "8.8.8.8", "17.253.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "198.17.255.255", "198.20.0.1",
    "193.0.0.1", "223.255.255.255", "2607:f8b0:4004:c1b::5f", "2a00:1450:4001::1", "2620:149:a44::1", "::ffff:142.250.1.1", "64:ff9b::8efa:101",
  ])("%j is allowed", (address) => expect(isForbiddenAddress(address)).toBe(false));
});

describe("endpoint-guard: DNS (AC-22)", () => {
  const resolverOf = (records: { address: string; family: number }[] | Error): PushResolver => async () => {
    if (records instanceof Error) throw records;
    return records;
  };
  it("returns the first address of an all-public answer", async () => {
    await expect(resolvePublicAddress("fcm.googleapis.com", resolverOf([...PUBLIC_V4, { address: "2607:f8b0::5", family: 6 }]))).resolves.toEqual(PUBLIC_V4[0]);
  });
  it("hands back the IPv4 text of a mapped public address", async () => {
    await expect(resolvePublicAddress("h", resolverOf([{ address: "::ffff:142.250.1.1", family: 6 }]))).resolves.toEqual({ address: "142.250.1.1", family: 4 });
  });
  it.each<[string, { address: string; family: number }[] | Error]>([
    ["a private A record", [{ address: "10.0.0.5", family: 4 }]],
    ["one private among public records (any record)", [...PUBLIC_V4, { address: "192.168.1.1", family: 4 }]],
    ["a private record first", [{ address: "127.0.0.1", family: 4 }, ...PUBLIC_V4]],
    ["a private AAAA record among public ones", [...PUBLIC_V4, { address: "fd00::1", family: 6 }]],
    ["a mapped loopback", [{ address: "::ffff:127.0.0.1", family: 6 }]],
    ["metadata address", [{ address: "169.254.169.254", family: 4 }]],
    ["no records", []],
    ["a resolver failure", new Error("ENOTFOUND")],
    ["a malformed record", [{ address: "nope", family: 4 }]],
  ])("refuses %s", async (_name, records) => {
    await expect(resolvePublicAddress("h", resolverOf(records))).rejects.toMatchObject({ code: "invalid_subscription" });
  });
});

describe("endpoint-guard: whole subscription shape", () => {
  it("returns the normalised endpoint, the host and the keys", () => {
    expect(validatePushSubscriptionShape({ endpoint: FCM, keys: KEYS })).toEqual({ endpoint: FCM, host: "fcm.googleapis.com", keys: KEYS });
  });
  it.each([null, undefined, "x", 5, [], {}, { endpoint: FCM }, { keys: KEYS }])("rejects %j", (body) => {
    expect(() => validatePushSubscriptionShape(body)).toThrow(expect.objectContaining({ code: "invalid_subscription" }));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
class FakeRepo {
  subs: PushSubscriptionRow[] = [];
  claims: PushClaim = { claimed: true, shortId: SHORT_ID, expiresAt: new Date(NOW + 60_000) };
  claimCalls: unknown[][] = [];
  upsertResult: { status: "created" | "updated"; evicted: number } = { status: "created", evicted: 0 };
  upsertError: Error | null = null;
  upserts: unknown[][] = [];
  deletedByEndpoint: unknown[][] = [];
  deletedIds: string[] = [];
  deletedAll: string[] = [];
  oks: string[] = [];
  async upsert(...args: unknown[]) { this.upserts.push(args); if (this.upsertError) throw this.upsertError; return this.upsertResult; }
  async deleteByEndpoint(...args: unknown[]) { this.deletedByEndpoint.push(args); return true; }
  async deleteById(_user: string, id: string) { this.deletedIds.push(id); }
  async deleteAllForUser(user: string) { this.deletedAll.push(user); return 2; }
  async listForUser() { return this.subs; }
  async markOk(_user: string, id: string) { this.oks.push(id); }
  async claimPush(...args: unknown[]) { this.claimCalls.push(args); return this.claims; }
}

interface SentCall { subscription: { endpoint: string; keys: { p256dh: string; auth: string } }; payload: string; options: PushSendOptions }
function fakeTransport(behaviour: (call: SentCall) => Promise<{ statusCode: number }> = async () => ({ statusCode: 201 })) {
  const calls: SentCall[] = [];
  const transport: PushTransport = {
    send: async (subscription, payload, options) => {
      const call = { subscription, payload, options };
      calls.push(call);
      return behaviour(call);
    },
  };
  return { transport, calls };
}

function sub(id: string, endpoint = FCM): PushSubscriptionRow {
  return { id, user_id: USER, endpoint, keys: KEYS };
}
const publicResolver: PushResolver = async () => PUBLIC_V4;

function make(opts: { repo?: FakeRepo; cfg?: Record<string, string | undefined>; transport?: PushTransport; resolver?: PushResolver } = {}) {
  const repo = opts.repo ?? new FakeRepo();
  const t = opts.transport ? { transport: opts.transport, calls: [] as SentCall[] } : fakeTransport();
  const service = new LivePushService(repo as unknown as LivePushRepository, config(opts.cfg), t.transport, opts.resolver ?? publicResolver, () => NOW);
  return { service, repo, ...t };
}
const opened = { tenantId: TENANT, userId: USER, requestId: REQ, runId: RUN };

describe("LivePushService: configuration and the VAPID key (AC-14, AC-23)", () => {
  it("serves the public key, and the real output matches the D-02 wire shape (not redefined here)", () => {
    const { service } = make();
    const out = service.vapidKey();
    expect(out).toEqual({ key: vapidPair.publicKey });
    expect(wireShapeViolations(out, LIVE_WIRE_SHAPES.vapidKey)).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(vapidPair.privateKey);
  });

  it.each([
    ["no public key", { VAPID_PUBLIC_KEY: undefined }],
    ["no private key", { VAPID_PRIVATE_KEY: undefined }],
    ["no subject", { VAPID_SUBJECT: undefined }],
    ["a malformed public key", { VAPID_PUBLIC_KEY: "short" }],
    ["a malformed private key", { VAPID_PRIVATE_KEY: "short" }],
    ["a subject that is neither mailto nor https", { VAPID_SUBJECT: "ftp://x" }],
  ])("%s: push_not_configured, no subscription accepted, nothing sent", async (_name, cfg) => {
    const { service, repo, calls } = make({ cfg });
    expect(() => service.vapidKey()).toThrow(expect.objectContaining({ code: "push_not_configured" }));
    await expect(service.subscribe(USER, { endpoint: FCM, keys: KEYS })).rejects.toMatchObject({ code: "push_not_configured" });
    await service.notifyRequestOpened(opened);
    expect(repo.claimCalls).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("push_not_configured is a 404 in the error table", () => {
    expect(LIVE_REQUEST_ERRORS.push_not_configured.status).toBe(404);
  });

  it("logs the disabled state once", async () => {
    const { service } = make({ cfg: { VAPID_PUBLIC_KEY: undefined } });
    const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, "warn").mockImplementation(() => undefined);
    await service.notifyRequestOpened(opened);
    await service.notifyRequestOpened(opened);
    expect(service.vapid()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain(vapidPair.privateKey);
  });
});

describe("LivePushService: subscribe and unsubscribe (AC-14, AC-22, ALY-274 AC-05, AC-06, AC-07)", () => {
  it("stores the normalised endpoint and keys for the caller only, and answers nothing (204 at the controller)", async () => {
    const { service, repo } = make();
    await expect(service.subscribe(USER, { endpoint: "https://FCM.googleapis.com:443/fcm/send/x", keys: KEYS })).resolves.toBeUndefined();
    expect(repo.upserts).toEqual([[USER, "https://fcm.googleapis.com/fcm/send/x", KEYS, 10]]);
  });

  it("a repeat POST of the same subscription is accepted again (idempotent upsert)", async () => {
    const { service, repo } = make();
    repo.upsertResult = { status: "updated", evicted: 0 };
    await expect(service.subscribe(USER, { endpoint: FCM, keys: KEYS })).resolves.toBeUndefined();
    await expect(service.subscribe(USER, { endpoint: FCM, keys: KEYS })).resolves.toBeUndefined();
    expect(repo.upserts).toHaveLength(2);
  });

  it.each([
    "https://xpush.apple.com/x",
    "https://web.push.apple.com.evil.test/x",
    "https://fcm.googleapis.com.evil.test/x",
  ])("the host-suffix lookalike %s is invalid_subscription and reaches neither DNS nor the database (AC-05)", async (endpoint) => {
    const resolver = jest.fn(publicResolver);
    const { service, repo } = make({ resolver });
    await expect(service.subscribe(USER, { endpoint, keys: KEYS })).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(resolver).not.toHaveBeenCalled();
    expect(repo.upserts).toHaveLength(0);
  });

  it("an endpoint held by another user answers EXACTLY like a malformed subscription (same status and body), after the same validation steps (AC-06)", async () => {
    const malformedResolver = jest.fn(publicResolver);
    const malformed = make({ resolver: malformedResolver });
    const malformedError = await malformed.service.subscribe(USER, { endpoint: FCM, keys: "x" }).catch((e) => e);

    const heldResolver = jest.fn(publicResolver);
    const held = make({ resolver: heldResolver });
    held.repo.upsertError = new LiveRequestError("invalid_subscription");
    const heldError = await held.service.subscribe(USER, { endpoint: FCM, keys: KEYS }).catch((e) => e);

    expect(malformedError).toBeInstanceOf(LiveRequestError);
    expect(heldError).toBeInstanceOf(LiveRequestError);
    expect(heldError.getStatus()).toBe(malformedError.getStatus());
    expect(JSON.stringify(heldError.getResponse())).toBe(JSON.stringify(malformedError.getResponse()));
    expect(heldError.getResponse()).toEqual({ code: "invalid_subscription", message: "The push subscription is not valid." });
    // the held answer comes only after the validation steps ran (shape, then DNS), then the database
    expect(heldResolver).toHaveBeenCalledTimes(1);
    expect(held.repo.upserts).toHaveLength(1);
  });

  it("a held endpoint is not decided before validation: an invalid shape never reaches the database even for a held endpoint (AC-06)", async () => {
    const { service, repo } = make();
    repo.upsertError = new LiveRequestError("invalid_subscription");
    await expect(service.subscribe(USER, { endpoint: "https://attacker.com/x", keys: KEYS })).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(repo.upserts).toHaveLength(0);
  });

  it("an eviction at the cap is accepted and counted by the live_push_subscription_evicted metric, with no endpoint, key or user id (AC-07, D-06)", async () => {
    const { service, repo } = make();
    repo.upsertResult = { status: "created", evicted: 1 };
    const info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    try {
      await expect(service.subscribe(USER, { endpoint: FCM, keys: KEYS })).resolves.toBeUndefined();
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith("live_push_subscription_evicted", expect.objectContaining({ data: { metric: "live_push_subscription_evicted" } }));
      const logged = JSON.stringify(info.mock.calls);
      for (const secret of [FCM, KEYS.p256dh, KEYS.auth, USER]) expect(logged).not.toContain(secret);
      info.mockClear();
      repo.upsertResult = { status: "created", evicted: 0 };
      await service.subscribe(USER, { endpoint: FCM, keys: KEYS });
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it("DNS is resolved at registration and a private answer stores nothing", async () => {
    const { service, repo } = make({ resolver: async () => [{ address: "10.0.0.1", family: 4 }] });
    await expect(service.subscribe(USER, { endpoint: FCM, keys: KEYS })).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(repo.upserts).toHaveLength(0);
  });

  it("a rejected endpoint never reaches DNS or the database", async () => {
    const resolver = jest.fn(publicResolver);
    const { service, repo } = make({ resolver });
    await expect(service.subscribe(USER, { endpoint: "https://attacker.com/x", keys: KEYS })).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(resolver).not.toHaveBeenCalled();
    expect(repo.upserts).toHaveLength(0);
  });

  it("unsubscribe deletes by (caller, normalised endpoint) only and answers nothing, even when nothing matched (AC-10)", async () => {
    const { service, repo } = make();
    await expect(service.unsubscribe(USER, { endpoint: "https://FCM.googleapis.com:443/fcm/send/x", keys: KEYS })).resolves.toBeUndefined();
    expect(repo.deletedByEndpoint).toEqual([[USER, "https://fcm.googleapis.com/fcm/send/x"]]);
    repo.deleteByEndpoint = async (...args: unknown[]) => { repo.deletedByEndpoint.push(args); return false; };
    await expect(service.unsubscribe(USER, { endpoint: FCM })).resolves.toBeUndefined();
  });

  it("unsubscribe works for a host that left the allow-list, but never for a non-https endpoint", async () => {
    const { service, repo } = make();
    await service.unsubscribe(USER, { endpoint: "https://old.example.com/x" });
    expect(repo.deletedByEndpoint).toHaveLength(1);
    await expect(service.unsubscribe(USER, { endpoint: "http://old.example.com/x" })).rejects.toMatchObject({ code: "invalid_subscription" });
    await expect(service.unsubscribe(USER, undefined)).rejects.toMatchObject({ code: "invalid_subscription" });
  });

  it("removeAllForUser (logout, user removal) deletes by user", async () => {
    const { service, repo } = make();
    await expect(service.removeAllForUser(OTHER)).resolves.toBe(2);
    expect(repo.deletedAll).toEqual([OTHER]);
  });
});

describe("LivePushService: sending (AC-14, AC-22, D-05)", () => {
  it("sends one content-free notification per subscription, with the keyed tag, the TTL left, high urgency and a 5 s timeout", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s1"), sub("s2", "https://updates.push.services.mozilla.com/wpush/v2/x")];
    await service.notifyRequestOpened(opened);
    expect(repo.claimCalls).toEqual([[TENANT, USER, REQ, RUN]]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.payload).toBe(JSON.stringify({ url: `/hq/live?session=${SHORT_ID}`, tag: runTag(RUN) }));
      expect(call.options.TTL).toBe(60);
      expect(call.options.urgency).toBe("high");
      expect(call.options.timeout).toBe(5000);
      expect(call.options.topic).toBe(runTag(RUN));
      expect(call.options.topic.length).toBeLessThanOrEqual(32);
      expect(call.options.agent).toBeInstanceOf(https.Agent);
    }
    expect(repo.oks).toEqual(["s1", "s2"]);
  });

  it("CANARY: the bytes handed to the push library carry no id, text, label, tool or key material beyond the subscription itself", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s1")];
    await service.notifyRequestOpened({ ...opened, requestId: "REQ-CANARY-ID", runId: "RUN-CANARY-ID" });
    const { subscription, payload, options } = calls[0];
    // The payload string is exactly the two fields of ALY-274 D-01: the link and the keyed tag.
    expect(payload).toBe(JSON.stringify({ url: `/hq/live?session=${SHORT_ID}`, tag: runTag("RUN-CANARY-ID") }));
    // Serialise everything handed over except the subscription (the push service's own address and the receiver's keys), and the
    // VAPID signing details and the pinned agent.
    const serialised = JSON.stringify({ payload, topic: options.topic, TTL: options.TTL, urgency: options.urgency, timeout: options.timeout });
    for (const leak of ["REQ-CANARY-ID", "RUN-CANARY-ID", REQ, RUN, TENANT, USER, "tool", "phrase", "label", "question", "Bash", "answer", "nonce", "hash", "title", NONCE_KEY]) {
      expect(serialised).not.toContain(leak);
    }
    expect(JSON.stringify(subscription)).toBe(JSON.stringify({ endpoint: FCM, keys: KEYS }));
    expect(runTag("RUN-CANARY-ID")).not.toContain("RUN-CANARY-ID");
  });

  it("the library really builds the request we expect (real web-push, no network): topic, TTL, urgency, timeout, VAPID, no proxy", () => {
    const options: PushSendOptions = {
      TTL: 60, urgency: "high", topic: runTag(RUN), timeout: 5000, agent: new https.Agent(),
      vapidDetails: { subject: "mailto:ops@example.com", publicKey: vapidPair.publicKey, privateKey: vapidPair.privateKey },
    };
    const details = webpush.generateRequestDetails({ endpoint: FCM, keys: KEYS }, buildPushPayload(SHORT_ID, runTag(RUN)), options) as unknown as {
      headers: Record<string, string | number>; timeout: number; agent: unknown; proxy?: unknown; method: string; endpoint: string;
    };
    expect(details.method).toBe("POST");
    expect(details.endpoint).toBe(FCM);
    expect(details.headers.TTL).toBe(60);
    expect(details.headers.Urgency).toBe("high");
    expect(details.headers.Topic).toBe(runTag(RUN));
    expect(String(details.headers.Authorization)).toMatch(/^vapid /);
    expect(details.timeout).toBe(5000);
    expect(details.agent).toBe(options.agent);
    expect(details.proxy).toBeUndefined();
    // The body is encrypted: the link is not visible in the request the push service receives.
    expect(Buffer.from((details as unknown as { body: Buffer }).body).includes(Buffer.from("/hq/live"))).toBe(false);
  });

  it("web-push has no redirect option and answers a 3xx with a rejection (https.request does not follow redirects)", () => {
    const src = require("node:fs").readFileSync(require.resolve("web-push/src/web-push-lib.js"), "utf8") as string;
    expect(src).not.toMatch(/follow|redirect|location/i);
    expect(src).toMatch(/statusCode < 200 \|\| pushResponse\.statusCode > 299/);
  });

  it("a 3xx resolved or rejected by the library is a failure: not marked ok, not pruned, never throws", async () => {
    for (const behaviour of [
      async () => ({ statusCode: 302 }),
      async () => { throw Object.assign(new Error("Received unexpected response code"), { statusCode: 301 }); },
    ]) {
      const { service, repo } = make({ transport: fakeTransport(behaviour).transport });
      repo.subs = [sub("s1")];
      jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, "warn").mockImplementation(() => undefined);
      await expect(service.notifyRequestOpened(opened)).resolves.toBeUndefined();
      expect(repo.oks).toEqual([]);
      expect(repo.deletedIds).toEqual([]);
    }
  });

  it.each([404, 410])("prunes the endpoint the push service reports gone (%i) and keeps the others", async (status) => {
    const { service, repo } = make({
      transport: fakeTransport(async (c) => {
        if (c.subscription.endpoint.includes("gone")) throw Object.assign(new Error("gone"), { statusCode: status });
        return { statusCode: 201 };
      }).transport,
    });
    repo.subs = [sub("s-gone", "https://fcm.googleapis.com/fcm/send/gone"), sub("s-ok")];
    await service.notifyRequestOpened(opened);
    expect(repo.deletedIds).toEqual(["s-gone"]);
    expect(repo.oks).toEqual(["s-ok"]);
  });

  it.each([400, 401, 403, 413, 429, 500, 503])("a %i failure is logged without content and keeps the subscription", async (status) => {
    const { service, repo } = make({ transport: fakeTransport(async () => { throw Object.assign(new Error(`body ${FCM}`), { statusCode: status }); }).transport });
    repo.subs = [sub("s1")];
    const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, "warn").mockImplementation(() => undefined);
    await expect(service.notifyRequestOpened(opened)).resolves.toBeUndefined();
    expect(repo.deletedIds).toEqual([]);
    expect(repo.oks).toEqual([]);
    const logged = warn.mock.calls.map((c) => c[0]).join("\n");
    expect(logged).toContain(String(status));
    expect(logged).not.toContain("fcm.googleapis.com");
    expect(logged).not.toContain(KEYS.auth);
  });

  it("a network failure or timeout never throws", async () => {
    const { service, repo } = make({ transport: fakeTransport(async () => { throw new Error("Socket timeout"); }).transport });
    repo.subs = [sub("s1")];
    jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, "warn").mockImplementation(() => undefined);
    await expect(service.notifyRequestOpened(opened)).resolves.toBeUndefined();
  });

  it("a failing repository (claim, list) never throws", async () => {
    const { service, repo } = make();
    jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, "warn").mockImplementation(() => undefined);
    repo.claimPush = async () => { throw new Error("db down"); };
    await expect(service.notifyRequestOpened(opened)).resolves.toBeUndefined();
  });

  it("at most one notification per request: a lost claim (already pushed or throttled) sends nothing", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s1")];
    repo.claims = { claimed: false };
    await service.notifyRequestOpened(opened);
    await service.notifyRequestOpened(opened);
    expect(calls).toHaveLength(0);
    expect(repo.claimCalls).toHaveLength(2);
  });

  it("with a claim that wins once (database semantics), a repeated trigger of the same request sends once", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s1")];
    let won = false;
    repo.claimPush = async () => { if (won) return { claimed: false }; won = true; return repo.claims; };
    await Promise.all([service.notifyRequestOpened(opened), service.notifyRequestOpened(opened), service.notifyRequestOpened(opened)]);
    expect(calls).toHaveLength(1);
  });

  it("a user without subscriptions sends nothing", async () => {
    const { service, calls } = make();
    await service.notifyRequestOpened(opened);
    expect(calls).toHaveLength(0);
  });

  it("DNS is resolved again at send time: a host that now answers a private address is not contacted (rebinding)", async () => {
    let answer = PUBLIC_V4;
    const { service, repo, calls } = make({ resolver: async () => answer });
    repo.subs = [sub("s1")];
    await service.notifyRequestOpened(opened);
    expect(calls).toHaveLength(1);
    answer = [{ address: "169.254.169.254", family: 4 }];
    jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, "warn").mockImplementation(() => undefined);
    await service.notifyRequestOpened(opened);
    expect(calls).toHaveLength(1);
  });

  it("the connection is pinned to the validated address: the agent's lookup answers it whatever the host", async () => {
    const { service, repo, calls } = make({ resolver: async () => [{ address: "142.250.9.9", family: 4 }, { address: "2607:f8b0::5", family: 6 }] });
    repo.subs = [sub("s1")];
    await service.notifyRequestOpened(opened);
    const lookup = (calls[0].options.agent as unknown as { options: { lookup: (...a: unknown[]) => void } }).options.lookup;
    const single = jest.fn();
    lookup("anything.attacker.com", {}, single);
    expect(single).toHaveBeenCalledWith(null, "142.250.9.9", 4);
    const all = jest.fn();
    lookup("anything.attacker.com", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: "142.250.9.9", family: 4 }]);
  });

  it("createPinnedAgent: IPv6 pin", () => {
    const agent = createPinnedAgent({ address: "2607:f8b0::5", family: 6 });
    const cb = jest.fn();
    (agent as unknown as { options: { lookup: (...a: unknown[]) => void } }).options.lookup("h", {}, cb);
    expect(cb).toHaveBeenCalledWith(null, "2607:f8b0::5", 6);
    agent.destroy();
  });

  it("a stored endpoint that no longer passes the checks is never contacted and is removed", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s-bad", "https://attacker.com/x"), sub("s-ok")];
    await service.notifyRequestOpened(opened);
    expect(calls.map((c) => c.subscription.endpoint)).toEqual([FCM]);
    expect(repo.deletedIds).toEqual(["s-bad"]);
  });

  it("the library gets only the https URL normalised, not a different host than the one validated", async () => {
    const { service, repo, calls } = make();
    repo.subs = [sub("s1", "https://FCM.googleapis.com:443/fcm/send/x")];
    await service.notifyRequestOpened(opened);
    expect(calls[0].subscription.endpoint).toBe("https://fcm.googleapis.com/fcm/send/x");
  });
});

describe("repository SQL contract (text only; the statements run in slice 10)", () => {
  function captured() {
    const queries: { sql: string; values: unknown[] }[] = [];
    const record = (strings: { sql: string; values: unknown[] }) => { queries.push({ sql: strings.sql.replace(/\s+/g, " "), values: strings.values }); return Promise.resolve([{ id: "x", expires_at: new Date("2026-11-03T12:01:00.000Z"), short_id: "ab12cd34" }]); };
    const tx = { $executeRaw: record, $queryRaw: record };
    const prisma = { ...tx, $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) };
    return { queries, repo: new LivePushRepository(prisma as never) };
  }

  it("claimPush: one conditional UPDATE under a per-user advisory lock, db clock, 1/min and 6/h per user and per run", async () => {
    const { queries, repo } = captured();
    await expect(repo.claimPush(TENANT, USER, REQ, RUN)).resolves.toEqual({ claimed: true, shortId: "ab12cd34", expiresAt: new Date("2026-11-03T12:01:00.000Z") });
    expect(queries[0].sql).toContain("pg_advisory_xact_lock");
    const update = queries[1];
    expect(update.sql).toContain("UPDATE live_requests r SET pushed_at = timezone('utc', now())");
    for (const clause of ["r.state = 'pending'", "r.answerable", "r.pushed_at IS NULL", "r.expires_at > timezone('utc', now())", "RETURNING r.id, r.expires_at", "AS short_id", "FROM agent_runs a WHERE a.id = r.run_id AND a.tenant_id = r.tenant_id"]) {
      expect(update.sql).toContain(clause);
    }
    expect(update.sql.match(/p\.user_id = /g)).toHaveLength(2);
    expect(update.sql.match(/p\.run_id = /g)).toHaveLength(2);
    expect(update.sql).toContain("r.tenant_id = ");
    expect(update.values).toEqual(expect.arrayContaining([TENANT, USER, REQ, RUN, 60, 3600, 1, 6]));
    expect(PUSH_THROTTLE).toMatchObject({ perMinute: 1, perHour: 6, minuteSeconds: 60, hourSeconds: 3600 });
  });

  it("claimPush: no row updated is { claimed: false }; a run without a short id is claimed with shortId null", async () => {
    const answer = (rows: unknown[]) => {
      const run = () => Promise.resolve(rows);
      const tx = { $executeRaw: run, $queryRaw: run };
      return new LivePushRepository({ ...tx, $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } as never);
    };
    await expect(answer([]).claimPush(TENANT, USER, REQ, RUN)).resolves.toEqual({ claimed: false });
    const expires = new Date("2026-11-03T12:01:00.000Z");
    await expect(answer([{ id: REQ, expires_at: expires, short_id: null }]).claimPush(TENANT, USER, REQ, RUN)).resolves.toEqual({
      claimed: true, shortId: null, expiresAt: expires,
    });
  });

  it("every subscription statement is scoped to user_id", async () => {
    const { queries, repo } = captured();
    await repo.deleteByEndpoint(USER, FCM);
    await repo.deleteById(USER, "s1");
    await repo.markOk(USER, "s1");
    await repo.listForUser(USER, 10);
    await repo.deleteAllForUser(USER);
    expect(queries).toHaveLength(5);
    for (const q of queries) {
      expect(q.sql).toContain("user_id = ");
      expect(q.values).toContain(USER);
    }
  });

  /** A scripted database: each statement is answered by a matcher on its text; every statement is recorded. */
  function scripted(answers: { owner?: string | null; updated?: boolean; count?: number; insert?: Error | "ok" }) {
    const queries: { sql: string; values: unknown[] }[] = [];
    let rolledBack = false;
    const run = async (q: { sql: string; values: unknown[] }) => {
      const sql = q.sql.replace(/\s+/g, " ").trim();
      queries.push({ sql, values: q.values });
      if (sql.includes("pg_advisory_xact_lock")) return [];
      if (sql.startsWith("SELECT user_id FROM live_push_subscriptions WHERE endpoint =")) return answers.owner ? [{ user_id: answers.owner }] : [];
      if (sql.startsWith("UPDATE live_push_subscriptions")) return answers.updated ? [{ id: "u" }] : [];
      if (sql.startsWith("SELECT count(*)")) return [{ n: answers.count ?? 0 }];
      if (sql.startsWith("DELETE FROM live_push_subscriptions")) return [{ id: "evicted" }];
      if (sql.startsWith("INSERT INTO live_push_subscriptions")) {
        if (answers.insert instanceof Error) throw answers.insert;
        return [{ id: "new" }];
      }
      throw new Error(`unexpected statement: ${sql}`);
    };
    const tx = { $executeRaw: run, $queryRaw: run };
    const prisma = { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => { try { return await fn(tx); } catch (e) { rolledBack = true; throw e; } } };
    return { queries, repo: new LivePushRepository(prisma as never), rolledBack: () => rolledBack };
  }
  const writes = (queries: { sql: string; values: unknown[] }[]) => queries.filter((q) => /^(UPDATE|INSERT|DELETE)/.test(q.sql));

  it("upsert, own endpoint: one UPDATE of keys and last_ok_at (database clock), no insert, no eviction", async () => {
    const { queries, repo } = scripted({ owner: USER, updated: true, count: 10 });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).resolves.toEqual({ status: "updated", evicted: 0 });
    expect(queries[0].sql).toContain("pg_advisory_xact_lock");
    const w = writes(queries);
    expect(w).toHaveLength(1);
    expect(w[0].sql).toContain("UPDATE live_push_subscriptions SET keys =");
    expect(w[0].sql).toContain("last_ok_at = timezone('utc', now())");
    expect(w[0].sql).toContain("user_id = ");
    expect(w[0].values).toEqual(expect.arrayContaining([USER, FCM]));
  });

  it("upsert, endpoint held by ANOTHER user: invalid_subscription before any write (so no eviction), nothing changed (AC-06, BR-02)", async () => {
    const { queries, repo } = scripted({ owner: OTHER, count: 10 });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(writes(queries)).toEqual([]);
    expect(queries.some((q) => q.sql.startsWith("SELECT count(*)"))).toBe(false);
  });

  it("upsert, new endpoint below the cap: INSERT only, evicted 0", async () => {
    const { queries, repo } = scripted({ owner: null, count: 3, insert: "ok" });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).resolves.toEqual({ status: "created", evicted: 0 });
    expect(writes(queries).map((q) => q.sql.split(" ")[0])).toEqual(["INSERT"]);
  });

  it("upsert, new endpoint at the cap: deletes the least recently confirmed row (NULL first, then oldest created_at) then inserts, in the one transaction (AC-07, D-06)", async () => {
    const { queries, repo } = scripted({ owner: null, count: 10, insert: "ok" });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).resolves.toEqual({ status: "created", evicted: 1 });
    const w = writes(queries);
    expect(w.map((q) => q.sql.split(" ")[0])).toEqual(["DELETE", "INSERT"]);
    expect(w[0].sql).toContain("ORDER BY last_ok_at ASC NULLS FIRST, created_at ASC LIMIT 1");
    expect(w[0].sql).toContain("user_id = ");
    expect(w[0].values).toContain(USER);
  });

  it("upsert, a unique violation on the INSERT (cross-user race) is invalid_subscription and the transaction rolls back, eviction included (AC-06)", async () => {
    const { Prisma } = await import("@prisma/client");
    const unique = new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `23505`", { code: "P2010", clientVersion: "6.0.0", meta: { code: "23505", message: "duplicate key" } });
    const { repo, rolledBack, queries } = scripted({ owner: null, count: 10, insert: unique });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).rejects.toMatchObject({ code: "invalid_subscription" });
    expect(writes(queries).map((q) => q.sql.split(" ")[0])).toEqual(["DELETE", "INSERT"]);
    expect(rolledBack()).toBe(true);
  });

  it("upsert, any other database failure is not turned into invalid_subscription", async () => {
    const boom = new Error("connection reset");
    const { repo } = scripted({ owner: null, count: 0, insert: boom });
    await expect(repo.upsert(USER, FCM, KEYS, 10)).rejects.toBe(boom);
  });
});

describe("the request-opened hook (AC-14)", () => {
  const event = { id: REQ, runId: RUN, state: "pending", expiresAt: "x", answerable: true, kind: "permission", tool: "Bash", risk: "high", phrase: "SECRET-PHRASE", nonce: "SECRET-NONCE" };
  it("hands the push service only ids, never a text, and does not wait for it", async () => {
    const bus = { publish: jest.fn(async () => undefined) };
    let release!: () => void;
    const push = { notifyRequestOpened: jest.fn(() => new Promise<void>((r) => { release = r; })) };
    const publisher = new LiveRequestEventsPublisher(bus as never, push as never);
    await publisher.opened(TENANT, USER, event as never);
    expect(push.notifyRequestOpened).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER, requestId: REQ, runId: RUN });
    expect(JSON.stringify(push.notifyRequestOpened.mock.calls)).not.toMatch(/SECRET|Bash/);
    release();
  });
  it("a push that rejects never fails the publish", async () => {
    const bus = { publish: jest.fn(async () => undefined) };
    const push = { notifyRequestOpened: jest.fn(async () => { throw new Error("boom"); }) };
    await expect(new LiveRequestEventsPublisher(bus as never, push as never).opened(TENANT, USER, event as never)).resolves.toBeUndefined();
  });
  it("no push for a non-answerable or non-pending event", async () => {
    const bus = { publish: jest.fn(async () => undefined) };
    const push = { notifyRequestOpened: jest.fn(async () => undefined) };
    const publisher = new LiveRequestEventsPublisher(bus as never, push as never);
    await publisher.opened(TENANT, USER, { ...event, answerable: false } as never);
    await publisher.opened(TENANT, USER, { ...event, state: "answered" } as never);
    expect(push.notifyRequestOpened).not.toHaveBeenCalled();
  });
  it("works without a push service", async () => {
    await expect(new LiveRequestEventsPublisher({ publish: async () => undefined } as never).opened(TENANT, USER, event as never)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
const PRINCIPALS: Record<string, Record<string, unknown>> = {
  jwt: { userId: USER, tenantId: TENANT, teamIds: ["a", "b"], principal: "jwt" },
  pat: { userId: USER, tenantId: TENANT, principal: "pat", isPat: true, patScopes: ["read:agent_runs"] },
  delegation: { userId: USER, tenantId: TENANT, principal: "delegation", isMcpDelegation: true },
  hook: { userId: USER, tenantId: TENANT, principal: "hook", isHookCredential: true, hookCredentialId: "hc" },
  execution: { userId: USER, tenantId: TENANT, principal: "execution" },
  unknown: { userId: USER, tenantId: TENANT, principal: "api-key" },
};
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    req.user = { ...PRINCIPALS[String(req.headers["x-test-principal"] ?? "jwt")] };
    return true;
  }
}

describe("push routes (HTTP)", () => {
  let app: INestApplication;
  const service = { vapidKey: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn() };
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [LivePushController], providers: [{ provide: LivePushService, useValue: service }] })
      .overrideGuard(AuthGuard).useClass(FakeAuthGuard).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    Object.values(service).forEach((m) => m.mockReset());
    service.vapidKey.mockReturnValue({ key: vapidPair.publicKey });
    service.subscribe.mockResolvedValue(undefined);
    service.unsubscribe.mockResolvedValue(undefined);
  });
  const as = (principal: string) => ({ "X-Test-Principal": principal });

  it("GET /api/live/push/vapid-key: the real controller output, inside the envelope, matches LIVE_WIRE_SHAPES.vapidKey", async () => {
    const res = await request(app.getHttpServer()).get("/api/live/push/vapid-key").set(as("jwt"));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ key: vapidPair.publicKey });
    expect(wireShapeViolations(res.body.data, LIVE_WIRE_SHAPES.vapidKey)).toEqual([]);
  });

  it("the VAPID key through the real service and controller (no mocks of the service): same shape", async () => {
    const real = new LivePushService(new FakeRepo() as never, config(), fakeTransport().transport, publicResolver);
    const out = new LivePushController(real).vapidKey();
    expect(wireShapeViolations(out, LIVE_WIRE_SHAPES.vapidKey)).toEqual([]);
  });

  it("push_not_configured is a coded 404 body", async () => {
    service.vapidKey.mockImplementation(() => { throw new LiveRequestError("push_not_configured"); });
    const res = await request(app.getHttpServer()).get("/api/live/push/vapid-key").set(as("jwt"));
    expect(res.status).toBe(404);
    expect(res.body.error.message).toEqual({ code: "push_not_configured", message: "Push notifications are not configured." });
  });

  // Controller-guard level (the FakeAuthGuard stands in for the global auth chain): the real stack answers a hook credential,
  // a delegation and a PAT earlier with its own codes (HOOK_CREDENTIAL_ROUTE_FORBIDDEN, MCP_FORBIDDEN, the PAT deny), so
  // interactive_session_required is proven here per class, not through the whole stack (ALY-274 AC-10, D-07).
  it.each(["pat", "delegation", "hook", "execution", "unknown"])("%s principal is refused on all three routes and reaches nothing", async (who) => {
    const body = { endpoint: FCM, keys: KEYS };
    for (const res of [
      await request(app.getHttpServer()).get("/api/live/push/vapid-key").set(as(who)),
      await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as(who)).send(body),
      await request(app.getHttpServer()).delete("/api/live/push/subscriptions").set(as(who)).send(body),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.message.code).toBe("interactive_session_required");
    }
    expect(service.vapidKey).not.toHaveBeenCalled();
    expect(service.subscribe).not.toHaveBeenCalled();
    expect(service.unsubscribe).not.toHaveBeenCalled();
  });

  it("subscribe and unsubscribe use the verified user id, never a body field", async () => {
    await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM, keys: KEYS }).expect(204);
    expect(service.subscribe).toHaveBeenCalledWith(USER, expect.objectContaining({ endpoint: FCM }));
    await request(app.getHttpServer()).delete("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM }).expect(204);
    expect(service.unsubscribe).toHaveBeenCalledWith(USER, expect.objectContaining({ endpoint: FCM }));
    const extra = await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM, keys: KEYS, userId: OTHER });
    expect(extra.status).toBe(400);
  });

  it("the interactive session (principal jwt): POST answers 204 with no body, and a repeat POST too (AC-05)", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM, keys: KEYS });
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      expect(res.body).toEqual({});
    }
    expect(service.subscribe).toHaveBeenCalledTimes(2);
  });

  it("the interactive session: DELETE answers 204 with no body, also when nothing matched (AC-10)", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await request(app.getHttpServer()).delete("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM });
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
    }
  });

  it("an endpoint held by another user and a malformed subscription answer the same 400 body through the controller (AC-06)", async () => {
    service.subscribe.mockRejectedValueOnce(new LiveRequestError("invalid_subscription")); // held
    const held = await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: FCM, keys: KEYS });
    service.subscribe.mockRejectedValueOnce(new LiveRequestError("invalid_subscription")); // malformed (rejected by the guard in the real service)
    const malformed = await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: "https://attacker.com/x", keys: KEYS });
    expect(held.status).toBe(400);
    expect(held.body.error.message).toEqual({ code: "invalid_subscription", message: "The push subscription is not valid." });
    expect(JSON.stringify(held.body.error)).toBe(JSON.stringify(malformed.body.error));
  });

  it("DELETE with a malformed (non https) endpoint stays a coded 400, not a 204", async () => {
    service.unsubscribe.mockRejectedValueOnce(new LiveRequestError("invalid_subscription"));
    const res = await request(app.getHttpServer()).delete("/api/live/push/subscriptions").set(as("jwt")).send({ endpoint: "http://x.test/y" });
    expect(res.status).toBe(400);
    expect(res.body.error.message.code).toBe("invalid_subscription");
  });

  it.each([{}, { endpoint: 5, keys: KEYS }, { endpoint: FCM }, { endpoint: FCM, keys: "x" }, { endpoint: "x".repeat(3000), keys: KEYS }])("a malformed body %j is a 400 and never reaches the service", async (body) => {
    const res = await request(app.getHttpServer()).post("/api/live/push/subscriptions").set(as("jwt")).send(body);
    expect(res.status).toBe(400);
    expect(service.subscribe).not.toHaveBeenCalled();
  });

  it("the routes sit on the owner controller (live/push)", () => {
    expect(Reflect.getMetadata("path", LivePushController)).toBe("live/push");
  });
});

describe("team-required exemption for the push subscription routes", () => {
  const prisma = { teamMember: { findMany: jest.fn().mockResolvedValue([]) } } as never;
  function pass(method: string, path: string): boolean {
    let reached = false;
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ method, path, user: { userId: "u", teamIds: ["a", "b"] } }) }) };
    const out = new TeamRequiredInterceptor(prisma).intercept(ctx as never, { handle: () => { reached = true; return of(null); } });
    out.subscribe({ error: () => undefined });
    return reached;
  }
  it("POST and DELETE on exactly /live/push/subscriptions pass without a team", () => {
    expect(pass("POST", "/api/live/push/subscriptions")).toBe(true);
    expect(pass("DELETE", "/api/live/push/subscriptions")).toBe(true);
    expect(pass("POST", "/api/live/push/subscriptions?x=1")).toBe(true);
  });
  it("other methods and shapes stay behind the gate", () => {
    expect(pass("PUT", "/api/live/push/subscriptions")).toBe(false);
    expect(pass("PATCH", "/api/live/push/subscriptions")).toBe(false);
    expect(pass("POST", "/api/live/push/subscriptions/x")).toBe(false);
    expect(pass("POST", "/api/live/push")).toBe(false);
    expect(pass("POST", "/api/live/push/other")).toBe(false);
    expect(pass("DELETE", "/api/live/push/subscriptions/1")).toBe(false);
    expect(pass("POST", "/api/other/live/push/subscriptions")).toBe(false);
  });
});

describe("Nest wiring", () => {
  it("LivePushService receives the real ConfigService (VAPID keys read from the environment config)", async () => {
    const { ConfigModule } = await import("@nestjs/config");
    process.env.VAPID_PUBLIC_KEY = vapidPair.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapidPair.privateKey;
    process.env.VAPID_SUBJECT = "mailto:ops@example.com";
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
        providers: [LivePushService, { provide: LivePushRepository, useValue: new FakeRepo() }],
      }).compile();
      expect(moduleRef.get(LivePushService).vapidKey()).toEqual({ key: vapidPair.publicKey });
    } finally {
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY;
      delete process.env.VAPID_SUBJECT;
    }
  });
});
