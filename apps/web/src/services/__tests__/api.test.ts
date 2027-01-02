import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import axios, { AxiosError, CanceledError } from 'axios'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import type { TeamHeaderRecovery } from '@/lib/team-header-rejected'

/** Axios keeps registered interceptors on an untyped internal `handlers` array. */
interface InterceptorManagerInternals<V> {
  handlers: Array<{
    fulfilled: (value: V) => V | Promise<V>
    rejected: (error: unknown) => Promise<unknown>
  }>
}

/** What a promise has done so far: lets a test advance fake timers past an outcome it reads afterwards. */
function track<T>(promise: Promise<T>) {
  const seen: { status: 'pending' | 'resolved' | 'rejected'; value?: T; error?: unknown } = { status: 'pending' }
  promise.then(
    (value) => Object.assign(seen, { status: 'resolved', value }),
    (error) => Object.assign(seen, { status: 'rejected', error }),
  )
  return seen
}

// We need to test the api module's interceptors
// The module uses import.meta.env, localStorage, and window.location
// We'll test the exported functions and interceptor behavior

// Mock localStorage
function createMockLocalStorage() {
  const store: Record<string, string> = {}
  return {
    store,
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { Object.keys(store).forEach(k => delete store[k]) }),
    get length() { return Object.keys(store).length },
    key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
  }
}

describe('api service', () => {
  let mockStorage: ReturnType<typeof createMockLocalStorage>
  const originalLocalStorage = window.localStorage

  beforeEach(() => {
    vi.resetModules()
    mockStorage = createMockLocalStorage()
    Object.defineProperty(window, 'localStorage', { value: mockStorage, writable: true, configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, writable: true, configurable: true })
    vi.restoreAllMocks()
  })

  it('exports api as default and named export', async () => {
    const mod = await import('../api')
    expect(mod.api).toBeDefined()
    expect(mod.default).toBeDefined()
    expect(mod.api).toBe(mod.default)
  })

  it('exports setOnTokenRefreshCallback function', async () => {
    const mod = await import('../api')
    expect(typeof mod.setOnTokenRefreshCallback).toBe('function')
  })

  it('exports setOnSudoRequiredCallback function', async () => {
    const mod = await import('../api')
    expect(typeof mod.setOnSudoRequiredCallback).toBe('function')
  })

  it('creates axios instance with correct defaults', async () => {
    const mod = await import('../api')
    expect(mod.api.defaults.headers['Content-Type']).toBe('application/json')
  })

  describe('request interceptor', () => {
    it('adds Authorization header when access_token exists', async () => {
      mockStorage.store['access_token'] = 'my-token'
      const mod = await import('../api')

      // Create a mock config that simulates what the interceptor receives
      const config = {
        headers: {
          set: vi.fn(),
          get: vi.fn(),
          has: vi.fn(),
          delete: vi.fn(),
          clear: vi.fn(),
          normalize: vi.fn(),
          concat: vi.fn(),
          toJSON: vi.fn(),
          Authorization: undefined as string | undefined,
          'X-Team-Id': undefined as string | undefined,
          'Content-Type': 'application/json',
        },
        method: 'get',
      } as unknown as InternalAxiosRequestConfig

      // Get the request interceptor (first one)
      const interceptor = mod.api.interceptors.request as unknown as InterceptorManagerInternals<InternalAxiosRequestConfig>
      const handlers = interceptor.handlers
      if (handlers && handlers.length > 0) {
        const result = await handlers[0].fulfilled(config)
        expect(result.headers.Authorization).toBe('Bearer my-token')
      }
    })

    it('adds X-Team-Id header when team id exists', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-abc'
      const mod = await import('../api')

      const config = {
        headers: {
          Authorization: undefined as string | undefined,
          'X-Team-Id': undefined as string | undefined,
          'Content-Type': 'application/json',
        },
        method: 'get',
      } as unknown as InternalAxiosRequestConfig

      const interceptor = mod.api.interceptors.request as unknown as InterceptorManagerInternals<InternalAxiosRequestConfig>
      const handlers = interceptor.handlers
      if (handlers && handlers.length > 0) {
        const result = await handlers[0].fulfilled(config)
        expect(result.headers['X-Team-Id']).toBe('team-abc')
      }
    })

    it('converts undefined to null in PATCH request body', async () => {
      const mod = await import('../api')

      const config = {
        headers: {
          Authorization: undefined as string | undefined,
          'X-Team-Id': undefined as string | undefined,
          'Content-Type': 'application/json',
        },
        method: 'patch',
        data: { name: 'test', description: undefined, age: 25 },
      } as unknown as InternalAxiosRequestConfig

      const interceptor = mod.api.interceptors.request as unknown as InterceptorManagerInternals<InternalAxiosRequestConfig>
      const handlers = interceptor.handlers
      if (handlers && handlers.length > 0) {
        const result = await handlers[0].fulfilled(config)
        expect(result.data.name).toBe('test')
        expect(result.data.description).toBeNull()
        expect(result.data.age).toBe(25)
      }
    })

    it('does not convert undefined for non-PATCH requests', async () => {
      const mod = await import('../api')

      const config = {
        headers: {
          Authorization: undefined as string | undefined,
          'X-Team-Id': undefined as string | undefined,
          'Content-Type': 'application/json',
        },
        method: 'post',
        data: { name: 'test', description: undefined },
      } as unknown as InternalAxiosRequestConfig

      const interceptor = mod.api.interceptors.request as unknown as InterceptorManagerInternals<InternalAxiosRequestConfig>
      const handlers = interceptor.handlers
      if (handlers && handlers.length > 0) {
        const result = await handlers[0].fulfilled(config)
        // JSON.parse(JSON.stringify(...)) removes undefined keys
        expect(result.data.description).toBeUndefined()
      }
    })
  })

  describe('setOnTokenRefreshCallback', () => {
    it('can set and clear callback', async () => {
      const mod = await import('../api')
      const callback = vi.fn()
      mod.setOnTokenRefreshCallback(callback)
      mod.setOnTokenRefreshCallback(null)
      // No error thrown
    })
  })

  describe('setOnSudoRequiredCallback', () => {
    it('can set and clear callback', async () => {
      const mod = await import('../api')
      const callback = vi.fn().mockResolvedValue(true)
      mod.setOnSudoRequiredCallback(callback)
      mod.setOnSudoRequiredCallback(null)
      // No error thrown
    })
  })
})

// ─── Response Interceptor Tests ─────────────────────────────────────────────

