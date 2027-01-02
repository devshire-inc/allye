import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser'

import { isElectron } from '@/lib/desktop'

// The one place that decides whether passkeys work here, and that talks to the device. The browser package loads only when
// a person uses a passkey. Nothing of a request or of the answer of a device is stored or logged, and an error says only
// what kind it was.

/** A question of the server for the device. */
export interface OpenedPasskeyRequest<Options> {
  requestId: string
  options: Options
}

/** What the device answered, for the request it belongs to. */
export interface PasskeyProof<Response = AuthenticationResponseJSON> {
  requestId: string
  response: Response
}

export type PasskeySignInRequest = OpenedPasskeyRequest<PublicKeyCredentialRequestOptionsJSON>
export type PasskeyRegistrationRequest = OpenedPasskeyRequest<PublicKeyCredentialCreationOptionsJSON>
export type NewPasskeyProof = PasskeyProof<RegistrationResponseJSON>

/** `cancelled`: also when the device took too long; `registered`: it already has a passkey of this account. */
export type PasskeyDeviceFailure = 'cancelled' | 'registered' | 'failed'

/** What a person reads about it. */
export const PASSKEY_DEVICE_TEXTS: Readonly<Record<PasskeyDeviceFailure, string>> = {
  cancelled: 'No passkey was used. Try again or sign in another way.',
  registered: 'This device already has a passkey for your account.',
  failed: 'This passkey did not work. Try again or sign in another way.',
}

/** A confirmation whose only proof is a passkey, where none can be used. */
export const PASSKEY_ELSEWHERE_TEXT =
  'Your organization requires two-step verification. Do this in a browser where you can use your passkey, or add an authenticator app there first.'

/** For a signed-in person with passkeys, where sign-ins end or an authenticator app is added. The list is not in the desktop app. */
export function passkeysStayText(): string {
  const where = isElectron() ? 'Settings > Security in the browser' : 'Settings > Security'
  return `Your passkeys still work. Check them in ${where} and remove those of lost devices and any you did not add.`
}

/** The same for somebody who is not signed in: nobody knows whether they have any. */
export const PASSKEYS_STAY_SIGNED_OUT_TEXT =
  'If you have passkeys, they still work. Check them in Settings > Security and remove those of lost devices and any you did not add.'

export class PasskeyDeviceError extends Error {
  constructor(readonly reason: PasskeyDeviceFailure) {
    super(`The device gave no passkey: ${reason}`)
    this.name = 'PasskeyDeviceError'
  }
}

/** Whether this browser can use passkeys. Never in the desktop app: its local pages have no web address. */
export function canUsePasskeys(): boolean {
  return !isElectron() && typeof window.PublicKeyCredential === 'function'
}

const loadBrowserPart = () => import('@simplewebauthn/browser')

function deviceError(error: unknown): PasskeyDeviceError {
  const name = error instanceof Error ? error.name : ''
  if (name === 'InvalidStateError') return new PasskeyDeviceError('registered')
  return new PasskeyDeviceError(name === 'NotAllowedError' || name === 'AbortError' ? 'cancelled' : 'failed')
}

/** Opens a request and asks the device for a passkey. Both loads start at once: some browsers want the prompt soon after the press. */
export async function askPasskey(open: () => Promise<PasskeySignInRequest>): Promise<PasskeyProof> {
  const [{ startAuthentication }, { requestId, options }] = await Promise.all([loadBrowserPart(), open()])
  const response = await startAuthentication({ optionsJSON: options }).catch((error: unknown) => {
    throw deviceError(error)
  })
  return { requestId, response }
}

/** Opens a registration, with the browser part ready, so that the next press reaches the device at once. */
export async function prepareNewPasskey(open: () => Promise<PasskeyRegistrationRequest>): Promise<PasskeyRegistrationRequest> {
  const [request] = await Promise.all([open(), loadBrowserPart()])
  return request
}

/** Asks the device to make a passkey. */
export async function makePasskey({ requestId, options }: PasskeyRegistrationRequest): Promise<NewPasskeyProof> {
  const { startRegistration } = await loadBrowserPart()
  const response = await startRegistration({ optionsJSON: options }).catch((error: unknown) => {
    throw deviceError(error)
  })
  return { requestId, response }
}
