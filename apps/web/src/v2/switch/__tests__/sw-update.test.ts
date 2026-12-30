import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SKIP_WAITING_MESSAGE, SW_SCOPE, SW_URL } from '@/lib/pwa/sw-protocol'
import { getUpdateAction, setUpdateAction } from '@/lib/pwa/update-action'
import { registerServiceWorker } from '../sw-update'

// ALY-273.3 (AC-02, AC-03, AC-16, BR-05): the lazy module that registers /hq/sw.js. Every guard is checked through the
// public entry `registerServiceWorker()`; the browser is a fake `navigator.serviceWorker`, time is fake.

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/services/logger.service', () => ({ Logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const isElectron = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/desktop', () => ({ isElectron }))

const toastFn = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('@v2/ui', () => ({ toast: Object.assign(toastFn, { dismiss: toastDismiss }) }))
const flushAll = vi.hoisted(() => vi.fn((_timeoutMs?: number) => Promise.resolve()))
vi.mock('@/lib/local-drafts', () => ({ flushAll }))
const reloadPage = vi.hoisted(() => vi.fn())
vi.mock('@v2/patterns/shared/reload', () => ({ reloadPage }))

const HOUR = 60 * 60 * 1000
const UPDATE_TOAST_ID = 'sw-update-available'
const UPDATE_TEXT = 'A new version of Allye is available.'

class FakeWorker extends EventTarget {
  state: ServiceWorkerState = 'installed'
  postMessage = vi.fn()
}
class FakeRegistration extends EventTarget {
  waiting: FakeWorker | null = null
  installing: FakeWorker | null = null
  update = vi.fn(() => Promise.resolve())
}
class FakeContainer extends EventTarget {
  controller: unknown = null
  register = vi.fn()
}

/** Lets the register() promise chain settle (no timers involved). */
async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

