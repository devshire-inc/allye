import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CanActivate, ExecutionContext, INestApplication, Injectable, RequestMethod, UnauthorizedException } from "@nestjs/common";
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { SECURITY_METADATA_KEY } from "../../../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../../../access/permissions/guards/tenant-security.guard.js";
import { TeamRequiredInterceptor } from "../../../../../access/permissions/interceptors/team-required.interceptor.js";
import { PermissionsService } from "../../../../../access/permissions/permissions.service.js";
import { createValidationPipe } from "../../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../../database/prisma.service.js";
import { KB_ROUTES } from "../../../../../modules/kb/kb.contract.js";
import type { KbPurgeResult } from "../../../../../modules/kb/kb.contract.js";
import { KbDomainError, kbForbidden, kbLimitExceeded, kbNotFound } from "../../../../../modules/kb/kb.errors.js";
import { KbModule } from "../../../../../modules/kb/kb.module.js";
import { KB_LIMIT_NAMES } from "../../../../../modules/kb/limits/kb-limits.js";
import { KbRateLimiter } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { spaceWriteContention } from "../../../../../modules/kb/pages/tx-retry.js";
import { KbPrincipalService } from "../../../../../modules/kb/policy/kb-principal.service.js";
import { KbPurgeNowService } from "../../../../../modules/kb/trash/purge-now.service.js";
import { KB_PURGE_SESSION_MESSAGE, KbTrashPurgeController } from "../../../../../modules/kb/trash/trash-purge.controller.js";
import { KbTrashController } from "../../../../../modules/kb/trash/trash.controller.js";
import { assertMatchesExample } from "../contract-examples.source.js";

// ALY-158.4: POST /api/kb/pages/:page/purge (BR-04, AC-04, AC-09, D-03), over HTTP with the global pipe,
// filter and envelope. The edges are faked: the auth token, the membership/permission reads and the
// purge service (its own suite is purge-now.service.spec.ts).

const PAGE_ID = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const BATCH_ID = "b4b4b4b4-0000-4000-8000-0000000000b4";

/** The real AuthGuard's `req.user` shapes: a browser session, or a personal access token (`isPat`). */
@Injectable()
class TokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (!req.headers.authorization) throw new UnauthorizedException();
    const teamIds = ["team-1", "team-2"];
    const header = req.headers["x-team-id"] as string | undefined;
    req.user = {
      userId: "user-1",
      tenantId: "tenant-1",
      teamId: header && teamIds.includes(header) ? header : undefined,
      teamIds,
      ...(req.headers["x-test-pat"] === "1" ? { isPat: true } : { isMcpDelegation: false }),
    };
    return true;
  }
}

