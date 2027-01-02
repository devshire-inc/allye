import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axios from 'axios'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'

interface Handlers<V> {
  handlers: Array<{ fulfilled: (value: V) => V | Promise<V>; rejected: (error: unknown) => Promise<unknown> }>
}

function createStorage() {
  const store: Record<string, string> = {}
  return {
    store,
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key]
    }),
    clear: vi.fn(),
    key: vi.fn(),
    length: 0,
  }
}

describe('api recovery flags (ALY-246.1)', () => {
  let storage: ReturnType<typeof createStorage>
  const originalStorage = window.localStorage
  const originalLocation = window.location

  beforeEach(() => {
    vi.resetModules()
    storage = createStorage()
    Object.defineProperty(window, 'localStorage', { value: storage, writable: true, configurable: true })
    Object.defineProperty(window, 'location', {
      value: { ...window.location, pathname: '/hq/settings', href: '' },
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalStorage, writable: true, configurable: true })
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true })
    vi.restoreAllMocks()
  })

  async function load() {
    const mod = await import('../api')
    const response = (mod.api.interceptors.response as unknown as Handlers<AxiosResponse>).handlers[0]
    const request = (mod.api.interceptors.request as unknown as Handlers<InternalAxiosRequestConfig>).handlers[0]
    return { mod, onError: response.rejected, onRequest: request.fulfilled }
  }

  function error401(extra: Record<string, unknown> = {}, url = '/api/account') {
    return {
      config: { url, headers: { Authorization: '' }, _retry: false, ...extra },
      response: { status: 401, data: {} },
      isAxiosError: true,
      message: 'Request failed',
    }
  }

  function requestConfig(extra: Record<string, unknown> = {}, url = '/api/account') {
    return { url, headers: {} as Record<string, string>, method: 'get', ...extra } as unknown as InternalAxiosRequestConfig
  }

  describe('skipTeamHeader', () => {
    it('omits X-Team-Id when the flag is set', async () => {
      storage.store.allye_current_team_id = 'team-1'
      const { onRequest } = await load()
      const config = (await onRequest(requestConfig({ skipTeamHeader: true }))) as InternalAxiosRequestConfig
      expect(config.headers['X-Team-Id']).toBeUndefined()
    })

    it('still sends X-Team-Id by default', async () => {
      storage.store.allye_current_team_id = 'team-1'
      const { onRequest } = await load()
      const config = (await onRequest(requestConfig())) as InternalAxiosRequestConfig
      expect(config.headers['X-Team-Id']).toBe('team-1')
    })
  })

  describe('skipAuthRecovery', () => {
    it('rejects the original 401 without refresh, redirect or token removal', async () => {
      storage.store.access_token = 'a'
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post')
      const { onError } = await load()
      const err = error401({ skipAuthRecovery: true })
      await expect(onError(err)).rejects.toBe(err)
      expect(post).not.toHaveBeenCalled()
      expect(storage.store.access_token).toBe('a')
      expect(storage.store.refresh_token).toBe('r')
      expect(window.location.href).toBe('')
    })

    it('default behavior is unchanged: a 401 still refreshes', async () => {
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: 'new', refreshToken: 'r2' } } })
      const { onError, mod } = await load()
      mod.api.defaults.adapter = () => Promise.resolve({ status: 200, data: {}, headers: {}, config: {}, statusText: '' } as AxiosResponse)
      await onError(error401())
      expect(post).toHaveBeenCalledTimes(1)
      expect(storage.store.access_token).toBe('new')
    })

    it('joins a refresh already in flight (the SSE reconnect) instead of sending a second one', async () => {
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post')
      const { onError, mod } = await load()
      const { shareTokenRefresh } = await import('@/lib/token-refresh')
      const adapter = vi.fn(() => Promise.resolve({ status: 200, data: {}, headers: {}, config: {}, statusText: '' } as AxiosResponse))
      mod.api.defaults.adapter = adapter
      let finish!: (tokens: { accessToken: string }) => void
      const sseRefresh = shareTokenRefresh(() => new Promise<{ accessToken: string }>((resolve) => (finish = resolve)))

      const retried = onError(error401())
      finish({ accessToken: 'from-sse' })
      await Promise.all([sseRefresh, retried])

      expect(post).not.toHaveBeenCalled()
      expect(adapter).toHaveBeenCalledTimes(1)
    })
  })

  describe('setAuthRecoverySuspended', () => {
    it('stops a 401 from refreshing or redirecting while on', async () => {
      storage.store.access_token = 'a'
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post')
      const { onError, mod } = await load()
      mod.setAuthRecoverySuspended(true)
      const err = error401()
      await expect(onError(err)).rejects.toBe(err)
      expect(post).not.toHaveBeenCalled()
      expect(storage.store.refresh_token).toBe('r')
      expect(window.location.href).toBe('')
    })

    it('is cleared by an explicit call', async () => {
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: 'n' } } })
      const { onError, mod } = await load()
      mod.api.defaults.adapter = () => Promise.resolve({ status: 200, data: {}, headers: {}, config: {}, statusText: '' } as AxiosResponse)
      mod.setAuthRecoverySuspended(true)
      mod.setAuthRecoverySuspended(false)
      await onError(error401())
      expect(post).toHaveBeenCalledTimes(1)
    })

    it.each(['/api/auth/login', '/api/auth/oauth/exchange', '/api/auth/code/verify'])('is cleared by the next %s request', async (url) => {
      storage.store.refresh_token = 'r'
      const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: 'n' } } })
      const { onError, onRequest, mod } = await load()
      mod.api.defaults.adapter = () => Promise.resolve({ status: 200, data: {}, headers: {}, config: {}, statusText: '' } as AxiosResponse)
      mod.setAuthRecoverySuspended(true)
      await onRequest(requestConfig({ method: 'post' }, url))
      await onError(error401())
      expect(post).toHaveBeenCalledTimes(1)
    })
  })
})
