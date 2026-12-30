import "reflect-metadata";
import * as crypto from "node:crypto";
import * as webpush from "web-push";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import type { LivePushRepository, PushClaim, PushSubscriptionRow } from "../../../../modules/live/infrastructure/live-push.repository.js";
import type { PushResolver } from "../../../../modules/live/push/endpoint-guard.js";
import {
  LivePushService,
  PUSH_ACCEPTED_METRIC,
  PUSH_FAILED_METRIC,
  type PushSendOptions,
  type PushTransport,
} from "../../../../modules/live/push/push.service.js";

/*
 * ALY-274.3 (AC-01..AC-04, BR-01, D-01, D-08, D-09, D-14): what the push library is handed. No network: the library is a fake
 * transport, DNS an injected resolver, and the clock an injected function (no assertion ever measures elapsed wall-clock time).
 */

const USER = "user-1";
const TENANT = "tenant-1";
const REQ = "55555555-5555-4555-8555-555555555555";
const RUN = "44444444-4444-4444-8444-444444444444";
const RUN_B = "66666666-6666-4666-8666-666666666666";
const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const KEY_A = "k".repeat(40);
const KEY_B = "j".repeat(40);
const FCM = "https://fcm.googleapis.com/fcm/send/abc:DEF-123";
const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();
const KEYS = { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
const vapidPair = webpush.generateVAPIDKeys();
const publicResolver: PushResolver = async () => [{ address: "142.250.1.1", family: 4 }];

class FakeRepo {
  subs: PushSubscriptionRow[] = [{ id: "s1", user_id: USER, endpoint: FCM, keys: KEYS }];
  claim: PushClaim = { claimed: true, shortId: "ab12cd34", expiresAt: new Date(NOW + 60_000) };
  oks: string[] = [];
  deletedIds: string[] = [];
  async claimPush() { return this.claim; }
  async listForUser() { return this.subs; }
  async markOk(_u: string, id: string) { this.oks.push(id); }
  async deleteById(_u: string, id: string) { this.deletedIds.push(id); }
}

interface Sent { payload: string; options: PushSendOptions; subscription: unknown }

function make(over: { repo?: FakeRepo; key?: string | undefined; behaviour?: () => Promise<{ statusCode: number }>; now?: number } = {}) {
  const repo = over.repo ?? new FakeRepo();
  const calls: Sent[] = [];
  const transport: PushTransport = {
    send: async (subscription, payload, options) => {
      calls.push({ subscription, payload, options });
      return (over.behaviour ?? (async () => ({ statusCode: 201 })))();
    },
  };
  const values: Record<string, string | undefined> = {
    VAPID_PUBLIC_KEY: vapidPair.publicKey,
    VAPID_PRIVATE_KEY: vapidPair.privateKey,
    VAPID_SUBJECT: "mailto:ops@example.com",
    LIVE_REQUEST_NONCE_KEY: "key" in over ? over.key : KEY_A,
  };
  const now = over.now ?? NOW;
  const service = new LivePushService(repo as unknown as LivePushRepository, { get: (k: string) => values[k] } as never, transport, publicResolver, () => now);
  jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, "warn").mockImplementation(() => undefined);
  return { service, repo, calls };
}
const opened = (runId = RUN) => ({ tenantId: TENANT, userId: USER, requestId: REQ, runId });
const hmacTag = (key: string, runId: string) => crypto.createHmac("sha256", `tag:${key}`).update(runId).digest("base64url").slice(0, 32);

describe("push payload (AC-01, AC-02, BR-01, D-01, D-09)", () => {
  it.each([["ab12cd34"], ["ab12"], ["ab12cd"], ["0000"], ["ffffffff"]])("shortId %s: exactly {url, tag}, in that order, nothing else", async (shortId) => {
    const { service, repo, calls } = make();
    repo.claim = { claimed: true, shortId, expiresAt: new Date(NOW + 60_000) };
    await service.notifyRequestOpened(opened());
    expect(calls).toHaveLength(1);
    expect(calls[0].payload).toBe(`{"url":"/hq/live?session=${shortId}","tag":"${hmacTag(KEY_A, RUN)}"}`);
    expect(Object.keys(JSON.parse(calls[0].payload))).toEqual(["url", "tag"]);
  });

  it.each([[null], ["ZZZZ"], ["AB12"], ["abc"], ["ab12cd345"], ["ab12cd3g"], ["../x"], ["ab12&x=1"], [""], ["ab12\n"]])(
    "shortId %j is not used: url is the plain /hq/live",
    async (shortId) => {
      const { service, repo, calls } = make();
      repo.claim = { claimed: true, shortId, expiresAt: new Date(NOW + 60_000) };
      await service.notifyRequestOpened(opened());
      expect(calls).toHaveLength(1);
      expect(calls[0].payload).toBe(`{"url":"/hq/live","tag":"${hmacTag(KEY_A, RUN)}"}`);
      expect(calls[0].payload).not.toContain("session=");
    },
  );

  it("carries no title and nothing from the request, run or tool, and no raw id anywhere handed to the library", async () => {
    const { service, calls } = make();
    await service.notifyRequestOpened({ ...opened(), requestId: "REQ-CANARY-ID" });
    const { payload, options } = calls[0];
    expect(JSON.parse(payload)).not.toHaveProperty("title");
    const handed = JSON.stringify({ payload, topic: options.topic, TTL: options.TTL, urgency: options.urgency, timeout: options.timeout });
    for (const leak of [RUN, REQ, "REQ-CANARY-ID", TENANT, USER, "tool", "phrase", "label", "question", "A session needs you", KEY_A]) {
      expect(handed).not.toContain(leak);
    }
  });
});

