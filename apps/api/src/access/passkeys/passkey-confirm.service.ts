import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { AuthenticationService, type ConfirmingCaller } from '../auth/authentication.service.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { PasskeyProofService, type DeviceAnswer } from './passkey-proof.service.js';
import { PasskeyRequestsService, logPasskeyDone, logPasskeyRefusal } from './passkey-requests.service.js';
import { PasskeysRepository } from './passkeys.repository.js';

const ROUTE = 'POST /api/auth/passkeys/confirm';

export const passkeyNotFound = () => bridgeError(HttpStatus.NOT_FOUND, 'PASSKEY_NOT_FOUND', 'This passkey was not found.');

/** Confirms a sensitive action of a signed-in person with one of their passkeys. It asks the sign-in provider nothing. */
@Injectable()
export class PasskeyConfirmService {
  constructor(
    private readonly requests: PasskeyRequestsService,
    private readonly proofs: PasskeyProofService,
    private readonly passkeys: PasskeysRepository,
    private readonly authentication: AuthenticationService,
  ) {}

  async open(caller: ConfirmingCaller) {
    this.authentication.assertWebSession(caller, `${ROUTE}/options`);
    const passkeys = await this.passkeys.listOf(caller.userId);
    if (passkeys.length === 0) throw passkeyNotFound();
    return this.requests.openConfirmation(caller, passkeys);
  }

  async verify(caller: ConfirmingCaller, { requestId, response }: DeviceAnswer): Promise<{ accessToken: string; refreshToken: string }> {
    this.authentication.assertWebSession(caller, `${ROUTE}/verify`);
    const provedAt = Math.floor(Date.now() / 1000);
    await this.proofs.proveConfirmation(caller, { requestId, response });
    try {
      const tokens = await this.authentication.renewAfterPasskey(caller, provedAt);
      logPasskeyDone('confirm', caller.userId);
      return tokens;
    } catch (error) {
      if (error instanceof UnauthorizedException) logPasskeyRefusal('confirm', 'status', caller.userId);
      throw error instanceof HttpException ? error : new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }
}
