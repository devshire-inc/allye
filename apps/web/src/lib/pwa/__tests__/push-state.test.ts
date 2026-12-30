// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PUSH_OWNER_KEY, computePushState, type PushEnv } from '@/lib/pwa/push-state'

/** A desktop browser that supports push, permission not asked, no subscription. */
const base: PushEnv = {
  electron: false,
  ios: false,
  standalone: false,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
  killed: false,
  permission: 'default',
  subscribed: false,
}

const state = (over: Partial<PushEnv>) => computePushState({ ...base, ...over })

describe('PUSH_OWNER_KEY', () => {
  it('is the localStorage marker of the spec', () => {
    expect(PUSH_OWNER_KEY).toBe('allye_push_owner')
  })
})

describe('computePushState (ALY-275 states)', () => {
  it('is off for a supported browser with nothing subscribed', () => {
    expect(state({})).toBe('off')
  })

  it('is on only when subscribed and granted', () => {
    expect(state({ subscribed: true, permission: 'granted' })).toBe('on')
    expect(state({ subscribed: true, permission: 'default' })).toBe('off')
    expect(state({ subscribed: false, permission: 'granted' })).toBe('off')
  })

  it('is blocked when permission is denied, subscribed or not', () => {
    expect(state({ permission: 'denied' })).toBe('blocked')
    expect(state({ permission: 'denied', subscribed: true })).toBe('blocked')
  })

  it('is unsupported without a service worker, a PushManager or Notification', () => {
    expect(state({ hasServiceWorker: false })).toBe('unsupported')
    expect(state({ hasPushManager: false })).toBe('unsupported')
    expect(state({ hasNotification: false })).toBe('unsupported')
  })

  it('is unsupported while the kill constant is set, whatever the rest', () => {
    expect(state({ killed: true })).toBe('unsupported')
    expect(state({ killed: true, subscribed: true, permission: 'granted' })).toBe('unsupported')
    expect(state({ killed: true, permission: 'denied' })).toBe('unsupported')
  })

  it('is needs-install on iOS or iPadOS outside the Home Screen app (D-11)', () => {
    expect(state({ ios: true })).toBe('needs-install')
    // Safari tab: no PushManager is the normal case, and it must still say install
    expect(state({ ios: true, hasPushManager: false })).toBe('needs-install')
    expect(state({ ios: true, hasNotification: false, hasServiceWorker: false })).toBe('needs-install')
    expect(state({ ios: true, permission: 'denied' })).toBe('needs-install')
    expect(state({ ios: true, killed: true })).toBe('needs-install')
  })

  it('is off on iOS in the Home Screen app, unsupported below 16.4 (no PushManager)', () => {
    expect(state({ ios: true, standalone: true })).toBe('off')
    expect(state({ ios: true, standalone: true, hasPushManager: false })).toBe('unsupported')
    expect(state({ ios: true, standalone: true, permission: 'denied' })).toBe('blocked')
    expect(state({ ios: true, standalone: true, subscribed: true, permission: 'granted' })).toBe('on')
  })

  it('does not ask for the install on a desktop that is not standalone', () => {
    expect(state({ ios: false, standalone: false })).toBe('off')
  })

  it('AC-16, BR-05: Electron is hidden whatever else is true', () => {
    expect(state({ electron: true })).toBe('hidden')
    expect(state({ electron: true, ios: true })).toBe('hidden')
    expect(state({ electron: true, killed: true })).toBe('hidden')
    expect(state({ electron: true, hasServiceWorker: false, hasPushManager: false, hasNotification: false })).toBe('hidden')
    expect(state({ electron: true, permission: 'denied' })).toBe('hidden')
    expect(state({ electron: true, subscribed: true, permission: 'granted' })).toBe('hidden')
  })

  it('keeps the order hidden > needs-install > unsupported > blocked > on/off', () => {
    const worst: Partial<PushEnv> = {
      ios: true,
      hasServiceWorker: false,
      hasPushManager: false,
      hasNotification: false,
      killed: true,
      permission: 'denied',
    }
    expect(state({ ...worst, electron: true })).toBe('hidden')
    expect(state(worst)).toBe('needs-install')
    expect(state({ ...worst, ios: false })).toBe('unsupported')
    expect(state({ permission: 'denied', subscribed: true })).toBe('blocked')
  })

  it('reads no input but its argument', () => {
    const env = { ...base, subscribed: true, permission: 'granted' } as const
    expect(computePushState(env)).toBe(computePushState({ ...env }))
    expect(env).toEqual({ ...base, subscribed: true, permission: 'granted' })
  })
})
