/**
 * POST /api/waitlist end to end over HTTP (ALY-237.4: AC-04, AC-05, AC-07 429, AC-10, AC-14 matrix, AC-16, D-40).
 * Boots the real controller, WaitlistService and post-response processor, the real middleware chain of main.ts
 * (trust proxy, client IP, helmet, cors with the real createCorsOptions, correlation) and the real envelope,
 * filters and validation pipe. Only the leaves are fakes: an in-memory repository, in-memory durable counters
 * (AuthBridgeStore.hit), Supabase and Mail. No database, no network, no mail is ever sent.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { INestApplication } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import cors from "cors";
import helmet from "helmet";
import request from "supertest";
import { AuthBridgeStore } from "../../access/auth-bridge/auth-bridge.store.js";
import { WaitlistGateService } from "../../access/gate/waitlist-gate.service.js";
import { SupabaseService } from "../../access/supabase/supabase.service.js";
import { WaitlistController } from "../../access/waitlist/waitlist.controller.js";
import { WaitlistPostResponseProcessor } from "../../access/waitlist/waitlist-post-response.processor.js";
import { WaitlistRepository } from "../../access/waitlist/waitlist.repository.js";
import {
  WAITLIST_IP_THROTTLED_MESSAGE,
  WAITLIST_NEUTRAL_MESSAGE,
  WAITLIST_SCHEDULER,
  WaitlistService,
  deferToNextTurn,
} from "../../access/waitlist/waitlist.service.js";
import { createClientIpMiddleware } from "../../common/client-ip/client-ip.middleware.js";
import { CorrelationMiddleware } from "../../common/logging/correlation.middleware.js";
import { createValidationPipe } from "../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../common/http/response.interceptor.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { MailService } from "../../common/mail/mail.service.js";
import { createCorsOptions } from "../../config/cors.js";
import { applyTrustProxy } from "../../config/trust-proxy.js";

const IP_A = "198.51.100.23";
const IP_B = "198.51.100.77";
const LANDING = ["https://allye.app", "https://staging.example"];

interface Row {
  email: string;
  status: string;
  mails: number;
}

interface Harness {
  app: INestApplication;
  rows: Map<string, Row>;
  registered: Set<string>;
  mails: string[];
  hitKeys: string[];
  settle: () => Promise<void>;
}

async function boot(options: { hops?: number; origins?: string[] } = {}): Promise<Harness> {
  const rows = new Map<string, Row>();
  const registered = new Set<string>();
  const mails: string[] = [];
  const hitKeys: string[] = [];
  const counters = new Map<string, number>();

  const config = { get: (k: string) => (k === "ENCRYPTION_KEY" ? "0".repeat(64) : undefined) } as unknown as ConfigService;
  const store = new AuthBridgeStore({} as never, {} as never, config);
  jest.spyOn(store, "hit").mockImplementation((async (_kind: string, key: string, _windowMs: number, limit: number) => {
    hitKeys.push(key);
    const count = (counters.get(key) ?? 0) + 1;
    counters.set(key, count);
    return { count, allowed: count <= limit };
  }) as never);

  const repository = {
    upsert: jest.fn(async (email: string, identityKey: string) => {
      if (rows.has(identityKey)) return { inserted: false };
      rows.set(identityKey, { email, status: "pending", mails: 0 });
      return { inserted: true };
    }),
    findUserByIdentity: jest.fn(async (email: string) => (registered.has(email) ? { id: "u1", status: "active" } : null)),
    deletePending: jest.fn(async (identityKey: string) => {
      if (rows.get(identityKey)?.status === "pending") rows.delete(identityKey);
    }),
    claimMail: jest.fn(async (identityKey: string) => {
      const row = rows.get(identityKey);
      if (!row || row.status !== "pending" || row.mails > 0) return false;
      row.mails += 1;
      return true;
    }),
    markMailSent: jest.fn(async () => undefined),
  };
  const mail = {
    send: jest.fn(async (message: { to: string }) => {
      mails.push(message.to);
      return { ok: true };
    }),
  };

  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ name: "default", ttl: 60_000, limit: 1000 }])],
    controllers: [WaitlistController],
    providers: [
      WaitlistService,
      WaitlistPostResponseProcessor,
      { provide: WAITLIST_SCHEDULER, useValue: deferToNextTurn },
      { provide: AuthBridgeStore, useValue: store },
      { provide: WaitlistRepository, useValue: repository },
      { provide: SupabaseService, useValue: { isEmailConfirmed: jest.fn(async () => true) } },
      { provide: MailService, useValue: mail },
      { provide: WaitlistGateService, useValue: { evaluate: jest.fn(async () => undefined) } },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
    ],
  }).compile();

  const nest = moduleRef.createNestApplication<NestExpressApplication>();
  applyTrustProxy(nest, options.hops ?? 1);
  nest.use(createClientIpMiddleware());
  nest.use(helmet());
  nest.use(cors(createCorsOptions(options.origins ?? LANDING)));
  nest.use(new CorrelationMiddleware().use);
  nest.useGlobalPipes(createValidationPipe());
  nest.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  nest.useGlobalFilters(new GlobalExceptionsFilter());
  nest.setGlobalPrefix("api", { exclude: ["/health", "/docs"] });
  await nest.init();

  return {
    app: nest,
    rows,
    registered,
    mails,
    hitKeys,
    // post-response tasks are deferred with setImmediate: two turns drain them and their awaits
    settle: async () => {
      for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

/** The full raw response minus Date: status, every header, the exact body text. */
function raw(res: request.Response) {
  const headers = { ...res.headers };
  // Only Date is excluded. x-request-id / x-correlation-id are NOT stripped: the requests send fixed values and
  // the correlation middleware echoes them, so they are compared like every other header (a random per-request id
  // would otherwise be the only legitimate difference).
  delete headers.date;
  return { status: res.status, headers, text: res.text };
}

