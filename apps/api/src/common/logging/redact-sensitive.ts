import { HttpException } from '@nestjs/common';
import type { Request } from 'express';

export interface LoggedRequest extends Request {
  requestId?: string;
  correlationId?: string;
  user?: { userId?: string; email?: string; tenantId?: string };
}

const redacted = '[REDACTED]';
const sensitiveKeys: Readonly<Record<string, true>> = {
  authorization: true, proxyauthorization: true, cookie: true, setcookie: true, accesstoken: true,
  refreshtoken: true, clientsecret: true, code: true, codeverifier: true, codechallenge: true, token: true,
  tokenhash: true, password: true, confirmpassword: true, newpassword: true, currentpassword: true, secret: true, csrftoken: true, assertion: true,
  clientassertion: true, apikey: true, supabasetoken: true, supabaserefreshtoken: true,
  mfasupabasetoken: true, mfasupabaserefresh: true, hashedtoken: true, emailotp: true, otp: true,
  // ALY-15 AC-21: repository URLs may carry credentials in any form (scp, ssh userinfo, query).
  repositoryurl: true,
  // ALY-193 D-29: hook pairing secrets, as defence in depth (the loggers print body sizes only).
  pairingcode: true, verifier: true, challenge: true,
  // ALY-225 AC-20 / BR-08: auth bridge link tokens, MFA tickets, action links, recipients and OAuth state.
  linktoken: true, invitelinktoken: true, joinpass: true, mfaticket: true, xmfaticket: true, ticket: true, actionlink: true,
  email: true, to: true, obstate: true,
  // ALY-200 AC-03: the Cloudflare edge secret header (also removed from the request before any logger runs).
  // `xallyeedgeauth` is what `X-Allye-Edge-Auth` normalizes to; `xalleyedgeauth` is the literal the spec lists.
  xallyeedgeauth: true, xalleyedgeauth: true,
};

// ALY-91 AC-01/AC-02: header-like keys whose value may hold spaces and `;` (`Bearer x`, `a=b; c=d`):
// redact to the end of the line instead of the first space or `;`.
const lineValueKeys: Readonly<Record<string, true>> = {
  authorization: true, proxyauthorization: true, cookie: true, setcookie: true,
};
// ALY-91 AC-03: a key whose last `_`/`-` separated word is one of these is sensitive (`db_password`,
// `id_token`); `key` only counts after `api`/`private`/`secret` (`x-api-key`, `client_secret_key`).
const sensitiveSuffixes: Readonly<Record<string, true>> = { password: true, secret: true, token: true, apikey: true };
const keyPrefixes: Readonly<Record<string, true>> = { api: true, private: true, secret: true };

function normalizeKey(key: string): string {
  return key.replace(/[_-]/g, '').toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  if (Object.hasOwn(sensitiveKeys, normalizeKey(key))) return true;
  const parts = key.toLowerCase().split(/[_-]+/).filter(Boolean);
  if (parts.length < 2) return false;
  const last = parts[parts.length - 1];
  if (Object.hasOwn(sensitiveSuffixes, last)) return true;
  return last === 'key' && Object.hasOwn(keyPrefixes, parts[parts.length - 2]);
}

function isKeyChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

function isValueEnd(char: string): boolean {
  return char === '&' || char === ';' || /\s/.test(char);
}

/**
 * ALY-30 pre-scan: replaces the value of every `key=value` pair whose key is sensitive, anywhere in the
 * string. Single left-to-right pass; each key run is read once and never rescanned (linear time).
 */
function redactPairs(input: string): string {
  const length = input.length;
  let out = '';
  let copied = 0;
  let i = 0;
  while (i < length) {
    if (!isKeyChar(input.charCodeAt(i))) { i++; continue; }
    let end = i + 1;
    while (end < length && isKeyChar(input.charCodeAt(end))) end++;
    if (end >= length || input[end] !== '=') { i = end; continue; }
    const rawKey = input.slice(i, end);
    const sensitive = isSensitiveKey(rawKey);
    const start = end + 1;
    if (!sensitive) { i = start; continue; }
    let valueEnd: number;
    const quote = input[start];
    if (quote === '"' || quote === "'") {
      let close = -1;
      for (let j = start + 1; j < length; j++) {
        const c = input[j];
        if (c === '\\') { j++; continue; }
        if (c === quote) { close = j; break; }
      }
      valueEnd = close === -1 ? length : close;
      out += input.slice(copied, start + 1) + redacted;
      copied = valueEnd;
      i = close === -1 ? length : close + 1;
      continue;
    }
    valueEnd = start;
    if (Object.hasOwn(lineValueKeys, normalizeKey(rawKey))) {
      while (valueEnd < length && input[valueEnd] !== '\n' && input[valueEnd] !== '\r') valueEnd++;
    } else {
      while (valueEnd < length && !isValueEnd(input[valueEnd])) valueEnd++;
    }
    if (valueEnd > start) {
      out += input.slice(copied, start) + redacted;
      copied = valueEnd;
    }
    i = valueEnd;
  }
  return copied === 0 && out === '' ? input : out + input.slice(copied);
}

