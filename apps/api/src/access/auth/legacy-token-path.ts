import { HttpException, HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { LoggerService } from '../../common/logging/logger.service.js';
import { isLegacyEnabled } from '../auth-bridge/auth-bridge.config.js';

export const LEGACY_AUTH_DISABLED = 'LEGACY_AUTH_DISABLED';
export const LEGACY_AUTH_DISABLED_MESSAGE = 'This link is no longer valid. Request a new one.';

/**
 * Gate for the legacy Supabase-token bodies (ALY-225 BR-07, AC-19, AC-23). Flag off: 410 LEGACY_AUTH_DISABLED.
 * Flag on: a structured `legacy_token_path_hit` event with the path name only (no identity, no token).
 */
export type LegacyTokenPath =
  | 'login'
  | 'mfa-setup-session'
  | 'mfa-complete'
  | 'mfa-sudo-verify'
  | 'social-login';

/** The structured `legacy_token_path_hit` event: path name only, never an identity or a token (AC-23). */
export function logLegacyPathHit(path: LegacyTokenPath): void {
  LoggerService.logInfo('legacy_token_path_hit', { data: { event: 'legacy_token_path_hit', path } });
}

export function assertLegacyPath(path: LegacyTokenPath, config?: Pick<ConfigService, 'get'>): void {
  if (!isLegacyEnabled(config)) {
    throw new HttpException(
      { statusCode: HttpStatus.GONE, code: LEGACY_AUTH_DISABLED, message: LEGACY_AUTH_DISABLED_MESSAGE },
      HttpStatus.GONE,
    );
  }
  logLegacyPathHit(path);
}
