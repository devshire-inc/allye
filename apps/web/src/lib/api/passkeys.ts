import { CanceledError, isAxiosError } from 'axios'

import type { SignInAnswer } from '@/lib/api/sign-in-code'
import { askPasskey, type NewPasskeyProof, type OpenedPasskeyRequest, type PasskeyProof, type PasskeyRegistrationRequest, type PasskeySignInRequest } from '@/lib/passkeys'
import api from '@/services/api'

// The passkey routes. A proof is only the argument of one call: it is never stored, logged or left on a failed request.

const ROUTE = '/api/auth/passkeys'

/** A passkey in the list of its owner. */
export interface Passkey {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
  /** Kept by the person's password manager or cloud account, so it works on their other devices too. */
  synced: boolean
}

/** The payload of an answer. The error goes on to callers and their logs: without the sent body. */
async function payload<T>(request: Promise<{ data?: unknown }>): Promise<T> {
  try {
    const body = (await request).data as { data?: unknown } | null | undefined
    return (body?.data ?? body) as T
  } catch (error) {
    if (isAxiosError(error)) {
      for (const config of [error.config, error.response?.config]) if (config) config.data = undefined
    }
    throw error
  }
}

async function open<Request extends OpenedPasskeyRequest<unknown>>(path: string): Promise<Request> {
  const request = await payload<Request | null>(api.post(`${ROUTE}/${path}/options`))
  if (typeof request?.requestId !== 'string' || !request.options) throw new Error('Malformed answer to a passkey request')
  return request
}

let asked: Promise<boolean> | null = null

/** Whether this server has passkeys. Asked once per page; an answer that did not come counts as no, and is asked again next time. */
export function passkeysEnabled(): Promise<boolean> {
  asked ??= (async () => {
    try {
      return (await payload<{ enabled?: unknown } | null>(api.get(`${ROUTE}/availability`)))?.enabled === true
    } catch {
      asked = null
      return false
    }
  })()
  return asked
}

/** Test seam: forgets the answer of the server. */
export function forgetPasskeysEnabled(): void {
  asked = null
}

/** Signs in with a passkey. `wanted`: whether somebody still waits for the answer. */
export async function signInWithPasskey({ inviteLinkToken }: { inviteLinkToken?: string }, wanted: () => boolean): Promise<SignInAnswer> {
  const proof = await askPasskey(() => open<PasskeySignInRequest>('sign-in'))
  if (!wanted()) throw new CanceledError()
  return payload(api.post(`${ROUTE}/sign-in/verify`, { ...proof, ...(inviteLinkToken ? { inviteLinkToken } : {}) }))
}

/** Confirms an action of the signed-in person with one of their passkeys, and returns the new tokens. */
export async function confirmWithPasskey(wanted: () => boolean): Promise<{ accessToken?: unknown; refreshToken?: unknown }> {
  const proof: PasskeyProof = await askPasskey(() => open<PasskeySignInRequest>('confirm'))
  if (!wanted()) throw new CanceledError()
  return (await payload<{ accessToken?: unknown; refreshToken?: unknown } | null>(api.post(`${ROUTE}/confirm/verify`, proof))) ?? {}
}

export async function listPasskeys(): Promise<Passkey[]> {
  const list = await payload<Passkey[] | null>(api.get(ROUTE))
  if (!Array.isArray(list)) throw new Error('Malformed list of passkeys')
  return list
}

export const openPasskeyRegistration = (): Promise<PasskeyRegistrationRequest> => open<PasskeyRegistrationRequest>('registration')

/** Stores the passkey that the device made. After REAUTH_REQUIRED the same proof can be sent once more. */
export const registerPasskey = (name: string, proof: NewPasskeyProof): Promise<Passkey> =>
  payload(api.post(`${ROUTE}/registration/verify`, { ...proof, name }))

export const renamePasskey = (id: string, name: string): Promise<Passkey> => payload(api.patch(`${ROUTE}/${encodeURIComponent(id)}`, { name }))

export async function removePasskey(id: string): Promise<void> {
  await payload(api.delete(`${ROUTE}/${encodeURIComponent(id)}`))
}
