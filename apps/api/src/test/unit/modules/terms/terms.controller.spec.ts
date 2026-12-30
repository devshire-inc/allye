import { CanActivate, ExecutionContext, HttpException, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { createValidationPipe } from "../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../common/http/response.interceptor.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../../../config/terms-versions.js";
import { TermsController } from "../../../../modules/terms/terms.controller.js";
import { TermsRepository } from "../../../../modules/terms/infrastructure/terms.repository.js";
import { TermsService } from "../../../../modules/terms/terms.service.js";

const CURRENT = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
const req = (over: Record<string, unknown> = {}) => ({
  user: { userId: "u1", tenantId: "t1" },
  headers: { "user-agent": "jest-agent/1" },
  ...over,
});
const res = () => ({ setHeader: jest.fn() });

describe("TermsController (direct)", () => {
  let service: { getCurrentVersions: jest.Mock; assertCurrentPayload: jest.Mock; record: jest.Mock };
  let controller: TermsController;

  beforeEach(() => {
    const real = new TermsService({} as TermsRepository);
    service = {
      getCurrentVersions: jest.fn(() => CURRENT),
      assertCurrentPayload: jest.fn((p) => real.assertCurrentPayload(p)),
      record: jest.fn().mockResolvedValue(undefined),
    };
    controller = new TermsController(service as unknown as TermsService);
  });

  it("AC-05 versions returns the current pair", () => {
    expect(controller.versions()).toEqual(CURRENT);
  });

  it("AC-06 accept records the current versions with UA and tenant and answers false", async () => {
    const r = res();
    const out = await controller.accept(req(), { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION }, r as any);
    expect(out).toEqual({ termsAcceptanceRequired: false });
    expect(service.record).toHaveBeenCalledWith("u1", CURRENT, "t1", "jest-agent/1");
    expect(r.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  });

  it("AC-07 stale versions -> 409 with current versions, nothing recorded", async () => {
    const err = await controller.accept(req(), { termsVersion: "1999-01-01", privacyVersion: PRIVACY_VERSION }, res() as any).catch((e: any) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "TERMS_VERSION_STALE", ...{ termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION } });
    expect(service.record).not.toHaveBeenCalled();
  });

  it("AC-07 missing versions -> 422, nothing recorded", async () => {
    const err = await controller.accept(req(), {}, res() as any).catch((e: any) => e);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({ code: "TERMS_NOT_ACCEPTED", termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    expect(service.record).not.toHaveBeenCalled();
  });

  it("AC-15 posting twice succeeds twice", async () => {
    const body = { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION };
    await expect(controller.accept(req(), body, res() as any)).resolves.toEqual({ termsAcceptanceRequired: false });
    await expect(controller.accept(req(), body, res() as any)).resolves.toEqual({ termsAcceptanceRequired: false });
    expect(service.record).toHaveBeenCalledTimes(2);
  });

  it("passes a missing user-agent and tenant as null/undefined without failing", async () => {
    await controller.accept({ user: { userId: "u1" }, headers: {} }, { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION }, res() as any);
    expect(service.record).toHaveBeenCalledWith("u1", CURRENT, undefined, undefined);
  });

  it("NFR-02 throttle metadata is real: 30/min on versions, 10/min on accept", () => {
    const proto = TermsController.prototype as any;
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.versions)).toBe(30);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", proto.versions)).toBe(60000);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", proto.accept)).toBe(10);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", proto.accept)).toBe(60000);
  });

  it("versions is public, accept is behind AuthGuard", () => {
    const proto = TermsController.prototype as any;
    expect(Reflect.getMetadata("__guards__", proto.versions)).toBeUndefined();
    expect(Reflect.getMetadata("__guards__", TermsController)).toBeUndefined();
    expect(Reflect.getMetadata("__guards__", proto.accept)).toEqual([AuthGuard]);
  });
});

describe("TermsController (wire, real GlobalExceptionsFilter)", () => {
  let app: INestApplication;
  let insertMany: jest.Mock;
  const allow: CanActivate = {
    canActivate(ctx: ExecutionContext) {
      ctx.switchToHttp().getRequest().user = { userId: "u1", tenantId: "t1" };
      return true;
    },
  };

  beforeEach(async () => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    insertMany = jest.fn().mockResolvedValue(undefined);
    const mod = await Test.createTestingModule({
      controllers: [TermsController],
      providers: [TermsService, { provide: TermsRepository, useValue: { insertMany, findAccepted: jest.fn() } }],
    })
      .overrideGuard(AuthGuard)
      .useValue(allow)
      .compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it("GET /api/legal/versions answers the pair in the envelope", async () => {
    const r = await request(app.getHttpServer()).get("/api/legal/versions").expect(200);
    expect(r.body.data).toEqual(CURRENT);
  });

  it("POST accept (200) records both documents and sets no-store", async () => {
    const r = await request(app.getHttpServer())
      .post("/api/auth/terms/accept")
      .set("User-Agent", "wire-agent")
      .send({ termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION })
      .expect(200);
    expect(r.body.data).toEqual({ termsAcceptanceRequired: false });
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(insertMany).toHaveBeenCalledTimes(1);
    expect(insertMany.mock.calls[0][0]).toHaveLength(2);
  });

  it("stale -> 409 and the client reads error.message.code/termsVersion/privacyVersion", async () => {
    const r = await request(app.getHttpServer())
      .post("/api/auth/terms/accept")
      .send({ termsVersion: "1999-01-01", privacyVersion: PRIVACY_VERSION })
      .expect(409);
    expect(r.body.error.statusCode).toBe(409);
    expect(r.body.error.message).toMatchObject({ code: "TERMS_VERSION_STALE", termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    expect(insertMany).not.toHaveBeenCalled();
  });

  it("missing versions (empty body) -> 422, never a 400", async () => {
    const r = await request(app.getHttpServer()).post("/api/auth/terms/accept").send({}).expect(422);
    expect(r.body.error.message).toMatchObject({ code: "TERMS_NOT_ACCEPTED", termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    expect(insertMany).not.toHaveBeenCalled();
  });
});
