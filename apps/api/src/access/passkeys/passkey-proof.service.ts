import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Passkey, Prisma } from '@prisma/client';
import { verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@simplewebauthn/server';
import { decodeAttestationObject } from '@simplewebauthn/server/helpers';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { requirePasskeySettings } from './passkey.config.js';
import { PASSKEY_ALGORITHMS, PasskeyRequestsService, passkeyInvalid, type PasskeyCaller, type PasskeyPurpose, type PasskeyRefusal } from './passkey-requests.service.js';
import { PasskeysRepository } from './passkeys.repository.js';

/** What the web app sends after the device answered: nothing of it is trusted. */
export interface DeviceAnswer {
  requestId?: unknown;
  response?: unknown;
}

export interface ProvedPasskey {
  passkeyId: string;
  userId: string;
}

/** What is stored of a new passkey, without its person and name. */
export type NewPasskey = Pick<Prisma.PasskeyUncheckedCreateInput, 'rp_id' | 'credential_id' | 'public_key' | 'counter' | 'device_type' | 'backed_up'> & { transports: string[] };

/** An identifier has at most 1023 bytes. */
const MAX_ID_CHARS = 1364;
/** More than any device sends without an attestation. */
const MAX_PART_CHARS = 8192;
const TRANSPORTS: ReadonlySet<unknown> = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const COUNTER_WENT_BACK = /^Response counter value /;

const handleOf = (userId: string) => Buffer.from(userId, 'utf8').toString('base64url');
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isPart = (value: unknown, max = MAX_PART_CHARS): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);

/** Whether a page inside a page of another address asked. Call it only with client data that the library accepted. */
const isFramed = (clientDataJSON: string) => (JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { crossOrigin?: unknown }).crossOrigin === true;

/** The identifier and the named parts of a device answer, or null when one is missing, too long or not base64url. */
function partsOf<Name extends string>(answer: unknown, names: readonly Name[]): { id: string; parts: Record<Name, string>; rest: Record<string, unknown> } | null {
  if (!isObject(answer) || !isObject(answer.response) || answer.type !== 'public-key') return null;
  const { id, rawId, response } = answer;
  if (!isPart(id, MAX_ID_CHARS) || rawId !== id || !names.every((name) => isPart(response[name]))) return null;
  return { id, parts: Object.fromEntries(names.map((name) => [name, response[name]])) as Record<Name, string>, rest: response };
}

/**
 * Checks what a device answers. Each check takes its request first, so an answer is good for one try. It asks only our own
 * database, and every wrong, foreign, malformed or oversized answer is the same 401 PASSKEY_INVALID.
 */
@Injectable()
export class PasskeyProofService {
  constructor(
    private readonly requests: PasskeyRequestsService,
    private readonly passkeys: PasskeysRepository,
  ) {}

  /** Whose passkey it is. The device must name its person itself. Says nothing about the state of the account. */
  async proveSignIn(answer: DeviceAnswer): Promise<ProvedPasskey> {
    return this.prove('sign_in', answer, await this.requests.take('sign_in', answer.requestId));
  }

  /** The passkey must be one of the caller, and the request one of the caller's sign-in. */
  async proveConfirmation(caller: PasskeyCaller, answer: DeviceAnswer): Promise<ProvedPasskey> {
    return this.prove('confirm', answer, await this.requests.take('confirm', answer.requestId, caller), caller.userId);
  }

