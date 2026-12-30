import fs from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Logger } from '@/services/logger.service'

import { PUSH_OWNER_KEY } from '../push-state'

// The push client (ALY-275.3): AC-02 to AC-05, BR-01, D-16. The browser is a hand-made fake: a registration whose
// workers are plain flags, a PushManager that remembers its one subscription, and Notification with a counted
// requestPermission. The service calls are the only mocked module.
const svc = vi.hoisted(() => ({ getPushVapidKey: vi.fn(), subscribePush: vi.fn(), unsubscribePush: vi.fn() }))
vi.mock('@/services/live.service', () => ({ liveService: svc }))

import {
  cleanupPushOnLogout,
  disablePush,
  enablePush,
  loadPushRegistration,
  PushError,
  pushRegistrationCache,
  readPushEnv,
  resetPushClientForTests,
  syncPush,
} from '../push-client'

// 65 bytes, like a real VAPID key; base64url without padding.
const VAPID_BYTES = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i))
const VAPID_KEY = Buffer.from(VAPID_BYTES).toString('base64url')

interface FakeSub {
  endpoint: string
  options: { applicationServerKey: ArrayBuffer | null }
  unsubscribe: ReturnType<typeof vi.fn>
  toJSON: () => { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
}

interface Fake {
  order: string[]
  registration: {
    waiting: object | null
    installing: object | null
    active: object | null
    pushManager: { subscribe: ReturnType<typeof vi.fn>; getSubscription: ReturnType<typeof vi.fn> }
    update: ReturnType<typeof vi.fn>
    getNotifications: ReturnType<typeof vi.fn>
  }
  notifications: { close: ReturnType<typeof vi.fn> }[]
  current: FakeSub | null
  made: FakeSub[]
  getRegistration: ReturnType<typeof vi.fn>
  register: ReturnType<typeof vi.fn>
  requestPermission: ReturnType<typeof vi.fn>
  ready: Promise<unknown>
}

let fake: Fake

function makeSub(keys: { p256dh?: string; auth?: string } | undefined): FakeSub {
  const n = fake.made.length + 1
  const sub: FakeSub = {
    endpoint: `https://push.example.test/${n}`,
    options: { applicationServerKey: VAPID_BYTES.buffer.slice(0) },
    unsubscribe: vi.fn(async () => {
      if (fake.current === sub) fake.current = null
      return true
    }),
    toJSON: () => ({ endpoint: sub.endpoint, keys }),
  }
  fake.made.push(sub)
  return sub
}

interface Setup {
  active?: boolean
  waiting?: boolean
  installing?: boolean
  permission?: NotificationPermission
  /** What the prompt answers. */
  answer?: NotificationPermission
  registered?: boolean
  ready?: Promise<unknown>
  subKeys?: { p256dh?: string; auth?: string }
}

function setup(opts: Setup = {}): Fake {
  const { active = true, waiting = false, installing = false, permission = 'default', answer = 'granted', registered = true } = opts
  const keys = Object.hasOwn(opts, 'subKeys') ? opts.subKeys : { p256dh: 'P256', auth: 'AUTH' }
  const order: string[] = []
  const registration = {
    get waiting() {
      order.push('waiting')
      return waiting ? {} : null
    },
    get installing() {
      order.push('installing')
      return installing ? {} : null
    },
    get active() {
      order.push('active')
      return active ? {} : null
    },
    pushManager: {
      subscribe: vi.fn(async () => {
        const sub = makeSub(keys)
        fake.current = sub
        return sub
      }),
      getSubscription: vi.fn(async () => fake.current),
    },
    update: vi.fn(async () => {
      order.push('update')
    }),
    getNotifications: vi.fn(async () => fake.notifications),
  }
  const requestPermission = vi.fn(() => {
    order.push('requestPermission')
    if (answer === 'granted' || answer === 'denied') (window.Notification as unknown as { permission: string }).permission = answer
    return Promise.resolve(answer)
  })
  fake = {
    order,
    registration: registration as unknown as Fake['registration'],
    current: null,
    notifications: [],
    made: [],
    getRegistration: vi.fn(async () => (registered ? registration : undefined)),
    register: vi.fn(),
    requestPermission,
    ready: opts.ready ?? Promise.resolve(registration),
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      getRegistration: fake.getRegistration,
      register: fake.register,
      get ready() {
        order.push('ready')
        return fake.ready
      },
    },
  })
  Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: Object.assign(function Notification() {}, { permission, requestPermission }) })
  Object.defineProperty(window, 'PushManager', { configurable: true, writable: true, value: function PushManager() {} })
  return fake
}