describe('api response interceptor', () => {
  let mockStorage: ReturnType<typeof createMockLocalStorage>
  const originalLocalStorage = window.localStorage
  let originalLocation: Location

  beforeEach(() => {
    vi.resetModules()
    mockStorage = createMockLocalStorage()
    Object.defineProperty(window, 'localStorage', { value: mockStorage, writable: true, configurable: true })
    originalLocation = window.location
    const mockLocation = { ...window.location, pathname: '/dashboard', href: '' } as Location
    Object.defineProperty(window, 'location', { value: mockLocation, writable: true, configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, writable: true, configurable: true })
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Helper: get the response error handler from a fresh module import.
   *  Optionally installs a mock adapter so `api(originalRequest)` retries don't hit the network. */
  async function getErrorHandler(adapterResponse?: Record<string, unknown>) {
    const mod = await import('../api')
    const responseInterceptor = (mod.api.interceptors.response as unknown as InterceptorManagerInternals<AxiosResponse>).handlers[0]
    if (adapterResponse !== undefined) {
      // Install a mock adapter that resolves with the given response.
      // This intercepts the `api(originalRequest)` retry calls inside the interceptor.
      mod.api.defaults.adapter = () => Promise.resolve(adapterResponse as unknown as AxiosResponse)
    }
    return { errorHandler: responseInterceptor.rejected as (error: unknown) => Promise<AxiosResponse>, mod }
  }

  /** Helper: create a mock AxiosError-like object */
  function makeAxiosError(opts: {
    status?: number
    data?: unknown
    url?: string
    retry?: boolean
  }) {
    const config: { url: string; headers: { Authorization: string }; _retry: boolean } = {
      url: opts.url ?? '/api/test',
      headers: { Authorization: '' },
      _retry: opts.retry ?? false,
    }
    return {
      config,
      response: opts.status
        ? { status: opts.status, data: opts.data ?? {} }
        : undefined,
      isAxiosError: true,
      message: 'Request failed',
    }
  }

  // Another person's sign-in took this tab over and the page is about to load again (ALY-316)
  describe('after the session was replaced', () => {
    async function replaced() {
      const { mod, errorHandler } = await getErrorHandler()
      const takeover = await import('@/lib/session-takeover')
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ data: {}, status: 200, statusText: '', headers: {}, config }))
      mod.api.defaults.adapter = adapter
      return { mod, errorHandler, takeover, adapter }
    }

    it('sends no request', async () => {
      const { mod, takeover, adapter } = await replaced()
      takeover.stopRequests()
      await expect(mod.api.patch('/api/x', {})).rejects.toBeInstanceOf(CanceledError)
      await expect(mod.api.get('/api/x')).rejects.toBeInstanceOf(CanceledError)
      expect(adapter).not.toHaveBeenCalled()
    })

    it('neither refreshes nor repeats a request whose 401 arrives late', async () => {
      const { errorHandler, takeover, adapter } = await replaced()
      const post = vi.spyOn(axios, 'post')
      mockStorage.store['refresh_token'] = 'new-r'
      takeover.stopRequests()
      await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toBeInstanceOf(CanceledError)
      expect(post).not.toHaveBeenCalled()
      expect(adapter).not.toHaveBeenCalled()
    })

    it('hands a late answer to nobody', async () => {
      const { mod, takeover } = await replaced()
      let answer!: () => void
      mod.api.defaults.adapter = (config) => new Promise((resolve) => { answer = () => resolve({ data: ['old'], status: 200, statusText: '', headers: {}, config }) })
      const list = mod.api.get('/api/teams')
      await vi.waitFor(() => expect(answer).toBeDefined())
      takeover.stopRequests()
      answer()
      await expect(list).rejects.toBeInstanceOf(CanceledError)
    })

    it('waits for a save on its way, and for the one that follows it, but not longer than the limit', async () => {
      const { mod, takeover } = await replaced()
      const answers: (() => void)[] = []
      mod.api.defaults.adapter = (config) => new Promise((resolve) => { answers.push(() => resolve({ data: {}, status: 200, statusText: '', headers: {}, config })) })
      void mod.api.patch('/api/x', { n: 1 }).then(() => mod.api.patch('/api/x', { n: 2 }))
      await vi.waitFor(() => expect(answers).toHaveLength(1))
      const settled = track(takeover.writesSettled(5000))
      answers[0]()
      await vi.waitFor(() => expect(answers).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(settled.status).toBe('pending')
      await takeover.writesSettled(60) // the limit of this call, with the save still open
      answers[1]()
      await vi.waitFor(() => expect(settled.status).toBe('resolved'))
    })
  })

  // ── 1. Cancelled requests ──────────────────────────────────────────────
  it('rejects cancelled requests without processing', async () => {
    const { errorHandler } = await getErrorHandler()
    const cancelError = new CanceledError('Operation cancelled')
    await expect(errorHandler(cancelError)).rejects.toBeInstanceOf(CanceledError)
  })

  // ── 2. Auth endpoint errors pass through ───────────────────────────────
  it('passes through /auth/login errors without retry', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401, url: '/api/auth/login' })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  it('passes through /auth/refresh-token errors without retry', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401, url: '/api/auth/refresh-token' })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  it.each(['MFA_TICKET_INVALID', 'MFA_CODE_INVALID', 'SUDO_SESSION_UNAVAILABLE'])(
    'passes a coded %s 401 on /auth/mfa/* through without refresh or redirect',
    async (code) => {
      const { errorHandler } = await getErrorHandler()
      mockStorage.store.refresh_token = 'rt'
      const error = makeAxiosError({ status: 401, url: '/api/auth/mfa/verify', data: { code } })
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(mockStorage.removeItem).not.toHaveBeenCalled()
      expect(window.location.href).toBe('')
    },
  )

  describe('codes by e-mail', () => {
    const coded = { error: { statusCode: 401, message: { statusCode: 401, code: 'CODE_INVALID', message: 'This code is not valid.' } } }

    it.each([
      ['/api/auth/code/verify', coded],
      ['/api/auth/code/verify', { error: { statusCode: 401, message: 'User not found or inactive' } }],
      ['/api/auth/code/confirm/verify', coded],
    ])('a 401 of %s with %j keeps the session and the page, with no second request', async (url, data) => {
      const { errorHandler, mod } = await getErrorHandler()
      const adapter = vi.fn()
      mod.api.defaults.adapter = adapter
      const refresh = vi.spyOn(axios, 'post')
      mockStorage.store.access_token = 'at'
      mockStorage.store.refresh_token = 'rt'
      const error = makeAxiosError({ status: 401, url, data })
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(refresh).not.toHaveBeenCalled()
      expect(adapter).not.toHaveBeenCalled()
      expect(mockStorage.store).toMatchObject({ access_token: 'at', refresh_token: 'rt' })
      expect(window.location.href).toBe('')
    })

    it('an expired session on the confirmation still refreshes and repeats the request', async () => {
      const { errorHandler } = await getErrorHandler({ status: 200, data: 'ok' })
      const refresh = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: 'new', refreshToken: 'r2' } } })
      mockStorage.store.refresh_token = 'rt'
      const error = makeAxiosError({ status: 401, url: '/api/auth/code/confirm/verify', data: { error: { statusCode: 401, message: 'Unauthorized' } } })
      await expect(errorHandler(error)).resolves.toMatchObject({ data: 'ok' })
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  })

  describe('passkeys', () => {
    const coded = (code: string) => ({ error: { statusCode: 401, message: { statusCode: 401, code, message: 'x' } } })

    it.each([
      ['/api/auth/passkeys/sign-in/verify', coded('PASSKEY_INVALID')],
      ['/api/auth/passkeys/sign-in/verify', { error: { statusCode: 401, message: 'User not found or inactive' } }],
      ['/api/auth/passkeys/confirm/verify', coded('PASSKEY_INVALID')],
      ['/api/auth/passkeys/registration/verify', coded('PASSKEY_INVALID')],
      ['/api/auth/login', coded('PASSKEY_REQUIRED')],
      ['/api/auth/oauth/exchange', coded('PASSKEY_REQUIRED')],
      ['/api/auth/mfa/complete', coded('PASSKEY_REQUIRED')],
    ])('a 401 of %s with %j keeps the session and the page, with no second request', async (url, data) => {
      const { errorHandler, mod } = await getErrorHandler()
      const adapter = vi.fn()
      mod.api.defaults.adapter = adapter
      const refresh = vi.spyOn(axios, 'post')
      mockStorage.store.access_token = 'at'
      mockStorage.store.refresh_token = 'rt'
      const error = makeAxiosError({ status: 401, url, data })
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(refresh).not.toHaveBeenCalled()
      expect(adapter).not.toHaveBeenCalled()
      expect(mockStorage.store).toMatchObject({ access_token: 'at', refresh_token: 'rt' })
      expect(window.location.href).toBe('')
    })

    it.each(['/api/auth/passkeys', '/api/auth/passkeys/confirm/verify'])('an expired session on %s still refreshes and repeats the request', async (url) => {
      const { errorHandler } = await getErrorHandler({ status: 200, data: 'ok' })
      const refresh = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: 'new', refreshToken: 'r2' } } })
      mockStorage.store.refresh_token = 'rt'
      const error = makeAxiosError({ status: 401, url, data: { error: { statusCode: 401, message: 'Unauthorized' } } })
      await expect(errorHandler(error)).resolves.toMatchObject({ data: 'ok' })
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  })

  it('passes /auth/oauth/exchange errors through without refresh', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401, url: '/api/auth/oauth/exchange' })
    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.removeItem).not.toHaveBeenCalled()
  })

  it('still refreshes an uncoded 401 on a bearer MFA route (expired access token)', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401, url: '/api/auth/mfa/sudo-start' })
    await expect(errorHandler(error)).rejects.not.toBe(error)
  })

  // ── 3. MFA enrollment required (401) ───────────────────────────────────
  it('clears tokens and redirects on MFA_ENROLLMENT_REQUIRED', async () => {
    mockStorage.store['access_token'] = 'old-token'
    mockStorage.store['refresh_token'] = 'old-refresh'
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({
      status: 401,
      data: { code: 'MFA_ENROLLMENT_REQUIRED' },
    })

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.removeItem).toHaveBeenCalledWith('access_token')
    expect(mockStorage.removeItem).toHaveBeenCalledWith('refresh_token')
    expect(window.location.href).toBe('/hq/login')
  })

  it('leaves MFA_ENROLLMENT_REQUIRED to the page that holds the redirect, and only while it does (ALY-332)', async () => {
    mockStorage.store['access_token'] = 'old-token'
    mockStorage.store['refresh_token'] = 'old-refresh'
    const { errorHandler } = await getErrorHandler()
    const { holdSignInRedirect } = await import('../api')
    const error = makeAxiosError({ status: 401, data: { code: 'MFA_ENROLLMENT_REQUIRED' } })
    const before = window.location.href

    holdSignInRedirect(true)
    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.store).toMatchObject({ access_token: 'old-token', refresh_token: 'old-refresh' })
    expect(window.location.href).toBe(before)

    holdSignInRedirect(false)
    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.store).not.toHaveProperty('access_token')
    expect(window.location.href).toBe('/hq/login')
  })

  // ── 4. MFA enrollment on login page — no redirect ─────────────────────
  it('does NOT redirect on MFA_ENROLLMENT_REQUIRED when already on /login', async () => {
    window.location.pathname = '/hq/login'
    mockStorage.store['access_token'] = 'old-token'
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({
      status: 401,
      data: { code: 'MFA_ENROLLMENT_REQUIRED' },
    })

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.removeItem).toHaveBeenCalledWith('access_token')
    // href should not be changed when already on login
    expect(window.location.href).not.toBe('/login')
  })

  // The packaged app is one local file: `/hq/login` is refused there, and the path is in the hash (ALY-318)
  it('sends an ended session of the desktop app to its sign-in page, and only once', async () => {
    ;(window as { electronAPI?: unknown }).electronAPI = {}
    const reload = vi.fn()
    Object.assign(window.location, { pathname: '/opt/allye/dist/index.html', hash: '#/projects', href: '', reload })
    try {
      const { errorHandler } = await getErrorHandler()
      const ended = () => errorHandler(makeAxiosError({ status: 401, data: { code: 'MFA_ENROLLMENT_REQUIRED' } })).catch(() => {})
      await ended()
      expect(window.location.hash).toBe('/login')
      expect(window.location.href).toBe('')
      window.location.hash = '#/login' // as the browser writes it
      await ended()
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      delete (window as { electronAPI?: unknown }).electronAPI
    }
  })

  // ── 5. MFA enrollment with nested code format ─────────────────────────
  it('handles MFA_ENROLLMENT_REQUIRED in nested message.code format', async () => {
    mockStorage.store['access_token'] = 'old-token'
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({
      status: 401,
      data: { message: { code: 'MFA_ENROLLMENT_REQUIRED' } },
    })

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(mockStorage.removeItem).toHaveBeenCalledWith('access_token')
    expect(window.location.href).toBe('/hq/login')
  })

  // ── 6. SUDO_REQUIRED (403) — callback succeeds ────────────────────────
  it('calls sudo callback and retries on SUDO_REQUIRED when callback succeeds', async () => {
    mockStorage.store['access_token'] = 'new-sudo-token'
    const retryResponse = { data: 'retried', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler, mod } = await getErrorHandler(retryResponse)
    const sudoCallback = vi.fn().mockResolvedValue(true)
    mod.setOnSudoRequiredCallback(sudoCallback)

    const error = makeAxiosError({
      status: 403,
      data: { code: 'SUDO_REQUIRED' },
    })

    const result = await errorHandler(error)
    expect(sudoCallback).toHaveBeenCalled()
    expect(error.config.headers.Authorization).toBe('Bearer new-sudo-token')
    expect(result.data).toBe('retried')
  })

  // ── 7. SUDO_REQUIRED — callback returns false ─────────────────────────
  it('rejects when sudo callback returns false', async () => {
    const { errorHandler, mod } = await getErrorHandler()
    const sudoCallback = vi.fn().mockResolvedValue(false)
    mod.setOnSudoRequiredCallback(sudoCallback)

    const error = makeAxiosError({
      status: 403,
      data: { code: 'SUDO_REQUIRED' },
    })

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(sudoCallback).toHaveBeenCalled()
  })

  // ── 8. SUDO_REQUIRED — callback throws ────────────────────────────────
  it('rejects when sudo callback throws (user cancelled)', async () => {
    const { errorHandler, mod } = await getErrorHandler()
    const sudoCallback = vi.fn().mockRejectedValue(new Error('User cancelled'))
    mod.setOnSudoRequiredCallback(sudoCallback)

    const error = makeAxiosError({
      status: 403,
      data: { code: 'SUDO_REQUIRED' },
    })

    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── 9. SUDO_REQUIRED — no callback registered ─────────────────────────
  it('does not retry SUDO_REQUIRED when no callback is registered', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({
      status: 403,
      data: { code: 'SUDO_REQUIRED' },
    })

    // Without a callback, it should fall through to the final reject
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── 10. 401 refresh flow — success ─────────────────────────────────────
  it('refreshes token and retries original request on 401', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const retryResponse = { data: 'retried-response', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler } = await getErrorHandler(retryResponse)

    const refreshResponse = {
      data: {
        data: {
          accessToken: 'new-access-token',
          refreshToken: 'new-refresh-token',
        },
      },
    }
    const axiosPostSpy = vi.spyOn(axios, 'post').mockResolvedValueOnce(refreshResponse)

    const error = makeAxiosError({ status: 401 })
    const result = await errorHandler(error)

    expect(axiosPostSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/refresh-token'),
      { refreshToken: 'my-refresh-token' },
      { timeout: 15_000 },
    )
    expect(mockStorage.store['access_token']).toBe('new-access-token')
    expect(mockStorage.store['refresh_token']).toBe('new-refresh-token')
    expect(error.config.headers.Authorization).toBe('Bearer new-access-token')
    expect(result.data).toBe('retried-response')
  })

  // ── 11. 401 refresh — calls onTokenRefreshCallback ─────────────────────
  it('calls onTokenRefreshCallback when permissions present in refresh data', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const retryResponse = { data: 'ok', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler, mod } = await getErrorHandler(retryResponse)

    const refreshData = {
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      user: { id: '1', name: 'Test', email: 'test@test.com', tenantId: 't1' },
      tenant: { id: 't1', name: 'Tenant', type: 'org' },
      teams: [{ id: 'team1', name: 'Team 1', role: 'member' }],
      team: { id: 'team1', name: 'Team 1' },
      permissions: ['read', 'write'],
    }
    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: refreshData } })

    const tokenCallback = vi.fn()
    mod.setOnTokenRefreshCallback(tokenCallback)

    const error = makeAxiosError({ status: 401 })
    await errorHandler(error)

    expect(tokenCallback).toHaveBeenCalledWith({
      user: refreshData.user,
      tenant: refreshData.tenant,
      teams: refreshData.teams,
      team: refreshData.team,
      permissions: refreshData.permissions,
    })
  })

  // ── 12. 401 refresh — no callback when no permissions ──────────────────
  it('does NOT call onTokenRefreshCallback when permissions absent', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const retryResponse = { data: 'ok', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler, mod } = await getErrorHandler(retryResponse)

    const refreshData = {
      accessToken: 'new-access-token',
    }
    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: refreshData } })

    const tokenCallback = vi.fn()
    mod.setOnTokenRefreshCallback(tokenCallback)

    const error = makeAxiosError({ status: 401 })
    await errorHandler(error)

    expect(tokenCallback).not.toHaveBeenCalled()
  })

  // ── 13. 401 refresh — does not store new refresh token if absent ───────
  it('does not overwrite refresh_token when response lacks newRefreshToken', async () => {
    mockStorage.store['refresh_token'] = 'original-refresh'
    const retryResponse = { data: 'ok', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler } = await getErrorHandler(retryResponse)

    const refreshData = {
      accessToken: 'new-access-token',
      refreshToken: undefined, // no new refresh token
    }
    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: refreshData } })

    const error = makeAxiosError({ status: 401 })
    await errorHandler(error)

    expect(mockStorage.store['access_token']).toBe('new-access-token')
    // refresh_token should remain the original since newRefreshToken was falsy
    expect(mockStorage.setItem).not.toHaveBeenCalledWith('refresh_token', undefined)
  })

  // ── 14. 401 — no refresh token in storage ──────────────────────────────
  it('redirects to login when no refresh token exists', async () => {
    // No refresh_token in store
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401 })

    await expect(errorHandler(error)).rejects.toThrow('No refresh token')
    expect(mockStorage.removeItem).toHaveBeenCalledWith('access_token')
    expect(mockStorage.removeItem).toHaveBeenCalledWith('refresh_token')
    expect(window.location.href).toBe('/hq/login')
  })

  // ── 14b. Return path of the two hard redirects (ALY-275 AC-12, D-13) ───
  describe('login redirect keeps the Live session link', () => {
    const SESSION_LOGIN = `/hq/login?redirect=${encodeURIComponent('/live?session=abcd')}`

    function at(pathname: string, search: string) {
      window.location.pathname = pathname
      window.location.search = search
    }

    /** Both hard redirects: a session the refresh endpoint rejected, and a tenant that requires MFA enrollment. */
    const triggers: Array<[string, (errorHandler: (error: unknown) => Promise<unknown>) => Promise<unknown>]> = [
      ['an expired session', (errorHandler) => errorHandler(makeAxiosError({ status: 401 })).catch(() => undefined)],
      [
        'MFA enrollment required',
        (errorHandler) => errorHandler(makeAxiosError({ status: 401, data: { code: 'MFA_ENROLLMENT_REQUIRED' } })).catch(() => undefined),
      ],
    ]

    it.each(triggers)('%s on /hq/live?session=abcd returns to that session after sign-in', async (_name, trigger) => {
      at('/hq/live', '?session=abcd')
      const { errorHandler } = await getErrorHandler()
      await trigger(errorHandler)
      expect(window.location.href).toBe(SESSION_LOGIN)
    })

    it.each(triggers)('%s drops every other parameter, ?code= included', async (_name, trigger) => {
      at('/hq/live', '?session=abcd&code=xyz')
      const { errorHandler } = await getErrorHandler()
      await trigger(errorHandler)
      expect(window.location.href).toBe(SESSION_LOGIN)
    })

    it.each([
      ['/hq/live', ''],
      ['/hq/live', '?session=ABCD'],
      ['/hq/live', '?session=abc'],
      ['/hq/live', '?session=abcdef012'],
      ['/hq/live', '?session=abcd&session=abce'],
      ['/hq/live', '?foo=1'],
      ['/hq/livex', '?session=abcd'],
      ['/hq/live/x', '?session=abcd'],
      ['/hq/projects/ALY', '?session=abcd'],
      ['/hq/auth/callback', '?code=1'],
      ['/hq/auth/callback', '?code=1&session=abcd'],
      ['/dashboard', ''],
    ])('keeps the plain login for %s%s', async (pathname, search) => {
      for (const [, trigger] of triggers) {
        window.location.href = ''
        at(pathname, search)
        mockStorage.store['access_token'] = 'old'
        const { errorHandler } = await getErrorHandler()
        await trigger(errorHandler)
        expect(window.location.href).toBe('/hq/login')
        vi.resetModules()
      }
    })

    it('never writes an /auth path as the redirect', async () => {
      at('/hq/auth/callback', '?code=1&session=abcd')
      const { errorHandler } = await getErrorHandler()
      await errorHandler(makeAxiosError({ status: 401 })).catch(() => undefined)
      expect(window.location.href).not.toContain('redirect=')
    })

    it.each(triggers)('%s on /hq/login does not redirect again', async (_name, trigger) => {
      at('/hq/login', '?redirect=%2Flive%3Fsession%3Dabcd')
      const { errorHandler } = await getErrorHandler()
      await trigger(errorHandler)
      expect(window.location.href).toBe('')
    })
  })

  // ── 15. 401 refresh fails on the network — the session stays ──────────
  it('keeps the tokens and the page when a network error fails the refresh', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    mockStorage.store['access_token'] = 'old-access'
    const { errorHandler } = await getErrorHandler()
    vi.useFakeTimers()

    const refreshError = new Error('Network error')
    vi.spyOn(axios, 'post').mockRejectedValue(refreshError)

    const result = track(errorHandler(makeAxiosError({ status: 401 })))
    await vi.advanceTimersByTimeAsync(5000)

    expect(result.error).toBe(refreshError)
    expect(mockStorage.removeItem).not.toHaveBeenCalled()
    expect(window.location.href).toBe('')
  })

  // ── 16. 401 refresh fails — already on login page ─────────────────────
  it('does NOT redirect when refresh fails and already on /login', async () => {
    window.location.pathname = '/hq/login'
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const { errorHandler } = await getErrorHandler()
    vi.useFakeTimers()

    vi.spyOn(axios, 'post').mockRejectedValue(new Error('fail'))

    const result = track(errorHandler(makeAxiosError({ status: 401 })))
    await vi.advanceTimersByTimeAsync(5000)

    expect((result.error as Error).message).toBe('fail')
    expect(mockStorage.removeItem).not.toHaveBeenCalled()
    expect(window.location.href).not.toBe('/login')
  })

  // ── 17. Non-401/403 errors pass through ────────────────────────────────
  it('rejects non-401/403 errors as-is', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 500, data: { message: 'Internal' } })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  it('rejects 404 errors as-is', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 404 })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── 18. Request error interceptor ──────────────────────────────────────
  it('request error interceptor rejects errors', async () => {
    const mod = await import('../api')
    const requestInterceptor = (mod.api.interceptors.request as unknown as InterceptorManagerInternals<InternalAxiosRequestConfig>).handlers[0]
    const reqErrorHandler = requestInterceptor.rejected
    const err = new Error('request error')
    await expect(reqErrorHandler(err)).rejects.toBe(err)
  })

  // ── 19. Response success interceptor passes through ────────────────────
  it('response success interceptor returns response as-is', async () => {
    const mod = await import('../api')
    const responseInterceptor = (mod.api.interceptors.response as unknown as InterceptorManagerInternals<AxiosResponse>).handlers[0]
    const fulfilledHandler = responseInterceptor.fulfilled
    const response = { data: 'test', status: 200 }
    const result = fulfilledHandler(response as unknown as AxiosResponse)
    expect(result).toBe(response)
  })

  // ── 20. 403 without SUDO_REQUIRED code — pass through ─────────────────
  it('rejects 403 errors that are not SUDO_REQUIRED', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({
      status: 403,
      data: { code: 'FORBIDDEN' },
    })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── 21. 401 with _retry already set — pass through ────────────────────
  it('rejects 401 when _retry is already true (prevents infinite loops)', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({ status: 401, retry: true })
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── 22. 401 during refresh (queued request) ───────────────────────────
  it('queues requests during active refresh and resolves them after', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const retryResponse = { data: 'retried', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler } = await getErrorHandler(retryResponse)

    // We'll simulate two concurrent 401 errors. The first triggers refresh,
    // the second queues. Both should resolve after refresh completes.
    let resolveRefresh!: (value: unknown) => void
    const pendingRefresh = new Promise((resolve) => { resolveRefresh = resolve })
    vi.spyOn(axios, 'post').mockReturnValueOnce(pendingRefresh as ReturnType<typeof axios.post>)

    const error1 = makeAxiosError({ status: 401 })
    const error2 = makeAxiosError({ status: 401 })

    // First call starts the refresh
    const promise1 = errorHandler(error1)
    // Second call should be queued (isRefreshing is now true)
    const promise2 = errorHandler(error2)

    // Now resolve the refresh
    resolveRefresh({
      data: { data: { accessToken: 'refreshed-token', refreshToken: 'new-rt' } },
    })

    const [result1, result2] = await Promise.all([promise1, promise2])
    expect(result1.data).toBe('retried')
    expect(result2.data).toBe('retried')
  })

  // ── 23. 401 during refresh — refresh fails, queue rejects ─────────────
  it('rejects all queued requests when refresh fails', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const { errorHandler } = await getErrorHandler()
    vi.useFakeTimers()

    let rejectRefresh!: (reason: unknown) => void
    const pendingRefresh = new Promise((_, reject) => { rejectRefresh = reject })
    vi.spyOn(axios, 'post').mockReturnValue(pendingRefresh as ReturnType<typeof axios.post>)

    const error1 = makeAxiosError({ status: 401 })
    const error2 = makeAxiosError({ status: 401 })

    const result1 = track(errorHandler(error1))
    const result2 = track(errorHandler(error2))

    const refreshErr = new Error('refresh failed')
    rejectRefresh(refreshErr)
    await vi.advanceTimersByTimeAsync(5000)

    expect(result1.error).toBe(refreshErr)
    expect(result2.error).toBe(refreshErr)
  })

  // ── 24. Refresh uses response.data fallback (no nested data) ───────────
  it('handles refresh response without nested data wrapper', async () => {
    mockStorage.store['refresh_token'] = 'my-refresh-token'
    const retryResponse = { data: 'ok', status: 200, statusText: 'OK', headers: {}, config: {} }
    const { errorHandler } = await getErrorHandler(retryResponse)

    // Some APIs return { accessToken, refreshToken } directly at response.data level
    const refreshResponse = {
      data: {
        accessToken: 'direct-access-token',
        refreshToken: 'direct-refresh-token',
      },
    }
    vi.spyOn(axios, 'post').mockResolvedValueOnce(refreshResponse)

    const error = makeAxiosError({ status: 401 })
    await errorHandler(error)

    expect(mockStorage.store['access_token']).toBe('direct-access-token')
    expect(mockStorage.store['refresh_token']).toBe('direct-refresh-token')
  })

  // ── 25. Error without response object ──────────────────────────────────
  it('rejects errors without a response (network errors)', async () => {
    const { errorHandler } = await getErrorHandler()
    const error = makeAxiosError({})
    // status is undefined, response is undefined
    delete error.response
    await expect(errorHandler(error)).rejects.toBe(error)
  })

  // ── ALY-280: a failed refresh ends the session only when the server rejects it ──
  describe('refresh failures (ALY-280)', () => {
    const refreshed = {
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      user: { id: '1', name: 'Test', email: 'test@test.com', tenantId: 't1' },
      tenant: { id: 't1', name: 'Tenant', type: 'org' },
      permissions: ['read'],
    }
    const retried = { data: 'retried', status: 200, statusText: 'OK', headers: {}, config: {} }

    const transportError = (code: string) => Object.assign(new Error(code), { isAxiosError: true, code })
    const answered = (status: number, data: unknown = {}) =>
      Object.assign(new Error(`status ${status}`), { isAxiosError: true, response: { status, data } })
    const asPost = (promise: Promise<unknown>) => promise as ReturnType<typeof axios.post>

    function spyOnPost() {
      return vi.spyOn(axios, 'post')
    }
    let post: ReturnType<typeof spyOnPost>
    type ErrorHandler = (error: unknown) => Promise<AxiosResponse>

    beforeEach(() => {
      mockStorage.store['access_token'] = 'old-access'
      mockStorage.store['refresh_token'] = 'old-refresh'
      post = spyOnPost().mockRejectedValue(new Error('this test set no answer'))
      vi.spyOn(Math, 'random').mockReturnValue(0)
    })

    /** The dynamic imports come first: a fresh module graph per test, and classes `instanceof` can match. */
    async function load() {
      const { errorHandler, mod } = await getErrorHandler(retried)
      const refresh = await import('@/lib/token-refresh')
      const team = await import('@/lib/team-header-rejected')
      vi.useFakeTimers()
      return { errorHandler, mod, refresh, team }
    }

    /** Runs a flight through all its attempts (no jitter here) and leaves the cooldown on, with POST counts at 0. */
    async function coolDown(errorHandler: ErrorHandler, failure: unknown = transportError('ERR_NETWORK')) {
      post.mockRejectedValue(failure)
      const first = track(errorHandler(makeAxiosError({ status: 401 })))
      await vi.advanceTimersByTimeAsync(3000)
      expect(first.error).toBe(failure)
      post.mockClear()
      return failure
    }

    const postedTokens = () => post.mock.calls.map(([, body]) => (body as { refreshToken: string }).refreshToken)

    describe('a rejected session (AC-01, AC-02)', () => {
      it.each([400, 401, 403])('wipes both tokens and goes to login on a %i, with one POST', async (status) => {
        const { errorHandler } = await load()
        const failure = answered(status)
        post.mockRejectedValue(failure)

        const result = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(5000)

        expect(result.error).toBe(failure)
        expect(post).toHaveBeenCalledTimes(1)
        expect(mockStorage.store['access_token']).toBeUndefined()
        expect(mockStorage.store['refresh_token']).toBeUndefined()
        expect(window.location.href).toBe('/hq/login')
      })

      it('wipes nothing already on /hq/login, for an answer and for no stored token', async () => {
        window.location.pathname = '/hq/login'
        const { errorHandler } = await load()
        post.mockRejectedValue(answered(401))

        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toMatchObject({ response: { status: 401 } })
        expect(mockStorage.removeItem).not.toHaveBeenCalled()

        delete mockStorage.store['refresh_token']
        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toThrow('No refresh token')
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })

      it('rejects with a SessionRejectedError when no refresh token is stored, with no POST', async () => {
        delete mockStorage.store['refresh_token']
        const { errorHandler, refresh } = await load()

        const rejection = await errorHandler(makeAxiosError({ status: 401 })).catch((error: unknown) => error)

        expect(rejection).toBeInstanceOf(refresh.SessionRejectedError)
        expect((rejection as Error).message).toBe('No refresh token')
        expect(post).not.toHaveBeenCalled()
        expect(window.location.href).toBe('/hq/login')
      })

      it('starts no cooldown: the next 401 goes on as it would', async () => {
        const { errorHandler } = await load()
        post.mockRejectedValue(answered(401))
        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toMatchObject({ response: { status: 401 } })

        mockStorage.store['refresh_token'] = 'old-refresh'
        post.mockClear()
        post.mockResolvedValue({ data: { data: refreshed } })

        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(post).toHaveBeenCalledTimes(1)
      })
    })

    describe('a transient failure (AC-03)', () => {
      it.each<[string, () => unknown]>([
        ['a network error', () => transportError('ERR_NETWORK')],
        ['an axios timeout', () => transportError('ECONNABORTED')],
        ['a 503 AUTH_REFRESH_UNAVAILABLE', () => answered(503, { code: 'AUTH_REFRESH_UNAVAILABLE' })],
        ['a 404', () => answered(404)],
        ['a 408', () => answered(408)],
        ['a 410', () => answered(410)],
        ['a 422', () => answered(422)],
        ['a 429', () => answered(429)],
        ['a 500', () => answered(500)],
        ['a 502 with an HTML body', () => answered(502, '<html>Bad gateway</html>')],
        ['a 504', () => answered(504)],
        // ALY-273 AC-27: a 403 ends the session only with the API's JSON envelope
        ['a 403 with an HTML body', () => answered(403, '<!doctype html><title>Forbidden</title>')],
        ['a 403 with no body', () => answered(403, null)],
      ])('keeps the tokens and the page through every attempt on %s', async (_name, failure) => {
        const { errorHandler } = await load()
        const error = failure()
        post.mockRejectedValue(error)

        const result = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(5000)

        expect(post).toHaveBeenCalledTimes(3)
        expect(result.error).toBe(error)
        expect(axios.isCancel(result.error)).toBe(false)
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(mockStorage.store['access_token']).toBe('old-access')
        expect(mockStorage.store['refresh_token']).toBe('old-refresh')
        expect(window.location.href).toBe('')
      })
    })

    describe('the retry (AC-04)', () => {
      it('posts at 0, 1 and 3 s with no jitter', async () => {
        const { errorHandler } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))
        track(errorHandler(makeAxiosError({ status: 401 })))

        await vi.advanceTimersByTimeAsync(999)
        expect(post).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(post).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1999)
        expect(post).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(post).toHaveBeenCalledTimes(3)
      })

      it('stretches each sleep by the jitter, up to 20%', async () => {
        vi.mocked(Math.random).mockReturnValue(0.99)
        const { errorHandler } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))
        track(errorHandler(makeAxiosError({ status: 401 })))

        // 1000 * 1.198 and 2000 * 1.198: attempts at 1198 and 3594 ms
        await vi.advanceTimersByTimeAsync(1197)
        expect(post).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(post).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(2395)
        expect(post).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(post).toHaveBeenCalledTimes(3)
      })

      it('stores the tokens, drains the queue and retries each request once when a later attempt succeeds', async () => {
        const { errorHandler, mod } = await load()
        const adapter = vi.fn(() => Promise.resolve(retried as unknown as AxiosResponse))
        mod.api.defaults.adapter = adapter
        post
          .mockRejectedValueOnce(transportError('ERR_NETWORK'))
          .mockRejectedValueOnce(answered(503))
          .mockResolvedValueOnce({ data: { data: refreshed } })

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        const queued = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(3000)

        expect(owner.status).toBe('resolved')
        expect(queued.status).toBe('resolved')
        expect(post).toHaveBeenCalledTimes(3)
        expect(adapter).toHaveBeenCalledTimes(2)
        expect(mockStorage.store['access_token']).toBe('new-access')
        expect(mockStorage.store['refresh_token']).toBe('new-refresh')
      })

      it('posts the same token on every attempt, with the attempt timeout', async () => {
        const { errorHandler } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))
        track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(3000)

        expect(postedTokens()).toEqual(['old-refresh', 'old-refresh', 'old-refresh'])
        expect(post.mock.calls.map(([, , config]) => config)).toEqual([
          { timeout: 15_000 },
          { timeout: 15_000 },
          { timeout: 15_000 },
        ])
      })
    })

    describe('the cooldown (AC-05, NFR-03)', () => {
      it('rejects new 401s with the same error and no POST for 15 s, then starts a fresh flight', async () => {
        const { errorHandler } = await load()
        const failure = await coolDown(errorHandler)

        await vi.advanceTimersByTimeAsync(14_999)
        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toBe(failure)
        expect(post).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        post.mockResolvedValue({ data: { data: refreshed } })
        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(post).toHaveBeenCalledTimes(1)
      })

      it('leaves a request it rejects able to recover later', async () => {
        const { errorHandler } = await load()
        const failure = await coolDown(errorHandler)
        const error = makeAxiosError({ status: 401 })

        await expect(errorHandler(error)).rejects.toBe(failure)
        expect(error.config._retry).toBe(false)

        await vi.advanceTimersByTimeAsync(15_000)
        post.mockResolvedValue({ data: { data: refreshed } })
        await expect(errorHandler(error)).resolves.toMatchObject({ data: 'retried' })
      })

      it('starts when a hung flight ends at its deadline, holding that error', async () => {
        const { errorHandler, refresh } = await load()
        post.mockReturnValue(asPost(new Promise(() => {})))
        const first = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(30_000)
        expect(first.error).toBeInstanceOf(refresh.RefreshTimeoutError)
        post.mockClear()

        await vi.advanceTimersByTimeAsync(14_999)
        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toBe(first.error)
        expect(post).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        post.mockResolvedValue({ data: { data: refreshed } })
        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
      })

      it('holds an outage to 3 POSTs a cycle and none during the cooldown (NFR-03)', async () => {
        const { errorHandler } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))
        const clock = setInterval(() => {
          errorHandler(makeAxiosError({ status: 401 })).catch(() => {})
        }, 500)

        // First 401 at 0.5 s: attempts at 0.5, 1.5 and 3.5 s, then the cooldown, the next flight exactly at 18.5 s
        await vi.advanceTimersByTimeAsync(18_499)
        expect(post).toHaveBeenCalledTimes(3)

        await vi.advanceTimersByTimeAsync(1)
        expect(post).toHaveBeenCalledTimes(4)
        clearInterval(clock)
      })
    })

    describe('every exit under an active cooldown (AC-06)', () => {
      const bridgeCodes = ['MFA_TICKET_INVALID', 'MFA_CODE_INVALID', 'SUDO_SESSION_UNAVAILABLE']

      /** The cooldown is still there after the exit: an ordinary 401 still gets its error. */
      async function expectStillCooling(errorHandler: ErrorHandler, failure: unknown) {
        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toBe(failure)
        expect(post).not.toHaveBeenCalled()
      }

      it('surfaces a skipAuthRecovery 401 untouched', async () => {
        const { errorHandler } = await load()
        const failure = await coolDown(errorHandler)
        const error = makeAxiosError({ status: 401 })
        Object.assign(error.config, { skipAuthRecovery: true })

        await expect(errorHandler(error)).rejects.toBe(error)
        await expectStillCooling(errorHandler, failure)
      })

      it('surfaces a 401 while recovery is suspended untouched', async () => {
        const { errorHandler, mod } = await load()
        await coolDown(errorHandler)
        mod.setAuthRecoverySuspended(true)
        const error = makeAxiosError({ status: 401 })

        await expect(errorHandler(error)).rejects.toBe(error)
        expect(post).not.toHaveBeenCalled()
      })

      it.each(['/api/auth/login', '/api/auth/refresh-token', '/api/auth/oauth/exchange'])(
        'passes a 401 from %s through',
        async (url) => {
          const { errorHandler } = await load()
          const failure = await coolDown(errorHandler)
          const error = makeAxiosError({ status: 401, url })

          await expect(errorHandler(error)).rejects.toBe(error)
          await expectStillCooling(errorHandler, failure)
        },
      )

      it.each(bridgeCodes)('passes a %s 401 on /auth/mfa/* through', async (code) => {
        const { errorHandler } = await load()
        const failure = await coolDown(errorHandler)
        const error = makeAxiosError({ status: 401, url: '/api/auth/mfa/verify', data: { code } })

        await expect(errorHandler(error)).rejects.toBe(error)
        await expectStillCooling(errorHandler, failure)
      })

      it('still wipes and redirects on MFA_ENROLLMENT_REQUIRED', async () => {
        const { errorHandler } = await load()
        await coolDown(errorHandler)
        const error = makeAxiosError({ status: 401, data: { code: 'MFA_ENROLLMENT_REQUIRED' } })

        await expect(errorHandler(error)).rejects.toBe(error)
        expect(mockStorage.store['access_token']).toBeUndefined()
        expect(mockStorage.store['refresh_token']).toBeUndefined()
        expect(window.location.href).toBe('/hq/login')
      })

      it('still recovers a rejected team header', async () => {
        vi.doMock('sonner', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }))
        mockStorage.store['allye_current_team_id'] = 'team-stale'
        const { errorHandler, team } = await load()
        const failure = await coolDown(errorHandler)
        const recover = vi.fn(async (): Promise<TeamHeaderRecovery> => {
          mockStorage.store['allye_current_team_id'] = 'team-new'
          return { status: 'switched', teamId: 'team-new', teamName: 'New' }
        })
        team.setRecoverTeamCallback(recover)
        const error = makeAxiosError({ status: 403, data: { statusCode: 403, code: 'TEAM_HEADER_REJECTED' } })
        Object.assign(error.config.headers, { 'X-Team-Id': 'team-stale' })

        await expect(errorHandler(error)).resolves.toMatchObject({ data: 'retried' })
        expect(recover).toHaveBeenCalledTimes(1)
        await expectStillCooling(errorHandler, failure)
      })

      it('still runs SUDO_REQUIRED', async () => {
        const { errorHandler, mod } = await load()
        const failure = await coolDown(errorHandler)
        const sudo = vi.fn().mockResolvedValue(true)
        mod.setOnSudoRequiredCallback(sudo)

        const result = errorHandler(makeAxiosError({ status: 403, data: { code: 'SUDO_REQUIRED' } }))

        await expect(result).resolves.toMatchObject({ data: 'retried' })
        expect(sudo).toHaveBeenCalledTimes(1)
        await expectStillCooling(errorHandler, failure)
      })

      it('leaves a 401 already retried with its own error', async () => {
        const { errorHandler } = await load()
        await coolDown(errorHandler)
        const error = makeAxiosError({ status: 401, retry: true })

        await expect(errorHandler(error)).rejects.toBe(error)
      })
    })

    describe('what lifts the cooldown (AC-07, AC-08)', () => {
      it('ignores it when the stored refresh token differs from the one that failed', async () => {
        const { errorHandler } = await load()
        await coolDown(errorHandler)

        mockStorage.store['refresh_token'] = 'next-refresh'
        post.mockResolvedValue({ data: { data: refreshed } })

        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(postedTokens()).toEqual(['next-refresh'])
      })

      it('keys it to the token the POST used, when the token changed during a flight that hangs', async () => {
        const { errorHandler } = await load()
        post.mockReturnValue(asPost(new Promise(() => {})))
        const first = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(1000)

        mockStorage.store['refresh_token'] = 'next-refresh'
        await vi.advanceTimersByTimeAsync(29_000)
        expect(first.status).toBe('rejected')

        post.mockClear()
        post.mockResolvedValue({ data: { data: refreshed } })
        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(postedTokens()).toEqual(['next-refresh'])
      })

      it('is cleared by the online event', async () => {
        const { errorHandler } = await load()
        await coolDown(errorHandler)

        window.dispatchEvent(new Event('online'))
        post.mockResolvedValue({ data: { data: refreshed } })

        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(post).toHaveBeenCalledTimes(1)
      })
    })

    describe('a malformed 200 (AC-09)', () => {
      it.each<[string, unknown]>([
        ['no access token', { data: { refreshToken: 'new-refresh' } }],
        ['an access token that is not a string', { data: { accessToken: 42, refreshToken: 'new-refresh' } }],
        ['an empty access token', { data: { accessToken: '', refreshToken: 'new-refresh' } }],
        ['a refresh token that is not a string', { data: { accessToken: 'new-access', refreshToken: 42 } }],
        ['an HTML body', '<html></html>'],
        ['an empty body', null],
      ])('writes nothing and retries on %s, as a transient failure', async (_name, body) => {
        const { errorHandler, refresh } = await load()
        post.mockResolvedValue({ data: body })

        const result = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(5000)

        expect(post).toHaveBeenCalledTimes(3)
        expect(result.status).toBe('rejected')
        expect(refresh.isSessionRejected(result.error)).toBe(false)
        expect(result.error).not.toBeInstanceOf(refresh.RefreshDroppedError)
        expect(mockStorage.setItem).not.toHaveBeenCalled()
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })

      it('starts the cooldown like any transient failure', async () => {
        const { errorHandler } = await load()
        post.mockResolvedValue({ data: { data: {} } })
        const first = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(3000)
        post.mockClear()

        await expect(errorHandler(makeAxiosError({ status: 401 }))).rejects.toBe(first.error)
        expect(post).not.toHaveBeenCalled()
      })

      it('recovers when a later attempt answers well', async () => {
        const { errorHandler } = await load()
        post.mockResolvedValueOnce({ data: { data: {} } }).mockResolvedValueOnce({ data: { data: refreshed } })

        const result = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(1000)

        expect(result.status).toBe('resolved')
        expect(mockStorage.store['access_token']).toBe('new-access')
      })

      it('takes a null refresh token as absent', async () => {
        const { errorHandler } = await load()
        post.mockResolvedValue({ data: { data: { accessToken: 'new-access', refreshToken: null } } })

        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })

        expect(mockStorage.store['access_token']).toBe('new-access')
        expect(mockStorage.store['refresh_token']).toBe('old-refresh')
      })
    })

    describe('a session that changes under the flight (AC-10)', () => {
      const changes: Array<[string, () => void]> = [
        [
          'a logout',
          () => {
            delete mockStorage.store['access_token']
            delete mockStorage.store['refresh_token']
          },
        ],
        [
          'a new login',
          () => {
            mockStorage.store['access_token'] = 'next-access'
            mockStorage.store['refresh_token'] = 'next-refresh'
          },
        ],
      ]
      const outcomes: Array<[string, (answer: { resolve: (v: unknown) => void; reject: (e: unknown) => void }) => void]> = [
        ['a success', ({ resolve }) => resolve({ data: { data: refreshed } })],
        ['a 401', ({ reject }) => reject(answered(401))],
        ['a transient failure', ({ reject }) => reject(transportError('ERR_NETWORK'))],
      ]
      const cases = changes.flatMap(([change, apply]) =>
        outcomes.map(([outcome, settle]) => [change, outcome, apply, settle] as const),
      )

      it.each(cases)('drops the result after %s during the POST, on %s', async (_change, _outcome, apply, settle) => {
        const { errorHandler, mod, refresh } = await load()
        const callback = vi.fn()
        mod.setOnTokenRefreshCallback(callback)
        let answer!: { resolve: (v: unknown) => void; reject: (e: unknown) => void }
        post.mockReturnValue(asPost(new Promise((resolve, reject) => { answer = { resolve, reject } })))

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        const queued = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(0)
        apply()
        const stored = { ...mockStorage.store }
        settle(answer)
        await vi.advanceTimersByTimeAsync(5000)

        expect(owner.error).toBeInstanceOf(refresh.RefreshDroppedError)
        expect(queued.error).toBe(owner.error)
        expect(refresh.isSessionRejected(owner.error)).toBe(false)
        expect(post).toHaveBeenCalledTimes(1)
        expect(callback).not.toHaveBeenCalled()
        expect(mockStorage.store).toEqual(stored)
        expect(mockStorage.setItem).not.toHaveBeenCalled()
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })

      it.each(changes)('drops the flight after %s between attempts, with no POST', async (_change, apply) => {
        const { errorHandler, refresh } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(500)
        apply()
        const stored = { ...mockStorage.store }
        await vi.advanceTimersByTimeAsync(5000)

        expect(owner.error).toBeInstanceOf(refresh.RefreshDroppedError)
        expect(owner.error).not.toBeInstanceOf(refresh.SessionRejectedError)
        expect(post).toHaveBeenCalledTimes(1)
        expect(mockStorage.store).toEqual(stored)
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })

      it.each(['next-refresh', 'old-refresh'])('starts no cooldown for either token: %s refreshes at once', async (token) => {
        const { errorHandler } = await load()
        post.mockRejectedValue(transportError('ERR_NETWORK'))
        track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(500)
        mockStorage.store['refresh_token'] = 'next-refresh'
        await vi.advanceTimersByTimeAsync(5000)

        post.mockClear()
        mockStorage.store['refresh_token'] = token
        post.mockResolvedValue({ data: { data: refreshed } })

        await expect(errorHandler(makeAxiosError({ status: 401 }))).resolves.toMatchObject({ data: 'retried' })
        expect(post).toHaveBeenCalledTimes(1)
      })
    })

    describe('many requests on one failing flight (AC-11)', () => {
      it('runs one flight and rejects each with the refresh error, never its own 401', async () => {
        const { errorHandler } = await load()
        const failure = transportError('ERR_NETWORK')
        post.mockRejectedValue(failure)

        const results = [1, 2, 3].map(() => track(errorHandler(makeAxiosError({ status: 401 }))))
        await vi.advanceTimersByTimeAsync(3000)

        expect(post).toHaveBeenCalledTimes(3)
        results.forEach((result) => expect(result.error).toBe(failure))
      })

      it('does the same when the server rejects the session', async () => {
        const { errorHandler } = await load()
        const failure = answered(401)
        post.mockRejectedValue(failure)

        const results = [1, 2, 3].map(() => track(errorHandler(makeAxiosError({ status: 401 }))))
        await vi.advanceTimersByTimeAsync(0)

        expect(post).toHaveBeenCalledTimes(1)
        results.forEach((result) => expect(result.error).toBe(failure))
      })
    })

    describe('the token in the error of a failed POST', () => {
      /** As axios rejects: `config.data` is the sent body as JSON, and the response shares that same config. */
      function failedPost(url: string, body: unknown, code: string, status?: number) {
        const config = {
          url,
          method: 'post',
          data: JSON.stringify(body),
          headers: {},
        } as unknown as InternalAxiosRequestConfig
        const response = status === undefined ? undefined : ({ status, data: {}, config } as AxiosResponse)
        return new AxiosError(`failed with ${code}`, code, config, {}, response)
      }

      const failPostWith = (code: string, status?: number) =>
        post.mockImplementation(((url: string, body: unknown) =>
          Promise.reject(failedPost(url, body, code, status))) as never)

      const expectNoToken = (error: unknown) => {
        expect(error).toBeDefined()
        expect(JSON.stringify(error)).not.toContain('old-refresh')
        expect(String(error)).not.toContain('old-refresh')
        expect((error as AxiosError).response?.config.data).toBeUndefined()
      }

      it('starts from a fixture that shows the token, as axios does', () => {
        const error = failedPost('/x', { refreshToken: 'old-refresh' }, 'ERR_BAD_RESPONSE', 503)

        expect(error).toBeInstanceOf(AxiosError)
        expect(JSON.stringify(error)).toContain('old-refresh')
      })

      it.each<[string, string, number | undefined]>([
        ['a network error', 'ERR_NETWORK', undefined],
        ['an axios timeout', 'ECONNABORTED', undefined],
        ['a 503', 'ERR_BAD_RESPONSE', 503],
      ])('holds no token for the initiator, the queue and the cooldown on %s', async (_name, code, status) => {
        const { errorHandler, refresh } = await load()
        failPostWith(code, status)

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        const queued = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(3000)
        const cooled = await errorHandler(makeAxiosError({ status: 401 })).catch((error: unknown) => error)

        expect(post).toHaveBeenCalledTimes(3)
        expectNoToken(owner.error)
        expectNoToken(queued.error)
        expectNoToken(cooled)
        expect(cooled).toBe(owner.error)
        expect(owner.error).toBeInstanceOf(AxiosError)
        expect((owner.error as AxiosError).code).toBe(code)
        expect((owner.error as AxiosError).status).toBe(status)
        expect(refresh.isSessionRejected(owner.error)).toBe(false)
        expect(mockStorage.store['refresh_token']).toBe('old-refresh')
      })

      it('holds no token on a rejected session, which still ends it', async () => {
        const { errorHandler, refresh } = await load()
        failPostWith('ERR_BAD_REQUEST', 401)

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        const queued = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(0)

        expectNoToken(owner.error)
        expectNoToken(queued.error)
        expect(owner.error).toMatchObject({ code: 'ERR_BAD_REQUEST', status: 401, response: { status: 401 } })
        expect(refresh.isSessionRejected(owner.error)).toBe(true)
        expect(post).toHaveBeenCalledTimes(1)
        expect(mockStorage.store['refresh_token']).toBeUndefined()
        expect(window.location.href).toBe('/hq/login')
      })

      it('holds no token on a dropped result', async () => {
        const { errorHandler, refresh } = await load()
        post.mockImplementation((async (url: string, body: unknown) => {
          delete mockStorage.store['refresh_token']
          throw failedPost(url, body, 'ERR_BAD_REQUEST', 401)
        }) as never)

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(0)

        expect(owner.error).toBeInstanceOf(refresh.RefreshDroppedError)
        expectNoToken(owner.error)
        expect(Object.values(owner.error as object)).toEqual([])
      })
    })

    describe('a flight that hangs (AC-12)', () => {
      /** A POST with no answer that honours its timeout, as axios does. */
      const timesOut = (_url: string, _body: unknown, config: { timeout: number }) =>
        new Promise((_, reject) => {
          setTimeout(() => reject(transportError('ECONNABORTED')), config.timeout)
        })

      it('sends 2 POSTs inside the budget and starts no third', async () => {
        const { errorHandler, refresh } = await load()
        post.mockImplementation(timesOut as never)

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(30_000)

        // The last POST timeout and the 30 s deadline land together: either one is a timeout
        expect(owner.status).toBe('rejected')
        const timedOut =
          owner.error instanceof refresh.RefreshTimeoutError ||
          (owner.error as { code?: string }).code === 'ECONNABORTED'
        expect(timedOut).toBe(true)
        expect(post.mock.calls.map(([, , config]) => config)).toEqual([{ timeout: 15_000 }, { timeout: 14_000 }])

        await vi.advanceTimersByTimeAsync(60_000)
        expect(post).toHaveBeenCalledTimes(2)
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
      })

      it('rejects the queue at the deadline and lets a joining SSE reconnect go on', async () => {
        const { errorHandler, refresh } = await load()
        post.mockReturnValue(asPost(new Promise(() => {})))

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        const queued = track(errorHandler(makeAxiosError({ status: 401 })))
        const sse = track(refresh.shareTokenRefresh(async () => 'sse tokens'))

        await vi.advanceTimersByTimeAsync(29_999)
        expect(owner.status).toBe('pending')
        expect(queued.status).toBe('pending')
        expect(sse.status).toBe('pending')

        await vi.advanceTimersByTimeAsync(1)
        expect(owner.error).toBeInstanceOf(refresh.RefreshTimeoutError)
        expect(queued.error).toBe(owner.error)
        expect(sse).toEqual({ status: 'resolved', value: 'sse tokens' })
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })

      it.each<[string, (answer: { resolve: (v: unknown) => void; reject: (e: unknown) => void }) => void]>([
        ['a late success', ({ resolve }) => resolve({ data: { data: refreshed } })],
        ['a late 401', ({ reject }) => reject(answered(401))],
        ['a late failure', ({ reject }) => reject(transportError('ERR_NETWORK'))],
      ])('drops %s and starts nothing after the abort', async (_name, settle) => {
        const { errorHandler, mod, refresh } = await load()
        const callback = vi.fn()
        mod.setOnTokenRefreshCallback(callback)
        let answer!: { resolve: (v: unknown) => void; reject: (e: unknown) => void }
        post.mockReturnValue(asPost(new Promise((resolve, reject) => { answer = { resolve, reject } })))

        const owner = track(errorHandler(makeAxiosError({ status: 401 })))
        await vi.advanceTimersByTimeAsync(30_000)
        expect(owner.error).toBeInstanceOf(refresh.RefreshTimeoutError)

        settle(answer)
        await vi.advanceTimersByTimeAsync(10_000)

        expect(post).toHaveBeenCalledTimes(1)
        expect(callback).not.toHaveBeenCalled()
        expect(mockStorage.setItem).not.toHaveBeenCalled()
        expect(mockStorage.removeItem).not.toHaveBeenCalled()
        expect(window.location.href).toBe('')
      })
    })
  })

  // ── ALY-222 D-07: 403 TEAM_HEADER_REJECTED ─────────────────────────────
  describe('403 TEAM_HEADER_REJECTED (ALY-222)', () => {
    const rejected = { statusCode: 403, code: 'TEAM_HEADER_REJECTED', message: 'text is never read' }

    async function setup() {
      vi.doMock('sonner', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }))
      const { errorHandler, mod } = await getErrorHandler()
      const seen: Array<Record<string, unknown>> = []
      mod.api.defaults.adapter = (config) => {
        seen.push({ ...(config.headers as unknown as Record<string, unknown>) })
        return Promise.resolve({ data: 'retried', status: 200, statusText: 'OK', headers: {}, config } as unknown as AxiosResponse)
      }
      const team = await import('@/lib/team-header-rejected')
      const recover = vi.fn(async (): Promise<TeamHeaderRecovery> => {
        mockStorage.store['allye_current_team_id'] = 'team-new'
        return { status: 'switched', teamId: 'team-new', teamName: 'New' }
      })
      team.setRecoverTeamCallback(recover)
      const failing = (headers: Record<string, string> = { 'X-Team-Id': 'team-stale' }) => {
        const e = makeAxiosError({ status: 403, data: rejected })
        Object.assign(e.config.headers, headers)
        return e
      }
      return { errorHandler, recover, seen, failing, team }
    }

    it('runs the recovery once and retries the request once with the new team header', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, recover, seen, failing } = await setup()
      const result = await errorHandler(failing())
      expect(recover).toHaveBeenCalledTimes(1)
      expect(seen).toHaveLength(1)
      expect(seen[0]['X-Team-Id']).toBe('team-new')
      expect(result.data).toBe('retried')
    })

    it('drops the stale header when no team is left (retried once without it)', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, recover, seen, failing, team } = await setup()
      recover.mockImplementation(async () => {
        delete mockStorage.store['allye_current_team_id']
        return { status: 'none' }
      })
      team.setRecoverTeamCallback(recover)
      await errorHandler(failing())
      expect(seen).toHaveLength(1)
      expect(seen[0]['X-Team-Id']).toBeUndefined()
    })

    it('does not retry a second time when the retried request is rejected again', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, recover, seen, failing } = await setup()
      const error = failing()
      ;(error.config as { _teamHeaderRetried?: boolean })._teamHeaderRetried = true
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(recover).not.toHaveBeenCalled()
      expect(seen).toHaveLength(0)
    })

    const as = (error: ReturnType<typeof makeAxiosError>, method: string, url: string) => {
      Object.assign(error.config, { method, url })
      return error
    }

    it.each([
      ['post', '/api/projects'],
      ['post', '/api/skills'],
      ['patch', '/api/skills/s1'],
      ['put', '/api/kb/pages/p1'],
      ['delete', '/api/api-catalog/a1'],
    ])('a write (%s %s) switches the team, says so and is not repeated in the new one', async (method, url) => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, recover, seen, failing } = await setup()
      const { toast } = await import('sonner')
      const error = as(failing(), method, url)
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(recover).toHaveBeenCalledTimes(1)
      expect(toast.info).toHaveBeenCalledWith('Your selected team is no longer available. Switched to New.')
      expect(mockStorage.store['allye_current_team_id']).toBe('team-new')
      expect(seen).toHaveLength(0)

      // Sent before the switch, answered after it: not repeated either
      const late = as(failing(), method, url)
      await expect(errorHandler(late)).rejects.toBe(late)
      expect(recover).toHaveBeenCalledTimes(1)
      expect(seen).toHaveLength(0)
    })

    it.each([
      '/api/memories/search',
      '/api/skills/validate',
      '/api/skills/import/list',
      '/api/skills/s1/distributions/results',
      '/api/skills/s1/distributions/d1/execution-context',
      '/api/skills/s1/releases/r1/compatibility',
      '/api/skills/s1/releases/r1/artifact/compatibility',
    ])('a POST that saves nothing (%s) is repeated like a read', async (url) => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, seen, failing } = await setup()
      await errorHandler(as(failing(), 'post', url))
      expect(seen).toHaveLength(1)
      expect(seen[0]['X-Team-Id']).toBe('team-new')
    })

    it('N parallel rejections run one recovery and each request is retried once', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { errorHandler, recover, seen, failing } = await setup()
      const results = await Promise.all(Array.from({ length: 4 }, () => errorHandler(failing())))
      expect(recover).toHaveBeenCalledTimes(1)
      expect(seen).toHaveLength(4)
      results.forEach((r) => expect(r.data).toBe('retried'))
    })

    it('a straggler sent with an old header after the recovery is retried without a second recovery', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-new'
      const { errorHandler, recover, seen, failing } = await setup()
      await errorHandler(failing({ 'X-Team-Id': 'team-stale' }))
      expect(recover).not.toHaveBeenCalled()
      expect(seen).toHaveLength(1)
      expect(seen[0]['X-Team-Id']).toBe('team-new')
    })

    const rejectingAdapter = (calls: Array<Record<string, unknown>>, when: (h: Record<string, unknown>) => boolean) =>
      (config: InternalAxiosRequestConfig) => {
        const headers = { ...(config.headers as unknown as Record<string, unknown>) }
        calls.push(headers)
        if (!when(headers)) {
          return Promise.resolve({ data: 'ok', status: 200, statusText: 'OK', headers: {}, config } as unknown as AxiosResponse)
        }
        return Promise.reject(
          Object.assign(new Error('403'), {
            isAxiosError: true,
            config,
            response: { status: 403, data: rejected, headers: {}, config },
          }),
        )
      }

    it('a retried request rejected again rejects after one recovery and two adapter calls', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { recover } = await setup()
      const mod = await import('../api')
      const calls: Array<Record<string, unknown>> = []
      mod.api.defaults.adapter = rejectingAdapter(calls, () => true) as never
      await expect(mod.api.get('/api/x')).rejects.toMatchObject({ response: { status: 403 } })
      expect(recover).toHaveBeenCalledTimes(1)
      expect(calls).toHaveLength(2)
    })

    it('a new request rejected for the team just adopted is not recovered again', async () => {
      mockStorage.store['allye_current_team_id'] = 'team-stale'
      const { recover } = await setup()
      const mod = await import('../api')
      const calls: Array<Record<string, unknown>> = []
      mod.api.defaults.adapter = rejectingAdapter(calls, (h) => h['X-Team-Id'] === 'team-stale') as never
      await expect(mod.api.get('/api/a')).resolves.toMatchObject({ data: 'ok' })
      expect(recover).toHaveBeenCalledTimes(1)

      calls.length = 0
      mod.api.defaults.adapter = rejectingAdapter(calls, () => true) as never
      await expect(mod.api.get('/api/b')).rejects.toMatchObject({ response: { status: 403 } })
      expect(recover).toHaveBeenCalledTimes(1)
      expect(calls).toHaveLength(1)
    })

    it('never matches on the message text', async () => {
      const { errorHandler, recover } = await setup()
      const error = makeAxiosError({ status: 403, data: { message: 'TEAM_HEADER_REJECTED' } })
      await expect(errorHandler(error)).rejects.toBe(error)
      expect(recover).not.toHaveBeenCalled()
    })

    it('leaves SUDO_REQUIRED and plain 403 untouched', async () => {
      const { errorHandler, recover } = await setup()
      const plain = makeAxiosError({ status: 403, data: { code: 'FORBIDDEN' } })
      await expect(errorHandler(plain)).rejects.toBe(plain)
      const sudo = makeAxiosError({ status: 403, data: { code: 'SUDO_REQUIRED' } })
      await expect(errorHandler(sudo)).rejects.toBe(sudo)
      expect(recover).not.toHaveBeenCalled()
    })
  })
})
