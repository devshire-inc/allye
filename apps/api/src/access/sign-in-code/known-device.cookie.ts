import type { CookieOptions, Request, Response } from 'express';
import { readCookie } from '../auth/oauth-bridge/cookie.util.js';
import { KNOWN_DEVICE_TTL_MS } from './known-device.service.js';

export const KNOWN_DEVICE_COOKIE = 'known_device';

const OPTIONS: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/auth', maxAge: KNOWN_DEVICE_TTL_MS };

export function readKnownDevice(req: Request): string | undefined {
  return readCookie(req.headers.cookie, KNOWN_DEVICE_COOKIE);
}

export function setKnownDevice(res: Response, mark: string): void {
  res.cookie(KNOWN_DEVICE_COOKIE, mark, OPTIONS);
}
