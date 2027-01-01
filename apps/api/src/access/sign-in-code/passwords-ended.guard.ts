import { CanActivate, HttpStatus, Injectable } from '@nestjs/common';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { isPasswordsEnded } from '../auth-bridge/auth-bridge.config.js';

export const PASSWORDS_ENDED = 'PASSWORDS_ENDED';

/**
 * Answers 410 on the routes to sign in with, change or recover a password while AUTH_PASSWORDS_ENDED is on. It is the first
 * guard of its route, so nobody has to send a token or a valid body to learn it.
 */
@Injectable()
export class PasswordsEndedGuard implements CanActivate {
  canActivate(): boolean {
    if (!isPasswordsEnded()) return true;
    throw bridgeError(HttpStatus.GONE, PASSWORDS_ENDED, 'Passwords are no longer used. Sign in with a code by email, Google or GitHub.');
  }
}
