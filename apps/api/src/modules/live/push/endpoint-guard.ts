import * as crypto from "node:crypto";
import * as dns from "node:dns";
import * as net from "node:net";
import { LiveRequestError } from "../requests/requests.errors.js";

/**
 * Push subscription validation (ALY-268.9, AC-22, D-10). Pure functions plus an injectable DNS resolver: no I/O of its own.
 *
 * The endpoint is a URL the server will POST to, so it is an SSRF vector: https only, a host on the allow-list of the browsers'
 * push services (exact host or a whole-label suffix), no userinfo, port 443 only, no fragment, a length cap, and every address
 * the host resolves to must be public. Every failure is the same coded error (`invalid_subscription`), never an echo of the input.
 */
export const PUSH_ENDPOINT_MAX_LENGTH = 2048;
export const PUSH_MAX_SUBSCRIPTIONS_PER_USER = 10;
export const PUSH_P256DH_BYTES = 65;
export const PUSH_AUTH_BYTES = 16;

/** Exact hosts. */
export const PUSH_ALLOWED_HOSTS: readonly string[] = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
/** `*.suffix`: one or more whole labels before the suffix (the dot is part of the match, so `evilpush.apple.com` never matches). */
export const PUSH_ALLOWED_SUFFIXES: readonly string[] = ["push.apple.com", "notify.windows.com"];

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type PushResolver = (host: string) => Promise<ResolvedAddress[]>;

/** Production resolver: the system resolver, all records, nothing reordered. */
export const systemPushResolver: PushResolver = async (host) => {
  const records = await dns.promises.lookup(host, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

function invalid(): never {
  throw new LiveRequestError("invalid_subscription");
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split(".").every((label) => LABEL.test(label));
}

export function isAllowedPushHost(host: string): boolean {
  if (!isValidHostname(host)) return false;
  if (PUSH_ALLOWED_HOSTS.includes(host)) return true;
  return PUSH_ALLOWED_SUFFIXES.some((suffix) => host.length > suffix.length + 1 && host.endsWith(`.${suffix}`));
}

/**
 * Syntactic check of the endpoint. Returns the normalised URL (lowercase host, IDNA applied by the WHATWG parser, no default
 * port) that is stored and used for sending. Throws invalid_subscription.
 */
export function normalizePushEndpoint(raw: unknown, options: { allowListed?: boolean } = {}): URL {
  const allowListed = options.allowListed !== false;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > PUSH_ENDPOINT_MAX_LENGTH) invalid();
  // Printable ASCII only: no whitespace, control characters, backslashes or non-ASCII before the parser can "fix" them.
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes("\\")) invalid();
  const match = /^https:\/\/([^/?#]*)([^#]*)$/i.exec(raw);
  if (!match) invalid(); // wrong scheme, or a fragment
  const authority = match[1];
  if (authority.includes("@")) invalid(); // userinfo, even an empty one
  const portMatch = /:([^:]*)$/.exec(authority);
  if (portMatch && !authority.endsWith("]") && portMatch[1] !== "443") invalid(); // only an explicit 443
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid();
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "" || url.port !== "") invalid();
  if (url.hostname.endsWith(".") || net.isIP(url.hostname) !== 0 || url.hostname.startsWith("[")) invalid();
  if (allowListed && !isAllowedPushHost(url.hostname)) invalid();
  return url;
}

function decodeBase64Url(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const buffer = Buffer.from(value, "base64url");
  // Canonical form only (no stray bits): re-encoding must give the same text.
  return buffer.toString("base64url") === value ? buffer : null;
}

/** p256dh: 65-byte uncompressed P-256 point on the curve; auth: 16 bytes. */
export function validatePushKeys(keys: unknown): { p256dh: string; auth: string } {
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) invalid();
  const { p256dh, auth } = keys as Record<string, unknown>;
  const point = decodeBase64Url(p256dh);
  const secret = decodeBase64Url(auth);
  if (point === null || secret === null || point.length !== PUSH_P256DH_BYTES || point[0] !== 0x04 || secret.length !== PUSH_AUTH_BYTES) invalid();
  try {
    crypto.ECDH.convertKey(point, "prime256v1", undefined, undefined, "uncompressed");
  } catch {
    invalid(); // not a point of the curve: the library could never encrypt to it
  }
  return { p256dh: p256dh as string, auth: auth as string };
}

