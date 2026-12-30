import { LoggerService } from "../../../../common/logging/logger.service.js";
import { SafeFetchError, type SafeFetch } from "../../../../common/security/safe-fetch.js";

jest.mock("../../../../common/security/safe-fetch.js", () => {
  const actual = jest.requireActual("../../../../common/security/safe-fetch.js");
  return { ...actual, createSafeFetch: jest.fn(actual.createSafeFetch) };
});

import * as safeFetchModule from "../../../../common/security/safe-fetch.js";
import {
  GITHUB_MIN_ACCOUNT_AGE_DAYS,
  GITHUB_USER_URL,
  GithubAgeService,
} from "../../../../access/gate/github-age.service.js";

const TOKEN = "gho_SECRET_token_value_123";
const NOW = new Date("2026-10-26T12:00:00.000Z");
const DAY = 86_400_000;

function iso(daysAgo: number, extraMs = 0): string {
  return new Date(NOW.getTime() - daysAgo * DAY + extraMs).toISOString();
}

function build(responder: (url: string, options?: unknown) => Promise<string>) {
  const fetcher = jest.fn(responder) as unknown as jest.MockedFunction<SafeFetch>;
  const service = new GithubAgeService(fetcher, () => NOW);
  return { service, fetcher };
}

const ok = (body: unknown) => async () => JSON.stringify(body);
const call = (service: GithubAgeService, id = "42") =>
  service.isOldEnough({ providerToken: TOKEN, identityProviderId: id });

describe("GithubAgeService (ALY-247.2)", () => {
  let logged: unknown[][];

  beforeEach(() => {
    logged = [];
    for (const m of ["logInfo", "logWarn", "logError", "logDebug"] as const) {
      jest.spyOn(LoggerService, m).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it("uses a 180 day constant", () => {
    expect(GITHUB_MIN_ACCOUNT_AGE_DAYS).toBe(180);
  });

  it("calls exactly the /user endpoint once with the token, redirects off and a 3s cap", async () => {
    const { service, fetcher } = build(ok({ id: 42, created_at: iso(400) }));
    await call(service);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://api.github.com/user");
    expect(GITHUB_USER_URL).toBe("https://api.github.com/user");
    expect(options).toEqual(
      expect.objectContaining({
        followRedirects: false,
        timeoutMs: 3000,
        headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json" },
      }),
    );
  });

  it("builds the default fetcher with a 64KB body cap and a 3s deadline", () => {
    new GithubAgeService();
    expect(safeFetchModule.createSafeFetch).toHaveBeenCalledWith({ maxBytes: 65536, deadlineMs: 3000 });
  });

  it.each([
    ["old account", 400, true],
    ["new account", 10, false],
    ["exactly 180 days", 180, true],
    ["one second short of 180 days", 180, false, 1000],
    ["one second past 180 days", 180, true, -1000],
  ])("%s", async (_n, days, expected, extra = 0) => {
    const { service } = build(ok({ id: 42, created_at: iso(days, extra as number) }));
    expect(await call(service)).toBe(expected);
  });

  it("accepts a string id and compares as strings", async () => {
    const { service } = build(ok({ id: "42", created_at: iso(400) }));
    expect(await call(service, "42")).toBe(true);
  });

  it("returns null on id mismatch (AC-19)", async () => {
    const { service } = build(ok({ id: 43, created_at: iso(400) }));
    expect(await call(service, "42")).toBeNull();
  });

  it.each([
    ["not json", async () => "<html>"],
    ["array", ok([1])],
    ["missing id", ok({ created_at: iso(400) })],
    ["missing created_at", ok({ id: 42 })],
    ["bad created_at", ok({ id: 42, created_at: "yesterday" })],
    ["non-ISO date", ok({ id: 42, created_at: "2020-01-01" })],
    ["future date", ok({ id: 42, created_at: iso(-5) })],
    ["id object", ok({ id: {}, created_at: iso(400) })],
    ["id float", ok({ id: 4.2, created_at: iso(400) })],
  ])("returns null on invalid body: %s", async (_n, responder) => {
    const { service } = build(responder as () => Promise<string>);
    expect(await call(service)).toBeNull();
  });

  it.each([
    ["redirect (3xx)", new SafeFetchError("redirect", "api.github.com")],
    ["403", new SafeFetchError("status", "api.github.com", 403)],
    ["429", new SafeFetchError("status", "api.github.com", 429)],
    ["timeout", new SafeFetchError("timeout")],
    ["oversize", new SafeFetchError("size", "api.github.com")],
    ["network", new SafeFetchError("network")],
    ["unexpected error", new Error("boom")],
  ])("returns null on %s and logs only github.age_lookup_failed", async (_n, err) => {
    const { service } = build(async () => {
      throw err;
    });
    expect(await call(service)).toBeNull();
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).toContain("github.age_lookup_failed");
  });

  it("returns null for an empty token or id without calling GitHub", async () => {
    const { service, fetcher } = build(ok({ id: 42, created_at: iso(400) }));
    expect(await service.isOldEnough({ providerToken: "", identityProviderId: "42" })).toBeNull();
    expect(await service.isOldEnough({ providerToken: TOKEN, identityProviderId: "" })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never puts the token in any log output (failure, mismatch, success)", async () => {
    const failing = build(async () => {
      throw new Error(`failed with Authorization: Bearer ${TOKEN}`);
    });
    await call(failing.service);
    await call(build(ok({ id: 1, created_at: iso(400) })).service);
    await call(build(ok({ id: 42, created_at: iso(400) })).service);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
    expect(JSON.stringify(logged)).not.toContain("SECRET");
  });

  it("never throws (rejecting fetcher yields null, no token in a result)", async () => {
    const { service } = build(async () => {
      throw new SafeFetchError("timeout");
    });
    await expect(call(service)).resolves.toBeNull();
  });
});
