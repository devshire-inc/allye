import api from '@/services/api'

import { getAuthBridgeCode } from './auth-bridge'
import { ASK_AGAIN_MS, MAX_REQUESTS, isOpen, tryEachRequest, type SignInRequest } from './sign-in-code'

// A code by e-mail that confirms a sensitive action of the signed-in person. The open requests stay in memory, so a
// prompt that is opened again goes on with them; a sign-out loads the page again and they are gone. The code is only an
// argument of one call.

let held: { person: string; requests: SignInRequest[] } | null = null

const openRequests = (person: string) => (held?.person === person ? held.requests.filter(isOpen) : [])

/** When a new code can be asked for: 0 when it can be now. */
export function confirmCodeAskAgainAt(person: string): number {
  const last = openRequests(person)[0]
  return last && Math.abs(Date.now() - last.askedAt) < ASK_AGAIN_MS ? last.askedAt + ASK_AGAIN_MS : 0
}

/** Whether a code that was asked for can still be used. */
export const hasConfirmCode = (person: string): boolean => openRequests(person).length > 0

export function forgetConfirmCodes(): void {
  held = null
}

/** An account with a second factor confirms with that one only: its codes are of no use any more. */
async function post(path: string, body?: Record<string, string>): Promise<unknown> {
  try {
    const response = await api.post(path, body)
    return response.data?.data ?? response.data
  } catch (error) {
    if (getAuthBridgeCode(error) === 'SECOND_FACTOR_REQUIRED') forgetConfirmCodes()
    throw error
  }
}

/** Asks for a code, unless the last request is younger than a minute: the API would mail nothing and not say so. */
export async function askConfirmCode(person: string): Promise<void> {
  if (confirmCodeAskAgainAt(person) > 0) return
  const answer = (await post('/api/auth/code/confirm')) as { requestId?: unknown } | null | undefined
  if (typeof answer?.requestId !== 'string') throw new Error('Malformed answer to a request for a code')
  held = { person, requests: [{ requestId: answer.requestId, askedAt: Date.now() }, ...openRequests(person)].slice(0, MAX_REQUESTS) }
}

/** Confirms with the code and returns the new tokens. */
export async function verifyConfirmCode(person: string, code: string, wanted: () => boolean): Promise<{ accessToken?: unknown; refreshToken?: unknown }> {
  const tokens = await tryEachRequest(openRequests(person), wanted, (requestId) => post('/api/auth/code/confirm/verify', { requestId, code }))
  forgetConfirmCodes()
  return (tokens ?? {}) as { accessToken?: unknown; refreshToken?: unknown }
}
