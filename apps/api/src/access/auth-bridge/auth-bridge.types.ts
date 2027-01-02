import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { isPasswordsEnded } from './auth-bridge.config.js';

/** Kinds of link our own mailer sends (ALY-225 BR-02, D-03). */
export type LinkType = 'invite' | 'signup' | 'recovery' | 'access';

/** Every kind of row the AuthBridgeStore holds (`auth_bridge_entry.kind`, named CHECK in the migration). */
export type BridgeKind =
  | 'link_invite'
  | 'link_signup'
  | 'link_recovery'
  | 'link_access'
  | 'mfa_ticket'
  | 'oauth_state'
  | 'oauth_code'
  | 'mail_cap'
  | 'mfa_lock'
  | 'social_intent'
  | 'sign_in_code'
  | 'confirm_code'
  | 'code_limit'
  | 'passkey_challenge';

export const BRIDGE_KINDS: readonly BridgeKind[] = [
  'link_invite',
  'link_signup',
  'link_recovery',
  'link_access',
  'mfa_ticket',
  'oauth_state',
  'oauth_code',
  'mail_cap',
  'mfa_lock',
  'social_intent',
  'sign_in_code',
  'confirm_code',
  'code_limit',
  'passkey_challenge',
];

export const LINK_KINDS: readonly BridgeKind[] = ['link_invite', 'link_signup', 'link_recovery', 'link_access'];

export const LINK_TYPES: readonly LinkType[] = ['invite', 'signup', 'recovery', 'access'];

export type MailCapScope = 'neutral' | 'invite';

export interface PutEntry {
  kind: BridgeKind;
  id: string;
  userId?: string;
  /** Sealed with EncryptionService before it is stored; a Buffer round-trips as a Buffer, an object as an object. */
  payload?: Buffer | object;
  ttlMs: number;
}

export interface StoredEntry {
  kind: BridgeKind;
  id: string;
  userId: string | null;
  payload: Buffer | object | null;
  attempts: number;
  expiresAt: Date;
}

export const AUTH_BRIDGE_UNAVAILABLE = 'AUTH_BRIDGE_UNAVAILABLE';

/** 503 with body `{ code: 'AUTH_BRIDGE_UNAVAILABLE' }`: the store failed, the check fails closed (AC-21). */
export function authBridgeUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: HttpStatus.SERVICE_UNAVAILABLE,
    code: AUTH_BRIDGE_UNAVAILABLE,
    message: 'Authentication service temporarily unavailable. Try again shortly.',
  });
}

export const MAIL_RATE_LIMITED = 'MAIL_RATE_LIMITED';

/** Invite flows answer 429 MAIL_RATE_LIMITED when a mail cap is hit (AC-17); neutral flows drop silently instead. */
export function throwMailRateLimited(): never {
  throw new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code: MAIL_RATE_LIMITED,
      message: 'Too many emails were requested for this address or organization. Try again later.',
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

export const LINK_EXPIRED_MESSAGE =
  'This link has expired. Request a new one from the login page (Forgot password) or ask your admin to resend the invite.';
const LINK_EXPIRED_WITHOUT_PASSWORD_MESSAGE = 'This link has expired. Ask your admin to resend the invite, or sign in with a code by email.';
export const LINK_USED_MESSAGE = 'This link was already used. Request a new one if you still need it.';
export const LINK_INVALID_TYPE_MESSAGE = 'This link cannot be used here.';

/** "15 minutes", "1 hour" or "2 hours 30 minutes" until `end`, rounded up to a whole minute. */
export function timeLeftText(end: Date): string {
  // `end` is on the clock of the database: up to a second of difference must not add a minute
  const minutes = Math.max(1, Math.ceil((end.getTime() - Date.now() - 1000) / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours > 0 && `${hours} hour${hours === 1 ? '' : 's'}`, rest > 0 && `${rest} minute${rest === 1 ? '' : 's'}`].filter(Boolean).join(' ');
}

export function mfaLockedMessage(end: Date): string {
  return `Too many wrong codes. Try again in ${timeLeftText(end)}.`;
}

/** HttpException with the `{ statusCode, code, message }` body shape of the auth bridge errors. */
export function bridgeError(status: HttpStatus, code: string, message: string): HttpException {
  // No text sends people to a password once passwords ended; read here because the setting is not loaded yet at import
  const text = message === LINK_EXPIRED_MESSAGE && isPasswordsEnded() ? LINK_EXPIRED_WITHOUT_PASSWORD_MESSAGE : message;
  return new HttpException({ statusCode: status, code, message: text }, status);
}
