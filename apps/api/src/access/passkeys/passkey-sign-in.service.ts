import { HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { AuthenticationService } from '../auth/authentication.service.js';
import type { PasskeySignInDto } from './dto/passkey.dto.js';
import { readPasskeySettings } from './passkey.config.js';
import { PasskeyProofService } from './passkey-proof.service.js';
import { PasskeyRequestsService, logPasskeyDone, logPasskeyRefusal } from './passkey-requests.service.js';

/** Sign-in with a passkey: a complete one, with both factors. It asks the sign-in provider nothing. */
@Injectable()
export class PasskeySignInService {
  constructor(
    private readonly requests: PasskeyRequestsService,
    private readonly proofs: PasskeyProofService,
    private readonly authentication: AuthenticationService,
  ) {}

  availability(): { enabled: boolean } {
    return { enabled: readPasskeySettings() !== null };
  }

  open() {
    return this.requests.openSignIn();
  }

  async verify({ requestId, response, inviteLinkToken }: PasskeySignInDto, correlationId?: string) {
    // Taken before the check, so "Sign out everywhere" during it ends this sign-in too
    const provedAt = Math.floor(Date.now() / 1000);
    const { userId } = await this.proofs.proveSignIn({ requestId, response });
    try {
      const result = await this.authentication.signInWithPasskey(userId, provedAt, correlationId, inviteLinkToken);
      logPasskeyDone('sign_in', userId);
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException) logPasskeyRefusal('sign_in', 'status', userId);
      throw error instanceof HttpException ? error : new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }
}
