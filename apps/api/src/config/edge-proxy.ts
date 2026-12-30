import { createHash, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { isPublicIp } from "../common/client-ip/is-public-ip.js";

/**
 * ALY-200: the real client IP behind Cloudflare, trusted per request through a shared secret.
 *
 * Cloudflare adds `X-Allye-Edge-Auth` (a Transform Rule) and `CF-Connecting-IP`. The secret proves that the
 * request came through that rule: only a request carrying a configured secret may override `req.ip`.
 */
export const EDGE_PROXY_SECRET_SETTING = "EDGE_PROXY_SECRET";
export const EDGE_AUTH_HEADER = "x-allye-edge-auth";
export const EDGE_CLIENT_IP_HEADER = "cf-connecting-ip";
export const EDGE_WARN_INTERVAL_MS = 60_000;

const CF_RAY_HEADER = "cf-ray";
const MIN_SECRET_LENGTH = 32;
const MAX_SECRETS = 2;
const MAX_IP_LENGTH = 45;

export type EdgeProxyWarnEvent = "edge_cf_ip_invalid" | "edge_secret_mismatch";
/** Receives the event name only, never a header value or a secret. */
export type EdgeProxyWarn = (event: EdgeProxyWarnEvent) => void;

export interface EdgeProxyOptions {
  readonly secrets: readonly string[];
  readonly warn: EdgeProxyWarn;
  readonly now?: () => number;
}

/**
 * Parses `EDGE_PROXY_SECRET`: unset or blank disables the override; otherwise one or two comma-separated
 * values (two only during a rotation), each trimmed and at least 32 characters. Anything else throws an error
 * that names the setting and never a value.
 */
export function parseEdgeProxySecrets(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const values = raw.split(",").map((value) => value.trim());
  if (values.length > MAX_SECRETS || values.some((value) => value.length < MIN_SECRET_LENGTH)) {
    throw new Error(
      `${EDGE_PROXY_SECRET_SETTING} must be one or two comma-separated values of at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  return values;
}

/** Startup warning when the override is on but `TRUST_PROXY_HOPS` is not 1 (AC-17); no values. */
export function edgeProxyStartupWarning(secrets: readonly string[], hops: number): string | null {
  if (secrets.length === 0 || hops === 1) return null;
  return `${EDGE_PROXY_SECRET_SETTING} is set but TRUST_PROXY_HOPS is not 1; behind Cloudflare and the Railway edge TRUST_PROXY_HOPS must stay 1`;
}

const documentationRanges = new BlockList();
documentationRanges.addSubnet("192.0.2.0", 24, "ipv4");
documentationRanges.addSubnet("198.51.100.0", 24, "ipv4");
documentationRanges.addSubnet("203.0.113.0", 24, "ipv4");
documentationRanges.addSubnet("2001:db8::", 32, "ipv6");
documentationRanges.addSubnet("3fff::", 20, "ipv6");

/** Exactly one public, non-documentation IPv4 or IPv6 address (no list, zone id, whitespace or hostname). */
function isSingleRoutableIp(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_IP_LENGTH) return false;
  const family = isIP(value);
  if (family === 0 || !isPublicIp(value)) return false;
  return !documentationRanges.check(value, family === 4 ? "ipv4" : "ipv6");
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Printable ASCII only, 1..16 KB: anything else cannot be a configured secret and is treated as absent. */
const HEADER_SHAPE = /^[\x21-\x7e]{1,16384}$/;

/** Number of pairs named `name` in rawHeaders (case-insensitive). Used before removal: node joins duplicates. */
function countRawHeader(rawHeaders: unknown, name: string): number {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const candidate = rawHeaders[index];
    if (typeof candidate === "string" && candidate.toLowerCase() === name) count++;
  }
  return count;
}

/** Removes every pair named `name` from rawHeaders in place (names sit at even indexes). */
function removeRawHeader(rawHeaders: unknown, name: string): void {
  if (!Array.isArray(rawHeaders)) return;
  let index = 0;
  while (index < rawHeaders.length) {
    const candidate = rawHeaders[index];
    if (typeof candidate === "string" && candidate.toLowerCase() === name) {
      rawHeaders.splice(index, 2);
    } else {
      index += 2;
    }
  }
}

/**
 * Express middleware registered right after `applyTrustProxy` and before the client-IP middleware. It never
 * throws and always calls `next()`: the edge header is removed from `req.headers` and `req.rawHeaders` on
 * every path, then `req.ip` is overridden on the request instance only when a configured secret matches and
 * `CF-Connecting-IP` is one valid public address. No I/O; one SHA-256 and one timingSafeEqual per secret.
 */
export function createEdgeProxyMiddleware(options: EdgeProxyOptions) {
  const secretDigests = options.secrets.map(sha256);
  const now = options.now ?? Date.now;
  const lastWarnAt = new Map<EdgeProxyWarnEvent, number>();

  const emit = (event: EdgeProxyWarnEvent): void => {
    try {
      const current = now();
      const last = lastWarnAt.get(event);
      if (last !== undefined && current - last < EDGE_WARN_INTERVAL_MS) return;
      lastWarnAt.set(event, current);
      options.warn(event);
    } catch {
      // A failing warn sink must never fail a request.
    }
  };

  const matches = (candidate: unknown): boolean => {
    if (typeof candidate !== "string" || !HEADER_SHAPE.test(candidate)) return false;
    const digest = sha256(candidate);
    let matched = false;
    for (const secretDigest of secretDigests) {
      if (timingSafeEqual(digest, secretDigest)) matched = true;
    }
    return matched;
  };

  return (req: Request, _res: Response, next: NextFunction): void => {
    let presented: unknown;
    let cfIp: unknown;
    let cfCount = 0;
    let proxied = false;
    const headers = req.headers as Record<string, unknown>;
    const rawHeaders = (req as { rawHeaders?: unknown }).rawHeaders;
    try {
      const duplicated = countRawHeader(rawHeaders, EDGE_AUTH_HEADER) > 1;
      presented = duplicated ? undefined : headers[EDGE_AUTH_HEADER];
      cfIp = headers[EDGE_CLIENT_IP_HEADER];
      cfCount = countRawHeader(rawHeaders, EDGE_CLIENT_IP_HEADER);
      proxied = cfIp !== undefined || headers[CF_RAY_HEADER] !== undefined;
    } catch {
      presented = undefined;
      cfIp = undefined;
      proxied = false;
    }
    // Remove first, each store on its own: nothing that follows may see the header, whatever the input.
    try {
      delete headers[EDGE_AUTH_HEADER];
    } catch {
      // keep going: rawHeaders must still be cleaned
    }
    try {
      removeRawHeader(rawHeaders, EDGE_AUTH_HEADER);
    } catch {
      // keep going
    }
    try {
      if (matches(presented)) {
        if (cfCount <= 1 && isSingleRoutableIp(cfIp)) {
          Object.defineProperty(req, "ip", { value: cfIp, configurable: true, enumerable: true });
        } else {
          emit("edge_cf_ip_invalid");
        }
      } else if (proxied) {
        emit("edge_secret_mismatch");
      }
    } catch {
      // Hostile input is handled as absent: keep the hops-resolved req.ip.
    }
    next();
  };
}
