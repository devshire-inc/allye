// @vitest-environment node
// The service worker (ALY-273.2): the pure request classifier (AC-08), the network-first navigation and the
// hash-checked offline fallback (AC-09, AC-10, BR-02), the install guard (AC-11) and the wiring of sw.ts (D-08, D-13).
// The worker is exercised through its pure functions and a stubbed `self`, `caches` and `fetch`; no network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_PREFIX, SKIP_WAITING_MESSAGE, SW_SCOPE, SW_URL } from '../../lib/pwa/sw-protocol'
import { classifyRequest } from '../classify'
import type { ClassifyInput } from '../classify'
import { handleNavigation, handlePrecache, isSkipWaiting, precacheResponseAllowed, sha256Hex } from '../navigation'
import type { NavigationDeps } from '../navigation'

const ORIGIN = 'https://app.allye.test'
const PRECACHED = [
  `${ORIGIN}/hq/index.html`,
  `${ORIGIN}/hq/theme-boot.js`,
  `${ORIGIN}/hq/assets/index-1.js`,
  `${ORIGIN}/hq/assets/index-3.css`,
]
const isPrecached = (href: string) => PRECACHED.includes(href)

const request = (url: string, extra: Partial<ClassifyInput> = {}): ClassifyInput => ({
  method: 'GET',
  url,
  mode: 'no-cors',
  accept: '*/*',
  ...extra,
})
const classify = (input: ClassifyInput) => classifyRequest(input, ORIGIN, isPrecached)