export function redactSensitive(value: unknown): unknown {
  const visited = new WeakSet<object>();
  function visit(input: unknown, depth: number): unknown {
    if (depth > 12) return redacted;
    if (input instanceof Error) return { category: input instanceof HttpException ? 'HttpException' : 'Error' };
    if (typeof input === 'string') {
      const text = redactPairs(input);
      if (/^(?:https?:\/\/|\/)/i.test(text)) {
        try {
          const url = new URL(text, 'https://redaction.invalid');
          url.username = '';
          url.password = '';
          url.hash = '';
          for (const key of [...url.searchParams.keys()]) {
            if (isSensitiveKey(key)) url.searchParams.set(key, redacted);
          }
          return text.startsWith('/') ? url.pathname + url.search : url.href;
        } catch { return redacted; }
      }
      if (/^[^\s=&]+=\S*$/.test(text)) {
        const form = new URLSearchParams(text);
        for (const key of [...form.keys()]) {
          if (isSensitiveKey(key)) form.set(key, redacted);
        }
        return form.toString();
      }
      return text;
    }
    if (input === null || typeof input !== 'object') return input;
    if (visited.has(input)) return '[Circular]';
    visited.add(input);
    if (Array.isArray(input)) return input.map(item => visit(item, depth + 1));
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, field] of Object.entries(input)) {
      result[key] = isSensitiveKey(key) ? redacted : visit(field, depth + 1);
    }
    return result;
  }
  return visit(value, 0);
}