function setReadyState(state: DocumentReadyState) {
  vi.spyOn(document, 'readyState', 'get').mockReturnValue(state)
}
function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('registerServiceWorker (ALY-273.3)', () => {
  let update: ReturnType<typeof vi.fn>
  let register: ReturnType<typeof vi.fn>
  let registration: FakeRegistration
  let container: FakeContainer
  const stops: Array<() => void> = []
  const start = () => {
    const stop = registerServiceWorker()
    stops.push(stop)
    return stop
  }

  beforeEach(() => {
    vi.useFakeTimers()
    warn.mockClear()
    toastFn.mockClear()
    toastDismiss.mockClear()
    flushAll.mockClear()
    flushAll.mockImplementation(() => Promise.resolve())
    reloadPage.mockClear()
    setUpdateAction(null)
    isElectron.mockReturnValue(false)
    registration = new FakeRegistration()
    update = registration.update
    container = new FakeContainer()
    register = container.register
    register.mockImplementation(() => Promise.resolve(registration))
    vi.stubGlobal('navigator', { serviceWorker: container })
    vi.stubEnv('PROD', true)
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_PWA_KILL', '')
    setReadyState('complete')
  })
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  describe('AC-02: registration', () => {
    it('registers the worker at once when the page has already loaded, with the exact URL, scope and updateViaCache', async () => {
      start()
      await flush()
      expect(register).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledWith(SW_URL, { scope: SW_SCOPE, updateViaCache: 'none' })
      expect(SW_URL).toBe('/hq/sw.js')
      expect(SW_SCOPE).toBe('/hq/')
    })

    it('waits for the load event while the document is still loading', async () => {
      setReadyState('loading')
      start()
      await flush()
      expect(register).not.toHaveBeenCalled()
      window.dispatchEvent(new Event('load'))
      await flush()
      expect(register).toHaveBeenCalledTimes(1)
      window.dispatchEvent(new Event('load'))
      await flush()
      expect(register).toHaveBeenCalledTimes(1)
    })

    it('does not register when stopped before the load event', async () => {
      setReadyState('loading')
      const stop = start()
      stop()
      window.dispatchEvent(new Event('load'))
      await flush()
      expect(register).not.toHaveBeenCalled()
    })
  })

  describe('AC-03 and BR-05: where the worker is never registered', () => {
    it('does nothing in Electron (runtime guard)', async () => {
      isElectron.mockReturnValue(true)
      start()
      await flush()
      expect(register).not.toHaveBeenCalled()
    })

    it('does nothing under the Vite dev server (not a production build)', async () => {
      vi.stubEnv('PROD', false)
      vi.stubEnv('MODE', 'development')
      start()
      await flush()
      expect(register).not.toHaveBeenCalled()
    })

    it('does nothing in the desktop build mode', async () => {
      vi.stubEnv('MODE', 'desktop')
      start()
      await flush()
      expect(register).not.toHaveBeenCalled()
    })

    it('does nothing when the kill switch constant is exactly 1', async () => {
      vi.stubEnv('VITE_PWA_KILL', '1')
      start()
      await flush()
      expect(register).not.toHaveBeenCalled()
    })

    it('registers when the kill constant is any other value (only the exact 1 kills)', async () => {
      vi.stubEnv('VITE_PWA_KILL', '0')
      start()
      await flush()
      expect(register).toHaveBeenCalledTimes(1)
    })
  })

  describe('failure: the app runs as today, logged once, never thrown', () => {
    it('logs a rejected registration once and does not throw', async () => {
      register.mockReturnValue(Promise.reject(new TypeError('SecurityError at https://x.test/secret')))
      expect(() => start()).not.toThrow()
      await flush()
      expect(warn).toHaveBeenCalledTimes(1)
      const [message, context] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(message).toMatch(/service worker/i)
      expect(JSON.stringify(context)).not.toContain('secret')
    })

    it('logs a synchronous throw of register() once', async () => {
      register.mockImplementation(() => {
        throw new Error('boom')
      })
      expect(() => start()).not.toThrow()
      await flush()
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('logs once and does nothing when the browser has no service worker', async () => {
      vi.stubGlobal('navigator', {})
      expect(() => start()).not.toThrow()
      await flush()
      expect(register).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('schedules no update after a failed registration', async () => {
      register.mockReturnValue(Promise.reject(new Error('a')))
      start()
      await flush()
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(update).not.toHaveBeenCalled()
    })
  })

  describe('AC-16: update checks', () => {
    it('calls update() when the page becomes visible', async () => {
      start()
      await flush()
      setVisibility('visible')
      expect(update).toHaveBeenCalledTimes(1)
    })

    it('does not call update() when the page becomes hidden', async () => {
      start()
      await flush()
      setVisibility('hidden')
      expect(update).not.toHaveBeenCalled()
    })

    it('calls update() every hour while the page stays open', async () => {
      start()
      await flush()
      expect(update).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(HOUR - 1)
      expect(update).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(update).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(update).toHaveBeenCalledTimes(2)
    })

    it('swallows a rejected update() (hourly and on visible)', async () => {
      update.mockReturnValue(Promise.reject(new Error('offline')))
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        start()
        await flush()
        setVisibility('visible')
        await vi.advanceTimersByTimeAsync(HOUR)
        await flush()
        expect(update).toHaveBeenCalledTimes(2)
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('swallows a synchronous throw of update()', async () => {
      update.mockImplementation(() => {
        throw new Error('invalid state')
      })
      start()
      await flush()
      expect(() => setVisibility('visible')).not.toThrow()
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(update).toHaveBeenCalledTimes(2)
    })

    it('the cleanup clears the interval and the visibility listener', async () => {
      const stop = start()
      await flush()
      stop()
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(HOUR * 3)
      expect(update).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('stopping before the registration resolves schedules nothing', async () => {
      let resolve!: (value: FakeRegistration) => void
      register.mockReturnValue(new Promise((r) => (resolve = r)))
      const stop = start()
      await flush()
      stop()
      resolve(registration)
      await flush()
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(update).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})

// ALY-273.4 (AC-12 to AC-15, BR-03, D-09, D-17): the new-version prompt. The browser is a fake registration, worker and
// container (EventTargets); the toast, the flush and the reload are mocked at the seam; time is fake and never measured.
describe('new-version prompt (ALY-273.4)', () => {
  let registration: FakeRegistration
  let container: FakeContainer
  const stops: Array<() => void> = []
  const start = async () => {
    const stop = registerServiceWorker()
    stops.push(stop)
    await flush()
    return stop
  }
  const worker = () => new FakeWorker()
  /** The options the (last) toast call carried. */
  const lastOptions = () => toastFn.mock.calls.at(-1)?.[1] as {
    id: string
    duration: number
    action: { label: string; onClick: () => void }
    cancel: { label: string; onClick: () => void }
  }
  /** An updatefound whose installing worker reaches `installed`. */
  function install(next: FakeWorker, state: ServiceWorkerState = 'installed') {
    registration.installing = next
    registration.dispatchEvent(new Event('updatefound'))
    next.state = state
    next.dispatchEvent(new Event('statechange'))
  }
  async function pressReload() {
    lastOptions().action.onClick()
    await flush()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    toastFn.mockClear()
    toastDismiss.mockClear()
    flushAll.mockClear()
    flushAll.mockImplementation(() => Promise.resolve())
    reloadPage.mockClear()
    setUpdateAction(null)
    isElectron.mockReturnValue(false)
    registration = new FakeRegistration()
    container = new FakeContainer()
    container.controller = {}
    container.register.mockImplementation(() => Promise.resolve(registration))
    vi.stubGlobal('navigator', { serviceWorker: container })
    vi.stubEnv('PROD', true)
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_PWA_KILL', '')
    setReadyState('complete')
  })
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  describe('AC-12: the toast', () => {
    it('shows one persistent toast with the fixed id, the text, Reload and Later when a worker already waits and the page has a controller', async () => {
      registration.waiting = worker()
      await start()
      expect(toastFn).toHaveBeenCalledTimes(1)
      expect(toastFn.mock.calls[0]?.[0]).toBe(UPDATE_TEXT)
      const options = lastOptions()
      expect(options.id).toBe(UPDATE_TOAST_ID)
      expect(options.duration).toBe(Infinity)
      expect(options.action.label).toBe('Reload')
      expect(options.cancel.label).toBe('Later')
    })

    it('shows the toast when an installing worker reaches installed and the page has a controller', async () => {
      await start()
      expect(toastFn).not.toHaveBeenCalled()
      install(worker())
      expect(toastFn).toHaveBeenCalledTimes(1)
      expect(toastFn.mock.calls[0]?.[0]).toBe(UPDATE_TEXT)
    })

    it('does not show the toast while the installing worker is not installed yet', async () => {
      await start()
      install(worker(), 'installing')
      expect(toastFn).not.toHaveBeenCalled()
    })

    it('shows nothing on the first install (no controller), neither for a waiting nor for an installed worker', async () => {
      container.controller = null
      registration.waiting = worker()
      await start()
      install(worker())
      expect(toastFn).not.toHaveBeenCalled()
      expect(getUpdateAction()).toBeNull()
    })

    it('shows nothing in Electron (nothing is registered at all)', async () => {
      isElectron.mockReturnValue(true)
      registration.waiting = worker()
      await start()
      expect(toastFn).not.toHaveBeenCalled()
      expect(getUpdateAction()).toBeNull()
    })

    it('does not stack a second toast for the same worker (waiting at register, then the same one installed)', async () => {
      const waiting = worker()
      registration.waiting = waiting
      await start()
      install(waiting)
      install(waiting)
      expect(toastFn).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-13 and BR-03: Reload', () => {
    it('flushes first (bounded at 2 s), then posts SKIP_WAITING, then reloads exactly once on controllerchange', async () => {
      const waiting = worker()
      registration.waiting = waiting
      const order: string[] = []
      flushAll.mockImplementation(() => {
        order.push('flush')
        return Promise.resolve()
      })
      waiting.postMessage.mockImplementation(() => order.push('post'))
      reloadPage.mockImplementation(() => order.push('reload'))
      await start()
      await pressReload()
      expect(flushAll).toHaveBeenCalledWith(2000)
      expect(waiting.postMessage).toHaveBeenCalledWith(SKIP_WAITING_MESSAGE)
      expect(reloadPage).not.toHaveBeenCalled()
      container.dispatchEvent(new Event('controllerchange'))
      container.dispatchEvent(new Event('controllerchange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(order).toEqual(['flush', 'post', 'reload'])
    })

    it('does not post SKIP_WAITING or reload before the flush has settled, even if controllerchange comes first', async () => {
      const waiting = worker()
      registration.waiting = waiting
      let settle!: () => void
      flushAll.mockImplementation(() => new Promise<void>((resolve) => (settle = resolve)))
      await start()
      await pressReload()
      container.dispatchEvent(new Event('controllerchange'))
      await flush()
      expect(waiting.postMessage).not.toHaveBeenCalled()
      expect(reloadPage).not.toHaveBeenCalled()
      settle()
      await flush()
      expect(waiting.postMessage).toHaveBeenCalledTimes(1)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('reloads once after 3 s when no controllerchange arrives, and not before', async () => {
      registration.waiting = worker()
      await start()
      await pressReload()
      await vi.advanceTimersByTimeAsync(2999)
      expect(reloadPage).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(reloadPage).toHaveBeenCalledTimes(1)
      container.dispatchEvent(new Event('controllerchange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('a controllerchange before the 3 s fallback cancels the fallback (never two reloads)', async () => {
      registration.waiting = worker()
      const stop = await start()
      await pressReload()
      container.dispatchEvent(new Event('controllerchange'))
      stop() // the hourly update timer is not the fallback
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('pressing Reload twice flushes, posts and reloads once', async () => {
      const waiting = worker()
      registration.waiting = waiting
      await start()
      lastOptions().action.onClick()
      lastOptions().action.onClick()
      await flush()
      container.dispatchEvent(new Event('controllerchange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(flushAll).toHaveBeenCalledTimes(1)
      expect(waiting.postMessage).toHaveBeenCalledTimes(1)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('still posts and reloads when the flush rejects (flushAll never should)', async () => {
      const waiting = worker()
      registration.waiting = waiting
      flushAll.mockImplementation(() => Promise.reject(new Error('x')))
      await start()
      await pressReload()
      expect(waiting.postMessage).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(3000)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('still reloads after 3 s when the worker cannot be messaged', async () => {
      const waiting = worker()
      waiting.postMessage.mockImplementation(() => {
        throw new Error('gone')
      })
      registration.waiting = waiting
      await start()
      await pressReload()
      await vi.advanceTimersByTimeAsync(3000)
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-15: a tab that did not press Reload', () => {
    it('does not reload on controllerchange, with the toast showing or after Later', async () => {
      registration.waiting = worker()
      await start()
      container.dispatchEvent(new Event('controllerchange'))
      lastOptions().cancel.onClick()
      container.dispatchEvent(new Event('controllerchange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(reloadPage).not.toHaveBeenCalled()
    })

    it('does not reload on controllerchange when no update was ever offered', async () => {
      await start()
      container.dispatchEvent(new Event('controllerchange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(reloadPage).not.toHaveBeenCalled()
    })
  })

  describe('AC-14: Later', () => {
    it('dismisses the toast, keeps the app running (no reload, no flush) and keeps the update action', async () => {
      registration.waiting = worker()
      await start()
      lastOptions().cancel.onClick()
      expect(toastDismiss).toHaveBeenCalledWith(UPDATE_TOAST_ID)
      expect(flushAll).not.toHaveBeenCalled()
      expect(reloadPage).not.toHaveBeenCalled()
      expect(getUpdateAction()).not.toBeNull()
    })

    it('does not show again for the same worker', async () => {
      const waiting = worker()
      registration.waiting = waiting
      await start()
      lastOptions().cancel.onClick()
      install(waiting)
      expect(toastFn).toHaveBeenCalledTimes(1)
    })

    it('shows again, with the same id, for a newer waiting worker, and Reload then targets the newer one', async () => {
      const older = worker()
      const newer = worker()
      registration.waiting = older
      await start()
      lastOptions().cancel.onClick()
      install(newer)
      expect(toastFn).toHaveBeenCalledTimes(2)
      expect(lastOptions().id).toBe(UPDATE_TOAST_ID)
      await pressReload()
      expect(newer.postMessage).toHaveBeenCalledWith(SKIP_WAITING_MESSAGE)
      expect(older.postMessage).not.toHaveBeenCalled()
    })

    it('shows again at the next app start (a fresh registration, nothing persisted)', async () => {
      registration.waiting = worker()
      const stop = await start()
      lastOptions().cancel.onClick()
      stop()
      await start()
      expect(toastFn).toHaveBeenCalledTimes(2)
    })
  })

  describe('D-17: the update action', () => {
    it('is the same Reload as the toast button: flush, post, reload', async () => {
      const waiting = worker()
      registration.waiting = waiting
      await start()
      const action = getUpdateAction()
      expect(action).not.toBeNull()
      void action?.()
      await flush()
      expect(flushAll).toHaveBeenCalledWith(2000)
      expect(waiting.postMessage).toHaveBeenCalledWith(SKIP_WAITING_MESSAGE)
      container.dispatchEvent(new Event('controllerchange'))
      expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('is set only while a worker waits, with a controller', async () => {
      await start()
      expect(getUpdateAction()).toBeNull()
      install(worker())
      expect(getUpdateAction()).not.toBeNull()
    })

    it('is cleared, with the toast, when the offered worker becomes redundant', async () => {
      const waiting = worker()
      registration.waiting = waiting
      await start()
      waiting.state = 'redundant'
      waiting.dispatchEvent(new Event('statechange'))
      expect(getUpdateAction()).toBeNull()
      expect(toastDismiss).toHaveBeenCalledWith(UPDATE_TOAST_ID)
    })

    it('is cleared by the cleanup', async () => {
      registration.waiting = worker()
      const stop = await start()
      stop()
      expect(getUpdateAction()).toBeNull()
    })

    it('is not set again by a late event after the cleanup', async () => {
      const stop = await start()
      stop()
      install(worker())
      expect(getUpdateAction()).toBeNull()
      expect(toastFn).not.toHaveBeenCalled()
    })
  })
})