const axiosLike = (code: string) => ({ isAxiosError: true, response: { status: 400, data: { error: { statusCode: 400, message: { code } } } } })

beforeEach(() => {
  resetPushClientForTests()
  localStorage.clear()
  svc.getPushVapidKey.mockReset().mockResolvedValue(VAPID_KEY)
  svc.subscribePush.mockReset().mockResolvedValue(undefined)
  svc.unsubscribePush.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'Notification')
  Reflect.deleteProperty(window, 'PushManager')
  Reflect.deleteProperty(window, 'electronAPI')
})

describe('enablePush: the click (AC-02, AC-03, BR-01, D-16)', () => {
  it('AC-02: requestPermission is called inside the click with nothing awaited before it, after the synchronous worker reads', async () => {
    const f = setup()
    await loadPushRegistration()
    f.order.length = 0

    const pending = enablePush('u1')
    // Synchronously after the call returns its promise: the prompt is open, nothing has been awaited or fetched.
    expect(f.requestPermission).toHaveBeenCalledTimes(1)
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    const prompt = f.order.indexOf('requestPermission')
    for (const read of ['waiting', 'installing', 'active']) {
      const at = f.order.indexOf(read)
      expect(at, `${read} is read`).toBeGreaterThanOrEqual(0)
      expect(at, `${read} is read before the prompt`).toBeLessThan(prompt)
    }
    await pending
  })

  it('AC-02: on grant it subscribes with userVisibleOnly and the API key, posts the subscription, writes the owner marker and answers on', async () => {
    const f = setup()
    await loadPushRegistration()

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'on' })

    expect(f.registration.pushManager.subscribe).toHaveBeenCalledTimes(1)
    const options = f.registration.pushManager.subscribe.mock.calls[0]![0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array }
    expect(options.userVisibleOnly).toBe(true)
    expect([...options.applicationServerKey]).toEqual([...VAPID_BYTES])
    expect(svc.subscribePush).toHaveBeenCalledTimes(1)
    expect(svc.subscribePush).toHaveBeenCalledWith({ endpoint: f.made[0]!.endpoint, keys: { p256dh: 'P256', auth: 'AUTH' } })
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
    expect(pushRegistrationCache.subscribed).toBe(true)
  })

  it('AC-03: registration.update() runs only after the click, never at load', async () => {
    const f = setup()
    await loadPushRegistration()
    expect(f.registration.update).not.toHaveBeenCalled()

    await enablePush('u1')

    expect(f.registration.update).toHaveBeenCalledTimes(1)
    expect(f.order.indexOf('update')).toBeGreaterThan(f.order.indexOf('requestPermission'))
  })

  it('AC-03: a waiting worker means reload-needed: no prompt, no subscription, no update', async () => {
    const f = setup({ waiting: true })
    await loadPushRegistration()

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'reload-needed' })

    expect(f.requestPermission).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(f.registration.update).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-03: an installing worker beside an active one means reload-needed (D-16)', async () => {
    const f = setup({ installing: true, active: true })
    await loadPushRegistration()

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'reload-needed' })

    expect(f.requestPermission).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('AC-03: a first install (installing, no active worker) follows the 5 s wait and then fails with a specific error', async () => {
    vi.useFakeTimers()
    const f = setup({ installing: true, active: false, ready: new Promise(() => {}) })
    await loadPushRegistration()

    let settled: unknown = 'pending'
    const pending = enablePush('u1').then(
      (value) => (settled = value),
      (error: unknown) => (settled = error),
    )
    await vi.advanceTimersByTimeAsync(4999)
    expect(f.requestPermission).toHaveBeenCalledTimes(1)
    expect(settled).toBe('pending')

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toBeInstanceOf(PushError)
    expect((settled as PushError).reason).toBe('worker-timeout')
    expect((settled as PushError).message).toMatch(/still installing/i)
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-03: with no held registration the prompt still comes first, then the worker is awaited through ready', async () => {
    const f = setup({ registered: false })
    await loadPushRegistration()
    expect(pushRegistrationCache.registration).toBeNull()
    f.order.length = 0

    const pending = enablePush('u1')
    expect(f.requestPermission).toHaveBeenCalledTimes(1)
    await expect(pending).resolves.toEqual({ kind: 'on' })
    expect(f.order.indexOf('ready')).toBeGreaterThan(f.order.indexOf('requestPermission'))
    expect(f.registration.pushManager.subscribe).toHaveBeenCalledTimes(1)
  })
})

