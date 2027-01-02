import { CanActivate, Injectable } from '@nestjs/common';
import { requirePasskeySettings } from './passkey.config.js';

/** Answers 404 PASSKEYS_DISABLED while passkeys are off. The first guard of its routes, so nobody has to sign in or send a valid body to learn it. */
@Injectable()
export class PasskeysOnGuard implements CanActivate {
  canActivate(): boolean {
    requirePasskeySettings();
    return true;
  }
}
