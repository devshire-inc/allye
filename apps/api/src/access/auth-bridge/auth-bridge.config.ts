// Without a ConfigService the flag is read from process.env (same names, same defaults).
import type { ConfigService } from '@nestjs/config';

function flag(config: Pick<ConfigService, 'get'> | undefined, name: string, fallback: boolean): boolean {
  const raw = config ? config.get<string | boolean | undefined>(name) : process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

const OFF_VALUES = new Set(['false', '0', 'no', 'off']);

/**
 * AUTH_OWN_MAIL_ENABLED: our own mailer sends auth mail. Default ON. Only an explicit
 * false-like value ("false", "0", "no", "off", case-insensitive, trimmed) turns it OFF;
 * unset, empty, true-likes and any unrecognised value (typos) resolve to the default (ON).
 */
export function isOwnMailEnabled(config?: Pick<ConfigService, 'get'>): boolean {
  const raw = config ? config.get<string | boolean | undefined>('AUTH_OWN_MAIL_ENABLED') : process.env.AUTH_OWN_MAIL_ENABLED;
  if (raw === undefined || raw === null) return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

/** AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: the legacy token paths still answer. Default false; only "true" turns them on. */
export function isLegacyEnabled(config?: Pick<ConfigService, 'get'>): boolean {
  return flag(config, 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED', false);
}

/**
 * AUTH_PASSWORDS_ENDED: no route takes or stores a password any more. Default false; only "true" turns it on. Always read from
 * process.env, so that guards, services and the checks of a body never disagree.
 */
export function isPasswordsEnded(): boolean {
  return flag(undefined, 'AUTH_PASSWORDS_ENDED', false);
}

/** The legacy paths take provider tokens, and one of those may come from a password: refuse to start with both settings on. */
export function assertPasswordsCanEnd(): void {
  if (isPasswordsEnded() && isLegacyEnabled()) {
    throw new Error('AUTH_PASSWORDS_ENDED needs AUTH_LEGACY_SUPABASE_TOKENS_ENABLED to be off.');
  }
}

const DEFAULT_UNKNOWN_ADDRESS_CODES = 200;

/**
 * AUTH_CODE_UNKNOWN_PER_HOUR: sign-in codes an hour for all addresses without an account together. An integer >= 0 (0 sends
 * none); anything else is the default, 200.
 */
export function unknownAddressCodeLimit(config: Pick<ConfigService, 'get'>): number {
  const text = String(config.get<unknown>('AUTH_CODE_UNKNOWN_PER_HOUR') ?? '').trim();
  return /^\d{1,9}$/.test(text) ? Number(text) : DEFAULT_UNKNOWN_ADDRESS_CODES;
}
