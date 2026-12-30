import {
  PAT_LEGACY_DENIED_MESSAGE,
  PAT_LEGACY_LOG_MAX_ENTRIES,
  PAT_LEGACY_LOG_THROTTLE_MS,
  createLegacyUseLogThrottle,
  evaluateLegacyAccess,
} from "../../../../access/pat/pat-legacy.js";

describe("evaluateLegacyAccess", () => {
  const until = new Date("2026-12-01T00:00:00Z");
  const t = until.getTime();

  it("allows before the sunset", () => {
    expect(evaluateLegacyAccess(t - 1, until)).toBe("allowed");
  });

  it("expires at and after the sunset", () => {
    expect(evaluateLegacyAccess(t, until)).toBe("expired");
    expect(evaluateLegacyAccess(t + 1, until)).toBe("expired");
  });

  it("fails closed when the sunset is null or invalid", () => {
    expect(evaluateLegacyAccess(0, null)).toBe("expired");
    expect(evaluateLegacyAccess(0, new Date("nope"))).toBe("expired");
  });

  it("fails closed when now is not finite", () => {
    expect(evaluateLegacyAccess(Number.NaN, until)).toBe("expired");
  });
});

describe("PAT_LEGACY_DENIED_MESSAGE", () => {
  it("is the exact AC-08 text", () => {
    expect(PAT_LEGACY_DENIED_MESSAGE).toBe(
      "This token is a legacy full-access token and its grace period ended. Create a new token with explicit scopes in Settings → Tokens.",
    );
  });
});

describe("createLegacyUseLogThrottle", () => {
  it("logs once per PAT per hour", () => {
    let now = 1_000_000;
    const throttle = createLegacyUseLogThrottle(() => now);
    expect(PAT_LEGACY_LOG_THROTTLE_MS).toBe(3_600_000);
    expect(throttle.shouldLog("a")).toBe(true);
    expect(throttle.shouldLog("a")).toBe(false);
    expect(throttle.shouldLog("b")).toBe(true);
    now += PAT_LEGACY_LOG_THROTTLE_MS - 1;
    expect(throttle.shouldLog("a")).toBe(false);
    now += 1;
    expect(throttle.shouldLog("a")).toBe(true);
    expect(throttle.shouldLog("a")).toBe(false);
  });

  it("evicts expired entries so the map stays bounded", () => {
    let now = 0;
    const throttle = createLegacyUseLogThrottle(() => now);
    for (let i = 0; i < 10; i++) throttle.shouldLog(`p${i}`);
    expect(throttle.size()).toBe(10);
    now += PAT_LEGACY_LOG_THROTTLE_MS;
    throttle.shouldLog("fresh");
    expect(throttle.size()).toBe(1);
  });

  it("never exceeds the cap even with unexpired entries", () => {
    const throttle = createLegacyUseLogThrottle(() => 5);
    for (let i = 0; i < PAT_LEGACY_LOG_MAX_ENTRIES + 50; i++) throttle.shouldLog(`p${i}`);
    expect(throttle.size()).toBeLessThanOrEqual(PAT_LEGACY_LOG_MAX_ENTRIES);
  });
});
