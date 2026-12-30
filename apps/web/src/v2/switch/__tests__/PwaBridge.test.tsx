import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDraftMirror, resetLocalDraftsForTests } from '@/lib/local-drafts'
import { storeVerifier, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import { hasDirtyWork, registerDirtyWork } from '@v2/patterns/shared/dirty-work'
import { PwaBridge } from '../PwaBridge'

// ALY-273.3 (AC-02, AC-03, D-04): the eager bridge renders nothing and imports the lazy module only when every guard
// passes. ALY-273.5 extends this file with the chunk-recovery tests.

const stop = vi.hoisted(() => vi.fn())
const registerServiceWorker = vi.hoisted(() => vi.fn(() => stop))
const loaded = vi.hoisted(() => vi.fn())
vi.mock('../sw-update', () => {
  loaded()
  return { registerServiceWorker }
})
const reloadPage = vi.hoisted(() => vi.fn())
vi.mock('@v2/patterns/shared/reload', () => ({ reloadPage }))
const isElectron = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/desktop', () => ({ isElectron }))

async function settle() {
  await vi.waitFor(() => undefined)
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe('PwaBridge (ALY-273.3)', () => {
  beforeEach(() => {
    stop.mockClear()
    registerServiceWorker.mockClear()
    loaded.mockClear()
    isElectron.mockReturnValue(false)
    vi.stubEnv('PROD', true)
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_PWA_KILL', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('renders nothing', () => {
    const { container } = render(<PwaBridge />)
    expect(container).toBeEmptyDOMElement()
  })

  it('imports sw-update after mount and starts the registration when every guard passes', async () => {
    render(<PwaBridge />)
    await vi.waitFor(() => expect(registerServiceWorker).toHaveBeenCalledTimes(1))
  })

  it('stops the registration on unmount', async () => {
    const { unmount } = render(<PwaBridge />)
    await vi.waitFor(() => expect(registerServiceWorker).toHaveBeenCalledTimes(1))
    unmount()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('does not start a registration that finished loading after the unmount', async () => {
    const { unmount } = render(<PwaBridge />)
    unmount()
    await settle()
    expect(registerServiceWorker).not.toHaveBeenCalled()
  })

  it.each([
    ['the desktop build mode', () => vi.stubEnv('MODE', 'desktop')],
    ['the dev server', () => vi.stubEnv('PROD', false)],
    ['the kill constant', () => vi.stubEnv('VITE_PWA_KILL', '1')],
    ['Electron at run time', () => isElectron.mockReturnValue(true)],
  ])('does not import sw-update under %s', async (_name, arrange) => {
    arrange()
    render(<PwaBridge />)
    await settle()
    expect(loaded).not.toHaveBeenCalled()
    expect(registerServiceWorker).not.toHaveBeenCalled()
  })
})

// ALY-273.5 (AC-17, BR-03, D-10): one guarded automatic reload on `vite:preloadError`, web production only.
describe('PwaBridge chunk recovery (ALY-273.5)', () => {
  const SCOPE = { tenant: 't1', user: 'u1', team: 'tm1', entity: 'spec-1', field: 'content', kind: 'spec' } as const
  const BUILD = 'abc1234'
  const KEY = `allye:chunk-reload:${BUILD}`
  let online: ReturnType<typeof vi.spyOn>
  let meta: HTMLMetaElement

  function fire(): Event {
    const event = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(event)
    return event
  }

  beforeEach(() => {
    reloadPage.mockClear()
    registerServiceWorker.mockClear()
    isElectron.mockReturnValue(false)
    vi.stubEnv('PROD', true)
    vi.stubEnv('MODE', 'production')
    vi.stubEnv('VITE_PWA_KILL', '')
    online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    meta = document.createElement('meta')
    meta.name = 'app-version'
    meta.content = BUILD
    document.head.append(meta)
    sessionStorage.clear()
    localStorage.clear()
    resetLocalDraftsForTests()
    window.history.pushState({}, '', '/hq/')
  })
  afterEach(() => {
    meta.remove()
    online.mockRestore()
    resetLocalDraftsForTests()
    sessionStorage.clear()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    window.history.pushState({}, '', '/')
  })

  it('reloads once, with the key written first, when nothing blocks it', () => {
    render(<PwaBridge />)
    reloadPage.mockImplementation(() => {
      expect(sessionStorage.getItem(KEY)).not.toBeNull()
    })
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it('reloads only once for a repeated event of the same build id', () => {
    render(<PwaBridge />)
    fire()
    fire()
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it('never calls preventDefault on the event', () => {
    render(<PwaBridge />)
    const event = new Event('vite:preloadError', { cancelable: true })
    const prevent = vi.spyOn(event, 'preventDefault')
    window.dispatchEvent(event)
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(prevent).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    const blocked = new Event('vite:preloadError', { cancelable: true })
    const preventBlocked = vi.spyOn(blocked, 'preventDefault')
    window.dispatchEvent(blocked)
    expect(preventBlocked).not.toHaveBeenCalled()
  })

  it('a registered flusher blocks the automatic reload and leaves no key', () => {
    const unregister = makeDraftMirror(SCOPE).registerFlush(() => undefined)
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    unregister()
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  // ALY-292.2 (AC-04, AC-05, D-03): forms with unsaved text and no flusher join the dirty-work registry.
  it('a dirty-work probe blocks the automatic reload and leaves no key, then reloads once when it clears', () => {
    let dirty = true
    const unregister = registerDirtyWork(() => dirty)
    render(<PwaBridge />)
    fire()
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    dirty = false
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(KEY)).toBe('1')
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    unregister()
  })

  it('a throwing dirty-work probe blocks the reload and leaves no key', () => {
    const unregister = registerDirtyWork(() => {
      throw new Error('probe failed')
    })
    render(<PwaBridge />)
    expect(() => fire()).not.toThrow()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    unregister()
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it('reloads once exactly as before with no flusher and no dirty work registered', () => {
    expect(hasDirtyWork()).toBe(false)
    render(<PwaBridge />)
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(KEY)).toBe('1')
  })

  it('a second tab with a flusher stays while a tab without one reloads once', () => {
    // Each tab has its own page state (flushers) and its own sessionStorage.
    const tabA = new Map<string, string>()
    const tabB = new Map<string, string>()
    const storageOf = (map: Map<string, string>) =>
      ({
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, String(v)),
        removeItem: (k: string) => void map.delete(k),
      }) as Storage
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    const use = (map: Map<string, string>) =>
      Object.defineProperty(window, 'sessionStorage', { value: storageOf(map), configurable: true, writable: true })
    try {
      use(tabA)
      const unregister = makeDraftMirror(SCOPE).registerFlush(() => undefined)
      const first = render(<PwaBridge />)
      fire()
      expect(reloadPage).not.toHaveBeenCalled()
      expect(tabA.size).toBe(0)
      first.unmount()
      unregister()

      use(tabB)
      render(<PwaBridge />)
      fire()
      expect(reloadPage).toHaveBeenCalledTimes(1)
      expect(tabB.has(KEY)).toBe(true)
    } finally {
      if (original) Object.defineProperty(window, 'sessionStorage', original)
    }
  })

  it('does not reload while offline', () => {
    online.mockReturnValue(false)
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it.each(['/hq/auth/login', '/hq/auth/callback', '/hq/auth/mfa/verify'])('does not reload on %s', (path) => {
    window.history.pushState({}, '', path)
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
  })

  it('reloads on a path that only starts like the auth prefix', () => {
    window.history.pushState({}, '', '/hq/authors')
    render(<PwaBridge />)
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it.each(['allye_oauth_verifier', 'allye_oauth_return'])('does not reload while %s is pending, and keeps it', (key) => {
    sessionStorage.setItem(key, 'x')
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(key)).toBe('x')
  })

  it('does not reload while a real OAuth round trip is stored by lib/oauth-pkce, and reloads once it is taken', () => {
    storeVerifier('v'.repeat(43), '/home')
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    takeVerifier()
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    takeReturnPath()
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it('uses the dev key when the page carries no build id', () => {
    meta.remove()
    render(<PwaBridge />)
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('allye:chunk-reload:dev')).not.toBeNull()
  })

  it('does not reload for a build id that already reloaded, but does for a newer one', () => {
    sessionStorage.setItem(KEY, '1')
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    meta.content = 'def5678'
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['getItem throws', { getItem: () => { throw new Error('blocked') }, setItem: () => undefined, removeItem: () => undefined }],
    ['setItem throws', { getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => undefined }],
    ['writes are dropped', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }],
  ])('does not reload and does not throw when sessionStorage is unusable (%s)', (_name, stub) => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    Object.defineProperty(window, 'sessionStorage', { value: stub, configurable: true, writable: true })
    try {
      render(<PwaBridge />)
      expect(() => fire()).not.toThrow()
      expect(reloadPage).not.toHaveBeenCalled()
    } finally {
      if (original) Object.defineProperty(window, 'sessionStorage', original)
    }
  })

  it('does not reload when the sessionStorage accessor itself throws', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('denied', 'SecurityError')
      },
    })
    try {
      render(<PwaBridge />)
      expect(() => fire()).not.toThrow()
      expect(reloadPage).not.toHaveBeenCalled()
    } finally {
      if (original) Object.defineProperty(window, 'sessionStorage', original)
    }
  })

  it('removes the listener on unmount', () => {
    const { unmount } = render(<PwaBridge />)
    unmount()
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
  })

  it('listens regardless of the kill switch', () => {
    vi.stubEnv('VITE_PWA_KILL', '1')
    render(<PwaBridge />)
    fire()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(registerServiceWorker).not.toHaveBeenCalled()
  })

  // A stale chunk cannot happen with the local Electron files, and the dev server serves no hashed chunks.
  it.each([
    ['the desktop build mode', () => vi.stubEnv('MODE', 'desktop')],
    ['the dev server', () => vi.stubEnv('PROD', false)],
    ['Electron at run time', () => isElectron.mockReturnValue(true)],
  ])('does not listen under %s', (_name, arrange) => {
    arrange()
    render(<PwaBridge />)
    fire()
    expect(reloadPage).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })
})