  /** A new passkey that the device proved; nothing is stored here. */
  async proveRegistration(userId: string, answer: DeviceAnswer): Promise<NewPasskey> {
    const { rpId, origin } = requirePasskeySettings();
    const challenge = await this.requests.take('register', answer.requestId, { userId });
    const refuse = (reason: PasskeyRefusal) => passkeyInvalid('register', reason);
    const device = partsOf(answer.response, ['clientDataJSON', 'attestationObject']);
    if (!device) throw refuse('proof');
    const response: RegistrationResponseJSON = { id: device.id, rawId: device.id, type: 'public-key', response: device.parts, clientExtensionResults: {} };
    const proved = await this.registration(response, challenge, rpId, origin);
    if (!proved) throw refuse('proof');

    const { credential, credentialDeviceType, credentialBackedUp } = proved;
    if (credential.id !== device.id) throw refuse('proof');
    const owner = await this.passkeys.ownerOf(credential.id);
    if (owner !== null) throw this.takenBy(owner, userId);
    const { transports } = device.rest;
    return {
      rp_id: rpId,
      credential_id: credential.id,
      public_key: credential.publicKey,
      counter: BigInt(credential.counter),
      transports: Array.isArray(transports) ? [...new Set(transports as unknown[])].filter((value): value is string => TRANSPORTS.has(value)) : [],
      device_type: credentialDeviceType,
      backed_up: credentialBackedUp,
    };
  }

  /** For an identifier that is stored already. Only its own person learns that it is. */
  takenBy(owner: string | null, userId: string): HttpException {
    if (owner === userId) return bridgeError(HttpStatus.CONFLICT, 'PASSKEY_ALREADY_REGISTERED', 'This device already has a passkey for your account.');
    return passkeyInvalid('register', 'owner');
  }

  private async prove(purpose: PasskeyPurpose, { response }: DeviceAnswer, challenge: string, callerId?: string): Promise<ProvedPasskey> {
    const refuse = (reason: PasskeyRefusal) => passkeyInvalid(purpose, reason);
    const device = partsOf(response, ['clientDataJSON', 'authenticatorData', 'signature']);
    if (!device) throw refuse('proof');
    const passkey = await this.passkeys.find(device.id);
    if (!passkey) throw refuse('unknown');
    const { userHandle } = device.rest;
    // a confirmation names its passkeys, so a device may leave its person out there
    const namesOwner = userHandle === handleOf(passkey.user_id) || (callerId !== undefined && (userHandle === undefined || userHandle === null));
    if (!namesOwner || (callerId !== undefined && passkey.user_id !== callerId)) throw refuse('owner');

    const counter = await this.counterOf(passkey, { id: device.id, rawId: device.id, type: 'public-key', response: device.parts, clientExtensionResults: {} }, challenge, refuse);
    if (!(await this.passkeys.recordUse(passkey, counter))) throw refuse('counter');
    return { passkeyId: passkey.id, userId: passkey.user_id };
  }

  /** The new counter of a right proof. */
  private async counterOf(passkey: Passkey, response: AuthenticationResponseJSON, challenge: string, refuse: (reason: PasskeyRefusal) => Error): Promise<number> {
    const { rpId, origin } = requirePasskeySettings();
    let reason: PasskeyRefusal = 'proof';
    try {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        expectedType: 'webauthn.get',
        requireUserVerification: true,
        credential: { id: passkey.credential_id, publicKey: new Uint8Array(passkey.public_key), counter: Number(passkey.counter) },
      });
      if (verified && !isFramed(response.response.clientDataJSON)) return authenticationInfo.newCounter;
    } catch (error) {
      // the text of the library may hold the challenge, so it goes nowhere
      if (error instanceof Error && COUNTER_WENT_BACK.test(error.message)) reason = 'counter';
    }
    throw refuse(reason);
  }

  private async registration(response: RegistrationResponseJSON, expectedChallenge: string, rpId: string, origin: string) {
    try {
      // We ask for no attestation. One with certificates is refused before the library would fetch addresses named in them.
      const attestation = decodeAttestationObject(new Uint8Array(Buffer.from(response.response.attestationObject, 'base64url')));
      const format = attestation.get('fmt');
      if (format !== 'none' && !(format === 'packed' && attestation.get('attStmt').get('x5c') === undefined)) return null;
      const { registrationInfo } = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        expectedType: 'webauthn.create',
        requireUserVerification: true,
        supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
      });
      return registrationInfo && !isFramed(response.response.clientDataJSON) ? registrationInfo : null;
    } catch {
      return null;
    }
  }
}