describe('AC-08: the pure request classifier', () => {
  it('exposes the protocol constants of the page and the worker', () => {
    expect(SW_URL).toBe('/hq/sw.js')
    expect(SW_SCOPE).toBe('/hq/')
    expect(AUTH_PREFIX).toBe('/hq/auth/')
    expect(SKIP_WAITING_MESSAGE).toEqual({ type: 'SKIP_WAITING' })
  })

  // Every row below must never reach respondWith: the browser handles the request itself.
  it.each<[string, ClassifyInput]>([
    ['a POST', request(`${ORIGIN}/hq/assets/index-1.js`, { method: 'POST' })],
    ['a PUT', request(`${ORIGIN}/hq/assets/index-1.js`, { method: 'PUT' })],
    ['a DELETE', request(`${ORIGIN}/hq/x`, { method: 'DELETE' })],
    ['a HEAD', request(`${ORIGIN}/hq/assets/index-1.js`, { method: 'HEAD' })],
    ['a navigation POST', request(`${ORIGIN}/hq/`, { method: 'POST', mode: 'navigate' })],
    ['a cross-origin script', request('https://cdn.example.com/hq/assets/index-1.js')],
    ['a cross-origin navigation', request('https://other.example.com/hq/', { mode: 'navigate' })],
    ['the API on another origin', request('https://api.allye.app/api/specs')],
    ['an event stream', request(`${ORIGIN}/hq/assets/index-1.js`, { accept: 'text/event-stream' })],
    ['an event stream among other types', request(`${ORIGIN}/hq/x`, { accept: 'text/html, text/event-stream;q=0.9' })],
    ['an event stream on a navigation', request(`${ORIGIN}/hq/`, { mode: 'navigate', accept: 'text/event-stream' })],
    ['an /api path', request(`${ORIGIN}/api/specs`)],
    ['the /api root', request(`${ORIGIN}/api`)],
    ['an /api path with a query', request(`${ORIGIN}/api/live/stream?token=abc`)],
    ['an /api navigation', request(`${ORIGIN}/api/auth/google`, { mode: 'navigate' })],
    ['an /hq/api path', request(`${ORIGIN}/hq/api/specs`)],
    ['a signed S3 URL on this origin', request(`${ORIGIN}/hq/files/a.png?X-Amz-Signature=abc&X-Amz-Credential=k`)],
    ['a signed Google URL on this origin', request(`${ORIGIN}/hq/files/a.png?X-Goog-Signature=abc`)],
    ['a signed URL (sig)', request(`${ORIGIN}/hq/files/a.png?sig=abc&se=2026`)],
    ['a signed URL (Signature)', request(`${ORIGIN}/hq/files/a.png?Signature=abc&Expires=1`)],
    ['a signed navigation', request(`${ORIGIN}/hq/files/a.pdf?X-Amz-Signature=abc`, { mode: 'navigate' })],
    ['the OAuth callback', request(`${ORIGIN}/hq/auth/callback?code=abc`, { mode: 'navigate' })],
    ['the auth root', request(`${ORIGIN}/hq/auth/`, { mode: 'navigate' })],
    ['an auth sub-resource', request(`${ORIGIN}/hq/auth/x.js`)],
    ['an auth path even when precached', request(`${ORIGIN}/hq/auth/callback`)],
    ['a navigation outside /hq/', request(`${ORIGIN}/landing`, { mode: 'navigate' })],
    ['the origin root navigation', request(`${ORIGIN}/`, { mode: 'navigate' })],
    ['a sibling prefix of /hq/', request(`${ORIGIN}/hqx/`, { mode: 'navigate' })],
    ['an unknown sub-resource', request(`${ORIGIN}/hq/assets/lazy-9.js`)],
    ['a font', request(`${ORIGIN}/hq/assets/inter-latin.woff2`)],
    ['an icon', request(`${ORIGIN}/hq/icons/icon-192.png`)],
    ['the manifest', request(`${ORIGIN}/hq/manifest.webmanifest`)],
    ['the worker script', request(`${ORIGIN}/hq/sw.js`)],
    ['a precached file with a query', request(`${ORIGIN}/hq/assets/index-1.js?v=2`)],
    ['a precached file with an empty query', request(`${ORIGIN}/hq/assets/index-1.js?`)],
    ['a precached file with a signature', request(`${ORIGIN}/hq/assets/index-1.js?X-Amz-Signature=abc`)],
    ['a malformed URL', request('not a url')],
  ])('passes %s through (no respondWith)', (_name, input) => {
    expect(classify(input)).toBe('pass')
  })

  it.each<[string, ClassifyInput]>([
    ['the shell index', request(`${ORIGIN}/hq/index.html`)],
    ['theme-boot.js', request(`${ORIGIN}/hq/theme-boot.js`)],
    ['a hashed chunk', request(`${ORIGIN}/hq/assets/index-1.js`)],
    ['a hashed stylesheet', request(`${ORIGIN}/hq/assets/index-3.css`, { accept: 'text/css,*/*;q=0.1' })],
    ['a hashed chunk with a fragment', request(`${ORIGIN}/hq/assets/index-1.js#x`)],
  ])('serves %s from the precache', (_name, input) => {
    expect(classify(input)).toBe('precache')
  })

  it.each<[string, ClassifyInput]>([
    ['the app root', request(`${ORIGIN}/hq/`, { mode: 'navigate', accept: 'text/html' })],
    ['a deep route', request(`${ORIGIN}/hq/projects/ALY/specs/ALY-7`, { mode: 'navigate', accept: 'text/html' })],
    ['a route with a query', request(`${ORIGIN}/hq/todos?todo=abc&view=today`, { mode: 'navigate' })],
    ['index.html itself', request(`${ORIGIN}/hq/index.html`, { mode: 'navigate' })],
    ['a route that starts like auth', request(`${ORIGIN}/hq/authors`, { mode: 'navigate' })],
  ])('answers %s with the network-first navigation', (_name, input) => {
    expect(classify(input)).toBe('navigate')
  })

  it('compares the origin exactly (a lookalike host passes)', () => {
    expect(classify(request('https://app.allye.test.evil.com/hq/assets/index-1.js'))).toBe('pass')
    expect(classify(request(`http://app.allye.test/hq/assets/index-1.js`))).toBe('pass')
  })
})

/** A response the stubs hand out; `text` is its body. */
const page = (text: string, init: ResponseInit = {}) => new Response(text, { status: 200, ...init })

