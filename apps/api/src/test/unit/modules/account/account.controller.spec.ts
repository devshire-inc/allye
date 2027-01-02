import "reflect-metadata";
import { ConflictException, NotFoundException, RequestMethod } from "@nestjs/common";
import { Readable } from "node:stream";
import { StreamableFile } from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import { AccountExportService } from "../../../../modules/account/account-export.service.js";
import { ExportRateLimitFilter } from "../../../../modules/account/export-rate-limit.filter.js";
import { AccountController } from "../../../../modules/account/account.controller.js";
import { AccountService } from "../../../../modules/account/account.service.js";
import { AccountDeletionService } from "../../../../modules/account/account-deletion.service.js";
import { AccountCleanupService } from "../../../../modules/account/account-cleanup.service.js";
import { AccountRepository } from "../../../../modules/account/account.repository.js";
import type { BillingService } from "../../../../modules/billing/billing.service.js";
import { billingUnavailable } from "../../../../common/http/auth-boundary-error.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { REQUIRE_FRESH_REAUTH_KEY } from "../../../../access/permissions/decorators/fresh-reauth.decorator.js";
import { AuditInterceptor } from "../../../../modules/audit/interceptors/audit.interceptor.js";
import { AUDITABLE_KEY } from "../../../../modules/audit/decorators/auditable.decorator.js";

const USER = "22222222-2222-4222-8222-222222222222";
const T1 = "11111111-1111-4111-8111-111111111111";
const EMAIL = "Ana.Silva@Example.com";
const req = { user: { userId: USER, principal: "jwt" } };

