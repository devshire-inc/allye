import { HttpStatus } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { isLegacyEnabled, isOwnMailEnabled } from '../auth-bridge/auth-bridge.config.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';

export interface PasskeySettings {
  /** The host that a passkey belongs to; part of every stored passkey and of every check. */
  rpId: string;
  /** The only origin a proof may come from. */
  origin: string;
}

/**
 * PASSKEY_RP_ID: the exact host of FRONTEND_URL. Null while it is empty: then passkeys are off and count for nothing. Always read
 * from process.env, so that guards and services never disagree. Any other value throws: with a parent domain one environment
 * could use the passkeys of another.
 */
export function readPasskeySettings(): PasskeySettings | null {
  const rpId = process.env.PASSKEY_RP_ID ?? '';
  if (rpId.trim() === '') return null;
  const address = process.env.FRONTEND_URL ?? '';
  const web = URL.canParse(address) ? new URL(address) : null;
  if (web?.hostname !== rpId) throw new Error('PASSKEY_RP_ID must be exactly the host of FRONTEND_URL, or empty.');
  const isLocal = rpId === 'localhost' && process.env.NODE_ENV !== 'production';
  if (web.protocol !== 'https:' && !(isLocal && web.protocol === 'http:')) {
    throw new Error('PASSKEY_RP_ID needs an https address in FRONTEND_URL; http works only for localhost outside production.');
  }
  return { rpId, origin: web.origin };
}

/**
 * Stops the start on a wrong setting. On the legacy paths a provider token could add an authenticator app without the second step
 * that a passkey stands for.
 */
export function assertPasskeysCanStart(): void {
  if (!readPasskeySettings()) return;
  if (isLegacyEnabled()) throw new Error('PASSKEY_RP_ID needs AUTH_LEGACY_SUPABASE_TOKENS_ENABLED to be off.');
  if (!isOwnMailEnabled()) {
    LoggerService.logWarn('passkey_notice_unavailable', { data: { event: 'passkey_notice_unavailable', setting: 'AUTH_OWN_MAIL_ENABLED' } });
  }
}

/** For the passkey routes: 404 PASSKEYS_DISABLED while passkeys are off. */
export function requirePasskeySettings(): PasskeySettings {
  const settings = readPasskeySettings();
  if (!settings) throw bridgeError(HttpStatus.NOT_FOUND, 'PASSKEYS_DISABLED', 'Passkeys are not available on this server.');
  return settings;
}