describe('sha256Hex', () => {
  it('hashes bytes to the lowercase hex digest', async () => {
    const bytes = new TextEncoder().encode('abc')
    expect(await sha256Hex(bytes.buffer as ArrayBuffer)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('AC-09, AC-10, BR-02: navigation is network-first with a hash-checked offline fallback', () => {
  const INDEX_HTML = '<!doctype html><title>current</title>'
  const OLD_HTML = '<!doctype html><title>old</title>'
  let indexRevision: string
  let bootRevision: string
  const BOOT_JS = 'self.themeBoot = true'

  beforeEach(async () => {
    indexRevision = await sha256Hex(new TextEncoder().encode(INDEX_HTML).buffer as ArrayBuffer)
    bootRevision = await sha256Hex(new TextEncoder().encode(BOOT_JS).buffer as ArrayBuffer)
  })

  function deps(overrides: Partial<NavigationDeps> & { cached?: Record<string, Response | undefined> } = {}) {
    const { cached = {}, ...rest } = overrides
    const fetchMock = vi.fn<NavigationDeps['fetch']>(async () => page('network'))
    const matchPrecache = vi.fn<NavigationDeps['matchPrecache']>(async (url) => cached[url])
    const all: NavigationDeps = {
      fetch: fetchMock,
      matchPrecache,
      sha256: sha256Hex,
      revisions: { 'index.html': indexRevision, 'theme-boot.js': bootRevision },
      ...rest,
    }
    return { all, fetchMock, matchPrecache }
  }
  const navigation = () => new Request(`${ORIGIN}/hq/projects/ALY`)

  it('answers with the plain fetch of the very request and never asks the precache while online', async () => {
    const { all, fetchMock, matchPrecache } = deps({ cached: { 'index.html': page(OLD_HTML) } })
    const req = navigation()
    const response = await handleNavigation(req, all)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]).toEqual([req])
    expect(await response.text()).toBe('network')
    expect(matchPrecache).not.toHaveBeenCalled()
  })

  it('an old worker with an old cached index.html still gets the current page online (BR-02)', async () => {
    const current = page(INDEX_HTML)
    const { all } = deps({ fetch: async () => current, cached: { 'index.html': page(OLD_HTML) } })
    const response = await handleNavigation(navigation(), all)
    expect(response).toBe(current)
    expect(await response.text()).toBe(INDEX_HTML)
  })

  it.each([404, 500, 502, 503])('returns the network response whatever its status (%i)', async (status) => {
    const failing = page('nope', { status })
    const { all, matchPrecache } = deps({ fetch: async () => failing, cached: { 'index.html': page(INDEX_HTML) } })
    const response = await handleNavigation(navigation(), all)
    expect(response).toBe(failing)
    expect(response.status).toBe(status)
    expect(matchPrecache).not.toHaveBeenCalled()
  })

  it('returns a redirect response from the network as it is', async () => {
    const redirect = new Response(null, { status: 302, headers: { location: '/hq/' } })
    const { all } = deps({ fetch: async () => redirect })
    expect(await handleNavigation(navigation(), all)).toBe(redirect)
  })

  it('offline: answers from the precached index.html when its sha256 matches the embedded revision', async () => {
    const cachedIndex = page(INDEX_HTML, { headers: { 'content-type': 'text/html' } })
    const { all, matchPrecache } = deps({ fetch: async () => Promise.reject(new TypeError('Failed to fetch')), cached: { 'index.html': cachedIndex } })
    const response = await handleNavigation(navigation(), all)
    expect(matchPrecache).toHaveBeenCalledWith('index.html')
    expect(response).toBe(cachedIndex)
    expect(await response.text()).toBe(INDEX_HTML)
  })

  it('offline: a cached index.html whose sha256 differs is a network error, not a page', async () => {
    const failure = new TypeError('Failed to fetch')
    const { all } = deps({ fetch: async () => Promise.reject(failure), cached: { 'index.html': page(OLD_HTML) } })
    await expect(handleNavigation(navigation(), all)).rejects.toBe(failure)
  })

  it('offline: a poisoned index.html is rejected even when it is valid HTML', async () => {
    const failure = new TypeError('Failed to fetch')
    const { all } = deps({ fetch: async () => Promise.reject(failure), cached: { 'index.html': page('<script>steal()</script>') } })
    await expect(handleNavigation(navigation(), all)).rejects.toBe(failure)
  })

  it('offline with an empty precache: a network error', async () => {
    const failure = new TypeError('Failed to fetch')
    const { all } = deps({ fetch: async () => Promise.reject(failure) })
    await expect(handleNavigation(navigation(), all)).rejects.toBe(failure)
  })

  it('offline without an embedded revision: a network error (nothing to compare with)', async () => {
    const failure = new TypeError('Failed to fetch')
    const { all } = deps({ fetch: async () => Promise.reject(failure), revisions: {}, cached: { 'index.html': page(INDEX_HTML) } })
    await expect(handleNavigation(navigation(), all)).rejects.toBe(failure)
  })

  it('the fallback hashes a clone, so the body it returns is still readable once', async () => {
    const cachedIndex = page(INDEX_HTML)
    const { all } = deps({ fetch: async () => Promise.reject(new TypeError('x')), cached: { 'index.html': cachedIndex } })
    const response = await handleNavigation(navigation(), all)
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe(INDEX_HTML)
  })

  describe('handlePrecache: theme-boot.js is network-first and hash-checked, hashed chunks are cache-first', () => {
    const boot = () => new Request(`${ORIGIN}/hq/theme-boot.js`)
    const chunk = () => new Request(`${ORIGIN}/hq/assets/index-1.js`)

    it('theme-boot.js online: the plain network response, whatever its status', async () => {
      const gone = page('gone', { status: 404 })
      const { all, matchPrecache } = deps({ fetch: async () => gone, cached: { 'theme-boot.js': page('old') } })
      expect(await handlePrecache(boot(), all)).toBe(gone)
      expect(matchPrecache).not.toHaveBeenCalled()
    })

    it('theme-boot.js offline: the cached script only when its sha256 matches', async () => {
      const ok = page(BOOT_JS)
      const offline = { fetch: async () => Promise.reject(new TypeError('x')) }
      expect(await handlePrecache(boot(), deps({ ...offline, cached: { 'theme-boot.js': ok } }).all)).toBe(ok)
      await expect(handlePrecache(boot(), deps({ ...offline, cached: { 'theme-boot.js': page('tampered') } }).all)).rejects.toBeInstanceOf(TypeError)
      await expect(handlePrecache(boot(), deps({ ...offline }).all)).rejects.toBeInstanceOf(TypeError)
    })

    it('index.html asked as a sub-resource follows the same rule', async () => {
      const offline = { fetch: async () => Promise.reject(new TypeError('x')) }
      const sub = new Request(`${ORIGIN}/hq/index.html`)
      expect(await (await handlePrecache(sub, deps({ ...offline, cached: { 'index.html': page(INDEX_HTML) } }).all)).text()).toBe(INDEX_HTML)
      await expect(handlePrecache(sub, deps({ ...offline, cached: { 'index.html': page(OLD_HTML) } }).all)).rejects.toBeInstanceOf(TypeError)
    })

    it('a hashed chunk is cache-first: the precached copy wins and the network is not asked', async () => {
      const cachedChunk = page('export {}')
      const { all, fetchMock, matchPrecache } = deps({ cached: { [`${ORIGIN}/hq/assets/index-1.js`]: cachedChunk } })
      const req = chunk()
      expect(await handlePrecache(req, all)).toBe(cachedChunk)
      expect(matchPrecache).toHaveBeenCalledWith(req.url)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('a hashed chunk missing from the cache falls back to the plain fetch', async () => {
      const { all, fetchMock } = deps()
      const req = chunk()
      expect(await (await handlePrecache(req, all)).text()).toBe('network')
      expect(fetchMock).toHaveBeenCalledWith(req)
    })
  })
})

describe('AC-11: the install guard', () => {
  const js = (extra: ResponseInit = {}) => new Response('export {}', { status: 200, headers: { 'content-type': 'text/javascript' }, ...extra })
  const html = (status = 200) => new Response('<!doctype html>', { status, headers: { 'content-type': 'text/html; charset=utf-8' } })

  it('lets a script, a stylesheet and the shell HTML through', () => {
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, js())).toBe(true)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-3.css`, new Response('a{}', { headers: { 'content-type': 'text/css' } }))).toBe(true)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/index.html`, html())).toBe(true)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/index.html?__WB_REVISION__=abc`, html())).toBe(true)
  })

  it.each([400, 404, 500, 503])('refuses a response that is not ok (%i)', (status) => {
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, js({ status }))).toBe(false)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/index.html`, html(status))).toBe(false)
  })

  it('refuses text/html at a non-HTML URL (the SPA fallback answered a chunk URL)', () => {
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, html())).toBe(false)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/theme-boot.js`, html())).toBe(false)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-3.css?__WB_REVISION__=x`, html())).toBe(false)
  })

  it('refuses a response with no content type at a script URL only when it is HTML-typed', () => {
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, new Response('x'))).toBe(true)
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, new Response('x', { headers: { 'content-type': 'TEXT/HTML' } }))).toBe(false)
  })

  it('refuses a missing response', () => {
    expect(precacheResponseAllowed(`${ORIGIN}/hq/assets/index-1.js`, undefined)).toBe(false)
  })
})

