import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * The only outbound-fetch helper for URLs derived from user input or from a
 * third-party response (ALY-96, BR-02). It resolves DNS once per hop, rejects
 * the hop unless every returned address is public, then connects only to the
 * validated addresses. Failures carry a `kind`, never a URL, address or status
 * in the message.
 */

export type SafeFetchErrorKind =
  | "blocked"
  | "dns"
  | "network"
  | "status"
  | "redirect"
  | "timeout"
  | "size"
  | "encoding";

export class SafeFetchError extends Error {
  constructor(
    public readonly kind: SafeFetchErrorKind,
    public readonly host?: string,
    public readonly status?: number,
  ) {
    super(`safe_fetch.${kind}`);
    this.name = "SafeFetchError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type SafeFetchLookup = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>;

export interface SafeFetchOptions {
  /** Resolver, called once per hop. Defaults to `dns.lookup(host, { all: true })`. */
  lookup?: SafeFetchLookup;
  /** Denied ranges. Defaults to the production list of D-01. */
  blockList?: BlockList;
  /** Whole-fetch deadline and upper bound for a per-call timeout. */
  deadlineMs?: number;
  maxBytes?: number;
  httpAgent?: http.Agent;
  httpsAgent?: https.Agent;
}

export interface SafeFetchCallOptions {
  /** Per-call timeout, capped at the factory `deadlineMs`. */
  timeoutMs?: number;
  /** When false any redirect response fails the fetch. Default true. */
  followRedirects?: boolean;
  /**
   * Extra request headers, sent on the first hop only (never on a redirect
   * hop). Only `Authorization` and `Accept` are honored; every other name is
   * ignored so callers cannot change the pinned transport headers.
   */
  headers?: { Authorization?: string; Accept?: string };
}

export type SafeFetch = (
  url: string,
  options?: SafeFetchCallOptions,
) => Promise<string>;

export const SAFE_FETCH_DEFAULT_DEADLINE_MS = 30_000;
export const SAFE_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const SAFE_FETCH_MAX_REDIRECTS = 3;
const MAX_HEADER_SIZE = 16 * 1024;
const USER_AGENT = "Allye-SafeFetch/1.0";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const SAFE_FETCH_DENIED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// IPv6 is an allow-list (global unicast 2000::/3); these carve-outs are denied.
export const SAFE_FETCH_DENIED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

export function createDefaultBlockList(): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of SAFE_FETCH_DENIED_IPV4) list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of SAFE_FETCH_DENIED_IPV6) list.addSubnet(net, prefix, "ipv6");
  return list;
}

const IPV6_ALLOWED = (() => {
  const list = new BlockList();
  list.addSubnet("2000::", 3, "ipv6");
  return list;
})();

/** Expands an IPv6 literal into eight 16-bit groups, or null when malformed. */
function expandIPv6(address: string): number[] | null {
  if (address.includes("%")) return null;
  let text = address;
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    if (isIP(tail[1]) !== 4) return null;
    const o = tail[1].split(".").map(Number);
    text =
      text.slice(0, -tail[1].length) +
      ((o[0] << 8) | o[1]).toString(16) +
      ":" +
      ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...head,
    ...(halves.length === 2 ? Array(missing).fill("0") : []),
    ...rest,
  ];
  const out = groups.map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

/** True only when `address` is a public IP under the given deny list. */
export function isPublicAddress(
  address: string,
  blockList: BlockList = DEFAULT_BLOCK_LIST,
): boolean {
  const family = isIP(address);
  if (family === 4) return !blockList.check(address, "ipv4");
  if (family !== 6) return false;
  const groups = expandIPv6(address);
  if (!groups) return false;
  const mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const v4 = [
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    ].join(".");
    return !blockList.check(v4, "ipv4");
  }
  const canonical = groups.map((g) => g.toString(16)).join(":");
  return (
    IPV6_ALLOWED.check(canonical, "ipv6") && !blockList.check(canonical, "ipv6")
  );
}

const DEFAULT_BLOCK_LIST = createDefaultBlockList();

const defaultLookup: SafeFetchLookup = (hostname) =>
  dns.promises.lookup(hostname, { all: true });

export function createPinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const wanted = options?.family === 4 || options?.family === 6 ? options.family : 0;
    const list = addresses
      .filter((a) => !wanted || a.family === wanted)
      .map((a) => ({ address: a.address, family: a.family }));
    if (list.length === 0) {
      const err = Object.assign(new Error("no pinned address"), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      callback(err, "", 4);
      return;
    }
    // Node 22 enables autoSelectFamily, which asks for every address.
    if (options?.all) {
      (callback as unknown as (e: null, a: typeof list) => void)(null, list);
      return;
    }
    callback(null, list[0].address, list[0].family);
  };
}

interface HopResult {
  status: number;
  location?: string;
  body?: string;
}

