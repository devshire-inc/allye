import type { CookieOptions } from 'express';

/**
 * The browser binding of an OAuth flow (ALY-225 BR-05): an opaque state id, HttpOnly, never readable by the page. Browsers take
 * a `__Host-` cookie only from this host itself, never from another one of the domain; it needs Secure, `Path=/` and no Domain.
 */
export const OB_STATE_COOKIE = '__Host-ob_state';
export const OB_STATE_COOKIE_PATH = '/';

const STATE_TTL_MS = 10 * 60 * 1000;

export function obStateCookieOptions(): CookieOptions {
  return { httpOnly: true, secure: true, sameSite: 'lax', path: OB_STATE_COOKIE_PATH, maxAge: STATE_TTL_MS };
}

/** Same attributes (path, secure, samesite) are needed for a browser to drop the cookie. */
export function obStateClearOptions(): CookieOptions {
  return { httpOnly: true, secure: true, sameSite: 'lax', path: OB_STATE_COOKIE_PATH };
}

/**
 * The single value of cookie `name` in a raw `Cookie` header, or undefined when absent or sent more than once
 * (a duplicate is ambiguous, so it counts as missing). No cookie-parser: the header is read here and nowhere else.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (typeof header !== 'string' || header.length === 0 || header.length > 8192) return undefined;
  const found: string[] = [];
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) found.push(part.slice(index + 1).trim());
  }
  return found.length === 1 && found[0].length > 0 ? found[0] : undefined;
}