describe('enablePush: permission and failures (AC-04)', () => {
  it('AC-04: a denied permission answers blocked and goes no further', async () => {
    const f = setup({ answer: 'denied' })
    await loadPushRegistration()

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'blocked' })

    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-04: a dismissed prompt (still default) answers off with no error', async () => {
    const f = setup({ answer: 'default' })
    await loadPushRegistration()

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'off' })

    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('AC-04: invalid_subscription unsubscribes and makes exactly one fresh subscribe and POST in the same flow', async () => {
    const f = setup()
    await loadPushRegistration()
    svc.subscribePush.mockRejectedValueOnce(axiosLike('invalid_subscription'))

    await expect(enablePush('u1')).resolves.toEqual({ kind: 'on' })

    expect(f.registration.pushManager.subscribe).toHaveBeenCalledTimes(2)
    expect(svc.subscribePush).toHaveBeenCalledTimes(2)
    expect(f.made[0]!.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.made[1]!.unsubscribe).not.toHaveBeenCalled()
    expect(svc.subscribePush.mock.calls[1]![0].endpoint).toBe(f.made[1]!.endpoint)
    expect(f.current).toBe(f.made[1])
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
  })

  it('AC-04: a second invalid_subscription is not retried again: it throws and no local subscription is left', async () => {
    const f = setup()
    await loadPushRegistration()
    const rejection = axiosLike('invalid_subscription')
    svc.subscribePush.mockRejectedValue(rejection)

    await expect(enablePush('u1')).rejects.toBe(rejection)

    expect(f.registration.pushManager.subscribe).toHaveBeenCalledTimes(2)
    expect(svc.subscribePush).toHaveBeenCalledTimes(2)
    expect(f.current).toBeNull()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(pushRegistrationCache.subscribed).toBe(false)
  })

  it('AC-04: a failing key fetch rethrows the error, leaves no subscription and no marker', async () => {
    const f = setup()
    await loadPushRegistration()
    const failure = new Error('offline')
    svc.getPushVapidKey.mockRejectedValue(failure)

    await expect(enablePush('u1')).rejects.toBe(failure)

    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(f.current).toBeNull()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-04: a key that is not base64url is refused before subscribing', async () => {
    const f = setup()
    await loadPushRegistration()
    svc.getPushVapidKey.mockResolvedValue('not base64url!!')

    await expect(enablePush('u1')).rejects.toMatchObject({ name: 'PushError', reason: 'bad-key' })

    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('AC-04: a failing subscribe becomes a specific PushError and no local subscription stays', async () => {
    const f = setup()
    await loadPushRegistration()
    f.registration.pushManager.subscribe.mockRejectedValue(new DOMException('push service error', 'AbortError'))

    await expect(enablePush('u1')).rejects.toMatchObject({ name: 'PushError', reason: 'subscribe-failed' })

    expect(f.current).toBeNull()
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-04: a POST that fails otherwise removes the local subscription, stays off and rethrows the error', async () => {
    const f = setup()
    await loadPushRegistration()
    const failure = axiosLike('internal_error')
    svc.subscribePush.mockRejectedValue(failure)

    await expect(enablePush('u1')).rejects.toBe(failure)

    expect(f.made[0]!.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.current).toBeNull()
    expect(svc.subscribePush).toHaveBeenCalledTimes(1)
    expect(pushRegistrationCache.subscribed).toBe(false)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it.each([
    ['no keys', undefined],
    ['no p256dh', { auth: 'AUTH' }],
    ['no auth', { p256dh: 'P256' }],
    ['an empty auth', { p256dh: 'P256', auth: '' }],
  ])('AC-04: a subscription with %s raises a clear error, not a TypeError, and is removed', async (_name, subKeys) => {
    const f = setup({ subKeys })
    await loadPushRegistration()

    const error = await enablePush('u1').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(PushError)
    expect((error as PushError).reason).toBe('bad-subscription')
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(f.current).toBeNull()
  })

  it('logs only the reason of the client\'s own failure: no endpoint, keys or cause', async () => {
    const f = setup({ subKeys: { p256dh: 'SECRET-P256', auth: 'SECRET-AUTH' } })
    await loadPushRegistration()
    f.registration.pushManager.subscribe.mockRejectedValue(new DOMException('https://push.example.test/secret', 'AbortError'))
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})

    await enablePush('u1').catch(() => {})

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[push] enable failed', { reason: 'subscribe-failed' })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|SECRET/i)
    warn.mockRestore()
  })

  it('BR-01: a second call while the first runs does nothing (busy lock) and the prompt is asked once', async () => {
    const f = setup()
    await loadPushRegistration()

    const first = enablePush('u1')
    await expect(enablePush('u1')).resolves.toEqual({ kind: 'busy' })
    await first

    expect(f.requestPermission).toHaveBeenCalledTimes(1)
    expect(f.registration.pushManager.subscribe).toHaveBeenCalledTimes(1)
    // The lock is released afterwards, also after a failure.
    svc.subscribePush.mockRejectedValueOnce(new Error('x'))
    await disablePush()
    await expect(enablePush('u2')).rejects.toThrow('x')
    svc.subscribePush.mockResolvedValue(undefined)
    await expect(enablePush('u2')).resolves.toEqual({ kind: 'on' })
  })

  it('D-17: only a successful Enable writes the owner marker; load, denial, dismissal and failure do not', async () => {
    setup({ answer: 'denied' })
    await loadPushRegistration()
    await enablePush('u1')
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()

    resetPushClientForTests()
    setup({ answer: 'default' })
    await loadPushRegistration()
    await enablePush('u1')
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()

    resetPushClientForTests()
    setup()
    await loadPushRegistration()
    svc.subscribePush.mockRejectedValueOnce(new Error('x'))
    await enablePush('u1').catch(() => {})
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()

    await enablePush('u9')
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u9')
  })
})

