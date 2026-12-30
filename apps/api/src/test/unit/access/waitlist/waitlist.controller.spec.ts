/**
 * POST /api/waitlist controller (ALY-237.4: AC-05, D-40, BR-04). The real controller behind the production global
 * ValidationPipe, GlobalExceptionsFilter, client-IP middleware and trust-proxy setting, with a fake service.
 */
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { HttpStatus, INestApplication } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import type { NestExpressApplication } from "@nestjs/platform-express";
import request from "supertest";
import { bridgeError } from "../../../../access/auth-bridge/auth-bridge.types.js";
import { WaitlistController } from "../../../../access/waitlist/waitlist.controller.js";
import { WAITLIST_NEUTRAL_MESSAGE, WaitlistService } from "../../../../access/waitlist/waitlist.service.js";
import { createClientIpMiddleware } from "../../../../common/client-ip/client-ip.middleware.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { applyTrustProxy } from "../../../../config/trust-proxy.js";

describe("WaitlistController (ALY-237.4)", () => {
  let app: INestApplication;
  let join: jest.Mock;

  async function boot(hops = 1) {
    join = jest.fn(async () => ({ message: WAITLIST_NEUTRAL_MESSAGE }));
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: "default", ttl: 60_000, limit: 1000 }])],
      controllers: [WaitlistController],
      providers: [{ provide: WaitlistService, useValue: { join } }, { provide: APP_GUARD, useClass: ThrottlerGuard }],
    }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    applyTrustProxy(nest, hops);
    nest.use(createClientIpMiddleware());
    nest.useGlobalPipes(createValidationPipe());
    nest.useGlobalFilters(new GlobalExceptionsFilter());
    nest.setGlobalPrefix("api");
    await nest.init();
    app = nest;
  }

  afterEach(async () => {
    await app?.close();
  });

  it("answers 202 with exactly the neutral message and no cookie or extra header (D-40)", async () => {
    await boot();
    const res = await request(app.getHttpServer()).post("/api/waitlist").send({ email: "a@example.com" }).expect(202);
    expect(res.body).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(join).toHaveBeenCalledWith("a@example.com", undefined);
  });

  it("passes the validated client IP from the trusted hop, never the spoofed left-most entry (AC-16)", async () => {
    await boot(1);
    await request(app.getHttpServer())
      .post("/api/waitlist")
      .set("X-Forwarded-For", "203.0.113.9, 198.51.100.7")
      .send({ email: "a@example.com" })
      .expect(202);
    expect(join).toHaveBeenCalledWith("a@example.com", "198.51.100.7");
  });

  it("ignores X-Forwarded-For when no proxy is trusted", async () => {
    await boot(0);
    await request(app.getHttpServer()).post("/api/waitlist").set("X-Forwarded-For", "203.0.113.9").send({ email: "a@example.com" }).expect(202);
    expect(join).toHaveBeenCalledWith("a@example.com", undefined);
  });

  it.each([
    ["missing body", undefined],
    ["empty object", {}],
    ["number", { email: 5 }],
    ["array", { email: ["a@example.com"] }],
    ["object", { email: { a: 1 } }],
    ["null", { email: null }],
  ])("hands a %s to the service as is and answers its 422, never the pipe's 400 (AC-05)", async (_name, body) => {
    await boot();
    join.mockRejectedValue(bridgeError(HttpStatus.UNPROCESSABLE_ENTITY, "EMAIL_INVALID", "Enter a valid email address."));
    const res = await request(app.getHttpServer()).post("/api/waitlist").send(body as object).expect(422);
    expect(res.body).toEqual({ statusCode: 422, code: "EMAIL_INVALID", message: "Enter a valid email address." });
  });

  it("extra body fields do not change the answer (no whitelist 400)", async () => {
    await boot();
    const res = await request(app.getHttpServer()).post("/api/waitlist").send({ email: "a@example.com", admin: true, extra: [1] }).expect(202);
    expect(res.body).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(join).toHaveBeenCalledWith("a@example.com", undefined);
  });

  it("limits the route to 5 requests per minute before the service runs (D-43)", async () => {
    await boot();
    for (let i = 0; i < 5; i += 1) await request(app.getHttpServer()).post("/api/waitlist").send({ email: "a@example.com" }).expect(202);
    await request(app.getHttpServer()).post("/api/waitlist").send({ email: "a@example.com" }).expect(429);
    expect(join).toHaveBeenCalledTimes(5);
  });

  it("is public: no AuthGuard on the class or the handler", () => {
    const guards = [
      ...(Reflect.getMetadata(GUARDS_METADATA, WaitlistController) ?? []),
      ...(Reflect.getMetadata(GUARDS_METADATA, WaitlistController.prototype.join) ?? []),
    ];
    expect(guards).toEqual([]);
  });
});