describe("push tag and Topic (AC-03, D-14)", () => {
  it("tag and Topic are the same keyed value: first 32 base64url chars of HMAC-SHA256(server key, run id)", async () => {
    const { service, calls } = make();
    await service.notifyRequestOpened(opened());
    const tag = JSON.parse(calls[0].payload).tag as string;
    expect(tag).toBe(hmacTag(KEY_A, RUN));
    expect(calls[0].options.topic).toBe(tag);
    expect(tag).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(tag.length).toBeLessThanOrEqual(32);
  });

  it("is stable for one run across sends and requests, and differs between runs", async () => {
    const { service, calls } = make();
    await service.notifyRequestOpened(opened());
    await service.notifyRequestOpened({ ...opened(), requestId: "77777777-7777-4777-8777-777777777777" });
    await service.notifyRequestOpened(opened(RUN_B));
    const tags = calls.map((c) => JSON.parse(c.payload).tag as string);
    expect(tags[0]).toBe(tags[1]);
    expect(tags[2]).not.toBe(tags[0]);
    expect(calls.map((c) => c.options.topic)).toEqual(tags);
  });

  it("is keyed: another key gives another tag, and it is not a plain sha256 of the run id", async () => {
    const a = make({ key: KEY_A });
    const b = make({ key: KEY_B });
    await a.service.notifyRequestOpened(opened());
    await b.service.notifyRequestOpened(opened());
    const tagA = JSON.parse(a.calls[0].payload).tag as string;
    const tagB = JSON.parse(b.calls[0].payload).tag as string;
    expect(tagA).not.toBe(tagB);
    for (const plain of [
      crypto.createHash("sha256").update(RUN).digest("base64url").slice(0, 32),
      crypto.createHash("sha256").update(`live-push-tag:${RUN}`).digest("base64url").slice(0, 32),
      crypto.createHmac("sha256", KEY_A).update(RUN).digest("base64url").slice(0, 32),
    ]) {
      expect(tagA).not.toBe(plain);
    }
  });

  it.each([["missing", undefined], ["empty", ""], ["31 characters", "k".repeat(31)]])(
    "a %s server key sends nothing, claims nothing and does not throw",
    async (_name, key) => {
      const { service, repo, calls } = make({ key });
      const claim = jest.spyOn(repo, "claimPush");
      await expect(service.notifyRequestOpened(opened())).resolves.toBeUndefined();
      expect(calls).toHaveLength(0);
      expect(claim).not.toHaveBeenCalled();
    },
  );

  it("an unusable key is logged once without the key or any value", async () => {
    const { service } = make({ key: "zq9x" });
    const warn = (service as unknown as { logger: { warn: jest.Mock } }).logger.warn;
    await service.notifyRequestOpened(opened());
    await service.notifyRequestOpened(opened());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain("zq9x");
  });
});