const AT = /@|%40/gi;
/** Two or more labels, never ending in a hyphen: `example.com`, `exemplo.com.br`. */
const DOMAIN = /[\p{L}\p{M}\p{N}]+(?:-+[\p{L}\p{M}\p{N}]+)*(?:\.[\p{L}\p{M}\p{N}]+(?:-+[\p{L}\p{M}\p{N}]+)*)+/uy;
const LOCAL_END = /[\s<>()[\]{},;:"\\/=&?|]/;
const WORD = /[\p{L}\p{N}]/u;

/** Length of the domain that starts at `from`, 0 without one. `8.11.3` is a version: the last label starts with letters. */
function domainLength(text: string, from: number): number {
  DOMAIN.lastIndex = from;
  const labels = DOMAIN.exec(text)?.[0].split('.') ?? [];
  while (labels.length > 1 && !/^\p{L}[\p{L}\p{M}]/u.test(labels[labels.length - 1])) labels.pop();
  return labels.length > 1 ? labels.join('.').length : 0;
}

/** Replaces every e-mail address of a text and keeps the rest. Each character is read a fixed number of times. */
function maskEmailsInText(text: string): string {
  let out = '';
  let copied = 0;
  let previousAt = 0;
  for (const match of text.matchAll(AT)) {
    const afterAt = match.index + match[0].length;
    const length = domainLength(text, afterAt);
    if (length > 0) {
      let start = match.index;
      while (start > previousAt) {
        const char = text[start - 1];
        // An apostrophe belongs to the address inside a word (o'brien), else it is a quotation mark
        if (LOCAL_END.test(char) || (char === "'" && !(start - 1 > previousAt && WORD.test(text[start - 2])))) break;
        start--;
      }
      if (start < match.index) {
        out += text.slice(copied, start) + redacted;
        copied = afterAt + length;
      }
    }
    previousAt = Math.max(afterAt, copied);
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * A copy of a log line without e-mail addresses (ALY-337 BR-05), for LoggerService. Unlike redactSensitive it keeps
 * everything else, also the text and stack of an error. The input is never changed.
 */
export function maskEmails<T>(value: T): T {
  const copies = new WeakMap<object, unknown>();
  function visit(input: unknown): unknown {
    if (typeof input === 'string') return maskEmailsInText(input);
    if (input === null || typeof input !== 'object' || input instanceof Date || ArrayBuffer.isView(input)) return input;
    const known = copies.get(input);
    if (known !== undefined) return known;
    if (!(input instanceof Error) && typeof (input as { toJSON?: unknown }).toJSON === 'function') {
      copies.set(input, '[Circular]');
      const written = (input as { toJSON(): unknown }).toJSON();
      const masked = written === input ? '[Circular]' : visit(written);
      copies.set(input, masked);
      return masked;
    }
    if (input instanceof Map) return new Map([...input].map(([key, item]) => [visit(key), visit(item)]));
    if (input instanceof Set) return new Set([...input].map(visit));
    const copy = Array.isArray(input) ? [] : Object.create(Object.getPrototypeOf(input));
    copies.set(input, copy);
    // Message, stack and cause of an error are own properties that are not enumerable; the copy keeps them that way
    for (const key of input instanceof Error ? Object.getOwnPropertyNames(input) : Object.keys(input)) {
      Object.defineProperty(copy, maskEmailsInText(key), {
        value: visit((input as Record<string, unknown>)[key]),
        enumerable: Object.prototype.propertyIsEnumerable.call(input, key),
        configurable: true,
        writable: true,
      });
    }
    return copy;
  }
  return visit(value) as T;
}

const KB_PATH = /^\/(?:api\/)?kb(?:\/|$)/i;

type PathLike = { path?: string; url?: string; originalUrl?: string };

/** Pathname of a raw URL or request target: handles origin-form and absolute-form (`http://h/p?q`). */
function pathnameOfUrl(url: string | undefined): string {
  const raw = url ?? '';
  if (raw.startsWith('/')) return raw.split(/[?#]/, 1)[0];
  try {
    return new URL(raw).pathname;
  } catch {
    return raw.split(/[?#]/, 1)[0];
  }
}

/**
 * Pathname of a request as Express routes it: `req.path` (parsed with parseurl, so an absolute-form
 * request line `GET http://h/api/kb/spaces?q=x` yields `/api/kb/spaces`), else parsed from the URL.
 */
function requestPathname(request: PathLike): string {
  return typeof request.path === 'string' && request.path ? request.path : pathnameOfUrl(request.originalUrl ?? request.url);
}

/**
 * Knowledge base requests (`/kb` or `/api/kb` as a path SEGMENT, query excluded). Their query strings,
 * paths and bodies can carry page titles, heading paths, filenames and slugs (ALY-42 AC-35, NFR-03),
 * so the shared loggers use the route template and never the raw URL, query or body for them.
 * Accepts a URL or a pathname.
 */
export function isKbPath(url?: string): boolean {
  return KB_PATH.test(pathnameOfUrl(url));
}

/** Same test on a request object, from the Express-parsed pathname (absolute-form safe). */
export function isKbRequest(request: PathLike): boolean {
  return KB_PATH.test(requestPathname(request));
}

const LIVE_REQUESTS_PATH = /^\/(?:api\/)?live\/(?:requests|push)(?:\/|$)/i;
const LIVE_PUSH_PATH = /^\/(?:api\/)?live\/push(?:\/|$)/i;

/**
 * Live request routes (`/live/requests...`, ALY-268 D-18, AC-24) and, since ALY-274 AC-16, the Live push routes
 * (`/live/push...`): their bodies carry permission phrases, question texts, the decision nonce and typed answers, or the push
 * endpoint and its keys. Body capture is OFF: loggers print the route template and the body size only, never
 * body, params or query, even if the shared logging later changes. An error tracker must use this same predicate.
 */
export function isLiveRequestsRequest(request: PathLike): boolean {
  return LIVE_REQUESTS_PATH.test(requestPathname(request));
}

const KB_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Same alphabet as the kb short id (D-29): 56 characters, no 0 O o 1 l I (a test pins it to SHORT_ID_ALPHABET).
const KB_SHORT_ID = /^[2-9A-HJ-NP-Za-kmnp-z]{10}$/;
const KB_SMALL_INT = /^\d{1,9}$/;

/** Route params of a kb request: only values shaped like an id are kept, anything else is omitted. */
export function kbSafeParams(params: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (params === null || typeof params !== 'object') return out;
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    const keep =
      typeof value === 'string' &&
      (KB_UUID.test(value) || KB_SHORT_ID.test(value) || KB_SMALL_INT.test(value) || value === '~me');
    out[key] = keep ? (value as string) : '[omitted]';
  }
  return out;
}

/**
 * Request fields a logger may print next to the path: body size and params, plus the redacted query
 * for ordinary routes. OAuth routes print none; kb routes print id-shaped params and no query.
 */
export function requestLogDetails(
  request: PathLike & { params?: unknown; query?: unknown },
  path: string,
  bodyBytes: number,
): Record<string, unknown> {
  if (path.startsWith('/oauth/')) return {};
  if (isLiveRequestsRequest(request)) return { bodyBytes };
  if (isKbRequest(request)) return { bodyBytes, params: kbSafeParams(request.params) };
  return { bodyBytes, params: redactSensitive(request.params), query: redactSensitive(request.query) };
}

export function safeRequestPath(request: PathLike & { baseUrl?: string; route?: { path?: unknown } }): string {
  const path = (request.url ?? '').split(/[?#]/, 1)[0];
  if (typeof request.route?.path !== 'string' && isKbRequest(request)) return '/api/kb/[unmatched]';
  if (typeof request.route?.path !== 'string' && isLiveRequestsRequest(request)) {
    return LIVE_PUSH_PATH.test(requestPathname(request)) ? '/api/live/push/[unmatched]' : '/api/live/requests/[unmatched]';
  }
  if (path.startsWith('/oauth/v2/') || path === '/oauth/v2') {
    if (/^\/oauth\/v2\/(authorize|token|register|jwks|revoke|introspect)$/.test(path)) return path;
    if (path.startsWith('/oauth/v2/interactions/')) return '/oauth/v2/interactions/:uid';
    if (path.startsWith('/oauth/v2/authorize/')) return '/oauth/v2/authorize/:uid';
    return '/oauth/v2/[unmatched]';
  }
  return typeof request.route?.path === 'string' ? (request.baseUrl ?? '') + request.route.path : path;
}

export function safeExceptionDetails(exception: unknown) {
  return { message: 'Request failed', name: exception instanceof HttpException ? 'HttpException' : 'Error', status: exception instanceof HttpException ? exception.getStatus() : 500 };
}