describe('disablePush (AC-05)', () => {
  it('AC-05: DELETEs the subscription, unsubscribes, clears the owner marker and shows off', async () => {
    const f = setup()
    await loadPushRegistration()
    await enablePush('u1')
    const sub = f.current!
    const order: string[] = []
    svc.unsubscribePush.mockImplementation(async () => {
      order.push('delete')
    })
    sub.unsubscribe.mockImplementation(async () => {
      order.push('unsubscribe')
      f.current = null
      return true
    })

    await expect(disablePush()).resolves.toEqual({ kind: 'off' })

    expect(svc.unsubscribePush).toHaveBeenCalledWith({ endpoint: sub.endpoint, keys: { p256dh: 'P256', auth: 'AUTH' } })
    expect(order).toEqual(['delete', 'unsubscribe'])
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(pushRegistrationCache.subscribed).toBe(false)
  })

  it('AC-05: when the DELETE fails (offline) it throws and nothing is half done: still subscribed, marker kept', async () => {
    const f = setup()
    await loadPushRegistration()
    await enablePush('u1')
    const sub = f.current!
    const failure = new Error('offline')
    svc.unsubscribePush.mockRejectedValue(failure)

    await expect(disablePush()).rejects.toBe(failure)

    expect(sub.unsubscribe).not.toHaveBeenCalled()
    expect(f.current).toBe(sub)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
    expect(pushRegistrationCache.subscribed).toBe(true)
    // The lock is released: a retry works.
    svc.unsubscribePush.mockResolvedValue(undefined)
    await expect(disablePush()).resolves.toEqual({ kind: 'off' })
  })
})

