import { AxiosError, CanceledError, type AxiosResponse } from "axios";
import { describe, expect, it, vi } from "vitest";

import { RefreshTimeoutError } from "@/lib/token-refresh";

import { classifyFailure, FAILURE_COPY, logOnce } from "../failure-copy";

function answered(status: number, data: unknown): AxiosError {
  const response = { status, data, headers: {}, config: {}, statusText: "" } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", undefined, {}, response);
}

describe("FAILURE_COPY (AC-16)", () => {
  it("has the exact copy of every kind", () => {
    expect(FAILURE_COPY).toEqual({
      timeout: { title: "Allye took too long to respond.", message: "Try again in a moment." },
      network: { title: "Can't reach Allye.", message: "Check your connection and try again." },
      "session-unconfirmed": { title: "We couldn't confirm your session.", message: "Try again in a moment." },
    });
  });
});

describe("classifyFailure (AC-16)", () => {
  it.each([
    ["RefreshTimeoutError", new RefreshTimeoutError("no answer"), "timeout"],
    ["ETIMEDOUT", new AxiosError("timeout of 15000ms exceeded", "ETIMEDOUT"), "timeout"],
    ["ECONNABORTED", new AxiosError("timeout of 15000ms exceeded", "ECONNABORTED"), "timeout"],
    ["a browser abort", new AxiosError("Request aborted", "ECONNABORTED"), "network"],
    ["no response", new AxiosError("Network Error", "ERR_NETWORK"), "network"],
    ["a CanceledError", new CanceledError(), null],
    ["a cancel with no response and ERR_CANCELED", new AxiosError("canceled", "ERR_CANCELED"), null],
    ["an AbortError (fetch abort)", new DOMException("The operation was aborted.", "AbortError"), null],
    ["a plain error named AbortError", Object.assign(new Error("aborted"), { name: "AbortError" }), null],
    ["an axios error named CanceledError", Object.assign(new AxiosError("canceled"), { name: "CanceledError" }), null],
    ["a nested refresh code", answered(503, { error: { message: { code: "AUTH_REFRESH_UNAVAILABLE" } } }), "session-unconfirmed"],
    ["a top-level refresh code", answered(503, { code: "MFA_CHECK_UNAVAILABLE" }), "session-unconfirmed"],
    ["a refresh code on a 4xx", answered(429, { code: "AUTH_REFRESH_UNAVAILABLE" }), null],
    ["another 5xx", answered(503, { code: "MAIL_UNAVAILABLE" }), null],
    ["a 5xx whose error is a string", answered(500, { error: "boom" }), null],
    ["a 5xx with a text body", answered(502, "Bad gateway"), null],
    ["a 5xx with no body", answered(500, null), null],
    ["a plain Error", new Error("boom"), null],
    ["a thrown string", "boom", null],
    ["undefined", undefined, null],
  ])("%s", (_name, error, kind) => {
    expect(classifyFailure(error)).toBe(kind);
  });
});

describe("logOnce (D-40)", () => {
  it("writes once per error object", () => {
    const write = vi.fn();
    const error = {};
    logOnce(error, write);
    logOnce(error, write);
    expect(write).toHaveBeenCalledTimes(1);
    logOnce({}, write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("does not retry a write that threw, and never lets it out", () => {
    const write = vi.fn(() => {
      throw new Error("logger down");
    });
    const error = {};
    expect(() => logOnce(error, write)).not.toThrow();
    logOnce(error, write);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([["a string", "boom"], ["undefined", undefined], ["null", null]])(
    "writes every time for %s, which has no identity to remember",
    (_name, error) => {
      const write = vi.fn();
      logOnce(error, write);
      logOnce(error, write);
      expect(write).toHaveBeenCalledTimes(2);
    },
  );
});

describe("toUserError output after the move to lib (ALY-286 AC-04)", () => {
  it.each([
    ["timeout", new RefreshTimeoutError("no answer"), undefined, undefined],
    ["network", new AxiosError("Network Error", "ERR_NETWORK"), undefined, undefined],
    ["session-unconfirmed", answered(503, { code: "AUTH_REFRESH_UNAVAILABLE" }), 503, "AUTH_REFRESH_UNAVAILABLE"],
  ] as const)("%s keeps the exact UserError", async (kind, error, status, code) => {
    const { Logger } = await import("@/services/logger.service");
    vi.spyOn(Logger, "warn").mockImplementation(() => undefined);
    const { toUserError } = await import("../to-user-error");
    expect(toUserError(error)).toEqual({ ...FAILURE_COPY[kind], code, status, isUnexpected: false });
    vi.restoreAllMocks();
  });
});
