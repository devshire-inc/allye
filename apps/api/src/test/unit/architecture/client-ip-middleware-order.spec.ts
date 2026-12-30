import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * ALY-226 BR-03 / ALY-200 AC-12, BR-10: the client-IP store is populated by one middleware registered
 * right after the edge middleware, which itself follows applyTrustProxy. req.ip (hop-count resolved, or the
 * edge-secret override) is what reaches the Supabase sb-forwarded-for header, the throttler and the DCR
 * limiter. Moving or removing a line would silently change which address is trusted, so the order of
 * main.ts is pinned here.
 */
describe("client IP middleware registration (ALY-226 BR-03, ALY-200 AC-12)", () => {
  const main = readFileSync(join(__dirname, "../../../main.ts"), "utf8");
  const EDGE_ANCHOR = "app.use(createEdgeProxyMiddleware(";

  it("registers createClientIpMiddleware after applyTrustProxy and before every other middleware", () => {
    const trust = main.indexOf("applyTrustProxy(app");
    const clientIp = main.indexOf("app.use(createClientIpMiddleware())");
    const firstOther = main.indexOf("app.use(createRequestStartedAtMiddleware())");

    expect(trust).toBeGreaterThan(-1);
    expect(clientIp).toBeGreaterThan(trust);
    expect(firstOther).toBeGreaterThan(clientIp);
  });

  it("registers the edge middleware exactly once, between trust proxy and the client-IP middleware", () => {
    const occurrences = main.split(EDGE_ANCHOR).length - 1;
    const trust = main.indexOf("applyTrustProxy(app");
    const edge = main.indexOf(EDGE_ANCHOR);
    const clientIp = main.indexOf("app.use(createClientIpMiddleware())");
    const requestStartedAt = main.indexOf("app.use(createRequestStartedAtMiddleware())");

    expect(occurrences).toBe(1);
    expect(trust).toBeGreaterThan(-1);
    expect(edge).toBeGreaterThan(trust);
    expect(clientIp).toBeGreaterThan(edge);
    expect(requestStartedAt).toBeGreaterThan(clientIp);
  });

  it("registers the edge middleware before the OAuth DCR mount", () => {
    const edge = main.indexOf(EDGE_ANCHOR);
    const dcrMount = main.indexOf("mountDcrLimits(app.getHttpAdapter()");

    expect(edge).toBeGreaterThan(-1);
    expect(dcrMount).toBeGreaterThan(edge);
  });

  it("registers the edge middleware on one line with the configured secrets", () => {
    const line = main.split("\n").find((candidate) => candidate.includes(EDGE_ANCHOR)) ?? "";

    expect(line.trimStart().startsWith(EDGE_ANCHOR)).toBe(true);
    expect(line).toContain("env.EDGE_PROXY_SECRET");
  });

  it("logs the edge startup warning through LoggerService before the edge middleware serves requests (AC-14, AC-15, AC-17)", () => {
    expect(startupWarningPinHolds(main)).toBe(true);
  });

  it("passes the edge middleware warn events to LoggerService as the event name only (AC-14, AC-15)", () => {
    expect(edgeRegistrationPinHolds(main)).toBe(true);
  });

  describe("the edge logging pins reject broken variants of main.ts", () => {
    const mutate = (from: string, to: string): string => {
      expect(main).toContain(from);
      const mutated = main.replace(from, to);
      expect(mutated).not.toBe(main);
      return mutated;
    };
    const STARTUP_CALL = "if (edgeStartupWarning) LoggerService.logWarn(edgeStartupWarning);";
    const WARN_CALLBACK = "warn: (event) => LoggerService.logWarn(event)";

    it.each([
      ["startup warn call removed", () => mutate(STARTUP_CALL, "")],
      ["startup warn call unguarded", () => mutate(STARTUP_CALL, "LoggerService.logWarn(edgeStartupWarning);")],
      ["startup warn call with an extra argument", () => mutate("logWarn(edgeStartupWarning);", "logWarn(edgeStartupWarning, env);")],
      ["startup warn computed from other arguments", () => mutate("edgeProxyStartupWarning(env.EDGE_PROXY_SECRET, env.TRUST_PROXY_HOPS)", "edgeProxyStartupWarning(undefined, env.TRUST_PROXY_HOPS)")],
      ["startup warn call moved after the edge registration", () => mutate(STARTUP_CALL, "").replace("app.use(createClientIpMiddleware());", `${STARTUP_CALL}\n  app.use(createClientIpMiddleware());`)],
    ])("startup pin rejects: %s", (_name, build) => {
      expect(startupWarningPinHolds(build())).toBe(false);
    });

    it.each([
      ["warn callback replaced by a no-op", () => mutate(WARN_CALLBACK, "warn: () => undefined")],
      ["warn callback removed", () => mutate(`, ${WARN_CALLBACK}`, "")],
      ["warn callback with extra arguments", () => mutate(WARN_CALLBACK, "warn: (event) => LoggerService.logWarn(event, process.env)")],
      ["warn callback logging a different value", () => mutate(WARN_CALLBACK, "warn: (event) => LoggerService.logWarn(`${event}`)")],
      ["secrets dropped from the registration", () => mutate("secrets: env.EDGE_PROXY_SECRET", "secrets: undefined")],
    ])("registration pin rejects: %s", (_name, build) => {
      expect(edgeRegistrationPinHolds(build())).toBe(false);
    });
  });
});

/**
 * ALY-200 AC-17: the startup warning is computed from the configured secret and hop count, then logged through
 * LoggerService under a truthiness guard, on the line right after it is computed, and before the edge middleware
 * is registered (so before the first request). Pure over the source text so the spec can feed it broken variants.
 */
function startupWarningPinHolds(source: string): boolean {
  const call =
    /const (\w+) = edgeProxyStartupWarning\(env\.EDGE_PROXY_SECRET, env\.TRUST_PROXY_HOPS\);\n\s*if \(\1\) LoggerService\.logWarn\(\1\);/.exec(
      source,
    );
  if (!call) return false;
  const registration = source.indexOf("app.use(createEdgeProxyMiddleware(");
  return registration > -1 && call.index < registration;
}

/**
 * ALY-200 AC-14, AC-15: the edge registration is one line, receives the configured secrets and forwards the
 * middleware warn event name (and nothing else, no header values) to LoggerService.
 */
function edgeRegistrationPinHolds(source: string): boolean {
  const line = source.split("\n").find((candidate) => candidate.includes("app.use(createEdgeProxyMiddleware(")) ?? "";
  return (
    line.includes("secrets: env.EDGE_PROXY_SECRET") &&
    /warn: \(event\) => LoggerService\.logWarn\(event\) \}\)\);$/.test(line.trimEnd())
  );
}