describe('the held registration and the environment (AC-02, AC-16)', () => {
  it('AC-02: loading resolves the registration of the scope through getRegistration, never register() or ready, and never prompts', async () => {
    const f = setup()

    await loadPushRegistration()

    expect(f.getRegistration).toHaveBeenCalledTimes(1)
    expect(f.getRegistration).toHaveBeenCalledWith('/hq/')
    expect(f.register).not.toHaveBeenCalled()
    expect(f.order).not.toContain('ready')
    expect(f.requestPermission).not.toHaveBeenCalled()
    expect(pushRegistrationCache.registration).toBe(f.registration)
  })

  it('AC-16, BR-05: in Electron nothing is read from the service worker and the env says electron', async () => {
    const f = setup()
    window.electronAPI = {} as typeof window.electronAPI

    await loadPushRegistration()

    expect(f.getRegistration).not.toHaveBeenCalled()
    expect(pushRegistrationCache.registration).toBeNull()
    expect(readPushEnv().electron).toBe(true)
  })

  it('reads the environment: permission, support and whether the held registration has a subscription', async () => {
    const f = setup({ permission: 'granted' })
    f.current = makeSub({ p256dh: 'P', auth: 'A' })
    await loadPushRegistration()

    expect(readPushEnv()).toMatchObject({
      electron: false,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      killed: false,
      permission: 'granted',
      subscribed: true,
    })
  })

  it('does not fail when the browser has no service worker', async () => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    await expect(loadPushRegistration()).resolves.toBeUndefined()
    expect(readPushEnv().hasServiceWorker).toBe(false)
  })
})

