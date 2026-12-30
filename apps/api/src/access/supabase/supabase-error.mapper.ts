import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { LoggerService } from '../../common/logging/logger.service.js';

/**
 * Maps a GoTrue 429 (provider rate limit) to the specific AUTH_PROVIDER_RATE_LIMITED error and writes the
 * `gotrue_429` event (ALY-226 AC-05). `operation` is a fixed method name; the event never carries an e-mail,
 * IP or any other identity. Returns null for anything else. Never throws.
 */
export function mapGoTrueError(error: unknown, operation: string): AuthBoundaryError | null {
  try {
    if (typeof error !== 'object' || error === null || Reflect.get(error, 'status') !== 429) return null;
    LoggerService.logWarn('gotrue_429', {
      service: 'SupabaseService',
      method: operation,
      data: { event: 'gotrue_429', endpoint: operation },
    });
    return new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED');
  } catch {
    return null;
  }
}
