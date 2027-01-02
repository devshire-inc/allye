import { AxiosError, CanceledError, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PasskeyDeviceError } from "@/lib/passkeys";
import { RefreshDroppedError, RefreshTimeoutError } from "@/lib/token-refresh";
import { KbApiError } from "@/services/kb.service";
import { Logger } from "@/services/logger.service";

import { isNotFoundError, isSafeInAppPath, sanitizeUserError, toUserError } from "../errors/to-user-error";

function apiError(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): AxiosError {
  const config = { url: "/specs/ALY-1", method: "post", data: '{"secret":"body"}' } as never;
  const response = { status, data, headers, config, statusText: "" } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

const envelope = (statusCode: number, message: unknown, extra: object = {}) => ({
  requestId: "req-1",
  correlationId: "c-1",
  path: "/x",
  error: { statusCode, message },
  ...extra,
});

describe("toUserError (AC-13)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logSpy = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("(a) mapped Projects code: mapped copy is the title, server message the detail, action kept", () => {
    const err = apiError(
      422,
      envelope(422, { code: "SPEC_EMPTY_CONTENT", message: "Spec has no content" }),
    );
    const result = toUserError(err, { projectKey: "ALY", entityKey: "ALY-1" });
    expect(result).toMatchObject({
      title: "This spec has no content yet. Write it before sending for review.",
      message: "Spec has no content",
      code: "SPEC_EMPTY_CONTENT",
      status: 422,
      isUnexpected: false,
    });
    expect(result?.action?.label).toBe("Edit content");
    expect(result?.requestId).toBeUndefined();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("(a) VALIDATION_FAILED exposes details.fields as fields", () => {
    const err = apiError(
      400,
      envelope(400, {
        code: "VALIDATION_FAILED",
        message: "Validation failed",
        details: { fields: [{ field: "name", messages: ["too short"] }] },
      }),
    );
    const result = toUserError(err);
    expect(result?.fields).toEqual({ name: "too short" });
    expect(result?.code).toBe("VALIDATION_FAILED");
    expect(result?.isUnexpected).toBe(false);
  });

  it.each([
    ["MISSING_PERMISSION", 403, "You don't have permission to do this."],
    ["FORBIDDEN_TEAM", 403, "This belongs to another team."],
  ])("(a) %s uses mapped title and keeps server message", (code, status, title) => {
    const result = toUserError(apiError(status, envelope(status, { code, message: "Server says no" })));
    expect(result).toMatchObject({ title, message: "Server says no", code, isUnexpected: false });
  });

  it.each(["SUDO_REQUIRED", "EMAIL_NOT_VERIFIED"])(
    "(a) %s without mapping: server message is the title and code is exposed",
    (code) => {
      const result = toUserError(apiError(403, envelope(403, { code, message: "Confirm your identity first" })));
      expect(result).toMatchObject({ title: "Confirm your identity first", code, isUnexpected: false });
      expect(result?.message).toBeUndefined();
      expect(logSpy).not.toHaveBeenCalled();
    },
  );

  it("(a) KB code in an API body maps through shellStrings.errors", () => {
    const result = toUserError(
      apiError(409, envelope(409, { code: "KB_STALE_REVISION", message: "Revision 4 is stale" })),
    );
    expect(result).toMatchObject({
      title: "This page changed since you opened it. Reload it and try again.",
      message: "Revision 4 is stale",
      code: "KB_STALE_REVISION",
    });
  });

  it("(b) Nest message string and array: server text verbatim", () => {
    expect(toUserError(apiError(400, envelope(400, "Title must not be empty")))?.title).toBe(
      "Title must not be empty",
    );
    const arr = toUserError(apiError(400, envelope(400, ["name too short", "key invalid"])));
    expect(arr?.title).toBe("name too short; key invalid");
    expect(arr?.isUnexpected).toBe(false);
  });

  it("(c) validation.* key maps to copy, never the raw key", () => {
    const result = toUserError(apiError(409, envelope(409, "validation.unique_constraint")));
    expect(result?.title).toBe("This value already exists. Please use a different one.");
  });

  it("never shows a raw i18n key: falls back to status copy", () => {
    const result = toUserError(apiError(404, envelope(404, "teams.not_found")));
    expect(result?.title).toBe("The requested resource was not found.");
    expect(JSON.stringify(result)).not.toContain("teams.not_found");
  });

  it("(d) 5xx: generic copy, unexpected, one log with context, request id from header", () => {
    const err = apiError(500, envelope(500, "Internal Server Error"), { "x-request-id": "hdr-9" });
    const result = toUserError(err, { operation: "spec.submit", projectKey: "ALY" });
    expect(result).toMatchObject({
      title: "Something went wrong.",
      isUnexpected: true,
      status: 500,
      requestId: "hdr-9",
    });
    expect(result?.title).not.toContain("Internal Server Error");
    expect(logSpy).toHaveBeenCalledTimes(1);
    const context = logSpy.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(context).toMatchObject({
      operation: "spec.submit",
      status: 500,
      url: "/specs/ALY-1",
      method: "post",
      requestId: "hdr-9",
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain("secret");
  });

  it("request id falls back to body requestId", () => {
    const result = toUserError(apiError(503, envelope(503, "x")));
    expect(result?.requestId).toBe("req-1");
  });

  it("KbApiError with a code: mapped title, server message detail, no log", () => {
    const err = new KbApiError({ code: "KB_NOT_FOUND", status: 404, message: "Page p1 is gone" });
    const result = toUserError(err);
    expect(result).toMatchObject({
      title: "This page is no longer available.",
      message: "Page p1 is gone",
      code: "KB_NOT_FOUND",
      status: 404,
      isUnexpected: false,
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("KbApiError with status 0 (network) is unexpected", () => {
    const result = toUserError(new KbApiError({ code: null, status: 0, message: "Request failed" }));
    expect(result).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("network error without response: its own copy, not unexpected, one warning", () => {
    const warnSpy = vi.spyOn(Logger, "warn").mockImplementation(() => undefined);
    const err = new AxiosError("Network Error", "ERR_NETWORK", { url: "/a", method: "get" } as never);
    const result = toUserError(err, { operation: "load" });
    expect(result).toMatchObject({
      title: "Can't reach Allye.",
      message: "Check your connection and try again.",
      isUnexpected: false,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("cancelled request returns null and logs nothing", () => {
    expect(toUserError(new CanceledError("canceled"))).toBeNull();
    expect(toUserError(new DOMException("aborted", "AbortError"))).toBeNull();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("plain Error and non-errors: generic copy, never the raw message, one log each", () => {
    const result = toUserError(new Error("TypeError: x is undefined"));
    expect(result).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(JSON.stringify(result)).not.toContain("x is undefined");
    expect(toUserError("boom")?.isUnexpected).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(2);
  });

  it("caps long server messages at 300 characters", () => {
    const result = toUserError(apiError(400, envelope(400, { code: "ZZZ", message: "a".repeat(900) })));
    expect(result?.title.length).toBeLessThanOrEqual(300);
  });

  it("KbApiError: 'Request failed' placeholder and key-shaped text are absent: status copy", () => {
    const placeholder = toUserError(new KbApiError({ code: null, status: 404, message: "Request failed" }));
    expect(placeholder).toMatchObject({
      title: "The requested resource was not found.",
      isUnexpected: false,
    });
    const key = toUserError(new KbApiError({ code: "KB_NOT_FOUND", status: 404, message: "kb.page_missing" }));
    expect(key?.title).toBe("This page is no longer available.");
    expect(key?.message).toBeUndefined();
    const keyOnly = toUserError(new KbApiError({ code: null, status: 409, message: "teams.conflict" }));
    expect(JSON.stringify(keyOnly)).not.toContain("teams.conflict");
  });

  it("KbApiError 5xx is unexpected with one log", () => {
    const result = toUserError(new KbApiError({ code: "KB_NOT_FOUND", status: 503, message: "down" }));
    expect(result).toMatchObject({ isUnexpected: true, status: 503 });
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("coded 5xx is unexpected, keeps the code, one log", () => {
    const result = toUserError(apiError(500, envelope(500, { code: "MCP_FAILED", message: "boom" })));
    expect(result).toMatchObject({ isUnexpected: true, code: "MCP_FAILED", title: "Something went wrong." });
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("(d) object {message:'Internal Server Error'} under error.message is generic", () => {
    const result = toUserError(apiError(500, { message: "Internal Server Error" }));
    expect(result).toMatchObject({ isUnexpected: true, title: "Something went wrong." });
    expect(JSON.stringify(result)).not.toContain("Internal Server Error");
  });

  it("D-13: a code outside error.message.code is ignored", () => {
    const inBody = toUserError(
      apiError(422, { code: "SPEC_EMPTY_CONTENT", message: "Top level", error: { statusCode: 422, message: "Plain" } }),
    );
    expect(inBody?.code).toBeUndefined();
    expect(inBody?.title).toBe("Plain");
    const nested = toUserError(
      apiError(422, { error: { statusCode: 422 }, message: { code: "SPEC_EMPTY_CONTENT", message: "x" } }),
    );
    expect(nested?.code).toBeUndefined();
    expect(nested?.title).not.toContain("no content yet");
  });

  it("link lead-in description becomes the message when the server message is absent or equals the title", () => {
    const err = apiError(
      422,
      envelope(422, {
        code: "SPEC_HAS_OPEN_ITEMS",
        message: "",
        details: { open_items: [{ type: "question", anchor: "Q-01", line: 4 }] },
      }),
    );
    const result = toUserError(err, { projectKey: "ALY", entityKey: "ALY-1" });
    expect(result?.links).toHaveLength(1);
    expect(result?.message).toContain("Answer each question");
  });

  it("logs a sanitized error: not the original instance, no config, url without query, id absent when unknown", () => {
    const err = apiError(500, { message: "x" });
    (err.config as { url: string }).url = "/specs/ALY-1?token=abc";
    const result = toUserError(err);
    expect(result?.requestId).toBeUndefined();
    const [, logged, context] = logSpy.mock.calls[0] as [string, unknown, Record<string, unknown>];
    expect(logged).not.toBe(err);
    expect(logged).not.toHaveProperty("config");
    expect(context.url).toBe("/specs/ALY-1");
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain("token=abc");
  });

  it("uncoded 4xx title and fallbacks are capped and control-char free", () => {
    const result = toUserError(apiError(400, envelope(400, `${"b".repeat(500)}\u0000x`)));
    expect(result?.title.length).toBeLessThanOrEqual(300);
    expect(result?.title).not.toContain("\u0000");
  });

  it("still logs exactly once when the logger throws, and returns the generic error", () => {
    logSpy.mockImplementation(() => {
      throw new Error("logger down");
    });
    const result = toUserError(new Error("x"));
    expect(result?.isUnexpected).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("isSafeInAppPath rejects protocol-relative, backslash, control chars and non-root paths", () => {
    expect(isSafeInAppPath("/projects/ALY")).toBe(true);
    for (const bad of ["//evil.com", "/\\evil", "x", "/a\nb", "", 5]) expect(isSafeInAppPath(bad)).toBe(false);
  });

  it("sanitizeUserError drops unsafe links/actions and caps text", () => {
    const result = sanitizeUserError({
      title: "t".repeat(500),
      links: [
        { label: "ok", path: "/a" },
        { label: "bad", path: "//evil.com" },
      ],
      action: { label: "go", path: "javascript:alert(1)" },
      isUnexpected: false,
    });
    expect(result.title.length).toBeLessThanOrEqual(300);
    expect(result.links).toEqual([{ label: "ok", path: "/a" }]);
    expect(result.action).toBeUndefined();
  });
});

describe("toUserError failures with their own copy (ALY-280, AC-16, BR-09, D-41)", () => {
  const TOO_SLOW = { title: "Allye took too long to respond.", message: "Try again in a moment." };
  const UNREACHABLE = { title: "Can't reach Allye.", message: "Check your connection and try again." };
  const config = { url: "/auth/refresh-token?source=app#top", method: "post", data: '{"refreshToken":"secret-token"}' };

  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const noResponse = (message: string, code: string) => new AxiosError(message, code, config as never, {});

  it.each([
    ["an axios timeout", () => noResponse("timeout of 15000ms exceeded", "ECONNABORTED")],
    ["a clarified axios timeout", () => noResponse("timeout of 15000ms exceeded", "ETIMEDOUT")],
    ["a custom timeout message", () => noResponse("the server is slow today", "ECONNABORTED")],
    ["a refresh flight past its deadline", () => new RefreshTimeoutError("no answer in 30000 ms")],
  ])("%s is a timeout, checked before network", (_name, build) => {
    expect(toUserError(build())).toMatchObject({ ...TOO_SLOW, isUnexpected: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["a browser abort", () => noResponse("Request aborted", "ECONNABORTED")],
    ["a network error", () => noResponse("Network Error", "ERR_NETWORK")],
    ["an axios error with no code", () => noResponse("Socket hang up", undefined as never)],
  ])("%s is a network failure, not a timeout", (_name, build) => {
    expect(toUserError(build())).toMatchObject({ ...UNREACHABLE, isUnexpected: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  const OUTAGE = { title: "We couldn't confirm your session.", message: "Try again in a moment." };

  describe.each(["AUTH_REFRESH_UNAVAILABLE", "MFA_CHECK_UNAVAILABLE"])("%s", (code) => {
    it.each([
      ["the error.message.code envelope", envelope(503, { code, message: "Session refresh is unavailable", retryable: true })],
      ["a top-level code", { statusCode: 503, code, message: "Session refresh is unavailable" }],
    ])("on a 5xx, in %s, is the session copy", (_name, body) => {
      const result = toUserError(apiError(503, body));
      expect(result).toMatchObject({ ...OUTAGE, code, status: 503, isUnexpected: false });
      expect(result?.message).not.toContain("Session refresh is unavailable");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("on a 4xx keeps the ordinary path: the copy is only for an outage", () => {
      const result = toUserError(apiError(401, envelope(401, { code, message: "Server text" })));
      expect(result).toMatchObject({ title: "Server text", isUnexpected: false });
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["a plain 500", 500, envelope(500, "Internal Server Error")],
    ["a coded 503", 503, envelope(503, { code: "MCP_AUTH_UNAVAILABLE", message: "x" })],
    ["a 502 with a text body", 502, "<html>Bad gateway</html>"],
    ["a 500 with no body", 500, null],
  ])("%s stays generic and unexpected", (_name, status, body) => {
    expect(toUserError(apiError(status, body))).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["5xx", new KbApiError({ code: "KB_NOT_FOUND", status: 503, message: "down" })],
    ["5xx with a refresh code", new KbApiError({ code: "AUTH_REFRESH_UNAVAILABLE" as never, status: 503, message: "down" })],
    ["status 0", new KbApiError({ code: null, status: 0, message: "Request failed" })],
  ])("a KB %s keeps its copy", (_name, error) => {
    expect(toUserError(error)).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a dropped refresh result stays generic and unexpected", () => {
    const result = toUserError(new RefreshDroppedError("refresh abandoned"));
    expect(result).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a malformed refresh answer stays generic and unexpected", () => {
    const result = toUserError(new Error("Malformed refresh response"));
    expect(result).toMatchObject({ title: "Something went wrong.", isUnexpected: true });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a cancelled request stays silent: it never takes the network copy", () => {
    const cancelled = new CanceledError("canceled");
    expect(toUserError(cancelled)).toBeNull();
    expect(toUserError(noResponse("canceled", "ERR_CANCELED"))).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("none of the kinds reads as a cancellation", () => {
    for (const error of [
      noResponse("Request aborted", "ECONNABORTED"),
      noResponse("timeout of 15000ms exceeded", "ECONNABORTED"),
      new RefreshTimeoutError("no answer"),
      apiError(503, envelope(503, { code: "AUTH_REFRESH_UNAVAILABLE", message: "x" })),
    ]) {
      expect(toUserError(error)).not.toBeNull();
    }
  });

  it.each([
    ["a network failure", () => noResponse("Network Error", "ERR_NETWORK")],
    ["a timeout", () => noResponse("timeout of 15000ms exceeded", "ETIMEDOUT")],
    ["a refresh deadline", () => new RefreshTimeoutError("no answer")],
    ["a session outage", () => apiError(503, envelope(503, { code: "MFA_CHECK_UNAVAILABLE", message: "x" }))],
  ])("%s logs once however often it is shown", (_name, build) => {
    const error = build();
    toUserError(error);
    toUserError(error);
    expect(toUserError(error)?.isUnexpected).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    toUserError(build());
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it("logs status, code, url without query, method and request id, never the raw error", () => {
    const body = envelope(503, { code: "AUTH_REFRESH_UNAVAILABLE", message: "x" });
    const error = apiError(503, body, { "x-request-id": "hdr-7" });
    (error.config as { url: string }).url = config.url;
    toUserError(error);
    const [message, context] = warnSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe("[v2] session-unconfirmed failure");
    expect(context).toEqual({
      status: 503,
      code: "AUTH_REFRESH_UNAVAILABLE",
      url: "/auth/refresh-token",
      method: "post",
      requestId: "hdr-7",
    });
  });

  it("a failure with no response logs the axios code and nothing from the request body", () => {
    toUserError(noResponse("Network Error", "ERR_NETWORK"));
    const [message, context] = warnSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe("[v2] network failure");
    expect(context).toEqual({
      status: undefined,
      code: "ERR_NETWORK",
      url: "/auth/refresh-token",
      method: "post",
      requestId: undefined,
    });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("secret-token");
  });

  it("a logger that throws never breaks the mapping", () => {
    warnSpy.mockImplementation(() => {
      throw new Error("logger down");
    });
    expect(toUserError(noResponse("Network Error", "ERR_NETWORK"))).toMatchObject(UNREACHABLE);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("a mocked logger with no warn never breaks the mapping", () => {
    warnSpy.mockRestore();
    Object.defineProperty(Logger, "warn", { configurable: true, value: undefined });
    try {
      expect(toUserError(noResponse("Network Error", "ERR_NETWORK"))).toMatchObject(UNREACHABLE);
    } finally {
      Reflect.deleteProperty(Logger, "warn");
    }
  });
});

describe("isNotFoundError (AC-05)", () => {
  it("is true only for a 404 from an HTTP error, a KB error or a UserError", () => {
    expect(isNotFoundError(apiError(404, envelope(404, "gone")))).toBe(true);
    expect(isNotFoundError(new KbApiError({ code: "KB_NOT_FOUND", status: 404, message: "gone" }))).toBe(true);
    expect(isNotFoundError(toUserError(apiError(404, envelope(404, "gone"))))).toBe(true);
  });

  it("is false for other statuses, network errors and non-errors, and logs nothing", () => {
    const spy = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    for (const status of [400, 401, 403, 409, 500]) expect(isNotFoundError(apiError(status, envelope(status, "x")))).toBe(false);
    expect(isNotFoundError(new AxiosError("Network Error", "ERR_NETWORK"))).toBe(false);
    expect(isNotFoundError(new Error("404"))).toBe(false);
    expect(isNotFoundError(null)).toBe(false);
    expect(isNotFoundError(undefined)).toBe(false);
    expect(isNotFoundError("404")).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("toUserError auth bridge codes (ALY-228, BR-04, AC-03, AC-12)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logSpy = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const top = (statusCode: number, code: string) => ({ statusCode, code, message: "server text" });
  const LINK = "This link has expired or was already used. Request a new one.";

  it.each([
    ["LINK_EXPIRED", 410, LINK],
    ["LINK_USED", 409, LINK],
    ["LINK_INVALID_TYPE", 400, LINK],
  ])("%s shows the link message with the Request a new link action", (code, status, title) => {
    const result = toUserError(apiError(status, top(status, code)), { operation: "accept-invite" });
    expect(result).toMatchObject({ title, code, status, isUnexpected: false });
    expect(result?.action).toEqual({ label: "Request a new link", path: "/login" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("sends a reset link to /forgot-password for a new link", () => {
    const result = toUserError(apiError(410, top(410, "LINK_EXPIRED")), { operation: "reset-password" });
    expect(result?.action).toEqual({ label: "Request a new link", path: "/forgot-password" });
  });

  it("LINK_USED on verify-email says the email is already confirmed", () => {
    const result = toUserError(apiError(409, top(409, "LINK_USED")), { operation: "verify-email" });
    expect(result?.title).toBe("Your email is already confirmed");
    expect(result?.isUnexpected).toBe(false);
  });

  it("reads the code from the nested error.message.code envelope as well", () => {
    const result = toUserError(apiError(410, envelope(410, { code: "LINK_EXPIRED", message: "x" })), {
      operation: "accept-invite",
    });
    expect(result?.title).toBe(LINK);
  });

  it.each([
    ["INVITE_OTHER_PERSON", 403, "This invitation was sent to another person. Sign in with the account that received it."],
    ["INVITE_STEP_CHANGED", 409, "Your account changed since this page was opened. Load the invitation again."],
    ["INVITE_TENANT_GONE", 410, "This invitation is no longer valid because the organization was deleted."],
    ["JOIN_PASS_INVALID", 401, "Your sign-in for this invitation has expired. Sign in again to join."],
  ])("%s says how to go on with the invitation (ALY-332)", (code, status, title) => {
    const result = toUserError(apiError(status, envelope(status, { code, message: "server text" })), { operation: "accept-invite" });
    expect(result).toEqual({ title, code, status, action: undefined, isUnexpected: false });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["enter-sign-in-code", 401, "CODE_INVALID", "That code is not right or has expired"],
    ["enter-sign-in-code", 403, "INVITE_PENDING", "Open the invitation in your e-mail first"],
    ["enter-sign-in-code", 429, "CODE_RATE_LIMITED", "Too many tries. Wait a minute and try again."],
    ["enter-sign-in-code", 503, "AUTH_UNAVAILABLE", "Service temporarily unavailable."],
    ["enter-sign-in-code", 503, "MFA_CHECK_UNAVAILABLE", "Service temporarily unavailable."],
    ["ask-sign-in-code", 429, "CODE_RATE_LIMITED", "Too many requests from your network. Try again in an hour, or use your password, Google or GitHub."],
  ])("%s with %i %s says what to do next", (operation, status, code, title) => {
    const result = toUserError(apiError(status, envelope(status, { code, message: "server text" })), { operation });
    expect(result).toMatchObject({ title, status, isUnexpected: false });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("MAIL_UNAVAILABLE (503) is a known error, not unexpected, and is not logged", () => {
    const result = toUserError(apiError(503, top(503, "MAIL_UNAVAILABLE")));
    expect(result).toMatchObject({
      title: "We could not send the email. Try again in a few minutes.",
      isUnexpected: false,
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("maps the remaining table codes", () => {
    const cases: Array<[string, number, string, string | undefined]> = [
      ["MAIL_RATE_LIMITED", 429, "Too many emails sent. Wait a few minutes and try again.", undefined],
      ["MFA_TICKET_INVALID", 401, "Your verification session expired. Sign in again.", "Back to login"],
      ["MFA_LOCKED", 429, "Too many wrong codes. Wait before you try again.", undefined],
      ["OAUTH_CODE_INVALID", 400, "We could not complete sign-in with that provider. Try again.", undefined],
      ["OAUTH_REDIRECT_NOT_ALLOWED", 400, "That sign-in destination is not allowed.", "Back to login"],
    ];
    for (const [code, status, title, action] of cases) {
      const result = toUserError(apiError(status, top(status, code)));
      expect(result?.title, code).toBe(title);
      expect(result?.action?.label, code).toBe(action);
    }
  });

  it("an unknown code is generic and logged without the request body", () => {
    const result = toUserError(apiError(400, top(400, "SOMETHING_ELSE")), { operation: "accept-invite" });
    expect(result?.action).toBeUndefined();
    expect(result?.code).toBeUndefined();
    const unexpected = toUserError(apiError(503, top(503, "SOMETHING_ELSE")), { operation: "accept-invite" });
    expect(unexpected?.isUnexpected).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain("secret");
  });
});

describe("passkey copy", () => {
  afterEach(() => void Reflect.deleteProperty(window, "electronAPI"));

  it.each([
    ["PASSKEY_INVALID", 401, "This passkey did not work. Try again or sign in another way."],
    ["PASSKEY_REQUIRED", 401, "Your organization requires two-step verification. Sign in with your passkey."],
    ["PASSKEY_LIMIT", 409, "You can have up to 10 passkeys. Remove one first."],
    ["PASSKEY_LAST_FACTOR", 409, "Your organization requires two-step verification. Add another passkey or an authenticator app first."],
    ["PASSKEY_ALREADY_REGISTERED", 409, "This device already has a passkey for your account."],
  ])("%s", (code, status, title) => {
    expect(toUserError(apiError(status, envelope(status, { code, message: "server text" })))).toMatchObject({ title, code, status, isUnexpected: false });
  });

  it("PASSKEY_REQUIRED in the desktop app says where the passkey works", () => {
    Object.assign(window, { electronAPI: {} });
    expect(toUserError(apiError(401, envelope(401, { code: "PASSKEY_REQUIRED", message: "server text" })))?.title).toBe(
      "Your organization requires two-step verification. Sign in with your passkey in the browser, or add an authenticator app there first.",
    );
  });

  it.each([
    ["cancelled", "No passkey was used. Try again or sign in another way."],
    ["registered", "This device already has a passkey for your account."],
    ["failed", "This passkey did not work. Try again or sign in another way."],
  ] as const)("a passkey that %s on the device", (reason, title) => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    expect(toUserError(new PasskeyDeviceError(reason))).toEqual({ title, isUnexpected: false });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