describe('the permission call site (BR-01)', () => {
  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'testing' ? [] : sources(full)
      return /\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name) ? [full] : []
    })
  }

  it('BR-01: exactly one call to requestPermission exists in the production source', () => {
    const root = path.resolve(import.meta.dirname, '../../..')
    const calls = sources(root).flatMap((file) => {
      const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
      return [...code.matchAll(/requestPermission\s*\(/g)].map(() => path.relative(root, file))
    })
    expect(calls).toEqual(['lib/pwa/push-client.ts'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ALY-275.6: the sync on open, key rotation and the logout cleanup.

/** A subscription the browser already holds (made before the app opened), with an optional application server key. */
function existingSub(f: Fake, key: Uint8Array | null = VAPID_BYTES): FakeSub {
  const sub = makeSub({ p256dh: 'P256', auth: 'AUTH' })
  sub.options = { applicationServerKey: key ? (key.buffer.slice(0) as ArrayBuffer) : null }
  f.current = sub
  return sub
}

const bodyOf = (sub: FakeSub) => ({ endpoint: sub.endpoint, keys: { p256dh: 'P256', auth: 'AUTH' } })
const OTHER_BYTES = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : 200 - i))
const OTHER_KEY = Buffer.from(OTHER_BYTES).toString('base64url')

describe('syncPush: the heartbeat at each signed-in open (AC-13, D-08)', () => {
  it('AC-13: with no registration or no subscription it does nothing, and it never registers a worker', async () => {
    const none = setup({ registered: false, permission: 'granted' })
    await syncPush('u1')
    expect(none.getRegistration).toHaveBeenCalledWith('/hq/')
    expect(none.register).not.toHaveBeenCalled()

    const f = setup({ permission: 'granted' })
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    await syncPush('u1')

    expect(f.register).not.toHaveBeenCalled()
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
  })

  it('AC-13: a subscription owned by this user with granted permission is posted once, and nothing else changes', async () => {
    const f = setup({ permission: 'granted' })
    const sub = existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')

    await syncPush('u1')

    expect(svc.subscribePush).toHaveBeenCalledTimes(1)
    expect(svc.subscribePush).toHaveBeenCalledWith(bodyOf(sub))
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(sub.unsubscribe).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
  })

  it.each([
    ['missing', null],
    ['another user\'s', 'u2'],
  ])('AC-13, BR-04, D-17: a subscription with a %s owner marker is dropped locally only: no DELETE, no POST, the marker untouched', async (_label, marker) => {
    const f = setup({ permission: 'granted' })
    const sub = existingSub(f)
    if (marker) localStorage.setItem(PUSH_OWNER_KEY, marker)

    await syncPush('u1')

    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.current).toBeNull()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe(marker)
    expect(pushRegistrationCache.subscribed).toBe(false)
  })

  it('AC-13: a revoked permission unsubscribes locally and DELETEs with auth recovery on, and clears the marker only when it is this user\'s', async () => {
    const f = setup({ permission: 'denied' })
    const sub = existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')

    await syncPush('u1')

    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(svc.unsubscribePush).toHaveBeenCalledTimes(1)
    expect(svc.unsubscribePush.mock.calls[0]).toEqual([bodyOf(sub)])
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()

    const g = setup({ permission: 'default' })
    existingSub(g)
    localStorage.setItem(PUSH_OWNER_KEY, 'u2')
    await syncPush('u1')
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u2')
  })

  it('AC-13: a revoked permission still drops the local subscription when the DELETE fails, and the failure is logged without the endpoint', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})
    const f = setup({ permission: 'denied' })
    const sub = existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    svc.unsubscribePush.mockRejectedValue(new Error(`offline ${sub.endpoint}`))

    await expect(syncPush('u1')).resolves.toBeUndefined()

    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('push.example.test')
    warn.mockRestore()
  })

  it('AC-13, AC-02: it never prompts: the permission request is not called on any path', async () => {
    for (const permission of ['default', 'denied', 'granted'] as const) {
      for (const marker of [null, 'u1', 'u2']) {
        resetPushClientForTests()
        localStorage.clear()
        const f = setup({ permission })
        existingSub(f)
        if (marker) localStorage.setItem(PUSH_OWNER_KEY, marker)
        await syncPush('u1')
        expect(f.requestPermission).not.toHaveBeenCalled()
      }
    }
    resetPushClientForTests()
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    const rotate = setup({ permission: 'granted' })
    existingSub(rotate, OTHER_BYTES)
    await syncPush('u1')
    expect(rotate.requestPermission).not.toHaveBeenCalled()
  })

  it('AC-16, BR-05: in Electron nothing is read, posted or deleted', async () => {
    const f = setup({ permission: 'granted' })
    existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    window.electronAPI = {} as typeof window.electronAPI

    await syncPush('u1')

    expect(f.getRegistration).not.toHaveBeenCalled()
    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
  })

  it('it is a no-op without a service worker, PushManager or Notification', async () => {
    const f = setup({ permission: 'granted' })
    existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')

    Reflect.deleteProperty(window, 'PushManager')
    await syncPush('u1')
    Reflect.deleteProperty(window, 'Notification')
    Object.defineProperty(window, 'PushManager', { configurable: true, writable: true, value: function PushManager() {} })
    await syncPush('u1')
    Reflect.deleteProperty(navigator, 'serviceWorker')
    Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: Object.assign(function Notification() {}, { permission: 'granted' }) })
    await expect(syncPush('u1')).resolves.toBeUndefined()

    expect(f.getRegistration).not.toHaveBeenCalled()
    expect(svc.subscribePush).not.toHaveBeenCalled()
  })

  it('it is silent: a failing heartbeat resolves, is logged by reason, and a later call works', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})
    const f = setup({ permission: 'granted' })
    const sub = existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    svc.subscribePush.mockRejectedValueOnce(new Error(`500 ${sub.endpoint}`))

    await expect(syncPush('u1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('push.example.test')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('P256')
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')

    await syncPush('u1')
    expect(svc.subscribePush).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('it is idempotent: two calls at once post once, and a second call after the first posts again', async () => {
    const f = setup({ permission: 'granted' })
    existingSub(f)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')

    await Promise.all([syncPush('u1'), syncPush('u1')])
    expect(svc.subscribePush).toHaveBeenCalledTimes(1)

    await syncPush('u1')
    expect(svc.subscribePush).toHaveBeenCalledTimes(2)
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('it is skipped while enable or disable runs', async () => {
    const f = setup({ permission: 'default', answer: 'granted' })
    await loadPushRegistration()
    const enabling = enablePush('u1')

    await syncPush('u1')
    expect(f.getRegistration).toHaveBeenCalledTimes(1) // only the load above
    await enabling

    const sync = syncPush('u1')
    await expect(enablePush('u1')).resolves.toEqual({ kind: 'busy' })
    await sync
  })
})

describe('syncPush: key rotation (AC-14)', () => {
  it('AC-14: a changed key DELETEs the old endpoint first, then resubscribes with the new key and posts it', async () => {
    const f = setup({ permission: 'granted' })
    const oldSub = existingSub(f, OTHER_BYTES)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    const order: string[] = []
    svc.unsubscribePush.mockImplementation(async () => {
      order.push('delete-old')
    })
    oldSub.unsubscribe.mockImplementation(async () => {
      order.push('unsubscribe-old')
      f.current = null
      return true
    })
    f.registration.pushManager.subscribe.mockImplementation(async () => {
      order.push('subscribe-new')
      const sub = makeSub({ p256dh: 'P2', auth: 'A2' })
      f.current = sub
      return sub
    })
    svc.subscribePush.mockImplementation(async () => {
      order.push('post-new')
    })

    await syncPush('u1')

    expect(order).toEqual(['delete-old', 'unsubscribe-old', 'subscribe-new', 'post-new'])
    expect(svc.unsubscribePush).toHaveBeenCalledWith(bodyOf(oldSub))
    expect(svc.unsubscribePush.mock.calls[0]).toEqual([bodyOf(oldSub)])
    const options = f.registration.pushManager.subscribe.mock.calls[0]![0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array }
    expect(options.userVisibleOnly).toBe(true)
    expect([...options.applicationServerKey]).toEqual([...VAPID_BYTES])
    expect(svc.subscribePush).toHaveBeenCalledWith({ endpoint: f.current!.endpoint, keys: { p256dh: 'P2', auth: 'A2' } })
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
    expect(pushRegistrationCache.subscribed).toBe(true)
  })

  it('AC-14: an unchanged key resubscribes nothing', async () => {
    const f = setup({ permission: 'granted' })
    existingSub(f, VAPID_BYTES)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    svc.getPushVapidKey.mockResolvedValue(VAPID_KEY)

    await syncPush('u1')

    expect(svc.getPushVapidKey).toHaveBeenCalledTimes(1)
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
  })

  it('AC-14: a resubscribe that fails outside a gesture leaves state off: local subscription gone, own marker cleared, logged without the endpoint', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})
    const f = setup({ permission: 'granted' })
    const oldSub = existingSub(f, OTHER_BYTES)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    f.registration.pushManager.subscribe.mockRejectedValue(new Error('NotAllowedError'))

    await expect(syncPush('u1')).resolves.toBeUndefined()

    expect(svc.unsubscribePush).toHaveBeenCalledWith(bodyOf(oldSub))
    expect(oldSub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.current).toBeNull()
    expect(svc.subscribePush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(pushRegistrationCache.subscribed).toBe(false)
    expect(warn).toHaveBeenCalledWith('[push] sync failed', { reason: 'subscribe-failed' })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('push.example.test')
    warn.mockRestore()
  })

  it('AC-14: when the old endpoint cannot be deleted nothing is half done: the subscription and the marker stay for the next open', async () => {
    const f = setup({ permission: 'granted' })
    const oldSub = existingSub(f, OTHER_BYTES)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    svc.unsubscribePush.mockRejectedValue(new Error('offline'))

    await expect(syncPush('u1')).resolves.toBeUndefined()

    expect(oldSub.unsubscribe).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(f.current).toBe(oldSub)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
  })

  it('AC-14: an invalid key from the API is refused before it reaches the browser, and nothing changes', async () => {
    const f = setup({ permission: 'granted' })
    const oldSub = existingSub(f, OTHER_BYTES)
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    svc.getPushVapidKey.mockResolvedValue('not base64url!')

    await expect(syncPush('u1')).resolves.toBeUndefined()

    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(f.current).toBe(oldSub)
  })

  it('AC-14: a rotation for a subscription the user does not own is never repaired: it is dropped locally like any other', async () => {
    const f = setup({ permission: 'granted' })
    const oldSub = existingSub(f, OTHER_BYTES)

    await syncPush('u1')

    expect(svc.getPushVapidKey).not.toHaveBeenCalled()
    expect(oldSub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(f.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })
})

describe('cleanupPushOnLogout (AC-15, BR-04, D-09)', () => {
  async function ready(permission: NotificationPermission = 'granted') {
    const f = setup({ permission })
    const sub = existingSub(f)
    f.notifications = [{ close: vi.fn() }, { close: vi.fn() }]
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    return { f, sub }
  }

  it('AC-15: it DELETEs with skipAuthRecovery, unsubscribes locally, closes every delivered notification and clears the marker', async () => {
    const { f, sub } = await ready()

    await cleanupPushOnLogout({ timeoutMs: 1500 })

    expect(svc.unsubscribePush).toHaveBeenCalledTimes(1)
    expect(svc.unsubscribePush).toHaveBeenCalledWith(bodyOf(sub), { skipAuthRecovery: true })
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.current).toBeNull()
    for (const notification of f.notifications) expect(notification.close).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(f.requestPermission).not.toHaveBeenCalled()
    expect(f.register).not.toHaveBeenCalled()
  })

  it('AC-15: when the DELETE rejects the local cleanup is still complete and nothing is thrown', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})
    const { f, sub } = await ready()
    svc.unsubscribePush.mockRejectedValue(new Error(`401 ${sub.endpoint}`))

    await expect(cleanupPushOnLogout({ timeoutMs: 1500 })).resolves.toBeUndefined()

    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    for (const notification of f.notifications) expect(notification.close).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('push.example.test')
    warn.mockRestore()
  })

  it('AC-15: a DELETE that never settles ends at the timeout, and the local cleanup did not wait for it', async () => {
    vi.useFakeTimers()
    const { f, sub } = await ready()
    svc.unsubscribePush.mockReturnValue(new Promise(() => {}))
    let settled = false
    const pending = cleanupPushOnLogout({ timeoutMs: 1500 }).then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(1499)
    expect(settled).toBe(false)
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    for (const notification of f.notifications) expect(notification.close).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('AC-15: it clears the timer when everything finishes early', async () => {
    vi.useFakeTimers()
    await ready()
    await cleanupPushOnLogout({ timeoutMs: 1500 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('AC-15: a failing local step (unsubscribe, notifications) does not stop the others or the marker clear', async () => {
    const { f, sub } = await ready()
    sub.unsubscribe.mockRejectedValue(new Error('x'))
    f.registration.getNotifications.mockRejectedValue(new Error('y'))

    await expect(cleanupPushOnLogout({ timeoutMs: 1500 })).resolves.toBeUndefined()

    expect(svc.unsubscribePush).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-15: one notification that cannot close does not keep the others open', async () => {
    const { f } = await ready()
    f.notifications[0]!.close.mockImplementation(() => {
      throw new Error('z')
    })

    await cleanupPushOnLogout({ timeoutMs: 1500 })

    expect(f.notifications[1]!.close).toHaveBeenCalledTimes(1)
  })

  it('AC-15: with no subscription it still closes notifications and clears the marker, and calls nothing', async () => {
    const f = setup({ permission: 'granted' })
    f.notifications = [{ close: vi.fn() }]
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')

    await cleanupPushOnLogout({ timeoutMs: 1500 })

    expect(svc.unsubscribePush).not.toHaveBeenCalled()
    expect(f.notifications[0]!.close).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-15: with no worker at all the marker is still cleared', async () => {
    setup({ registered: false })
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    await cleanupPushOnLogout({ timeoutMs: 1500 })
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    Reflect.deleteProperty(navigator, 'serviceWorker')
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    await expect(cleanupPushOnLogout({ timeoutMs: 1500 })).resolves.toBeUndefined()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
  })

  it('AC-16, BR-05: in Electron it reads and calls nothing', async () => {
    const { f } = await ready()
    window.electronAPI = {} as typeof window.electronAPI

    await cleanupPushOnLogout({ timeoutMs: 1500 })

    expect(f.getRegistration).not.toHaveBeenCalled()
    expect(svc.unsubscribePush).not.toHaveBeenCalled()
  })
})