describe('isSkipWaiting: the only message the worker obeys', () => {
  it('accepts exactly the SKIP_WAITING message', () => {
    expect(isSkipWaiting({ type: 'SKIP_WAITING' })).toBe(true)
    expect(isSkipWaiting(SKIP_WAITING_MESSAGE)).toBe(true)
  })

  it.each([undefined, null, 'SKIP_WAITING', 1, [], {}, { type: 'skip_waiting' }, { type: 'CLAIM' }, { kind: 'SKIP_WAITING' }, { type: ['SKIP_WAITING'] }])('ignores %j', (data) => {
    expect(isSkipWaiting(data)).toBe(false)
  })
})

// --- sw.ts: wiring against a stubbed self ---------------------------------------------------------------------

interface FakeEvent {
  request?: Request
  notification?: { close: () => void; data?: unknown }
  data?: unknown
  respondWith?: (response: Promise<Response>) => void
  waitUntil?: (promise: Promise<unknown>) => void
}

describe('sw.ts wiring (D-08, D-13, D-06)', () => {
  const listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
  const skipWaiting = vi.fn()
  const claim = vi.fn()
  const precache = vi.fn()
  const cleanupOutdatedCaches = vi.fn()
  const addPlugins = vi.fn()
  const matchPrecache = vi.fn(async (_url: string | Request): Promise<Response | undefined> => undefined)
  const precacheAndRoute = vi.fn()
  const registerRoute = vi.fn()
  const fetchStub = vi.fn()
  const showNotification = vi.fn(async (_title: string, _options: unknown): Promise<void> => undefined)
  const matchAll = vi.fn(async (_options: unknown): Promise<unknown[]> => [])
  const openWindow = vi.fn(async (_url: string): Promise<null> => null)
  /** Reads of `self.registration` and `self.clients` since the stub was installed (module load must make none). */
  let reads: { registration: number; clients: number }

  const BOOT = 'self.themeBoot = true'
  let manifest: Array<{ url: string; revision: string | null }>

  beforeEach(async () => {
    for (const key of Object.keys(listeners)) delete listeners[key]
    vi.resetModules()
    for (const mock of [skipWaiting, claim, precache, cleanupOutdatedCaches, addPlugins, matchPrecache, precacheAndRoute, registerRoute, fetchStub, showNotification, matchAll, openWindow]) mock.mockClear()
    reads = { registration: 0, clients: 0 }
    manifest = [
      { url: 'index.html', revision: await sha256Hex(new TextEncoder().encode('<!doctype html>').buffer as ArrayBuffer) },
      { url: 'theme-boot.js', revision: await sha256Hex(new TextEncoder().encode(BOOT).buffer as ArrayBuffer) },
      { url: 'assets/index-1.js', revision: null },
      { url: 'assets/index-3.css', revision: null },
    ]
    vi.stubGlobal('self', {
      __WB_MANIFEST: manifest,
      location: new URL(`${ORIGIN}/hq/sw.js`),
      addEventListener: (type: string, listener: (event: FakeEvent) => void) => {
        ;(listeners[type] ??= []).push(listener)
      },
      skipWaiting,
      get registration() {
        reads.registration += 1
        return { showNotification }
      },
      get clients() {
        reads.clients += 1
        return { claim, matchAll, openWindow }
      },
    })
    vi.stubGlobal('fetch', fetchStub)
    vi.doMock('workbox-precaching', () => ({ precache, cleanupOutdatedCaches, addPlugins, matchPrecache, precacheAndRoute, registerRoute }))
    await import('../sw')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.doUnmock('workbox-precaching')
  })

  /** A stand-in for a FetchEvent request: Node cannot build a Request with mode "navigate". */
  function fake(url: string, mode = 'cors', init: { method?: string; accept?: string } = {}): Request {
    return { url, mode, method: init.method ?? 'GET', headers: new Headers(init.accept === undefined ? {} : { accept: init.accept }) } as unknown as Request
  }

  /** Dispatches a fetch event; returns the promise given to respondWith, or undefined when the worker passed. */
  function dispatchFetch(request: Request): Promise<Response> | undefined {
    let answer: Promise<Response> | undefined
    for (const listener of listeners.fetch ?? []) listener({ request, respondWith: (promise) => (answer = promise) })
    return answer
  }

  it('precaches the injected manifest, cleans outdated caches and adds the install guard', () => {
    expect(precache).toHaveBeenCalledTimes(1)
    expect(precache).toHaveBeenCalledWith(manifest)
    expect(cleanupOutdatedCaches).toHaveBeenCalledTimes(1)
    expect(addPlugins).toHaveBeenCalledTimes(1)
    const [[plugin]] = addPlugins.mock.calls[0] as [Array<{ cacheWillUpdate: (arg: { request: Request; response: Response }) => Promise<Response | null> }>]
    const guard = plugin.cacheWillUpdate
    return Promise.all([
      guard({ request: new Request(`${ORIGIN}/hq/assets/index-1.js`), response: new Response('x', { headers: { 'content-type': 'text/html' } }) }),
      guard({ request: new Request(`${ORIGIN}/hq/assets/index-1.js`), response: new Response('x', { status: 500 }) }),
      guard({ request: new Request(`${ORIGIN}/hq/assets/index-1.js`), response: new Response('x', { headers: { 'content-type': 'text/javascript' } }) }),
    ]).then(([htmlAtChunk, failed, fine]) => {
      expect(htmlAtChunk).toBeNull()
      expect(failed).toBeNull()
      expect(fine).toBeInstanceOf(Response)
    })
  })

  it('never uses precacheAndRoute or registerRoute, never claims clients, never imports scripts', () => {
    expect(precacheAndRoute).not.toHaveBeenCalled()
    expect(registerRoute).not.toHaveBeenCalled()
    expect(claim).not.toHaveBeenCalled()
    expect(Object.keys(listeners).sort()).toEqual(['fetch', 'message', 'notificationclick', 'push'])
  })

  it('does not touch self.registration or self.clients while the module loads (ALY-275 D-05)', () => {
    expect(reads).toEqual({ registration: 0, clients: 0 })
  })

  it('wires push to registration.showNotification and notificationclick to clients, read when the event fires', async () => {
    const waited: Array<Promise<unknown>> = []
    const waitUntil = (promise: Promise<unknown>) => void waited.push(promise)
    for (const listener of listeners.push) listener({ data: null, waitUntil })
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith('Allye', expect.objectContaining({ body: 'A session needs you', renotify: true }))
    expect(reads.registration).toBeGreaterThan(0)

    const close = vi.fn()
    for (const listener of listeners.notificationclick) listener({ notification: { close, data: { url: '/hq/live' } }, waitUntil } as FakeEvent)
    await Promise.all(waited)
    expect(close).toHaveBeenCalledTimes(1)
    expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true })
    expect(openWindow).toHaveBeenCalledWith('/hq/live')
    expect(claim).not.toHaveBeenCalled()
  })

  it('SKIP_WAITING calls skipWaiting; any other message does nothing', () => {
    for (const data of [{ type: 'CLAIM' }, 'SKIP_WAITING', null, { type: 'skip_waiting' }]) {
      for (const listener of listeners.message) listener({ data })
    }
    expect(skipWaiting).not.toHaveBeenCalled()
    for (const listener of listeners.message) listener({ data: { type: 'SKIP_WAITING' } })
    expect(skipWaiting).toHaveBeenCalledTimes(1)
    expect(claim).not.toHaveBeenCalled()
  })

  it.each([
    ['an API call', `${ORIGIN}/api/specs`, 'cors'],
    ['an auth callback', `${ORIGIN}/hq/auth/callback?code=1`, 'navigate'],
    ['a cross-origin script', 'https://cdn.example.com/hq/assets/index-1.js', 'no-cors'],
    ['a lazy chunk', `${ORIGIN}/hq/assets/lazy-9.js`, 'cors'],
  ])('does not call respondWith for %s', (_name, url, mode) => {
    expect(dispatchFetch(fake(url, mode))).toBeUndefined()
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('does not respond to a POST, nor to an event stream', () => {
    expect(dispatchFetch(fake(`${ORIGIN}/hq/assets/index-1.js`, 'cors', { method: 'POST' }))).toBeUndefined()
    expect(dispatchFetch(fake(`${ORIGIN}/hq/assets/index-1.js`, 'cors', { accept: 'text/event-stream' }))).toBeUndefined()
  })

  it('answers an online navigation with the plain fetch of the request (BR-02)', async () => {
    const current = new Response('current page')
    fetchStub.mockResolvedValue(current)
    const req = fake(`${ORIGIN}/hq/projects/ALY`, 'navigate')
    const answer = dispatchFetch(req)
    expect(answer).toBeDefined()
    expect(await answer).toBe(current)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(fetchStub).toHaveBeenCalledWith(req)
    expect(matchPrecache).not.toHaveBeenCalled()
  })

  it('answers an offline navigation from the precache only when the embedded hash matches', async () => {
    fetchStub.mockRejectedValue(new TypeError('offline'))
    matchPrecache.mockResolvedValue(new Response('<!doctype html>'))
    const answer = dispatchFetch(fake(`${ORIGIN}/hq/projects/ALY`, 'navigate'))
    expect(await (await answer)!.text()).toBe('<!doctype html>')
    expect(matchPrecache).toHaveBeenCalledWith('index.html')

    matchPrecache.mockResolvedValue(new Response('<!doctype html><b>tampered</b>'))
    await expect(dispatchFetch(fake(`${ORIGIN}/hq/projects/ALY`, 'navigate'))).rejects.toBeInstanceOf(TypeError)
  })

  it('serves a precached hashed chunk cache-first and theme-boot.js network-first', async () => {
    const cachedChunk = new Response('export {}')
    matchPrecache.mockResolvedValue(cachedChunk)
    expect(await dispatchFetch(fake(`${ORIGIN}/hq/assets/index-1.js`))).toBe(cachedChunk)
    expect(fetchStub).not.toHaveBeenCalled()

    const fresh = new Response(BOOT)
    fetchStub.mockResolvedValue(fresh)
    expect(await dispatchFetch(fake(`${ORIGIN}/hq/theme-boot.js`))).toBe(fresh)
  })

  it('does not treat a precached URL with a query as precached', () => {
    expect(dispatchFetch(fake(`${ORIGIN}/hq/assets/index-1.js?v=2`))).toBeUndefined()
  })
})