describe("AccountController DELETE /account (ALY-245.5)", () => {
  let order: string[];
  let logs: jest.SpyInstance[];
  let loadIdentity: jest.Mock;
  let deleteAccountInTransaction: jest.Mock;
  let run: jest.Mock;
  let transaction: jest.Mock;
  let refreshBeforeDeletion: jest.Mock;
  let controller: AccountController;
  let openExport: jest.Mock;

  const logged = () => JSON.stringify(logs.flatMap((s) => s.mock.calls));

  beforeEach(() => {
    order = [];
    logs = (["logInfo", "logWarn", "logError", "logDebug"] as const).map((m) =>
      jest.spyOn(LoggerService, m).mockImplementation(() => {}),
    );
    loadIdentity = jest.fn().mockResolvedValue({ id: USER, email: EMAIL, status: "active" });
    deleteAccountInTransaction = jest.fn().mockImplementation(async () => {
      order.push("tx-body");
      return { userId: USER, originalEmail: EMAIL, tenantIds: [T1], counts: { Task: 2 } };
    });
    run = jest.fn().mockImplementation(async () => {
      order.push("cleanup");
      return { status: "completed" };
    });
    transaction = jest.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const result = await fn({});
      order.push("tx-commit");
      return result;
    });
    refreshBeforeDeletion = jest.fn().mockImplementation(async () => void order.push("newest-state"));
    openExport = jest.fn().mockResolvedValue({ filename: `allye-export-${USER}-2026-10-26.json`, stream: Readable.from(["{}"]) });
    const service = new AccountService(
      { $transaction: transaction } as unknown as PrismaService,
      { loadIdentity, findSolelyOwnedTenantIds: async () => [T1] } as unknown as AccountRepository,
      { deleteAccountInTransaction } as unknown as AccountDeletionService,
      { run } as unknown as AccountCleanupService,
      { refreshBeforeDeletion } as unknown as BillingService,
    );
    controller = new AccountController(service, { open: openExport } as unknown as AccountExportService);
  });
  afterEach(() => jest.restoreAllMocks());

  it("is DELETE /account, 200, fresh-reauth, 3 per hour, and writes no audit row (not @Auditable)", () => {
    const handler = AccountController.prototype.deleteAccount;
    expect(Reflect.getMetadata("path", AccountController)).toBe("account");
    expect(Reflect.getMetadata("method", handler)).toBe(RequestMethod.DELETE);
    expect(Reflect.getMetadata("__httpCode__", handler)).toBe(200);
    expect(Reflect.getMetadata(REQUIRE_FRESH_REAUTH_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(3);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(3_600_000);
    expect(Reflect.getMetadata(AUDITABLE_KEY, handler)).toBeUndefined();
  });

  it("the audit interceptor passes straight through a handler without @Auditable (no row, no ip/user agent)", () => {
    const createAuditLog = jest.fn();
    const interceptor = new AuditInterceptor(
      { get: (key: string, target: unknown) => Reflect.getMetadata(key, target as object) } as never,
      { createAuditLog } as never,
    );
    const handle = jest.fn().mockReturnValue("next");
    const context = { getHandler: () => AccountController.prototype.deleteAccount } as never;
    expect(interceptor.intercept(context, { handle })).toBe("next");
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("a wrong confirmEmail answers 400 with the code and changes nothing", async () => {
    for (const typed of ["ana.silva@example.com", ` ${EMAIL}`, "other@example.com"]) {
      const error = await controller.deleteAccount({ confirmEmail: typed }, req).catch((e) => e);
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toEqual({
        code: "ACCOUNT_DELETE_CONFIRMATION_MISMATCH",
        message: "Type your account email exactly to confirm.",
      });
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(deleteAccountInTransaction).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("loads the email from the database by the caller id", async () => {
    await controller.deleteAccount({ confirmEmail: EMAIL }, req);
    expect(loadIdentity.mock.calls[0][1]).toBe(USER);
  });

  it("a shared tenant (409 from inside the transaction) propagates and cleanup never runs", async () => {
    deleteAccountInTransaction.mockRejectedValue(
      new ConflictException({ code: "ACCOUNT_DELETE_SHARED_TENANT", message: "shared" }),
    );
    const error = await controller.deleteAccount({ confirmEmail: EMAIL }, req).catch((e) => e);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().code).toBe("ACCOUNT_DELETE_SHARED_TENANT");
    expect(run).not.toHaveBeenCalled();
  });

  it("success runs the cleanup only after the transaction committed, with ids and counts only", async () => {
    await expect(controller.deleteAccount({ confirmEmail: EMAIL }, req)).resolves.toEqual({ status: "completed" });
    expect(order).toEqual(["newest-state", "tx-body", "tx-commit", "cleanup"]);
    expect(run).toHaveBeenCalledWith({ userId: USER, tenantIds: [T1], counts: { Task: 2 } });
    expect(transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
    expect(logged()).toContain("account_deletion_db_done");
  });

  it("ALY-380 AC-14: asks for the newest state of the organizations that go, after the typed address, and stops with 503 without it", async () => {
    await controller.deleteAccount({ confirmEmail: "nope" }, req).catch(() => undefined);
    expect(refreshBeforeDeletion).not.toHaveBeenCalled();
    refreshBeforeDeletion.mockRejectedValue(billingUnavailable());
    const error = await controller.deleteAccount({ confirmEmail: EMAIL }, req).catch((e) => e);
    expect([error.getStatus(), error.getResponse().code]).toEqual([503, "BILLING_UNAVAILABLE"]);
    expect(refreshBeforeDeletion.mock.calls).toEqual([[T1]]);
    expect(transaction).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("propagates auth_cleanup_pending", async () => {
    run.mockResolvedValue({ status: "auth_cleanup_pending" });
    await expect(controller.deleteAccount({ confirmEmail: EMAIL }, req)).resolves.toEqual({ status: "auth_cleanup_pending" });
  });

  it("an already deleted or missing account answers 404 and changes nothing", async () => {
    loadIdentity.mockResolvedValue({ id: USER, email: "deleted-x@deleted.invalid", status: "deleted" });
    await expect(controller.deleteAccount({ confirmEmail: EMAIL }, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("never logs the email", async () => {
    await controller.deleteAccount({ confirmEmail: EMAIL }, req);
    await controller.deleteAccount({ confirmEmail: "nope" }, req).catch(() => undefined);
    expect(logged().toLowerCase()).not.toContain("ana.silva");
  });

  describe("POST /account/export (ALY-245.6)", () => {
    const handler = AccountController.prototype.exportAccount;

    it("is POST /account/export, 200, fresh-reauth, 3 per hour, not @Auditable, with the 429 filter", () => {
      expect(Reflect.getMetadata("path", handler)).toBe("export");
      expect(Reflect.getMetadata("method", handler)).toBe(RequestMethod.POST);
      expect(Reflect.getMetadata("__httpCode__", handler)).toBe(200);
      expect(Reflect.getMetadata(REQUIRE_FRESH_REAUTH_KEY, handler)).toBe(true);
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(3);
      expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(3_600_000);
      expect(Reflect.getMetadata(AUDITABLE_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata("__exceptionFilters__", handler)).toEqual([ExportRateLimitFilter]);
    });

    it("answers one JSON attachment for the caller, never a body the controller buffers", async () => {
      const result = await controller.exportAccount(req);
      expect(openExport).toHaveBeenCalledWith(USER);
      expect(result).toBeInstanceOf(StreamableFile);
      expect(result.getHeaders()).toEqual(
        expect.objectContaining({
          type: "application/json",
          disposition: `attachment; filename="allye-export-${USER}-2026-10-26.json"`,
        }),
      );
    });

    it("a stream failure destroys the response and logs only class, user id and a code", async () => {
      const result = await controller.exportAccount(req);
      const destroy = jest.fn();
      result.errorHandler(new Error("secret row value ana.silva@example.com"), { destroy } as never);
      expect(destroy).toHaveBeenCalledTimes(1);
      result.errorLogger(new TypeError("secret row value ana.silva@example.com"));
      const logged = JSON.stringify(logs.flatMap((s) => s.mock.calls));
      expect(logged).toContain("EXPORT_STREAM_FAILED");
      expect(logged).toContain("TypeError");
      expect(logged).toContain(USER);
      expect(logged).not.toContain("secret row value");
      expect(logged.toLowerCase()).not.toContain("ana.silva");
    });

    it("the deletion throttle rule is untouched", () => {
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", AccountController.prototype.deleteAccount)).toBe(3);
      expect(Reflect.getMetadata("__exceptionFilters__", AccountController.prototype.deleteAccount)).toBeUndefined();
    });
  });

  describe("ExportRateLimitFilter (AC-14, fourth call)", () => {
    const run = (header: unknown) => {
      const json = jest.fn();
      const response = {
        getHeader: jest.fn().mockReturnValue(header),
        setHeader: jest.fn(),
        status: jest.fn().mockReturnValue({ json }),
      };
      new ExportRateLimitFilter().catch(new ThrottlerException(), { switchToHttp: () => ({ getResponse: () => response }) } as never);
      return { response, json };
    };

    it("answers 429 with the specific code, message, wait time and Retry-After", () => {
      const { response, json } = run(1830);
      expect(response.status).toHaveBeenCalledWith(429);
      expect(response.setHeader).toHaveBeenCalledWith("Retry-After", "1830");
      expect(json).toHaveBeenCalledWith({
        statusCode: 429,
        code: "EXPORT_RATE_LIMITED",
        message: "You can export your data 3 times per hour. Try again in about 31 minutes.",
        retryAfterSeconds: 1830,
      });
    });

    it("falls back to the full window when the throttler header is missing", () => {
      const { json } = run(undefined);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ retryAfterSeconds: 3600 }));
    });
  });
});
