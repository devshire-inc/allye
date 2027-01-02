import { HttpStatus, Injectable, type HttpException } from '@nestjs/common';
import type { Passkey } from '@prisma/client';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { randomBytes } from 'node:crypto';
import { LoggerService } from '../../common/logging/logger.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { requirePasskeySettings } from './passkey.config.js';

export const PASSKEY_REQUEST_TTL_MS = 5 * 60_000;
/** EdDSA, ES256 and RS256. */
export const PASSKEY_ALGORITHMS = [-8, -7, -257];

export type PasskeyPurpose = 'sign_in' | 'confirm' | 'register';
export type PasskeyRefusal = 'request' | 'unknown' | 'owner' | 'proof' | 'counter' | 'status';

/** The signed-in person who confirms, and the start of that sign-in. */
export interface PasskeyCaller {
  userId: string;
  sessionStart: number;
}

export interface OpenedRequest<Options> {
  requestId: string;
  options: Options;
}

interface RequestPayload {
  purpose: PasskeyPurpose;
  challenge: string;
  sessionStart?: number;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{43}$/;

export type PasskeyAction = 'sign_in' | 'confirm' | 'register' | 'rename' | 'remove' | 'admin_reset';

/** `userId` only after a right proof. Never an identifier of a request or a passkey. */
export function logPasskeyRefusal(purpose: PasskeyPurpose, reason: PasskeyRefusal, userId?: string): void {
  LoggerService.logWarn('auth.rejected', { service: 'Passkeys', ...(userId && { user: { id: userId } }), data: { event: 'auth.rejected', method: 'passkey', purpose, reason } });
}

export function logPasskeyDone(action: PasskeyAction, userId: string): void {
  LoggerService.logInfo('auth.passkey', { service: 'Passkeys', user: { id: userId }, data: { event: 'auth.passkey', action, result: 'done' } });
}

/** One answer for every failure, 401 PASSKEY_INVALID: only the log tells which it was, without a person or an identifier. */
export function passkeyInvalid(purpose: PasskeyPurpose, reason: PasskeyRefusal): HttpException {
  logPasskeyRefusal(purpose, reason);
  return bridgeError(HttpStatus.UNAUTHORIZED, 'PASSKEY_INVALID', 'This passkey did not work. Try again or sign in another way.');
}

const known = (passkeys: ReadonlyArray<Pick<Passkey, 'credential_id' | 'transports'>>) =>
  passkeys.map(({ credential_id, transports }) => ({ id: credential_id, transports: transports as AuthenticatorTransport[] }));

/**
 * The questions for a device (WebAuthn options). Each has its own random challenge, sealed in the AuthBridgeStore with its purpose;
 * it lives 5 minutes, and the first use ends it, whatever the result.
 */
@Injectable()
export class PasskeyRequestsService {
  constructor(private readonly store: AuthBridgeStore) {}

  /** The same for everybody: it names no account and no passkey. */
  async openSignIn(): Promise<OpenedRequest<PublicKeyCredentialRequestOptionsJSON>> {
    return this.open({ purpose: 'sign_in' }, undefined, (challenge) => this.proofOptions(challenge));
  }

  /** `passkeys` are those of the caller. */
  async openConfirmation(caller: PasskeyCaller, passkeys: readonly Passkey[]): Promise<OpenedRequest<PublicKeyCredentialRequestOptionsJSON>> {
    return this.open({ purpose: 'confirm', sessionStart: caller.sessionStart }, caller.userId, (challenge) => this.proofOptions(challenge, passkeys));
  }

  /** `passkeys` are those the person already has: a device that holds one of them refuses. */
  async openRegistration(
    person: { id: string; email: string; name: string },
    passkeys: readonly Passkey[],
  ): Promise<OpenedRequest<PublicKeyCredentialCreationOptionsJSON>> {
    const { rpId } = requirePasskeySettings();
    return this.open({ purpose: 'register' }, person.id, (challenge) =>
      generateRegistrationOptions({
        rpName: 'Allye',
        rpID: rpId,
        userID: new Uint8Array(Buffer.from(person.id, 'utf8')),
        userName: person.email,
        userDisplayName: person.name,
        challenge,
        timeout: PASSKEY_REQUEST_TTL_MS,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
        excludeCredentials: known(passkeys),
      }),
    );
  }

  /** Ends the request and returns its challenge. Refused when it is unknown, used or expired, or of another purpose, person or sign-in. */
  async take(purpose: PasskeyPurpose, requestId: unknown, caller?: { userId: string; sessionStart?: number }): Promise<string> {
    const entry = typeof requestId === 'string' && REQUEST_ID.test(requestId) ? await this.store.consume('passkey_challenge', AuthBridgeStore.sha256(requestId)) : null;
    const payload = entry?.payload as RequestPayload | null | undefined;
    const isOwn = entry?.userId === (caller?.userId ?? null) && (purpose !== 'confirm' || payload?.sessionStart === caller?.sessionStart);
    if (payload?.purpose !== purpose || !isOwn) throw passkeyInvalid(purpose, 'request');
    return payload.challenge;
  }

  private proofOptions(challenge: Uint8Array<ArrayBuffer>, passkeys?: readonly Passkey[]) {
    const { rpId } = requirePasskeySettings();
    return generateAuthenticationOptions({
      rpID: rpId,
      challenge,
      timeout: PASSKEY_REQUEST_TTL_MS,
      userVerification: 'required',
      ...(passkeys && { allowCredentials: known(passkeys) }),
    });
  }

  private async open<Options>(
    content: Omit<RequestPayload, 'challenge'>,
    userId: string | undefined,
    optionsFor: (challenge: Uint8Array<ArrayBuffer>) => Promise<Options>,
  ): Promise<OpenedRequest<Options>> {
    const challenge = new Uint8Array(randomBytes(32));
    const options = await optionsFor(challenge);
    const requestId = randomBytes(32).toString('base64url');
    const payload: RequestPayload = { ...content, challenge: Buffer.from(challenge).toString('base64url') };
    await this.store.put({ kind: 'passkey_challenge', id: AuthBridgeStore.sha256(requestId), userId, payload, ttlMs: PASSKEY_REQUEST_TTL_MS });
    return { requestId, options };
  }
}
