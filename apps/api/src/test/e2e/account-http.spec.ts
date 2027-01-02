/**
 * DELETE /api/account and POST /api/account/export over HTTP (ALY-245 AC-01, AC-14, team gate F1).
 *
 * REAL: the AccountController and its decorators, the AuthGuard (principal resolution, fresh re-authentication rule,
 * PAT branch, identity loader over a fake Prisma, team resolution), the global UserThrottlerGuard with the in-memory
 * throttler storage, the route-level ExportRateLimitFilter, the global TeamRequiredInterceptor, the global
 * ValidationPipe, the global response envelope and exception filter, the /api prefix.
 * FAKE (leaves only): token verification (JwtService.verifyBearer maps a fixed bearer to claims), PatService,
 * Prisma (identity rows and team names), SupabaseService, AccountService and AccountExportService (record calls).
 * No database, no network.
 */
import { Controller, INestApplication, Post, UseGuards } from "@nestjs/common";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { ThrottlerModule } from "@nestjs/throttler";
import { Readable } from "node:stream";
import request from "supertest";
import { JwtService } from "../../access/jwt/jwt.service.js";
import { PatService } from "../../access/pat/pat.service.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TeamRequiredInterceptor } from "../../access/permissions/interceptors/team-required.interceptor.js";
import { SupabaseService } from "../../access/supabase/supabase.service.js";
import { clearAllUserContext } from "../../common/cache/user-context.cache.js";
import { createValidationPipe } from "../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../common/http/response.interceptor.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { UserThrottlerGuard } from "../../common/security/user-throttler.guard.js";
import { PrismaService } from "../../database/prisma.service.js";
import { AccountExportService } from "../../modules/account/account-export.service.js";
import { AccountController } from "../../modules/account/account.controller.js";
import { AccountService } from "../../modules/account/account.service.js";

const USER = "22222222-2222-4222-8222-222222222222";
const TENANT = "11111111-1111-4111-8111-111111111111";
const TEAMS = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000003"];

/** A non-exempt write route, to prove the team gate is really active in this harness. */
@Controller("work-items")
@UseGuards(AuthGuard)
class ProbeController {
  @Post()
  create() {
    return { ok: true };
  }
}

describe("account routes over HTTP (ALY-245)", () => {
  let app: INestApplication;
  let deleteAccount: jest.Mock;
  let open: jest.Mock;

  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const claims = (authTime?: number) => ({
    userId: USER, tenantId: TENANT, email: "ana@example.com", name: "Ana", exp: nowSeconds() + 600, authTime, mfaVerifiedAt: undefined,
  });

  beforeEach(async () => {
    clearAllUserContext();
    for (const m of ["logInfo", "logWarn", "logError", "logDebug"] as const) jest.spyOn(LoggerService, m).mockImplementation(() => undefined);
    deleteAccount = jest.fn().mockResolvedValue({ status: "completed" });
    open = jest.fn().mockImplementation(async () => ({ stream: Readable.from(["{}"]), filename: "export.json" }));

    const prisma = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          status: "active",
          tenant_users: [{ status: "active", tenant: { id: TENANT, status: "active", mfa_required: false } }],
          team_members: TEAMS.map((team_id) => ({ team_id, team: { tenant_id: TENANT } })),
        }),
      },
      team: { findMany: jest.fn().mockResolvedValue(TEAMS.map((id, i) => ({ id, name: `Team ${i}`, prefix: `T${i}` }))) },
    };
    const jwt = {
      verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null),
      verifyBearer: jest.fn(async (authorization?: string) => {
        if (authorization === "Bearer fresh") return claims(nowSeconds() - 10);
        if (authorization === "Bearer stale") return claims(nowSeconds() - 3600);
        throw new Error("invalid token");
      }),
    };
    const pats = {
      resolveBearer: jest.fn(async (authorization?: string) =>
        authorization === "Bearer pat_x"
          ? { ownerId: USER, tenantId: TENANT, teamIds: TEAMS, patId: "pat-1", scopeState: "scoped", scopes: ["write:memories"] }
          : null),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: "default", ttl: 60_000, limit: 1000 }])],
      controllers: [AccountController, ProbeController],
      providers: [
        AuthGuard,
        { provide: JwtService, useValue: jwt },
        { provide: PatService, useValue: pats },
        { provide: PrismaService, useValue: prisma },
        { provide: SupabaseService, useValue: {} },
        { provide: AccountService, useValue: { deleteAccount } },
        { provide: AccountExportService, useValue: { open } },
        { provide: APP_GUARD, useClass: UserThrottlerGuard },
        { provide: APP_INTERCEPTOR, useClass: TeamRequiredInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  const del = (token: string, body: object = { confirmEmail: "ana@example.com" }) =>
    request(app.getHttpServer()).delete("/api/account").set("Authorization", `Bearer ${token}`).send(body);
  const exportCall = (token: string) => request(app.getHttpServer()).post("/api/account/export").set("Authorization", `Bearer ${token}`);

  it("AC-14: three exports in the hour answer 200, the fourth 429 EXPORT_RATE_LIMITED with retryAfterSeconds", async () => {
    for (let i = 0; i < 3; i += 1) await exportCall("fresh").expect(200);
    const res = await exportCall("fresh");
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("EXPORT_RATE_LIMITED");
    expect(res.body.retryAfterSeconds).toEqual(expect.any(Number));
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("ALY-405 AC-01: the export answers the document as the whole body, as an attachment", async () => {
    const document = { exportedAt: "2027-01-02T00:00:00.000Z", profile: { email: "ana@example.com" } };
    open.mockResolvedValue({ stream: Readable.from([JSON.stringify(document)]), filename: "export.json" });

    const res = await exportCall("fresh").expect(200);

    expect(res.body).toEqual(document);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.headers["content-disposition"]).toBe('attachment; filename="export.json"');
  });

  it("AC-01: a stale auth_time answers 403 REAUTH_REQUIRED and the service is not called", async () => {
    const res = await del("stale");
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain("REAUTH_REQUIRED");
    expect(deleteAccount).not.toHaveBeenCalled();
    const exported = await exportCall("stale");
    expect(exported.status).toBe(403);
    expect(open).not.toHaveBeenCalled();
  });

  it("AC-01: a PAT principal answers 403 and the service is not called", async () => {
    const res = await del("pat_x");
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain("PAT_SCOPE_REQUIRED");
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it("F1: a user with 3 teams and no X-Team-Id passes the team gate on DELETE /account and POST /account/export", async () => {
    const res = await del("fresh");
    expect(res.status).toBe(200);
    expect(deleteAccount).toHaveBeenCalledWith(USER, "ana@example.com");
    await exportCall("fresh").expect(200);
  });

  it("F1 control: the same user and token get 422 on a non-exempt write route", async () => {
    const res = await request(app.getHttpServer()).post("/api/work-items").set("Authorization", "Bearer fresh").send({});
    expect(res.status).toBe(422);
  });

  it("an invalid body is refused by the global ValidationPipe before the service", async () => {
    const res = await del("fresh", {});
    expect(res.status).toBe(400);
    expect(deleteAccount).not.toHaveBeenCalled();
  });
});