describe("POST /api/waitlist end to end (ALY-237.4)", () => {
  let harness: Harness;

  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await harness?.app.close();
    jest.restoreAllMocks();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    request(harness.app.getHttpServer())
      .post("/api/waitlist")
      .set({ "X-Forwarded-For": IP_A, "x-request-id": "fixed-request-id", "x-correlation-id": "fixed-correlation-id", ...headers })
      .send(body as object);

  describe("neutrality matrix (AC-04, AC-14, BR-04)", () => {
    const EMAIL = "Jane.Doe+news@Example.com";

    async function outcome(name: string) {
      harness = await boot();
      const { rows, registered } = harness;
      if (name === "listed") rows.set("jane.doe@example.com", { email: "jane.doe+news@example.com", status: "pending", mails: 1 });
      if (name === "rejected") rows.set("jane.doe@example.com", { email: "jane.doe+news@example.com", status: "rejected", mails: 1 });
      if (name === "registered") registered.add("jane.doe+news@example.com");
      if (name === "per-email-throttled") {
        // other networks, so the measured request keeps a fresh route bucket (same x-ratelimit-* values)
        for (const ip of ["198.51.100.31", "198.51.100.32", "198.51.100.33"]) {
          await post({ email: EMAIL }, { "X-Forwarded-For": ip }).expect(202);
        }
        await harness.settle();
      }
      const res = await post({ email: EMAIL });
      await harness.settle();
      return { res, harness };
    }

    it("answers byte-identical raw responses for new, listed, registered, rejected and per-email-throttled emails", async () => {
      const seen: Record<string, ReturnType<typeof raw>> = {};
      const mailsBy: Record<string, number> = {};
      for (const name of ["new", "listed", "registered", "rejected", "per-email-throttled"]) {
        const { res, harness: h } = await outcome(name);
        seen[name] = raw(res);
        mailsBy[name] = h.mails.length;
        await h.app.close();
      }
      const reference = seen.new;
      expect(reference.status).toBe(202);
      expect(JSON.parse(reference.text)).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
      expect(reference.headers["set-cookie"]).toBeUndefined();
      for (const name of Object.keys(seen)) expect({ name, ...seen[name] }).toEqual({ name, ...reference });
      // side effects differ only after the response: one mail for the new email, none for the others
      // (the throttled scenario's single mail came from its first, admitted request)
      expect(mailsBy).toEqual({ new: 1, listed: 0, registered: 0, rejected: 0, "per-email-throttled": 1 });
      harness = undefined as never;
    });

    it("stores nothing for the registered email and one row for the new one", async () => {
      const registeredRun = await outcome("registered");
      expect(registeredRun.harness.rows.size).toBe(0);
      await registeredRun.harness.app.close();
      const newRun = await outcome("new");
      expect([...newRun.harness.rows.keys()]).toEqual(["jane.doe@example.com"]);
    });
  });

  describe("errors", () => {
    it.each([
      ["missing email", {}],
      ["malformed email", { email: "not-an-email" }],
      ["non-string email", { email: 42 }],
      ["array email", { email: ["a@example.com"] }],
      ["empty body", undefined],
    ])("%s: 422 EMAIL_INVALID, nothing stored, extra fields change nothing (AC-05)", async (_name, body) => {
      harness = await boot();
      const plain = await post(body).expect(422);
      const withExtras = await post({ ...(body ?? {}), role: "admin", extra: { a: 1 } }).expect(422);
      expect(plain.body).toEqual({ statusCode: 422, code: "EMAIL_INVALID", message: "Enter a valid email address." });
      expect(withExtras.body).toEqual(plain.body);
      expect(harness.rows.size).toBe(0);
    });

    it("extra fields on a valid email still answer the same 202 (no whitelist 400)", async () => {
      harness = await boot();
      const plain = await post({ email: "a@example.com" }).expect(202);
      const extras = await post({ email: "a@example.com", admin: true }).expect(202);
      expect(raw(extras).text).toBe(raw(plain).text);
    });

    it("the route throttle answers 429 on the 6th request in a minute from one IP (D-43)", async () => {
      harness = await boot();
      for (let i = 0; i < 5; i += 1) await post({ email: `u${i}@example.com` }).expect(202);
      const res = await post({ email: "u5@example.com" }).expect(429);
      expect(res.body).toEqual({ statusCode: 429, code: "WAITLIST_IP_THROTTLED", message: WAITLIST_IP_THROTTLED_MESSAGE });
      expect(res.headers["retry-after"]).toBeDefined();
    });

    it("answers the per-IP 429 (not the neutral 202) once the durable counter is spent", async () => {
      harness = await boot();
      const store = harness.app.get(AuthBridgeStore);
      const hit = store.hit as jest.Mock;
      hit.mockImplementation(async (_k: string, key: string) => ({ count: 11, allowed: !key.startsWith("wl:ip:") }));
      const res = await post({ email: "a@example.com" }).expect(429);
      expect(res.body).toEqual({ statusCode: 429, code: "WAITLIST_IP_THROTTLED", message: WAITLIST_IP_THROTTLED_MESSAGE });
      expect(harness.rows.size).toBe(0);
    });

    it("answers the flat 503 when the store fails, and masks other 5xx through the global filter", async () => {
      harness = await boot();
      (harness.app.get(AuthBridgeStore).hit as jest.Mock).mockRejectedValue(new Error("db down"));
      const res = await post({ email: "a@example.com" }).expect(503);
      expect(res.body).toEqual({
        statusCode: 503,
        code: "WAITLIST_UNAVAILABLE",
        message: "The waitlist is temporarily unavailable. Try again in a few minutes.",
      });
      const unexpected = await harness.app.get(WaitlistService);
      jest.spyOn(unexpected, "join").mockRejectedValue(new Error("secret internals"));
      const masked = await post({ email: "a@example.com" }).expect(500);
      expect(JSON.stringify(masked.body)).not.toContain("secret internals");
      expect(masked.body.error).toBeDefined();
    });
  });

  describe("client IP behind the proxy (AC-16, NFR-01)", () => {
    const ipKey = (h: Harness) => h.hitKeys.filter((k) => k.startsWith("wl:ip:"));

    it("spoofed left-most X-Forwarded-For values do not produce a fresh bucket: the trusted hop is counted", async () => {
      harness = await boot({ hops: 1 });
      await post({ email: "a@example.com" }, { "X-Forwarded-For": `203.0.113.9, ${IP_A}` }).expect(202);
      await post({ email: "b@example.com" }, { "X-Forwarded-For": `203.0.113.10, ${IP_A}` }).expect(202);
      await post({ email: "c@example.com" }, { "X-Forwarded-For": `203.0.113.11, ${IP_B}` }).expect(202);
      const keys = ipKey(harness);
      expect(new Set(keys).size).toBe(2);
      expect(keys[0]).toBe(keys[1]);
      const store = harness.app.get(AuthBridgeStore);
      expect(keys[0]).toBe(`wl:ip:${store.hmac("wl-ip", IP_A)}`);
      expect(keys).not.toContain(`wl:ip:${store.hmac("wl-ip", "203.0.113.9")}`);
    });

    it("with no trusted proxy the header is ignored and everything lands in the unknown bucket", async () => {
      harness = await boot({ hops: 0 });
      await post({ email: "a@example.com" }, { "X-Forwarded-For": "203.0.113.9" }).expect(202);
      expect(ipKey(harness)).toEqual([]);
      expect(harness.hitKeys).toContain("wl:ipunknown");
    });
  });

  describe("CORS (AC-10)", () => {
    it.each(LANDING)("allows the preflight and the POST from %s", async (origin) => {
      harness = await boot();
      const server = harness.app.getHttpServer();
      const pre = await request(server)
        .options("/api/waitlist")
        .set("Origin", origin)
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "content-type")
        .expect(204);
      expect(pre.headers["access-control-allow-origin"]).toBe(origin);
      expect(pre.headers["access-control-allow-methods"]).toContain("POST");
      const res = await post({ email: "a@example.com" }, { Origin: origin }).expect(202);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
    });

    it("grants nothing to another origin", async () => {
      harness = await boot();
      const pre = await request(harness.app.getHttpServer())
        .options("/api/waitlist")
        .set("Origin", "https://evil.example")
        .set("Access-Control-Request-Method", "POST");
      expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
      const res = await post({ email: "a@example.com" }, { Origin: "https://evil.example" });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("the HML and PROD deploy CORS_ORIGIN values contain the landing origins", () => {
      const origin = (file: string) => {
        const line = readFileSync(join(__dirname, "../../../../../.github/workflows", file), "utf8")
          .split("\n")
          .find((l) => l.includes('set_variable CORS_ORIGIN "'));
        return (line?.match(/CORS_ORIGIN "([^"]*)"/)?.[1] ?? "").split(",");
      };
      expect(origin("api-prod.yml")).toContain("https://allye.app");
      expect(origin("api-hml.yml")).toContain("$WEB_ORIGIN");
    });
  });
});