export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  const lookup = options.lookup ?? defaultLookup;
  const blockList = options.blockList ?? DEFAULT_BLOCK_LIST;
  const deadlineMs = options.deadlineMs ?? SAFE_FETCH_DEFAULT_DEADLINE_MS;
  const maxBytes = options.maxBytes ?? SAFE_FETCH_MAX_BYTES;
  const httpAgent = options.httpAgent ?? new http.Agent({ keepAlive: false });
  const httpsAgent = options.httpsAgent ?? new https.Agent({ keepAlive: false });

  async function validate(
    rawUrl: string,
  ): Promise<{ url: URL; host: string; addresses: ResolvedAddress[] }> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new SafeFetchError("blocked");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      !host ||
      host.includes("%")
    ) {
      throw new SafeFetchError("blocked", host || undefined);
    }
    let resolved: { address: string; family: number }[];
    if (isIP(host)) {
      resolved = [{ address: host, family: isIP(host) }];
    } else {
      try {
        resolved = await lookup(host);
      } catch {
        throw new SafeFetchError("dns", host);
      }
    }
    if (!resolved || resolved.length === 0) throw new SafeFetchError("dns", host);
    if (resolved.some((a) => !isPublicAddress(a.address, blockList))) {
      throw new SafeFetchError("blocked", host);
    }
    return {
      url,
      host,
      addresses: resolved.map((a) => ({
        address: a.address,
        family: isIP(a.address) as 4 | 6,
      })),
    };
  }

  function requestHop(
    target: { url: URL; host: string; addresses: ResolvedAddress[] },
    extraHeaders: Record<string, string>,
    state: { req?: http.ClientRequest; res?: http.IncomingMessage; done: boolean },
  ): Promise<HopResult> {
    return new Promise<HopResult>((resolve, reject) => {
      const { url } = target;
      const secure = url.protocol === "https:";
      const req = (secure ? https : http).request({
        protocol: url.protocol,
        host: target.host,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "*/*",
          ...extraHeaders,
          "Accept-Encoding": "identity",
        },
        agent: secure ? httpsAgent : httpAgent,
        lookup: createPinnedLookup(target.addresses),
        maxHeaderSize: MAX_HEADER_SIZE,
      });
      state.req = req;
      const fail = (err: SafeFetchError) => {
        // Reject first: destroying may synchronously emit a network error.
        reject(err);
        req.destroy();
        state.res?.destroy();
      };
      req.on("error", () => reject(new SafeFetchError("network", target.host)));
      req.on("response", (res) => {
        state.res = res;
        const status = res.statusCode ?? 0;
        const encoding = String(res.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        if (encoding && encoding !== "identity") {
          fail(new SafeFetchError("encoding", target.host));
          return;
        }
        if (REDIRECT_STATUSES.has(status)) {
          const location = res.headers.location;
          res.destroy();
          req.destroy();
          resolve({ status, location });
          return;
        }
        if (status < 200 || status > 299) {
          fail(new SafeFetchError("status", target.host, status));
          return;
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          fail(new SafeFetchError("size", target.host));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            chunks.length = 0;
            fail(new SafeFetchError("size", target.host));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", () => reject(new SafeFetchError("network", target.host)));
        res.on("aborted", () =>
          reject(new SafeFetchError("network", target.host)),
        );
      });
      req.end();
    });
  }

  return (rawUrl, callOptions = {}) => {
    const requested = callOptions.timeoutMs ?? deadlineMs;
    const effective = Math.min(requested, deadlineMs);
    const followRedirects = callOptions.followRedirects !== false;
    const firstHopHeaders: Record<string, string> = {};
    if (typeof callOptions.headers?.Authorization === "string") {
      firstHopHeaders.Authorization = callOptions.headers.Authorization;
    }
    if (typeof callOptions.headers?.Accept === "string") {
      firstHopHeaders.Accept = callOptions.headers.Accept;
    }
    const state: {
      req?: http.ClientRequest;
      res?: http.IncomingMessage;
      done: boolean;
    } = { done: false };

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.done = true;
        state.req?.destroy();
        state.res?.destroy();
        reject(new SafeFetchError("timeout"));
      }, effective);
      const settle = (fn: () => void) => {
        if (state.done) return;
        state.done = true;
        clearTimeout(timer);
        fn();
      };

      (async () => {
        let current = rawUrl;
        for (let hop = 0; ; hop++) {
          const target = await validate(current);
          if (state.done) return;
          const result = await requestHop(
            target,
            hop === 0 ? firstHopHeaders : {},
            state,
          );
          if (state.done) return;
          if (result.body !== undefined) {
            settle(() => resolve(result.body as string));
            return;
          }
          if (!followRedirects || hop >= SAFE_FETCH_MAX_REDIRECTS) {
            throw new SafeFetchError("redirect", target.host);
          }
          if (!result.location) throw new SafeFetchError("redirect", target.host);
          let next: URL;
          try {
            next = new URL(result.location, target.url);
          } catch {
            throw new SafeFetchError("redirect", target.host);
          }
          if (target.url.protocol === "https:" && next.protocol === "http:") {
            throw new SafeFetchError("redirect", target.host);
          }
          current = next.toString();
        }
      })().catch((err: unknown) => {
        state.req?.destroy();
        state.res?.destroy();
        settle(() =>
          reject(err instanceof SafeFetchError ? err : new SafeFetchError("network")),
        );
      });
    });
  };
}

export const safeFetch: SafeFetch = createSafeFetch();
