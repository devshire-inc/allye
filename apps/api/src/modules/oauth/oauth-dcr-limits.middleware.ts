import { isIPv6 } from 'node:net';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { LoggerService } from '../../common/logging/logger.service.js';

// Dynamic client registration limits (ALY-98 D-04, AC-06). The provider is mounted outside Nest, so the Nest
// throttler never sees POST /oauth/v2/register. In memory. This module reads no configuration module so the compiled test fixture can use it.

export const DCR_REGISTER_PATH = '/oauth/v2/register';
export const DEFAULT_DCR_MAX_PER_HOUR_PER_IP = 20;
export const DEFAULT_DCR_MAX_BODY_BYTES = 10_240;

const WINDOW_MS = 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
export const DCR_MAX_TRACKED_SOURCES = 100_000;
const MAX_TRACKED_SOURCES = DCR_MAX_TRACKED_SOURCES;

export interface DcrLimits {
  /** Registrations (accepted or rejected) per source per hour; 0 disables the limit. */
  maxPerHourPerIp: number;
  /** Maximum registration body, in streamed bytes. */
  maxBodyBytes: number;
}

export interface DcrLimitsMiddleware extends RequestHandler {
  /** Forget every counter (test fixtures call this between cases). */
  reset(): void;
}

function parseNonNegativeInteger(raw: string | undefined, fallback: number, name: string): number {
  const value = raw?.trim() ?? '';
  if (value === '') return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be an integer >= 0`);
  return parsed;
}

/** Reads OAUTH_DCR_MAX_PER_HOUR_PER_IP (default 20, 0 disables) and OAUTH_DCR_MAX_BODY_BYTES (default 10240, > 0). */
export function parseDcrLimits(source: Record<string, string | undefined>): DcrLimits {
  const maxBodyBytes = parseNonNegativeInteger(source.OAUTH_DCR_MAX_BODY_BYTES, DEFAULT_DCR_MAX_BODY_BYTES, 'OAUTH_DCR_MAX_BODY_BYTES');
  if (maxBodyBytes < 1) throw new Error('OAUTH_DCR_MAX_BODY_BYTES must be an integer >= 1');
  return {
    maxPerHourPerIp: parseNonNegativeInteger(source.OAUTH_DCR_MAX_PER_HOUR_PER_IP, DEFAULT_DCR_MAX_PER_HOUR_PER_IP, 'OAUTH_DCR_MAX_PER_HOUR_PER_IP'),
    maxBodyBytes,
  };
}

function expandIpv6(address: string): string[] | undefined {
  const bare = address.split('%', 1)[0].toLowerCase();
  const [head, tail, ...rest] = bare.split('::');
  if (rest.length > 0) return undefined;
  const groups = (part: string | undefined) => (part ? part.split(':') : []);
  const first = groups(head);
  const last = groups(tail);
  if (tail === undefined) return first.length === 8 ? first : undefined;
  const missing = 8 - first.length - last.length;
  if (missing < 1) return undefined;
  return [...first, ...Array<string>(missing).fill('0'), ...last];
}

/** Bucket key of a client address: IPv4 as is (also IPv4-mapped IPv6), IPv6 by its /64 prefix. */
export function dcrSourceKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip;
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  return `${groups.slice(0, 4).map(group => group.padStart(4, '0')).join(':')}::/64`;
}

// oidc-provider matches the route case-insensitively and tolerates repeated or trailing slashes, so the
// limiter folds the path the same way: /oauth/v2/REGISTER and //oauth/v2//register/ are the same route.
// `req.path` comes from the parser that the router uses, so a full address or a backslash in the request line
// cannot name a route that the limiter does not see. The limiters are mounted without a path.
function foldedPath(req: Request): string {
  return req.path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
}

function isRegisterPath(req: Request): boolean {
  return foldedPath(req) === DCR_REGISTER_PATH;
}

export function createDcrLimitsMiddleware(limits: DcrLimits, now: () => number = Date.now): DcrLimitsMiddleware {
  const windows = new Map<string, { startedAt: number; count: number }>();
  let nextSweepAt = 0;

  function sweep(at: number): void {
    if (at < nextSweepAt) return;
    nextSweepAt = at + SWEEP_EVERY_MS;
    for (const [key, window] of windows) if (at - window.startedAt >= WINDOW_MS) windows.delete(key);
  }

  // Full of live windows (address spray): evict the oldest down to 90% in one batch, so the O(n) work is
  // amortised over many requests instead of repeated on every one.
  function enforceCap(): void {
    if (windows.size < MAX_TRACKED_SOURCES) return;
    const target = Math.floor(MAX_TRACKED_SOURCES * 0.9);
    for (const key of windows.keys()) {
      if (windows.size <= target) break;
      windows.delete(key);
    }
  }

  /** Counts this attempt; returns the Retry-After seconds when the source is over the limit. */
  function overLimit(req: Request): number | undefined {
    if (limits.maxPerHourPerIp === 0) return undefined;
    const at = now();
    sweep(at);
    const key = dcrSourceKey(req.ip);
    let window = windows.get(key);
    if (!window || at - window.startedAt >= WINDOW_MS) {
      enforceCap();
      window = { startedAt: at, count: 0 };
      windows.set(key, window);
    }
    window.count += 1;
    if (window.count <= limits.maxPerHourPerIp) return undefined;
    return Math.max(1, Math.ceil((window.startedAt + WINDOW_MS - at) / 1000));
  }

  function tooLarge(req: Request, res: Response): void {
    res.setHeader('Connection', 'close');
    res.status(413).json({ error: 'invalid_request', error_description: 'registration request body is too large' });
    res.once('finish', () => req.destroy());
  }

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !isRegisterPath(req)) { next(); return; }

    const retryAfter = overLimit(req);
    if (retryAfter !== undefined) {
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Connection', 'close');
      res.status(429).json({ error: 'too_many_requests', error_description: 'too many client registrations from this source' });
      res.once('finish', () => req.destroy());
      return;
    }

    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > limits.maxBodyBytes) { tooLarge(req, res); return; }

    // Count the streamed bytes (a chunked body has no Content-Length), stop reading at the cap, then hand the
    // buffered body to the provider, which reads req.body when the stream is already consumed.
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
      action();
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      received += buffer.length;
      if (received > limits.maxBodyBytes) { finish(() => tooLarge(req, res)); return; }
      chunks.push(buffer);
    };
    const onEnd = () => finish(() => {
      (req as Request & { body?: unknown }).body = Buffer.concat(chunks, received);
      next();
    });
    const onError = () => finish(() => { /* the client went away: nothing to answer */ });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  };

  return Object.assign(middleware, { reset: () => { windows.clear(); nextSweepAt = 0; } });
}

export interface MountDcrLimitsOptions {
  limits: DcrLimits;
  isProduction: boolean;
  trustProxyHops: number;
  warn?: (message: string) => void;
}

/** Mounts the limits on the Express app. Call it BEFORE mounting the provider. */
export function mountDcrLimits(app: Express, options: MountDcrLimitsOptions): DcrLimitsMiddleware {
  if (options.isProduction && options.trustProxyHops === 0) {
    (options.warn ?? ((message: string) => LoggerService.logWarn(message)))(
      'TRUST_PROXY_HOPS is 0 in production: every client shares one dynamic registration bucket (req.ip is the proxy); set the number of proxies in front of the API',
    );
  }
  const middleware = createDcrLimitsMiddleware(options.limits);
  app.use(middleware);
  return middleware;
}

// The same kind of limit for the other two public routes of the provider, per minute, in memory. /authorize is
// opened by a person's browser; /token is called by the servers of hosted AI tools for many people, so it gets more.
export const AUTHORIZE_MAX_PER_MINUTE_PER_IP = 60;
export const TOKEN_MAX_PER_MINUTE_PER_IP = 600;

const AUTHORIZE_PATH = '/oauth/v2/authorize';
const TOKEN_PATH = '/oauth/v2/token';
const MINUTE_MS = 60 * 1000;

export function mountAuthorizeTokenLimits(app: Express, now: () => number = Date.now): void {
  const windows = new Map<string, { startedAt: number; count: number }>();
  let nextSweepAt = 0;

  app.use((req: Request, res: Response, next: NextFunction) => {
    const path = foldedPath(req);
    // The resume step of a sign-in is /authorize/:uid, so it counts as /authorize.
    const limit = path === TOKEN_PATH ? TOKEN_MAX_PER_MINUTE_PER_IP
      : path === AUTHORIZE_PATH || path.startsWith(`${AUTHORIZE_PATH}/`) ? AUTHORIZE_MAX_PER_MINUTE_PER_IP
      : undefined;
    if (limit === undefined || req.method === 'OPTIONS') { next(); return; }

    const at = now();
    if (at >= nextSweepAt) {
      nextSweepAt = at + MINUTE_MS;
      for (const [key, window] of windows) if (at - window.startedAt >= MINUTE_MS) windows.delete(key);
    }
    const key = `${path === TOKEN_PATH ? 'token' : 'authorize'} ${dcrSourceKey(req.ip)}`;
    let window = windows.get(key);
    if (!window || at - window.startedAt >= MINUTE_MS) {
      // Address spray: drop the oldest entry, so the memory stays bounded.
      if (windows.size >= MAX_TRACKED_SOURCES) windows.delete(windows.keys().next().value!);
      window = { startedAt: at, count: 0 };
      windows.set(key, window);
    }
    window.count += 1;
    if (window.count <= limit) { next(); return; }

    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((window.startedAt + MINUTE_MS - at) / 1000))));
    res.setHeader('Connection', 'close');
    res.status(429).json({ error: 'too_many_requests', error_description: 'too many requests from this source' });
    res.once('finish', () => req.destroy());
  });
}