/** The synchronous part of AC-22 (everything but DNS and the per-user count). */
export function validatePushSubscriptionShape(input: unknown): { endpoint: string; host: string; keys: { p256dh: string; auth: string } } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid();
  const body = input as Record<string, unknown>;
  const url = normalizePushEndpoint(body.endpoint);
  return { endpoint: url.href, host: url.hostname, keys: validatePushKeys(body.keys) };
}

// ---- IP classification -------------------------------------------------------------------------------------------------------

function parseIPv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : null;
}

function parseIPv6(text: string): number[] | null {
  let value = text;
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  if (!net.isIPv6(value)) return null;
  let tail: number[] = [];
  const lastColon = value.lastIndexOf(":");
  if (value.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(value.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    value = `${value.slice(0, lastColon + 1)}0:0`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const rest = halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":")) : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length === 2) {
    groups[6] = tail[0];
    groups[7] = tail[1];
  }
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

function isForbiddenIPv4(b: number[]): boolean {
  const [a, c] = b;
  if (a === 0 || a === 10 || a === 127) return true; // this network, private, loopback
  if (a === 100 && c >= 64 && c <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && c === 254) return true; // link-local
  if (a === 172 && c >= 16 && c <= 31) return true; // private
  if (a === 192 && c === 0 && (b[2] === 0 || b[2] === 2)) return true; // 192.0.0.0/24 and 192.0.2.0/24
  if (a === 192 && c === 88 && b[2] === 99) return true; // 6to4 relay anycast
  if (a === 192 && c === 168) return true; // private
  if (a === 198 && (c === 18 || c === 19)) return true; // benchmarking
  if (a === 198 && c === 51 && b[2] === 100) return true; // documentation
  if (a === 203 && c === 0 && b[2] === 113) return true; // documentation
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

/** True when the address must never be connected to: not a global unicast address (or not an IP at all). */
export function isForbiddenAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return isForbiddenIPv4(v4);
  const b = parseIPv6(address);
  if (!b) return true; // not an address: refuse
  const embedded = (): number[] => b.slice(12, 16);
  const zeros = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible, includes :: and ::1): judged by the embedded IPv4 / refused.
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return isForbiddenIPv4(embedded());
  if (zeros(0, 12)) return true;
  // 64:ff9b::/96 NAT64: judged by the embedded IPv4; 64:ff9b:1::/48 local-use NAT64: refused.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zeros(4, 12)) return isForbiddenIPv4(embedded());
    return true;
  }
  // Only global unicast 2000::/3 can be a public push service; everything else (ULA fc00::/7, link-local fe80::/10, site-local,
  // multicast ff00::/8, discard 100::/64, unspecified, loopback ...) is refused by this one rule.
  if ((b[0] & 0xe0) !== 0x20) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] < 0x02) return true; // 2001::/23 protocol assignments (Teredo, ORCHID ...)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x02) return true; // 2002::/16 6to4
  return false;
}

/** The IPv4 text of a mapped address (so a socket can use it), or the address as it is. */
export function connectableAddress(address: string): ResolvedAddress {
  const b = parseIPv6(address);
  if (b && b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return { address: b.slice(12, 16).join("."), family: 4 };
  return { address, family: net.isIPv6(address) ? 6 : 4 };
}

/**
 * Resolves the host and refuses it when there is no record or when ANY record is not a public address (a host that answers with a
 * public and a private record is refused too: the connection must never be able to pick the private one). Returns the address
 * to connect to; the caller pins the connection to it (see PushService.pinnedAgent) so a second answer cannot differ.
 */
export async function resolvePublicAddress(host: string, resolver: PushResolver): Promise<ResolvedAddress> {
  let records: ResolvedAddress[];
  try {
    records = await resolver(host);
  } catch {
    return invalid();
  }
  if (!Array.isArray(records) || records.length === 0) return invalid();
  for (const record of records) if (typeof record?.address !== "string" || isForbiddenAddress(record.address)) invalid();
  return connectableAddress(records[0].address);
}