describe("TTL and urgency (AC-04, D-08)", () => {
  it.each([
    ["exactly 100.0 s left", 100_000, 100],
    ["100.2 s left (clamped to the maximum)", 100_200, 100],
    ["600 s left (clamped)", 600_000, 100],
    ["57.3 s left (rounded up)", 57_300, 58],
    ["1.0 s left", 1_000, 1],
    ["0.2 s left (rounded up to the minimum)", 200, 1],
    ["exactly now", 0, 1],
    ["already past", -5_000, 1],
  ])("%s: TTL %i ms -> %i s", async (_name, leftMs, ttl) => {
    const { service, repo, calls } = make();
    repo.claim = { claimed: true, shortId: "ab12", expiresAt: new Date(NOW + leftMs) };
    await service.notifyRequestOpened(opened());
    expect(calls[0].options.TTL).toBe(ttl);
    expect(Number.isInteger(calls[0].options.TTL)).toBe(true);
  });

  it("urgency is high, on every send", async () => {
    const { service, repo, calls } = make();
    repo.subs = [
      { id: "s1", user_id: USER, endpoint: FCM, keys: KEYS },
      { id: "s2", user_id: USER, endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", keys: KEYS },
    ];
    await service.notifyRequestOpened(opened());
    expect(calls.map((c) => c.options.urgency)).toEqual(["high", "high"]);
  });

  it("the real library accepts the options and puts TTL, Urgency and Topic on the wire (no network)", async () => {
    const { service, calls } = make();
    await service.notifyRequestOpened(opened());
    const { payload, options } = calls[0];
    const details = webpush.generateRequestDetails({ endpoint: FCM, keys: KEYS }, payload, options) as unknown as {
      headers: Record<string, string | number>; body: Buffer;
    };
    expect(details.headers.TTL).toBe(60);
    expect(details.headers.Urgency).toBe("high");
    expect(details.headers.Topic).toBe(hmacTag(KEY_A, RUN));
    expect(Buffer.from(details.body).includes(Buffer.from("/hq/live"))).toBe(false);
  });
});

describe("a lost claim and the outcomes of a send (D-08, observability)", () => {
  it("a lost claim sends nothing", async () => {
    const { service, repo, calls } = make();
    repo.claim = { claimed: false };
    await service.notifyRequestOpened(opened());
    expect(calls).toHaveLength(0);
  });

  it.each([404, 410])("%i prunes the row; 429, 500 and a timeout keep it; 2xx marks it ok", async (gone) => {
    const pruned = make({ behaviour: async () => { throw Object.assign(new Error("gone"), { statusCode: gone }); } });
    await pruned.service.notifyRequestOpened(opened());
    expect(pruned.repo.deletedIds).toEqual(["s1"]);
    for (const behaviour of [
      async () => { throw Object.assign(new Error("x"), { statusCode: 429 }); },
      async () => { throw Object.assign(new Error("x"), { statusCode: 500 }); },
      async () => { throw new Error("Socket timeout"); },
    ]) {
      const kept = make({ behaviour });
      await expect(kept.service.notifyRequestOpened(opened())).resolves.toBeUndefined();
      expect(kept.repo.deletedIds).toEqual([]);
      expect(kept.repo.oks).toEqual([]);
    }
    const ok = make();
    await ok.service.notifyRequestOpened(opened());
    expect(ok.repo.oks).toEqual(["s1"]);
  });

  describe("metrics", () => {
    let info: jest.SpyInstance;
    beforeEach(() => { info = jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined); });
    afterEach(() => info.mockRestore());
    const lines = (name: string) => info.mock.calls.filter((c) => c[0] === name);

    it("a 2xx emits live_push_accepted and no failure line", async () => {
      const { service } = make();
      await service.notifyRequestOpened(opened());
      expect(PUSH_ACCEPTED_METRIC).toBe("live_push_accepted");
      expect(lines("live_push_accepted")).toHaveLength(1);
      expect(lines("live_push_accepted")[0][1]).toEqual(expect.objectContaining({ data: { metric: "live_push_accepted" } }));
      expect(lines("live_push_failed")).toHaveLength(0);
    });

    it.each([
      [404, "4xx"], [410, "4xx"], [401, "4xx"], [429, "4xx"], [500, "5xx"], [503, "5xx"], [302, "3xx"], [undefined, "network"],
    ])("a failed send (%s) emits live_push_failed with status_class %s", async (status, statusClass) => {
      const { service } = make({ behaviour: async () => { throw Object.assign(new Error(`body ${FCM}`), status === undefined ? {} : { statusCode: status }); } });
      await service.notifyRequestOpened(opened());
      expect(PUSH_FAILED_METRIC).toBe("live_push_failed");
      expect(lines("live_push_failed")).toHaveLength(1);
      expect(lines("live_push_failed")[0][1]).toEqual(expect.objectContaining({ data: { metric: "live_push_failed", status_class: statusClass } }));
      expect(lines("live_push_accepted")).toHaveLength(0);
    });

    it("a resolved non-2xx counts as failed (3xx)", async () => {
      const { service } = make({ behaviour: async () => ({ statusCode: 302 }) });
      await service.notifyRequestOpened(opened());
      expect(lines("live_push_failed")[0][1]).toEqual(expect.objectContaining({ data: { metric: "live_push_failed", status_class: "3xx" } }));
    });

    it("no line holds an endpoint, key, user id, run id, request id or payload", async () => {
      const ok = make();
      await ok.service.notifyRequestOpened(opened());
      const bad = make({ behaviour: async () => { throw Object.assign(new Error(`body ${FCM}`), { statusCode: 500 }); } });
      await bad.service.notifyRequestOpened(opened());
      const logged = JSON.stringify(info.mock.calls);
      for (const secret of [FCM, KEYS.p256dh, KEYS.auth, USER, RUN, REQ, TENANT, "/hq/live", hmacTag(KEY_A, RUN), KEY_A]) {
        expect(logged).not.toContain(secret);
      }
    });
  });
});