describe("KbTrashPurgeController route metadata", () => {
  const handler = (KbTrashPurgeController.prototype as unknown as Record<string, object>).purge;

  it("is the purgePage row of the route table (POST, 200, not delegated) behind the guard stack of the trash controller", () => {
    expect(KB_ROUTES.purgePage).toMatchObject({ method: "POST", path: "pages/:page/purge", delegated: false });
    expect(Reflect.getMetadata(PATH_METADATA, KbTrashPurgeController)).toBe("kb");
    expect(Reflect.getMetadata(GUARDS_METADATA, KbTrashPurgeController)).toEqual([AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard]);
    expect(Reflect.getMetadata(GUARDS_METADATA, KbTrashPurgeController)).toEqual(Reflect.getMetadata(GUARDS_METADATA, KbTrashController));
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("pages/:page/purge");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it("is a controller of KbModule", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, KbModule)).toContain(KbTrashPurgeController);
  });

  it("is tenant-secured and throttled at 10 requests per minute per client (D-08)", () => {
    expect(Reflect.getMetadata(SECURITY_METADATA_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(10);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(60000);
  });

  it("documents the irreversible, browser-session-only route with its 200, 400, 403, 404 and 429 answers", () => {
    expect(Reflect.getMetadata("swagger/apiUseTags", KbTrashPurgeController)).toEqual(["kb"]);
    expect(Reflect.getMetadata("swagger/apiSecurity", KbTrashPurgeController)).toEqual([{ bearer: [] }]);
    expect(Reflect.getMetadata("swagger/apiOperation", handler)).toMatchObject({
      summary: "Permanently delete a trashed page batch (irreversible, browser session only)",
    });
    const responses = Reflect.getMetadata("swagger/apiResponse", handler) as Record<string, { description?: string }>;
    expect(Object.keys(responses).sort()).toEqual(["200", "400", "403", "404", "429"]);
    for (const status of Object.keys(responses)) expect({ status, described: !!responses[status].description }).toEqual({ status, described: true });
    expect(responses["403"].description).toContain("personal access token");
  });
});

describe("POST /api/kb/pages/:page/purge (KbTrashPurgeController)", () => {
  let app: INestApplication;
  let purge: jest.Mock;
  let membership: jest.Mock;
  let permissions: jest.Mock;
  const result: KbPurgeResult = { id: PAGE_ID, delete_batch_id: BATCH_ID, purged_count: 3, remaining: false };
  const post = (body: unknown, headers: Record<string, string> = {}) => {
    let req = request(app.getHttpServer()).post(`/api/kb/pages/${PAGE_ID}/purge`).set("Authorization", "Bearer t");
    for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
    return req.send(body as object);
  };
  const nothingLookedUp = () => {
    expect(purge).not.toHaveBeenCalled();
    expect(membership).not.toHaveBeenCalled();
    expect(permissions).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    purge = jest.fn(async () => result);
    membership = jest.fn(async () => ({ id: "tu-1" }));
    permissions = jest.fn(async () => ["documentation_items:manage"]);
    const prisma = { tenantUser: { findFirst: membership }, team: { findMany: jest.fn(async () => []) } };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbTrashPurgeController],
      providers: [
        KbPrincipalService,
        { provide: KbPurgeNowService, useValue: { purge } },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: permissions } },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(TokenGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService), new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("answers 200 with the KbPurgeResult of the purge service, for the caller's principal, human source and the page reference", async () => {
    const res = await post({ delete_batch_id: BATCH_ID });
    expect(res.status).toBe(200);
    assertMatchesExample("KbPurgeResult", res.body.data);
    expect(res.body.data).toEqual(result);
    expect(purge).toHaveBeenCalledTimes(1);
    const [principal, source, page, batch] = purge.mock.calls[0];
    expect(principal).toMatchObject({ userId: "user-1", tenantId: "tenant-1", active: true });
    expect([...principal.permissions]).toEqual(["documentation_items:manage"]);
    expect(source).toMatchObject({ source: "human", actorUserId: "user-1", tenantId: "tenant-1" });
    expect(page).toBe(PAGE_ID);
    expect(batch).toBe(BATCH_ID);
  });

  it("accepts a tenant_id in the body and ignores it (the tenant comes from the token)", async () => {
    const res = await post({ delete_batch_id: BATCH_ID, tenant_id: "other-tenant" });
    expect(res.status).toBe(200);
    expect(purge.mock.calls[0][0]).toMatchObject({ tenantId: "tenant-1" });
    expect(purge.mock.calls[0][1]).toMatchObject({ tenantId: "tenant-1" });
  });

  it.each([
    ["missing", {}],
    ["null", { delete_batch_id: null }],
    ["empty", { delete_batch_id: "" }],
    ["not a UUID", { delete_batch_id: "batch-1" }],
    ["a UUID with a trailing character", { delete_batch_id: `${BATCH_ID}0` }],
    ["a number", { delete_batch_id: 42 }],
    ["an array", { delete_batch_id: [BATCH_ID] }],
    ["an object", { delete_batch_id: { id: BATCH_ID } }],
    ["sent with an extra property", { delete_batch_id: BATCH_ID, purge_all: true }],
  ])("answers 400 VALIDATION_FAILED before any lookup when delete_batch_id is %s (AC-04)", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error.message.code).toBe("VALIDATION_FAILED");
    nothingLookedUp();
  });

  describe("a personal access token (BR-04, AC-09: purge is a browser-session action)", () => {
    it("is refused with 403 KB_FORBIDDEN and the distinct session message, before any lookup", async () => {
      const res = await post({ delete_batch_id: BATCH_ID }, { "x-test-pat": "1" });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toEqual({ code: "KB_FORBIDDEN", message: KB_PURGE_SESSION_MESSAGE });
      expect(KB_PURGE_SESSION_MESSAGE).toContain("needs a signed-in browser session");
      expect(KB_PURGE_SESSION_MESSAGE).not.toBe((kbForbidden().getResponse() as { message: string }).message);
      nothingLookedUp();
    });

    it("the same caller with a browser session reaches the purge service", async () => {
      expect((await post({ delete_batch_id: BATCH_ID }, { "x-test-pat": "0" })).status).toBe(200);
      expect(purge).toHaveBeenCalledTimes(1);
    });
  });

  describe("answers of the purge service pass through unchanged", () => {
    it("KB_NOT_FOUND keeps its one fixed body (404)", async () => {
      purge.mockRejectedValue(kbNotFound());
      const res = await post({ delete_batch_id: BATCH_ID });
      expect(res.status).toBe(404);
      expect(res.body.error.message).toEqual(kbNotFound().getResponse());
    });

    it("KB_FORBIDDEN of a writer without delete keeps the default message, not the session one (403)", async () => {
      purge.mockRejectedValue(kbForbidden());
      const res = await post({ delete_batch_id: BATCH_ID });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toEqual(kbForbidden().getResponse());
      expect(res.body.error.message.message).not.toBe(KB_PURGE_SESSION_MESSAGE);
    });

    it.each([
      ["the deletes budget", () => refusal(() => new KbRateLimiter().consume({ tenantId: "tenant-1", userId: "user-1" }, "deletes", { weight: 1_000_000 }))],
      [
        "the trash in-flight slot",
        async () => kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, { status: 429, headers: { "Retry-After": "1" }, hint: "Too many deletes or restores are in progress. Retry shortly." }),
      ],
      ["space write contention", async () => spaceWriteContention()],
    ])("a 429 of %s keeps its body and Retry-After", async (_label, make) => {
      const error = (await make()) as KbDomainError;
      expect(error.getStatus()).toBe(429);
      purge.mockRejectedValue(error);
      const res = await post({ delete_batch_id: BATCH_ID });
      expect(res.status).toBe(429);
      expect(res.headers["retry-after"]).toBe(error.headers!["Retry-After"]);
      expect(res.headers["retry-after"]).toMatch(/^[0-9]+$/);
      expect(res.body.error.message).toEqual(error.getResponse());
      expect(res.body.error.message.code).toBe("KB_LIMIT_EXCEEDED");
    });

    it("an upper-case batch id passes validation and reaches the service as sent (the service compares case-insensitively)", async () => {
      const upper = BATCH_ID.toUpperCase();
      expect((await post({ delete_batch_id: upper })).status).toBe(200);
      expect(purge.mock.calls[0][3]).toBe(upper);
    });
  });

  it("never reads X-Team-Id: the active team changes nothing the purge service receives", async () => {
    const without = await post({ delete_batch_id: BATCH_ID });
    const withHeader = await post({ delete_batch_id: BATCH_ID }, { "X-Team-Id": "team-2" });
    expect(withHeader.status).toBe(without.status);
    expect(withHeader.body.data).toEqual(without.body.data);
    const [a, b] = purge.mock.calls;
    expect({ ...b[0], permissions: [...b[0].permissions] }).toEqual({ ...a[0], permissions: [...a[0].permissions] });
    expect(b[0].teamIds).toEqual(["team-1", "team-2"]);
    expect(b.slice(1)).toEqual(a.slice(1));
    expect(readFileSync(join(__dirname, "..", "..", "..", "..", "..", "modules", "kb", "trash", "trash-purge.controller.ts"), "utf8")).not.toMatch(
      /x-team-id|teamId/i,
    );
  });
});

/** The error a real refusal throws. */
async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}
