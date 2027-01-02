import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { alreadyThere, cancelled, CREDENTIAL_ID, installPasskeyDevice, REGISTRATION_OPTIONS, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'

import { askPasskey, canUsePasskeys, makePasskey } from '../passkeys'

describe('passkeys of this device', () => {
  let device: FakePasskeyDevice
  beforeEach(() => {
    device = installPasskeyDevice()
  })
  afterEach(() => {
    device.remove()
    Reflect.deleteProperty(window, 'electronAPI')
  })

  it('work in a browser that has them, never in the desktop app', () => {
    expect(canUsePasskeys()).toBe(true)
    Object.assign(window, { electronAPI: {} })
    expect(canUsePasskeys()).toBe(false)
    Reflect.deleteProperty(window, 'electronAPI')
    device.remove()
    expect(canUsePasskeys()).toBe(false)
  })

  it('answers the question of the server, with the request it belongs to', async () => {
    const proof = await askPasskey(async () => SIGN_IN_OPTIONS as never)
    expect(proof).toMatchObject({ requestId: 'request-1', response: { id: CREDENTIAL_ID, type: 'public-key' } })
    const asked = device.get.mock.calls[0][0].publicKey
    expect(asked).toMatchObject({ rpId: 'localhost', userVerification: 'required' })
    expect(new TextDecoder().decode(asked?.challenge)).toBe('challenge')
  })

  it('makes a passkey', async () => {
    await expect(makePasskey(REGISTRATION_OPTIONS as never)).resolves.toMatchObject({ requestId: 'request-2', response: { id: CREDENTIAL_ID } })
  })

  it('tells a cancelled passkey from one that failed, and hands on nothing the device said', async () => {
    const secret = 'https://secret.example/#challenge'
    for (const [thrown, reason] of [
      [cancelled(), 'cancelled'],
      [new DOMException('aborted', 'AbortError'), 'cancelled'],
      [new DOMException(secret, 'SecurityError'), 'failed'],
    ] as const) {
      device.get.mockRejectedValueOnce(thrown)
      const error = await askPasskey(async () => SIGN_IN_OPTIONS as never).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ name: 'PasskeyDeviceError', reason })
      expect(String(error)).not.toContain(secret)
      expect((error as Error).cause).toBeUndefined()
    }
  })

  it('says that the device already has a passkey of the account', async () => {
    device.create.mockRejectedValueOnce(alreadyThere())
    await expect(makePasskey(REGISTRATION_OPTIONS as never)).rejects.toMatchObject({ reason: 'registered' })
  })

  it('asks the device for nothing when the server gives no question', async () => {
    await expect(askPasskey(() => Promise.reject(new Error('offline')))).rejects.toThrow('offline')
    expect(device.get).not.toHaveBeenCalled()
  })

  it('loads the browser package only when a passkey is used', async () => {
    vi.resetModules()
    const load = vi.fn()
    vi.doMock('@simplewebauthn/browser', async (original) => {
      load()
      return original()
    })
    const fresh = await import('../passkeys')
    fresh.canUsePasskeys()
    expect(load).not.toHaveBeenCalled()
    await fresh.askPasskey(async () => SIGN_IN_OPTIONS as never)
    expect(load).toHaveBeenCalledTimes(1)
    vi.doUnmock('@simplewebauthn/browser')
  })
})
