import type { NestExpressApplication } from "@nestjs/platform-express";

const TRUST_PROXY_HOPS_SETTING = "TRUST_PROXY_HOPS";

/**
 * `TRUST_PROXY_HOPS` (ALY-192 D-11): how many proxies in front of the API append to X-Forwarded-For
 * (1 behind the Railway edge, 0 locally). Count only
 * proxies that no caller can go around. Behind Cloudflare the real client IP comes from the edge secret middleware
 * (`EDGE_PROXY_SECRET`, see edge-proxy.ts), per request. Unset or blank is 0. Anything but a non-negative
 * integer stops startup; the error names the setting, never its value.
 */
export function parseTrustProxyHops(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") return 0;
  const hops = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(hops)) {
    throw new Error(`${TRUST_PROXY_HOPS_SETTING} must be an integer >= 0`);
  }
  return hops;
}

/**
 * Sets Express `trust proxy` to the hop count, so `req.ip` is the address that many hops from the right
 * of X-Forwarded-For. Always a number: Express reads a string as an address list, and `true` would trust
 * the client-supplied left-most entry. Call right after NestFactory.create, before any middleware.
 */
export function applyTrustProxy(app: NestExpressApplication, hops: number): void {
  app.set("trust proxy", hops);
}
