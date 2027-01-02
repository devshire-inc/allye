import { AxiosError, CanceledError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import api from '@/services/api'
import { installPasskeyDevice, REGISTRATION_OPTIONS, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'

import { confirmWithPasskey, forgetPasskeysEnabled, listPasskeys, passkeysEnabled, registerPasskey, removePasskey, renamePasskey, signInWithPasskey } from '../passkeys'

// The real request client: only the server is a fake, behind the axios adapter.

const ROUTE = '/api/auth/passkeys'
const ORIGINAL_ADAPTER = api.defaults.adapter
type Answer = { status: number; data?: unknown; message?: unknown }

let device: FakePasskeyDevice
let sent: { call: string; body: unknown }[]
let answers: Record<string, Answer>

beforeEach(() => {
  device = installPasskeyDevice()
  forgetPasskeysEnabled()
  sent = []
  answers = {
    [`post ${ROUTE}/sign-in/options`]: { status: 200, data: SIGN_IN_OPTIONS },
    [`post ${ROUTE}/confirm/options`]: { status: 200, data: SIGN_IN_OPTIONS },
  }
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const call = `${config.method} ${config.url}`
    sent.push({ call, body: config.data ? JSON.parse(config.data as string) : undefined })
    const answer = answers[call] ?? { status: 500 }
    const data = answer.status < 400 ? { data: answer.data } : { error: { statusCode: answer.status, message: answer.message } }
    const response = { status: answer.status, statusText: '', headers: {}, config, data }
    if (answer.status >= 400) throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, response)
    return response
  }
})
afterEach(() => {
  api.defaults.adapter = ORIGINAL_ADAPTER
  device.remove()
})

describe('passkey routes', () => {
  it('asks once per page whether the server has passkeys, and again after an answer that did not come', async () => {
    expect(await passkeysEnabled()).toBe(false)
    answers[`get ${ROUTE}/availability`] = { status: 200, data: { enabled: true } }
    expect(await Promise.all([passkeysEnabled(), passkeysEnabled()])).toEqual([true, true])
    expect(await passkeysEnabled()).toBe(true)
    expect(sent).toHaveLength(2)
  })

  it('a server without passkeys, or one that does not know the route, has none', async () => {
    answers[`get ${ROUTE}/availability`] = { status: 200, data: { enabled: false } }
    expect(await passkeysEnabled()).toBe(false)
    forgetPasskeysEnabled()
    answers[`get ${ROUTE}/availability`] = { status: 404 }
    expect(await passkeysEnabled()).toBe(false)
  })

  it('signs in with the answer of the device, and sends the invite link along', async () => {
    answers[`post ${ROUTE}/sign-in/verify`] = { status: 200, data: { accessToken: 'a', refreshToken: 'r' } }
    await expect(signInWithPasskey({}, () => true)).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' })
    expect(sent[1].body).toEqual({ requestId: 'request-1', response: expect.objectContaining({ type: 'public-key' }) })
    await signInWithPasskey({ inviteLinkToken: 'link' }, () => true)
    expect(sent[3].body).toMatchObject({ inviteLinkToken: 'link' })
  })

  it('sends no proof once nobody waits for it', async () => {
    await expect(signInWithPasskey({}, () => false)).rejects.toBeInstanceOf(CanceledError)
    await expect(confirmWithPasskey(() => false)).rejects.toBeInstanceOf(CanceledError)
    expect(sent.map(({ call }) => call)).toEqual([`post ${ROUTE}/sign-in/options`, `post ${ROUTE}/confirm/options`])
  })

  it('a refused proof leaves nothing of it on the error', async () => {
    answers[`post ${ROUTE}/confirm/verify`] = { status: 401, message: { code: 'PASSKEY_INVALID', message: 'x' } }
    const error = (await confirmWithPasskey(() => true).catch((caught: unknown) => caught)) as AxiosError
    expect(error.response?.status).toBe(401)
    expect(error.config?.data).toBeUndefined()
    expect(error.response?.config.data).toBeUndefined()
  })

  it('lists, adds, renames and removes', async () => {
    const entry = { id: 'p1', name: 'Phone', createdAt: '2027-01-01T00:00:00.000Z', lastUsedAt: null, synced: true }
    answers[`get ${ROUTE}`] = { status: 200, data: [entry] }
    answers[`post ${ROUTE}/registration/verify`] = { status: 201, data: entry }
    answers[`patch ${ROUTE}/p1`] = { status: 200, data: { ...entry, name: 'Old phone' } }
    answers[`delete ${ROUTE}/p1`] = { status: 204 }
    await expect(listPasskeys()).resolves.toEqual([entry])
    await expect(registerPasskey('Phone', { requestId: REGISTRATION_OPTIONS.requestId, response: {} as never })).resolves.toEqual(entry)
    await expect(renamePasskey('p1', 'Old phone')).resolves.toMatchObject({ name: 'Old phone' })
    await removePasskey('p1')
    expect(sent.slice(1).map(({ body }) => body)).toEqual([{ requestId: 'request-2', response: {}, name: 'Phone' }, { name: 'Old phone' }, undefined])
  })
})