describe('AC-11: the real Workbox install fails when a precache response is not ok or is HTML at a script URL', () => {
  type Listener = (event: { type: string; waitUntil: (promise: Promise<unknown>) => void }) => void
  const installListeners: Listener[] = []
  const stored: Array<[string, Response]> = []

  /** Runs the worker's install with `answer` as the network and returns the promise given to waitUntil. */
  async function install(answer: (url: string) => Response): Promise<unknown> {
    installListeners.length = 0
    stored.length = 0
    vi.resetModules()
    const cache = {
      match: async () => undefined,
      keys: async () => [],
      put: async (request: Request | string, response: Response) => {
        stored.push([typeof request === 'string' ? request : request.url, response])
      },
      delete: async () => true,
    }
    vi.stubGlobal('registration', { scope: `${ORIGIN}/hq/` })
    const storage = { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined, has: async () => false }
    vi.stubGlobal('caches', storage)
    vi.stubGlobal('location', new URL(`${ORIGIN}/hq/sw.js`))
    vi.stubGlobal('FetchEvent', class FetchEvent {})
    class ExtendableEvent {}
    vi.stubGlobal('ExtendableEvent', ExtendableEvent)
    vi.stubGlobal('fetch', async (input: Request | string) => answer(typeof input === 'string' ? input : input.url))
    vi.stubGlobal('self', {
      caches: storage,
      __WB_MANIFEST: [
        { url: 'index.html', revision: 'a'.repeat(64) },
        { url: 'assets/index-1.js', revision: null },
      ],
      location: new URL(`${ORIGIN}/hq/sw.js`),
      addEventListener: (type: string, listener: Listener) => {
        if (type === 'install') installListeners.push(listener)
      },
      skipWaiting: () => Promise.resolve(),
    })
    await import('../sw')
    let waiting: Promise<unknown> = Promise.resolve()
    for (const listener of installListeners) listener(Object.assign(new ExtendableEvent(), { type: 'install', waitUntil: (promise: Promise<unknown>) => (waiting = promise) }))
    return waiting
  }

  afterEach(() => vi.unstubAllGlobals())

  const javascript = () => new Response('export {}', { status: 200, headers: { 'content-type': 'text/javascript' } })
  const shell = () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })

  it('installs when every response is ok and only index.html is HTML', async () => {
    await expect(install((url) => (url.endsWith('index.html') || url.includes('index.html?') ? shell() : javascript()))).resolves.toBeDefined()
    expect(stored.map(([url]) => url).sort()).toEqual([expect.stringContaining('/hq/assets/index-1.js'), expect.stringContaining('/hq/index.html')])
  })

  it('fails the install when a chunk URL answers the SPA fallback (200 text/html)', async () => {
    await expect(install(() => shell())).rejects.toMatchObject({ name: 'bad-precaching-response' })
    expect(stored.map(([url]) => url).join()).not.toContain('index-1.js')
  })

  it('fails the install on a 404 or a 503', async () => {
    await expect(install((url) => (url.includes('index-1.js') ? new Response('gone', { status: 404 }) : shell()))).rejects.toMatchObject({ name: 'bad-precaching-response' })
    await expect(install((url) => (url.includes('index-1.js') ? javascript() : new Response('down', { status: 503 })))).rejects.toMatchObject({ name: 'bad-precaching-response' })
  })
})

describe('sw.ts source (D-08, D-13, D-07, D-06)', () => {
  it('has no clients.claim, no navigation preload, no runtime cache write and no importScripts', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const dir = path.resolve(import.meta.dirname, '..')
    const files = fs.readdirSync(dir).filter((name) => /\.ts$/.test(name))
    expect(files.sort()).toEqual(['classify.ts', 'navigation.ts', 'push.ts', 'sw.ts'])
    const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    for (const name of files) {
      const source = strip(fs.readFileSync(path.join(dir, name), 'utf8'))
      expect(source, name).not.toMatch(/clients\s*\.\s*claim|navigationPreload|caches\s*\.\s*open|importScripts|registerRoute|precacheAndRoute/)
      expect(source, name).not.toMatch(/\.put\(|\.add\(|\.addAll\(/)
    }
  })
})
