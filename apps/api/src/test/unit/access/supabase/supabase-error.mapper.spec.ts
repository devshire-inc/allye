jest.mock("../../../../common/logging/logger.service.js", () => ({
  LoggerService: { logInfo: jest.fn(), logWarn: jest.fn(), logError: jest.fn() },
}));

import { mapGoTrueError } from "../../../../access/supabase/supabase-error.mapper.js";
import { AuthBoundaryError } from "../../../../common/http/auth-boundary-error.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";

describe("mapGoTrueError (ALY-226 AC-05)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("maps a 429 to AUTH_PROVIDER_RATE_LIMITED and logs gotrue_429 with the operation only", () => {
    const error = { status: 429, message: "email rate limit for a@b.test from 203.0.113.9", code: "over_request_rate_limit" };
    const mapped = mapGoTrueError(error, "signInWithPassword");

    expect(mapped).toBeInstanceOf(AuthBoundaryError);
    expect(mapped?.getStatus()).toBe(429);
    expect(mapped?.getResponse()).toMatchObject({ code: "AUTH_PROVIDER_RATE_LIMITED" });
    expect(LoggerService.logWarn).toHaveBeenCalledTimes(1);
    const [message, context] = (LoggerService.logWarn as jest.Mock).mock.calls[0];
    expect(message).toBe("gotrue_429");
    expect(JSON.stringify(context)).toContain("signInWithPassword");
    expect(JSON.stringify(context)).toContain("gotrue_429");
    expect(JSON.stringify([message, context])).not.toMatch(/a@b\.test|203\.0\.113\.9/);
  });

  it.each([
    ["non-429 status", { status: 500, message: "boom" }],
    ["string status", { status: "429" }],
    ["no status", { message: "x" }],
    ["plain Error", new Error("x")],
    ["string", "429"],
    ["null", null],
    ["undefined", undefined],
  ])("returns null and does not log for %s", (_name, error) => {
    expect(mapGoTrueError(error, "signUp")).toBeNull();
    expect(LoggerService.logWarn).not.toHaveBeenCalled();
  });
});
