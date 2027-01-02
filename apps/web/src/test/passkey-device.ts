import { vi, type Mock } from 'vitest'

/**
 * A stand-in for the browser part of passkeys (`PublicKeyCredential` and `navigator.credentials`), which jsdom does not have. It
 * returns the shapes and the errors of a real one; the browser package and our own code around it stay the real ones.
 */

const bytes = (text: string): ArrayBuffer => new Uint8Array(Array.from(text, (char) => char.charCodeAt(0))).buffer
const base64url = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** What the routes `.../options` answer. */
export const SIGN_IN_OPTIONS = { requestId: 'request-1', options: { challenge: base64url('challenge'), rpId: 'localhost', userVerification: 'required' } }
export const REGISTRATION_OPTIONS = {
  requestId: 'request-2',
  options: {
    challenge: base64url('challenge'),
    rp: { id: 'localhost', name: 'Allye' },
    user: { id: base64url('user-1'), name: 'ana@b.co', displayName: 'Ana' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    excludeCredentials: [],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  },
}

/** The id of the credential in every proof of this device. */
export const CREDENTIAL_ID = base64url('credential')

const credential = (response: object) => ({
  id: CREDENTIAL_ID,
  rawId: bytes('credential'),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  getClientExtensionResults: () => ({}),
  response: { clientDataJSON: bytes('{}'), ...response },
})

/** What a browser throws when the person cancels or takes too long. */
export const cancelled = () => new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
/** What a browser throws when the device already has one of the passkeys of the account. */
export const alreadyThere = () => new DOMException('The authenticator was previously registered', 'InvalidStateError')

export interface FakePasskeyDevice {
  get: Mock<(options: CredentialRequestOptions) => Promise<object>>
  create: Mock<(options: CredentialCreationOptions) => Promise<object>>
  remove: () => void
}

/** Puts a device into this browser until `remove` is called. */
export function installPasskeyDevice(): FakePasskeyDevice {
  const get: FakePasskeyDevice['get'] = vi.fn(async () =>
    credential({ authenticatorData: bytes('data'), signature: bytes('signature'), userHandle: bytes('user-1') }),
  )
  const create: FakePasskeyDevice['create'] = vi.fn(async () => credential({ attestationObject: bytes('attestation'), getTransports: () => ['internal'] }))
  Object.defineProperty(window, 'PublicKeyCredential', { value: class PublicKeyCredential {}, configurable: true })
  Object.defineProperty(navigator, 'credentials', { value: { get, create }, configurable: true })
  return {
    get,
    create,
    remove: () => {
      Reflect.deleteProperty(window, 'PublicKeyCredential')
      Reflect.deleteProperty(navigator, 'credentials')
    },
  }
}
