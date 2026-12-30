import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));

import { runWithReauthRetry } from "../run-with-reauth";
import { reauthRequired, toUserError } from "../to-user-error";

// ALY-246.1 (AC-04, AC-06, AC-11, BR-06, D-90): account deletion and export codes map to exact English copy; the
// re-authentication retry runs the action once more after a successful prompt and never prompts twice.

function apiError(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
  config: Partial<InternalAxiosRequestConfig> = {},
): AxiosError {
  const cfg = { headers: new AxiosHeaders(), url: "/api/account", method: "delete", ...config } as InternalAxiosRequestConfig;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", cfg, {}, {
    status,
    statusText: "",
    headers,
    config: cfg,
    data,
  });
}

function coded(status: number, code: string, message = "server text"): AxiosError {
  return apiError(status, { error: { statusCode: status, message: { code, message } } });
}

function throttled(body: Record<string, unknown>, headers: Record<string, string> = {}): AxiosError {
  return apiError(429, { code: "EXPORT_RATE_LIMITED", ...body }, headers);
}

beforeEach(() => {
  logger.error.mockClear();
});

describe("account error copy", () => {
  it.each([
    [403, "TEAM_HEADER_REJECTED", "This was meant for a team you are no longer in. Check the selected team and try again."],
    [400, "ACCOUNT_DELETE_CONFIRMATION_MISMATCH", "The email you typed does not match your account email."],
    [
      409,
      "ACCOUNT_DELETE_SHARED_TENANT",
      "Your workspace still has other members or pending invitations. Remove them before deleting your account.",
    ],
    [403, "REAUTH_REQUIRED", "Confirm your password or MFA code again to continue."],
  ])("maps %s %s to the exact sentence, known and not logged", (status, code, title) => {
    const u = toUserError(coded(status, code), { operation: "account-delete" });
    expect(u).toMatchObject({ title, code, status, isUnexpected: false });
    expect(u?.message).toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    [{ retryAfterSeconds: 720 }, "12 minutes"],
    [{ retryAfterSeconds: 45 }, "45 seconds"],
    [{ retryAfterSeconds: 1 }, "1 second"],
    [{ retryAfterSeconds: 60 }, "1 minute"],
    [{ retryAfterSeconds: 3900 }, "1 hour 5 minutes"],
    [{ retryAfterSeconds: 7200 }, "2 hours"],
    [{ retryAfterSeconds: 44.2 }, "45 seconds"],
  ])("429 EXPORT_RATE_LIMITED %j says Try again in %s", (body, time) => {
    const u = toUserError(throttled(body), { operation: "account-export" });
    expect(u).toMatchObject({
      title: `You have requested too many exports. Try again in ${time}.`,
      code: "EXPORT_RATE_LIMITED",
      status: 429,
      isUnexpected: false,
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("falls back to the Retry-After header, then to a time-less sentence", () => {
    expect(toUserError(throttled({}, { "retry-after": "90" }))?.title).toBe(
      "You have requested too many exports. Try again in 2 minutes.",
    );
    expect(toUserError(throttled({ retryAfterSeconds: "soon" }, { "retry-after": "never" }))?.title).toBe(
      "You have requested too many exports. Try again later.",
    );
    expect(toUserError(throttled({ retryAfterSeconds: -5 }))?.title).toBe(
      "You have requested too many exports. Try again later.",
    );
  });

  it("a plain throttler 429 keeps the existing path", () => {
    const u = toUserError(apiError(429, { error: { message: "Too many requests" } }));
    expect(u?.title).not.toContain("exports");
  });

  it("an unmapped failure is generic and logged once with the operation", () => {
    const error = coded(500, "SOMETHING_ELSE");
    const u = toUserError(error, { operation: "account-delete" });
    expect(u?.isUnexpected).toBe(true);
    toUserError(error, { operation: "account-delete" });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][2]).toMatchObject({ operation: "account-delete" });
  });
});

describe("reauthRequired", () => {
  it("is true only for a 403 REAUTH_REQUIRED and leaves sudo alone", () => {
    expect(reauthRequired(coded(403, "REAUTH_REQUIRED"))).toBe(true);
    expect(reauthRequired(coded(403, "SUDO_REQUIRED"))).toBe(false);
    expect(reauthRequired(coded(401, "REAUTH_REQUIRED"))).toBe(false);
    expect(reauthRequired(new Error("x"))).toBe(false);
  });
});

describe("runWithReauthRetry", () => {
  it("returns the first result without prompting", async () => {
    const prompt = vi.fn();
    await expect(runWithReauthRetry(() => Promise.resolve("ok"), prompt)).resolves.toBe("ok");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("prompts once and retries once after REAUTH_REQUIRED", async () => {
    const action = vi.fn().mockRejectedValueOnce(coded(403, "REAUTH_REQUIRED")).mockResolvedValueOnce("done");
    const prompt = vi.fn().mockResolvedValue(true);
    await expect(runWithReauthRetry(action, prompt)).resolves.toBe("done");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("never prompts or retries a second time", async () => {
    const second = coded(403, "REAUTH_REQUIRED");
    const action = vi.fn().mockRejectedValue(second);
    const prompt = vi.fn().mockResolvedValue(true);
    await expect(runWithReauthRetry(action, prompt)).rejects.toBe(second);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["cancelled", () => Promise.resolve(false)],
    ["throwing", () => Promise.reject(new Error("boom"))],
  ])("a %s prompt rethrows the original error and does not retry", async (_name, prompt) => {
    const original = coded(403, "REAUTH_REQUIRED");
    const action = vi.fn().mockRejectedValue(original);
    await expect(runWithReauthRetry(action, prompt)).rejects.toBe(original);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("does not handle other errors", async () => {
    const other = coded(409, "ACCOUNT_DELETE_SHARED_TENANT");
    const prompt = vi.fn();
    await expect(runWithReauthRetry(() => Promise.reject(other), prompt)).rejects.toBe(other);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("concurrent callers share one in-flight prompt", async () => {
    let resolve!: (v: boolean) => void;
    const prompt = vi.fn(() => new Promise<boolean>((r) => (resolve = r)));
    const make = () => vi.fn().mockRejectedValueOnce(coded(403, "REAUTH_REQUIRED")).mockResolvedValueOnce("ok");
    const a = runWithReauthRetry(make(), prompt);
    const b = runWithReauthRetry(make(), prompt);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    resolve(true);
    await expect(Promise.all([a, b])).resolves.toEqual(["ok", "ok"]);
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});
