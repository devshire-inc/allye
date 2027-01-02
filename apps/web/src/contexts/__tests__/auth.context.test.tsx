import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { fireEvent, render, renderHook, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { AxiosError, CanceledError, type AxiosResponse } from 'axios'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import {
  createMockUser,
  createMockTenant,
  createMockTeamMembership,
  createMockTeam, createMockAccessToken } from '@/test/mocks/factories'
import { mockApiResponse } from '@/test/mocks/api'
import { installPasskeyDevice, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'
import { clearMfaTicket, getMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'

// --- Mocks (hoisted so vi.mock factories can reference them) ---

const { mockApi } = vi.hoisted(() => {
  return {
    mockApi: {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      defaults: { headers: { common: {} } },
      interceptors: {
        request: { use: vi.fn(), eject: vi.fn() },
        response: { use: vi.fn(), eject: vi.fn() },
      },
    },
  }
})

vi.mock('@/services/api', () => ({
  default: mockApi,
  setOnTokenRefreshCallback: vi.fn(),
}))

vi.mock('@/lib/cache', () => ({
  getCache: vi.fn().mockReturnValue(null),
  setCache: vi.fn(),
  clearCache: vi.fn(),
  clearAllCache: vi.fn(),
}))

const toastMock = vi.hoisted(() => ({ info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

// The push client is a lazy chunk: logout reaches it by a dynamic import only (ALY-275 D-09). The getter lets a test
// make that import's use fail like a chunk that cannot load.
// A `then` getter makes the module a thenable that never calls back, so `import()` of it never settles (a chunk that hangs).
const pushClient = vi.hoisted(() => ({ cleanup: vi.fn(), failLoad: false, hangLoad: false }))
vi.mock('@/lib/pwa/push-client', () => ({
  get cleanupPushOnLogout() {
    if (pushClient.failLoad) throw new Error('chunk failed')
    return pushClient.cleanup
  },
  get then() {
    return pushClient.hangLoad ? () => {} : undefined
  },
}))

vi.mock('@/lib/kb-attachment-resolver', () => ({ resetKbAttachmentResolvers: vi.fn() }))
vi.mock('@/components/kb/kb-title-store', () => ({ resetKbTitleState: vi.fn() }))
vi.mock('@/lib/sse-service', () => ({
  sseService: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn().mockReturnValue(false),
    on: vi.fn(),
    off: vi.fn(),
  },
}))

import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { ProtectedRoute } from '@/components/auth/ProtectedRoute'
import { setOnTokenRefreshCallback } from '@/services/api'
import { clearCache, getCache, setCache } from '@/lib/cache'
import { classifyFailure } from '@/lib/failure-copy'
import { RefreshDroppedError, RefreshTimeoutError, SessionRejectedError } from '@/lib/token-refresh'
import { resetKbAttachmentResolvers } from '@/lib/kb-attachment-resolver'
import { resetKbTitleState } from '@/components/kb/kb-title-store'
import { DRAFT_KEY_PREFIX, makeDraftMirror, resetLocalDraftsForTests } from '@/lib/local-drafts'
import { teamScopeStore, UNSET_TEAM_SCOPE } from '@/lib/team-scope-store'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { handleTeamHeaderRejected, resetTeamHeaderRejectedForTests } from '@/lib/team-header-rejected'
import { sseService } from '@/lib/sse-service'
import { PUSH_OWNER_KEY } from '@/lib/pwa/push-state'

/** A new token of the person already signed in: another person's loads the page again (ALY-316). */
const samePerson = (auth: { user: { id: string } | null }) => createMockAccessToken(auth.user!.id, 'new-a')

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  )
}

// localStorage mock
const localStorageStore: Record<string, string> = {}
const mockLocalStorage = {
  getItem: vi.fn((key: string) => localStorageStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { localStorageStore[key] = value }),
  removeItem: vi.fn((key: string) => { delete localStorageStore[key] }),
  clear: vi.fn(() => { Object.keys(localStorageStore).forEach((k) => delete localStorageStore[k]) }),
  get length() { return Object.keys(localStorageStore).length },
  key: vi.fn((i: number) => Object.keys(localStorageStore)[i] ?? null),
}


function draftKeysIn(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter((k) => k.startsWith(DRAFT_KEY_PREFIX))
}

/** What axios rejects with for an answered request. */
function httpError(status: number): AxiosError {
  const response = { status, data: {}, headers: {}, config: {}, statusText: '' } as AxiosResponse
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, response)
}

/** What axios rejects with for an answered request whose body is `data`: a JSON object, or a string for HTML. */
function httpErrorWith(status: number, data: unknown): AxiosError {
  const response = { status, data, headers: {}, config: {}, statusText: '' } as AxiosResponse
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, response)
}

const HTML_BODY = '<!doctype html><title>Offline</title>'

/** What axios rejects with when no answer arrived. */
const networkError = () => new AxiosError('Network Error', 'ERR_NETWORK')

describe('AuthContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pushClient.cleanup.mockReset().mockResolvedValue(undefined)
    pushClient.failLoad = false
    pushClient.hangLoad = false
    Reflect.deleteProperty(window, 'electronAPI')
    resetLocalDraftsForTests()
    clearMfaTicket()
    // Reset mock implementations (clearAllMocks only clears call history)
    vi.mocked(getCache).mockReturnValue(null)
    Object.keys(localStorageStore).forEach((k) => delete localStorageStore[k])
    Object.defineProperty(globalThis, 'localStorage', {
      value: mockLocalStorage,
      writable: true,
      configurable: true,
    })
    // Suppress console.error for window.location.href assignment in jsdom
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  describe('useAuth outside provider', () => {
    it('throws when used outside AuthProvider', () => {
      expect(() => {
        renderHook(() => useAuth())
      }).toThrow('useAuth must be used within an AuthProvider')
    })
  })

  describe('initial state — no token', () => {
    it('starts unauthenticated when no token in localStorage', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(false)
      expect(result.current.user).toBeNull()
      expect(result.current.tenant).toBeNull()
      expect(result.current.teams).toEqual([])
      expect(result.current.currentTeamId).toBeNull()
      expect(result.current.team).toBeNull()
      expect(result.current.permissions).toEqual([])
    })
  })

  describe('initial state — with token', () => {
    it('fetches profile and becomes authenticated', async () => {
      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      localStorage.setItem('access_token', 'test-token')

      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({
          user: mockUser,
          tenant: mockTenant,
          teams: [mockMembership],
          team: mockTeam,
          permissions: ['projects:select'],
        })
      )

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.user).toEqual(mockUser)
      expect(result.current.tenant).toEqual(mockTenant)
      expect(result.current.teams).toEqual([mockMembership])
      expect(result.current.permissions).toEqual(['projects:select'])
    })

    it('falls back to unauthenticated when profile fetch fails', async () => {
      localStorage.setItem('access_token', 'bad-token')
      mockApi.get.mockRejectedValueOnce(httpError(401))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(false)
      expect(result.current.user).toBeNull()
    })
  })

  describe('initial state — with cache', () => {
    it('uses cached profile data when available', async () => {
      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      localStorage.setItem('access_token', 'test-token')
      vi.mocked(getCache).mockReturnValue({
        user: mockUser,
        tenant: mockTenant,
        teams: [mockMembership],
        team: mockTeam,
        permissions: ['projects:select'],
      })

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.user).toEqual(mockUser)
      // The cached view renders at once; the one network profile (terms flag, ALY-244) follows
      expect(mockApi.get.mock.calls.map((c) => c[0])).toEqual(['/api/auth/profile'])
    })
  })

  describe('login', () => {
    it('stores tokens and fetches profile on successful login', async () => {
      // Login response
      mockApi.post.mockResolvedValueOnce(
        mockApiResponse({
          accessToken: 'new-access-token',
          refreshToken: 'new-refresh-token',
        })
      )

      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      // Profile fetch
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({
          user: mockUser,
          tenant: mockTenant,
          teams: [mockMembership],
          team: mockTeam,
          permissions: ['projects:select'],
        })
      )

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      let loginResult: { mfaRequired?: boolean } | undefined
      await act(async () => {
        loginResult = await result.current.login({
          email: 'test@test.com',
          password: 'password123',
        })
      })

      expect(localStorage.getItem('access_token')).toBe('new-access-token')
      expect(localStorage.getItem('refresh_token')).toBe('new-refresh-token')
      expect(loginResult).toEqual({})
      const requested = [...mockApi.get.mock.calls, ...mockApi.post.mock.calls].map((c) => String(c[0]))
      expect(requested.some((url) => /documents|onboard/.test(url))).toBe(false)
      expect(result.current.isAuthenticated).toBe(true)
    })

    it('handles MFA required response: keeps the ticket in memory, no Supabase token anywhere', async () => {
      mockApi.post.mockResolvedValueOnce(
        mockApiResponse({
          mfaRequired: true,
          mfaEnrolled: true,
          mfaTicket: 'ticket-login',
          supabaseAccessToken: 'sup-token',
          supabaseRefreshToken: 'sup-refresh',
        })
      )

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      let loginResult: Awaited<ReturnType<ReturnType<typeof useAuth>['login']>>
      await act(async () => {
        loginResult = await result.current.login({
          email: 'test@test.com',
          password: 'password123',
        })
      })

      expect(loginResult.mfaRequired).toBe(true)
      expect(loginResult.mfaEnrolled).toBe(true)
      expect(getMfaTicket()).toEqual({ ticket: 'ticket-login', purpose: 'login_mfa' })
      expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
      expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
      expect(JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)])).not.toMatch(/ticket-login|sup-token|sup-refresh/)
    })

    it('holds a setup ticket when the user is not enrolled', async () => {
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ mfaRequired: true, mfaEnrolled: false, mfaTicket: 'ticket-setup' }))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      await act(async () => {
        await result.current.login({ email: 'test@test.com', password: 'password123' })
      })

      expect(getMfaTicket()).toEqual({ ticket: 'ticket-setup', purpose: 'setup' })
    })

    it('a pass to join is no session: nothing of the open one changes (ALY-332 AC-18)', async () => {
      localStorage.setItem('access_token', 'open-access')
      localStorage.setItem('refresh_token', 'open-refresh')
      const user = createMockUser()
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user, tenant: createMockTenant(), teams: [createMockTeamMembership()], permissions: [] })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))
      vi.mocked(clearCache).mockClear()
      vi.mocked(sseService.disconnect).mockClear()
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ joinPass: 'jp' }))

      let loginResult: Awaited<ReturnType<ReturnType<typeof useAuth>['login']>> = {}
      await act(async () => {
        loginResult = await result.current.login({ email: 'a@b.co', password: 'password123', inviteLinkToken: 'lt' })
      })

      expect(mockApi.post).toHaveBeenCalledWith('/api/auth/login', { email: 'a@b.co', password: 'password123', inviteLinkToken: 'lt' })
      expect(loginResult).toEqual({ joinPass: 'jp' })
      expect(localStorage.getItem('access_token')).toBe('open-access')
      expect(localStorage.getItem('refresh_token')).toBe('open-refresh')
      expect(result.current.user).toEqual(user)
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(clearCache).not.toHaveBeenCalled()
      expect(sseService.disconnect).not.toHaveBeenCalled()
      expect(JSON.stringify([localStorageStore, Object.entries(sessionStorage)])).not.toContain('jp')
    })

    it('clears a stale MFA ticket after a login without MFA', async () => {
      setMfaTicket('stale', 'setup')
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [], permissions: [] })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      await act(async () => {
        await result.current.login({ email: 'test@test.com', password: 'password123' })
      })
      expect(getMfaTicket()).toBeNull()
    })

    it('removes the Supabase tokens older builds left behind on load', async () => {
      sessionStorage.setItem('mfa_supabase_token', 'old')
      sessionStorage.setItem('mfa_supabase_refresh', 'old')
      localStorage.setItem('sb-abcd-auth-token', '{}')

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
      expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
      expect(localStorage.getItem('sb-abcd-auth-token')).toBeNull()
    })
  })

  describe('codes by e-mail', () => {
    const openRequest = () =>
      sessionStorage.setItem('allye_sign_in_code', JSON.stringify({ step: 'a@b.co', addresses: [{ email: 'a@b.co', requests: [{ requestId: 'r1', askedAt: Date.now() }] }] }))

    it('a sign-in with a code that answers after a newer sign-in stores nothing', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      openRequest()
      let answer!: (value: unknown) => void
      mockApi.post.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      const late = result.current.loginWithCode({ email: 'a@b.co', code: '01234567' })
      await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/api/auth/code/verify', expect.anything(), expect.anything()))
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ joinPass: 'jp' }))
      await act(async () => void (await result.current.login({ email: 'a@b.co', password: 'x', inviteLinkToken: 'lt' })))
      answer(mockApiResponse({ accessToken: 'late-a', refreshToken: 'late-r' }))
      await expect(late).rejects.toBeInstanceOf(CanceledError)
      expect(localStorage.getItem('access_token')).toBeNull()
    })

    it.each(['sign-in', 'sign-out'])('a %s forgets the open requests', async (what) => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      openRequest()
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
      await act(async () => {
        if (what === 'sign-out') result.current.logout()
        else await result.current.login({ email: 'a@b.co', password: 'x' })
      })
      expect(sessionStorage.getItem('allye_sign_in_code')).toBeNull()
    })
  })

  describe('loginWithPasskey', () => {
    let device: FakePasskeyDevice
    beforeEach(() => {
      device = installPasskeyDevice()
      mockApi.post.mockReset() // answers that earlier tests left waiting
    })
    afterEach(() => device.remove())

    it('a sign-in with a passkey that the person left for a newer one sends no proof and stores nothing', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      const used = Promise.withResolvers<object>()
      device.get.mockReturnValueOnce(used.promise)
      mockApi.post.mockResolvedValueOnce(mockApiResponse(SIGN_IN_OPTIONS))
      const late = result.current.loginWithPasskey({})
      late.catch(() => {})
      await waitFor(() => expect(device.get).toHaveBeenCalled())
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ joinPass: 'jp' }))
      await act(async () => void (await result.current.login({ email: 'a@b.co', password: 'x', inviteLinkToken: 'lt' })))
      used.resolve(await device.get({}))
      await expect(late).rejects.toBeInstanceOf(CanceledError)
      expect(mockApi.post).not.toHaveBeenCalledWith('/api/auth/passkeys/sign-in/verify', expect.anything())
      expect(localStorage.getItem('access_token')).toBeNull()
    })
  })

  describe('loginWithSocialTokens', () => {
    it('stores tokens and fetches profile', async () => {
      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({
          user: mockUser,
          tenant: mockTenant,
          teams: [mockMembership],
          team: mockTeam,
          permissions: [],
        })
      )

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      setMfaTicket('stale', 'login_mfa')
      await act(async () => {
        await result.current.loginWithSocialTokens('social-access', 'social-refresh')
      })

      expect(getMfaTicket()).toBeNull()
      expect(localStorage.getItem('access_token')).toBe('social-access')
      expect(localStorage.getItem('refresh_token')).toBe('social-refresh')
      expect(result.current.isAuthenticated).toBe(true)
    })
  })

  describe('logout', () => {
    it('a social sign-in that answers after the sign-out stores nothing (ALY-316)', async () => {
      localStorage.setItem('access_token', 't')
      localStorage.setItem('refresh_token', 'r')
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      act(() => result.current.logout())
      await act(async () => {
        await expect(result.current.loginWithSocialTokens('late', 'late-r')).rejects.toThrow()
      })
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(localStorage.getItem('refresh_token')).toBeNull()
    })

    it('ends the session on the server without waiting for it, the token only in the body (ALY-311)', async () => {
      // never answers: the sign-out must not wait
      const fetchMock = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}))
      vi.stubGlobal('fetch', fetchMock)
      localStorage.setItem('access_token', 'test-token')
      localStorage.setItem('refresh_token', 'the-refresh-token')
      const team = createMockTeam()
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [], team, permissions: [] })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      act(() => {
        result.current.logout()
      })

      expect(result.current.isAuthenticated).toBe(false)
      expect(localStorage.getItem('refresh_token')).toBeNull()
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'the-refresh-token' }),
        keepalive: true,
      })
      vi.unstubAllGlobals()
    })

    it('clears identity and user caches without deleting unrelated local storage', async () => {
      // Setup: start authenticated
      localStorage.setItem('access_token', 'test-token')
      localStorage.setItem('unrelated-preference', 'keep-this')
      localStorage.setItem('allye:kb:favourites:tenant:user', JSON.stringify(['k7Xp3mQ9ab']))
      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({
          user: mockUser,
          tenant: mockTenant,
          teams: [mockMembership],
          team: mockTeam,
          permissions: [],
        })
      )

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      // Logout
      act(() => {
        result.current.logout()
      })

      expect(result.current.isAuthenticated).toBe(false)
      expect(result.current.user).toBeNull()
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(localStorage.getItem('unrelated-preference')).toBe('keep-this')
      // KB favourites and recents are removed on logout (ALY-44 AC-40).
      expect(localStorage.getItem('allye:kb:favourites:tenant:user')).toBeNull()
      // Signed attachment URLs of the session are forgotten too (ALY-44.5).
      expect(resetKbAttachmentResolvers).toHaveBeenCalled()
      // Pending title renames are per session too.
      expect(resetKbTitleState).toHaveBeenCalled()
    })

    it('flushes a dirty autosave field with the old session, then wipes drafts and the KB recovery mirror (ALY-134 AC-07)', async () => {
      localStorage.setItem('access_token', 'test-token')
      const user = createMockUser()
      const team = createMockTeam()
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({
          user,
          tenant: createMockTenant(),
          teams: [createMockTeamMembership({ id: team.id, name: team.name })],
          team,
          permissions: [],
        })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      const mirror = makeDraftMirror({ tenant: 't', user: user.id, team: team.id, entity: 'spec-1', field: 'content', kind: 'spec' })
      expect(mirror.write('unsaved text', null)).toBe(true)
      sessionStorage.setItem('allye:kb:recover:page-1', '{"text":"x"}')
      const seen: { token: string | null; draftPresent: boolean }[] = []
      mirror.registerFlush(async () => {
        await Promise.resolve()
        seen.push({ token: localStorage.getItem('access_token'), draftPresent: mirror.read() !== null })
      })

      act(() => {
        result.current.logout()
      })
      // Still the old session while the flush runs: not wiped synchronously
      expect(localStorage.getItem('access_token')).toBe('test-token')

      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(seen).toEqual([{ token: 'test-token', draftPresent: true }])
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(draftKeysIn(localStorage)).toEqual([])
      expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBeNull()
      // nothing is accepted after the epoch change
      expect(mirror.write('late', null)).toBe(false)
    })

    describe('the push cleanup (ALY-275 AC-15, BR-04, D-09)', () => {
      async function signedIn() {
        localStorage.setItem('access_token', 'test-token')
        localStorage.setItem('refresh_token', 'refresh-token')
        mockApi.get.mockResolvedValueOnce(
          mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [createMockTeamMembership({ id: 'team-1', name: 'A' })], team: createMockTeam(), permissions: [] })
        )
        const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(hook.result.current.isAuthenticated).toBe(true))
        return hook.result
      }

      it('AC-15: with the owner marker it runs the cleanup (bounded 1500 ms) with the tokens still present, then signs out', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        const seen: { access: string | null; refresh: string | null; authenticated: boolean }[] = []
        pushClient.cleanup.mockImplementation(async () => {
          seen.push({ access: localStorage.getItem('access_token'), refresh: localStorage.getItem('refresh_token'), authenticated: result.current.isAuthenticated })
        })

        act(() => {
          result.current.logout()
        })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

        expect(pushClient.cleanup).toHaveBeenCalledTimes(1)
        expect(pushClient.cleanup).toHaveBeenCalledWith({ timeoutMs: 1500 })
        expect(seen).toEqual([{ access: 'test-token', refresh: 'refresh-token', authenticated: true }])
        expect(localStorage.getItem('access_token')).toBeNull()
      })

      it('AC-15: the cleanup runs after the draft flush and before the tokens clear', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        const order: string[] = []
        makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(async () => {
          await Promise.resolve()
          order.push('flush')
        })
        pushClient.cleanup.mockImplementation(async () => {
          order.push(`cleanup(token ${localStorage.getItem('access_token')})`)
        })

        act(() => {
          result.current.logout()
        })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

        expect(order).toEqual(['flush', 'cleanup(token test-token)'])
      })

      it('AC-15: it waits for the cleanup, and still signs out when the cleanup rejects', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        let release: () => void = () => {}
        pushClient.cleanup.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve }))

        act(() => {
          result.current.logout()
        })
        await Promise.resolve()
        expect(result.current.isAuthenticated).toBe(true)
        expect(localStorage.getItem('access_token')).toBe('test-token')
        await act(async () => {
          release()
        })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

        const again = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        pushClient.cleanup.mockRejectedValueOnce(new Error('boom'))
        act(() => {
          again.current.logout()
        })
        await waitFor(() => expect(again.current.isAuthenticated).toBe(false))
        expect(localStorage.getItem('access_token')).toBeNull()
        expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
      })

      it('AC-15: when the push chunk cannot load it still signs out and the local marker is cleared', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        pushClient.failLoad = true

        act(() => {
          result.current.logout()
        })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

        expect(pushClient.cleanup).not.toHaveBeenCalled()
        expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
        expect(localStorage.getItem('access_token')).toBeNull()
      })

      it('AC-15: without the owner marker logout stays synchronous and makes no push call', async () => {
        const result = await signedIn()

        act(() => {
          result.current.logout()
        })

        expect(result.current.isAuthenticated).toBe(false)
        expect(localStorage.getItem('access_token')).toBeNull()
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        expect(pushClient.cleanup).not.toHaveBeenCalled()
      })

      it('AC-16, BR-05: in Electron logout stays synchronous and makes no push call, marker or not', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        window.electronAPI = {} as typeof window.electronAPI

        act(() => {
          result.current.logout()
        })

        expect(result.current.isAuthenticated).toBe(false)
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        expect(pushClient.cleanup).not.toHaveBeenCalled()
        expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
      })

      it('AC-15: a forced logout (a rejected session) makes no push call and leaves the marker', async () => {
        const result = await signedIn()
        localStorage.setItem(PUSH_OWNER_KEY, 'u1')
        mockApi.get.mockReset()
        mockApi.get.mockRejectedValue(httpError(401))

        await act(async () => {
          await result.current.refreshUser()
        })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

        expect(pushClient.cleanup).not.toHaveBeenCalled()
        expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
      })

      describe.each([
        ['a chunk load that never settles', () => { pushClient.hangLoad = true }],
        ['a cleanup that never settles', () => { pushClient.cleanup.mockReturnValue(new Promise(() => {})) }],
      ])('%s', (_label, stall) => {
        it('AC-15: the marker is gone at once and logout finishes at the 1500 ms bound, tokens cleared', async () => {
          const result = await signedIn()
          localStorage.setItem(PUSH_OWNER_KEY, 'u1')
          stall()
          vi.useFakeTimers()
          try {
            act(() => {
              result.current.logout()
            })
            expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
            expect(result.current.isAuthenticated).toBe(true)
            expect(localStorage.getItem('access_token')).toBe('test-token')

            await act(async () => {
              await vi.advanceTimersByTimeAsync(1499)
            })
            expect(result.current.isAuthenticated).toBe(true)
            await act(async () => {
              await vi.advanceTimersByTimeAsync(1)
            })

            expect(result.current.isAuthenticated).toBe(false)
            expect(localStorage.getItem('access_token')).toBeNull()
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        })
      })
    })

    it('runs once when called twice while the flush is pending (ALY-134)', async () => {
      localStorage.setItem('access_token', 'test-token')
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [createMockTeamMembership({ id: 'team-1', name: 'A' })], team: createMockTeam(), permissions: [] })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))
      let flushes = 0
      makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(async () => {
        flushes += 1
      })
      act(() => {
        result.current.logout()
        result.current.logout()
      })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(flushes).toBe(1)
    })
  })

  describe('switchTeam', () => {
    it('switches team when team exists in teams list', async () => {
      const team1 = createMockTeamMembership({ id: 'team-1', name: 'Team A' })
      const team2 = createMockTeamMembership({ id: 'team-2', name: 'Team B' })
      localStorageStore['access_token'] = 'test-token'

      // Use mockResolvedValue (not Once) to handle StrictMode double-render
      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: createMockUser(),
          tenant: createMockTenant(),
          teams: [team1, team2],
          team: { id: team1.id, name: team1.name },
          permissions: [],
        })
      )
      // switchTeam fires a POST (fire-and-forget)
      mockApi.post.mockResolvedValue({ data: {} })

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => {
        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.teams.length).toBeGreaterThanOrEqual(2)
      })

      act(() => {
        result.current.switchTeam('team-2')
      })

      expect(result.current.currentTeamId).toBe('team-2')
      expect(result.current.team?.name).toBe('Team B')
    })

    it('flushes a dirty field once with the OLD team, then wipes only the old team drafts (ALY-134 AC-07)', async () => {
      const team1 = createMockTeamMembership({ id: 'team-1', name: 'Team A' })
      const team2 = createMockTeamMembership({ id: 'team-2', name: 'Team B' })
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: createMockUser(),
          tenant: createMockTenant(),
          teams: [team1, team2],
          team: { id: team1.id, name: team1.name },
          permissions: [],
        })
      )
      mockApi.post.mockResolvedValue({ data: {} })
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.currentTeamId).toBe('team-1'))

      const oldTeamMirror = makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' })
      oldTeamMirror.write('old team text', null)
      const otherTeamKey = `${DRAFT_KEY_PREFIX}t:u:team-2:e:content`
      localStorage.setItem(otherTeamKey, JSON.stringify({ v: 1, text: 'x', base: null, at: Date.now(), exp: Date.now() + 60_000, tab: 'z', seq: 1, kind: 'spec', tenant: 't', user: 'u' }))
      const teamsSeenByFlush: (string | null)[] = []
      oldTeamMirror.registerFlush(async () => {
        await Promise.resolve()
        teamsSeenByFlush.push(localStorage.getItem('allye_current_team_id'))
      })

      act(() => {
        result.current.switchTeam('team-2')
      })
      expect(result.current.currentTeamId).toBe('team-1') // not switched before the flush settled

      await waitFor(() => expect(result.current.currentTeamId).toBe('team-2'))
      expect(teamsSeenByFlush).toEqual(['team-1'])
      expect(draftKeysIn(localStorage)).toEqual([otherTeamKey])
      expect(oldTeamMirror.write('late', null)).toBe(false)
    })

    it('only the latest of two quick switches applies while a flush is pending (ALY-134 AC-07)', async () => {
      const team1 = createMockTeamMembership({ id: 'team-1', name: 'Team A' })
      const team2 = createMockTeamMembership({ id: 'team-2', name: 'Team B' })
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValue(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [team1, team2], team: { id: team1.id, name: team1.name }, permissions: [] })
      )
      mockApi.post.mockResolvedValue({ data: {} })
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.currentTeamId).toBe('team-1'))
      const mirror = makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' })
      mirror.registerFlush(async () => {
        await Promise.resolve()
      })

      act(() => {
        result.current.switchTeam('team-2')
        result.current.switchTeam('team-1') // back to A before the flush settled: B must not win
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      expect(result.current.currentTeamId).toBe('team-1')
    })

    it('does not switch to a non-existent team', async () => {
      const team1 = createMockTeamMembership({ id: 'team-1', name: 'Team A' })
      localStorageStore['access_token'] = 'test-token'

      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: createMockUser(),
          tenant: createMockTenant(),
          teams: [team1],
          team: { id: team1.id, name: team1.name },
          permissions: [],
        })
      )
      mockApi.post.mockResolvedValue({ data: {} })

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      const teamBefore = result.current.currentTeamId

      act(() => {
        result.current.switchTeam('nonexistent-team')
      })

      expect(result.current.currentTeamId).toBe(teamBefore)
    })
  })

  describe('refreshUser', () => {
    it('re-fetches profile from API', async () => {
      const mockUser = createMockUser()
      const mockTenant = createMockTenant()
      const mockTeam = createMockTeam()
      const mockMembership = createMockTeamMembership({
        id: mockTeam.id,
        name: mockTeam.name,
      })

      localStorageStore['access_token'] = 'test-token'

      // Use mockResolvedValue for initial load (handles StrictMode double-render)
      const initialResponse = mockApiResponse({
        user: mockUser,
        tenant: mockTenant,
        teams: [mockMembership],
        team: mockTeam,
        permissions: [],
      })
      mockApi.get.mockResolvedValue(initialResponse)

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      // Now reset and set up the refresh response
      mockApi.get.mockReset()
      const updatedUser = createMockUser({ name: 'Updated User' })
      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: updatedUser,
          tenant: mockTenant,
          teams: [mockMembership],
          team: mockTeam,
          permissions: ['new:permission'],
        })
      )

      await act(async () => {
        await result.current.refreshUser()
      })

      await waitFor(() => expect(result.current.user?.name).toBe('Updated User'))
      expect(result.current.permissions).toEqual(['new:permission'])
    })
  })

  describe('forced logout', () => {
    it('clears KB local preferences when the session ends without logout() (failed profile refresh)', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: createMockUser(),
          tenant: createMockTenant(),
          teams: [createMockTeamMembership({ id: 'team-1', name: 'A' })],
          team: { id: 'team-1', name: 'A' },
          permissions: [],
        })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      localStorage.setItem('allye:kb:recent:tenant:user', JSON.stringify(['k7Xp3mQ9ab']))
      localStorage.setItem('unrelated-preference', 'keep-this')
      mockApi.get.mockReset()
      mockApi.get.mockRejectedValue(httpError(401))
      await act(async () => {
        await result.current.refreshUser()
      })

      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(localStorage.getItem('allye:kb:recent:tenant:user')).toBeNull()
      expect(localStorage.getItem('unrelated-preference')).toBe('keep-this')
      expect(resetKbAttachmentResolvers).toHaveBeenCalled()
      // Pending title renames are per session too.
      expect(resetKbTitleState).toHaveBeenCalled()
    })

    it('keeps the same user\'s local drafts and the KB recovery mirror (ALY-134 AC-07, D-03)', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValue(
        mockApiResponse({
          user: createMockUser(),
          tenant: createMockTenant(),
          teams: [createMockTeamMembership({ id: 'team-1', name: 'A' })],
          team: { id: 'team-1', name: 'A' },
          permissions: [],
        })
      )
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      const mirror = makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' })
      mirror.write('kept after a 401', null)
      sessionStorage.setItem('allye:kb:recover:page-1', '{"text":"x"}')
      mockApi.get.mockReset()
      mockApi.get.mockRejectedValue(httpError(401))
      await act(async () => {
        await result.current.refreshUser()
      })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))

      expect(draftKeysIn(localStorage)).toHaveLength(1)
      expect(mirror.read()?.text).toBe('kept after a 401')
      expect(sessionStorage.getItem('allye:kb:recover:page-1')).not.toBeNull()
    })
  })

  describe('token refresh callback', () => {
    it('registers setOnTokenRefreshCallback on mount', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(setOnTokenRefreshCallback).toHaveBeenCalledWith(expect.any(Function))
    })
  })

  // ALY-222 D-07: AuthProvider registers the recovery the shared handler runs on 403 TEAM_HEADER_REJECTED
  describe('team header rejected recovery', () => {
    beforeEach(() => resetTeamHeaderRejectedForTests())

    async function mountOn(teams: ReturnType<typeof createMockTeamMembership>[], storedId: string) {
      localStorage.setItem('access_token', 'tok')
      localStorage.setItem('allye_current_team_id', storedId)
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams, team: null, permissions: ['projects:select'] })
      )
      const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
      return hook
    }

    it('reloads the profile header-less, selects the default team and toasts its name', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const b = createMockTeamMembership({ id: 'team-b', name: 'Beta' })
      const { result } = await mountOn([a, b], 'team-a')
      mockApi.get.mockReset()
      mockApi.get.mockImplementationOnce(async (url: string) => {
        if (url === '/api/auth/profile') {
          // the stale id is gone before the reload goes out
          expect(localStorage.getItem('allye_current_team_id')).toBeNull()
          return mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [b, createMockTeamMembership({ id: 'team-c', name: 'Gamma' })], team: null, permissions: ['projects:select'] })
        }
        return mockApiResponse({ team: { id: 'team-c' } })
      })
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ team: { id: 'team-c' } }))

      await act(async () => {
        await handleTeamHeaderRejected()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/api/auth/profile', expect.objectContaining({ _teamHeaderRetried: true }))
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-c')
      expect(result.current.currentTeamId).toBe('team-c')
      expect(result.current.teams.map((t) => t.id)).toEqual(['team-b', 'team-c'])
      expect(teamScopeStore.getState()).toMatchObject({ status: 'ready', teamId: 'team-c' })
      expect(toastMock.info).toHaveBeenCalledWith('Your selected team is no longer available. Switched to Gamma.')
      expect(sseService.disconnect).toHaveBeenCalled()
      expect(sseService.connect).toHaveBeenCalledWith('tok')
    })

    const profileOf = (teams: ReturnType<typeof createMockTeamMembership>[]) =>
      mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams, team: null, permissions: ['projects:select'] })

    it('wipes the stale team drafts (not other teams) before adopting the new team', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const b = createMockTeamMembership({ id: 'team-b', name: 'Beta' })
      const { result } = await mountOn([a, b], 'team-a')
      const staleMirror = makeDraftMirror({ tenant: 't', user: 'u', team: 'team-a', entity: 'e', field: 'content', kind: 'spec' })
      staleMirror.write('stale team text', null)
      const otherKey = `${DRAFT_KEY_PREFIX}t:u:team-b:e:content`
      localStorage.setItem(otherKey, JSON.stringify({ v: 1, text: 'x', base: null, at: Date.now(), exp: Date.now() + 60_000, tab: 'z', seq: 1, kind: 'spec', tenant: 't', user: 'u' }))
      mockApi.get.mockReset()
      mockApi.get.mockResolvedValueOnce(profileOf([b]))

      await act(async () => {
        await handleTeamHeaderRejected()
      })

      expect(result.current.currentTeamId).toBe('team-b')
      expect(draftKeysIn(localStorage)).toEqual([otherKey])
      expect(staleMirror.write('late', null)).toBe(false)
    })

    it('a pending user switch cannot overwrite the recovery', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const b = createMockTeamMembership({ id: 'team-b', name: 'Beta' })
      const c = createMockTeamMembership({ id: 'team-c', name: 'Gamma' })
      const { result } = await mountOn([a, b, c], 'team-a')
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      makeDraftMirror({ tenant: 't', user: 'u', team: 'team-a', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(() => gate)
      mockApi.post.mockResolvedValue({ data: {} })
      act(() => {
        result.current.switchTeam('team-b') // waits for the flush
      })
      mockApi.get.mockReset()
      mockApi.get.mockResolvedValueOnce(profileOf([c]))

      await act(async () => {
        await handleTeamHeaderRejected()
      })
      expect(result.current.currentTeamId).toBe('team-c')
      await act(async () => {
        release()
        await new Promise((r) => setTimeout(r, 10))
      })

      expect(result.current.currentTeamId).toBe('team-c')
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-c')
    })

    it('a recovery asked before another sign-in was accepted writes nothing (ALY-316)', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const b = createMockTeamMembership({ id: 'team-b', name: 'Beta' })
      const n = createMockTeamMembership({ id: 'team-n', name: 'New' })
      const { result } = await mountOn([a, b], 'team-a')
      let answerOld!: (value: unknown) => void
      mockApi.get.mockReset()
      mockApi.get.mockReturnValueOnce(new Promise((resolve) => { answerOld = resolve }))
      mockApi.get.mockResolvedValue(profileOf([n]))
      let recovery!: Promise<unknown>
      act(() => {
        recovery = handleTeamHeaderRejected()
      })
      await act(async () => {
        await result.current.loginWithSocialTokens(samePerson(result.current), 'new-r')
      })
      await act(async () => {
        answerOld(profileOf([a, b]))
        await recovery
      })

      expect(result.current.teams.map((t) => t.id)).toEqual(['team-n'])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-n')
      expect(teamScopeStore.getState()).toMatchObject({ status: 'ready', teamId: 'team-n' })
      expect(toastMock.info).not.toHaveBeenCalled()
    })

    it('a logout in progress ends the recovery silently, without the not-a-member toast', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const { result } = await mountOn([a], 'team-a')
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      makeDraftMirror({ tenant: 't', user: 'u', team: 'team-a', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(() => gate)
      mockApi.get.mockReset()
      mockApi.get.mockResolvedValueOnce(profileOf([a]))
      act(() => {
        result.current.logout()
      })
      toastMock.info.mockClear()

      await act(async () => {
        await expect(handleTeamHeaderRejected()).resolves.toEqual({ status: 'aborted' })
        release()
      })
      expect(toastMock.info).not.toHaveBeenCalled()
    })

    it('with no team left clears the id and says so', async () => {
      const a = createMockTeamMembership({ id: 'team-a', name: 'Alpha' })
      const { result } = await mountOn([a], 'team-a')
      mockApi.get.mockReset()
      mockApi.get.mockResolvedValueOnce(
        mockApiResponse({ user: createMockUser(), tenant: createMockTenant(), teams: [], team: null, permissions: [] })
      )

      await act(async () => {
        await handleTeamHeaderRejected()
      })

      expect(localStorage.getItem('allye_current_team_id')).toBeNull()
      expect(result.current.currentTeamId).toBeNull()
      expect(teamScopeStore.getState()).toMatchObject({ status: 'ready', teamId: null, hasTeams: false })
      expect(toastMock.info).toHaveBeenCalledWith('You are not a member of any team yet. Ask an admin to add you.')
    })
  })

  describe('exposed functions', () => {
    it('exposes all required functions', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(typeof result.current.login).toBe('function')
      expect(typeof result.current.loginWithSocialTokens).toBe('function')
      expect(typeof result.current.logout).toBe('function')
      expect(typeof result.current.refreshUser).toBe('function')
      expect(typeof result.current.switchTeam).toBe('function')
    })
  })

  // ALY-156 BR-11 / AC-17 / D-15: AuthProvider feeds the team-scope store from the same decision that
  // writes allye_current_team_id, before the render that shows children the new team.
  describe('team scope store', () => {
    interface ScopeRender {
      status: string
      teamId: string | null
      authenticated: boolean
      currentTeamId: string | null
    }

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => { resolve = r })
      return { promise, resolve }
    }

    function profileWith(teamIds: string[]) {
      const teams = teamIds.map((id) => createMockTeamMembership({ id, name: id }))
      return {
        user: createMockUser(),
        tenant: createMockTenant(),
        teams,
        team: { id: teams[0].id, name: teams[0].name },
        permissions: [],
      }
    }

    /** A child of the real provider: records what every render sees and gates a query like the scoped hooks will. */
    function renderProbe(options: { strict?: boolean } = {}) {
      const renders: ScopeRender[] = []
      const requests: (string | null)[] = []
      const view = renderHook(() => {
        const scope = useTeamScope()
        const auth = useAuth()
        renders.push({
          status: scope.status,
          teamId: scope.teamId,
          authenticated: auth.isAuthenticated,
          currentTeamId: auth.currentTeamId,
        })
        useQuery({
          queryKey: ['team-scope-probe', scope.teamId],
          queryFn: async () => {
            requests.push(scope.teamId)
            return scope.teamId
          },
          enabled: scope.status !== 'pending',
        })
        return auth
      }, { wrapper: createWrapper(), reactStrictMode: options.strict })
      return { ...view, renders, requests }
    }

    it('a child never renders unset or with a foreign team while the profile loads, and sends no request until the team is ready', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-b'
      teamScopeStore.setReady('team-x', true) // left over from another session
      const profile = deferred<ReturnType<typeof mockApiResponse>>()
      mockApi.get.mockReturnValueOnce(profile.promise)

      const { renders, requests } = renderProbe()
      expect(renders[0]).toMatchObject({ status: 'pending', teamId: null })
      await act(async () => {})
      expect(requests).toEqual([])

      await act(async () => {
        profile.resolve(mockApiResponse(profileWith(['team-a', 'team-b'])))
      })

      await waitFor(() => expect(requests).toEqual(['team-b']))
      expect(renders.every((r) => r.status !== 'unset' && r.teamId !== 'team-x')).toBe(true)
      // Written before the setState: no render shows the signed-in user with a stale scope.
      for (const r of renders.filter((x) => x.authenticated)) {
        expect(r).toMatchObject({ status: 'ready', teamId: r.currentTeamId })
      }
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-b', hasTeams: true })
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))
    })

    it('on the cached profile path the first render is pending and the first request uses the stored team', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-b'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      teamScopeStore.setReady('team-x', true)

      const { renders, requests } = renderProbe()

      await waitFor(() => expect(requests).toEqual(['team-b']))
      expect(renders[0]).toMatchObject({ status: 'pending', teamId: null })
      expect(renders.map((r) => r.teamId)).not.toContain('team-x')
      expect(renders.map((r) => r.teamId)).not.toContain('team-a')
      expect(renders.some((r) => r.status === 'unset')).toBe(false)
      for (const r of renders.filter((x) => x.authenticated)) {
        expect(r).toMatchObject({ status: 'ready', teamId: r.currentTeamId })
      }
    })

    it('after switchTeam no render observes the previous team and the store equals the stored team id', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profileWith(['team-1', 'team-2'])))
      mockApi.post.mockResolvedValue({ data: {} })

      const { result, renders, requests } = renderProbe()
      await waitFor(() => expect(requests).toEqual(['team-1']))
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))

      const from = renders.length
      act(() => {
        result.current.switchTeam('team-2')
      })

      await waitFor(() => expect(requests).toEqual(['team-1', 'team-2']))
      const after = renders.slice(from)
      expect(after.length).toBeGreaterThan(0)
      expect(after.map((r) => r.teamId)).not.toContain('team-1')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-2', hasTeams: true })
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))
    })

    it('under StrictMode the effect replay keeps the scope pending while the profile loads', async () => {
      localStorageStore['access_token'] = 'test-token'
      const profile = deferred<ReturnType<typeof mockApiResponse>>()
      mockApi.get.mockReturnValueOnce(profile.promise)

      const { renders, requests } = renderProbe({ strict: true })
      await act(async () => {})
      expect(teamScopeStore.getState().status).toBe('pending')
      expect(requests).toEqual([])

      await act(async () => {
        profile.resolve(mockApiResponse(profileWith(['team-a', 'team-b'])))
      })
      await waitFor(() => expect(requests).toEqual(['team-a']))
      expect(renders.some((r) => r.status === 'unset')).toBe(false)
    })

    it('is ready without a team when there is no session, and unset again once the provider unmounts', async () => {
      const { result, unmount } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })

      unmount()
      expect(teamScopeStore.getState()).toBe(UNSET_TEAM_SCOPE)
    })

    it('is ready without a team when the profile fails', async () => {
      localStorageStore['access_token'] = 'bad-token'
      mockApi.get.mockRejectedValueOnce(httpError(401))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      expect(teamScopeStore.getState().status).toBe('pending')
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
    })

    it('is ready without a team after logout', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profileWith(['team-1'])))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(teamScopeStore.getState().teamId).toBe('team-1'))

      act(() => {
        result.current.logout()
      })

      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
    })

    it('keeps the session team while a logout flush is pending, and clears it only when the logout finishes', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profileWith(['team-1', 'team-2'])))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(teamScopeStore.getState().teamId).toBe('team-1'))

      const gate = deferred<void>()
      const seenByFlush: unknown[] = []
      makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(async () => {
        await gate.promise
        seenByFlush.push(teamScopeStore.getState())
      })

      act(() => {
        result.current.logout()
      })
      // Scoped lists stay on the team of the session that is still flushing
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-1', hasTeams: true })

      await act(async () => {
        gate.resolve()
      })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(seenByFlush).toEqual([{ status: 'ready', teamId: 'team-1', hasTeams: true }])
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
    })

    it('a superseded switch never reaches the store: A to B to C with a pending flush ends on C, equal to the stored team', async () => {
      localStorageStore['access_token'] = 'test-token'
      mockApi.get.mockResolvedValue(mockApiResponse(profileWith(['team-1', 'team-2', 'team-3'])))
      mockApi.post.mockResolvedValue({ data: {} })
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(teamScopeStore.getState().teamId).toBe('team-1'))

      const gate = deferred<void>()
      makeDraftMirror({ tenant: 't', user: 'u', team: 'team-1', entity: 'e', field: 'content', kind: 'spec' }).registerFlush(async () => {
        await gate.promise
      })
      const storeTeams: (string | null)[] = []
      const unsubscribe = teamScopeStore.subscribe(() => storeTeams.push(teamScopeStore.getState().teamId))

      act(() => {
        result.current.switchTeam('team-2')
        result.current.switchTeam('team-3')
      })
      // Nothing applied while the old team's flush runs: the store still matches the header source
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-1', hasTeams: true })
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-1')

      await act(async () => {
        gate.resolve()
      })
      await waitFor(() => expect(result.current.currentTeamId).toBe('team-3'))
      unsubscribe()

      expect(storeTeams).not.toContain('team-2')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-3', hasTeams: true })
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))
    })

    // ALY-156 BR-07 / AC-10 / D-08: a missing, stale or foreign stored team resolves to the user's default team
    // (one lookup, only in that case, checked against the teams), else the first team; the stored id is overwritten.
    const DEFAULT_TEAM_URL = '/api/user-settings/default-team'

    /** Routes GETs by URL and records each one with its params and the stored team id (the X-Team-Id source) when sent. */
    function answerGets(profile: unknown, defaultTeam: () => unknown) {
      const sent: { url: string; params: unknown; storedTeam: string | null }[] = []
      mockApi.get.mockImplementation((url: string, config?: { params?: unknown }) => {
        sent.push({ url, params: config?.params, storedTeam: localStorage.getItem('allye_current_team_id') })
        return url === '/api/auth/profile' ? Promise.resolve(mockApiResponse(profile)) : defaultTeam()
      })
      return sent
    }

    const defaultTeamIs = (id: string | null) => () =>
      Promise.resolve(mockApiResponse({ team: id ? { id, name: id, prefix: 'TM' } : null }))

    it('a valid stored team on the cached profile path sends only the session profile request', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-b'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      const sent = answerGets(null, defaultTeamIs('team-a'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-b')
      // Only the session's one network profile (the terms flag lives there, ALY-244 NFR-02), no scoped request
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile'])
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-b', hasTeams: true })
    })

    it('a valid stored team on the fresh profile path sends only the profile request', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-b'
      const sent = answerGets(profileWith(['team-a', 'team-b']), defaultTeamIs('team-a'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-b')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile'])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-b')
    })

    it('a single team replaces a stale stored id without a default-team request', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a']))
      const sent = answerGets(null, defaultTeamIs('team-a'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-a')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile'])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-a')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-a', hasTeams: true })
    })

    it('a stale stored id on the cached profile path resolves to the default team with one request and overwrites the stored id', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      const sent = answerGets(null, defaultTeamIs('team-b'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-b')
      expect(result.current.team?.id).toBe('team-b')
      expect(sent.map((r) => r.url)).toEqual([DEFAULT_TEAM_URL, '/api/auth/profile'])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-b')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-b', hasTeams: true })
    })

    it('a missing stored id on the fresh profile path asks for the default team once, after the profile', async () => {
      localStorageStore['access_token'] = 'test-token'
      const sent = answerGets(profileWith(['team-a', 'team-b']), defaultTeamIs('team-b'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-b')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile', DEFAULT_TEAM_URL])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-b')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-b', hasTeams: true })
    })

    it('a foreign stored id is never sent, as team_id or as the X-Team-Id source, and is replaced', async () => {
      const foreign = 'team-of-another-user'
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = foreign
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      const sent = answerGets(null, defaultTeamIs(null))

      const { result, renders, requests } = renderProbe()
      await waitFor(() => expect(requests).toEqual(['team-a']))

      expect(result.current.currentTeamId).toBe('team-a')
      expect(sent.map((r) => r.url)).toEqual([DEFAULT_TEAM_URL, '/api/auth/profile'])
      expect(sent.map((r) => r.storedTeam)).not.toContain(foreign)
      expect(JSON.stringify(mockApi.get.mock.calls)).not.toContain(foreign)
      expect(renders.map((r) => r.teamId)).not.toContain(foreign)
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-a')
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))
    })

    it('a default team that is not one of the user\'s teams falls back to the first team', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      const sent = answerGets(profileWith(['team-a', 'team-b']), defaultTeamIs('team-elsewhere'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-a')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile', DEFAULT_TEAM_URL])
      // The lookup itself does not carry the stale id as the X-Team-Id source
      expect(sent[1].storedTeam).toBeNull()
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-a')
    })

    it('a failed default-team request falls back to the first team without an error', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      const sent = answerGets(profileWith(['team-a', 'team-b']), () => Promise.reject(new Error('500 Internal Server Error')))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.currentTeamId).toBe('team-a')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile', DEFAULT_TEAM_URL])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-a')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-a', hasTeams: true })
    })

    it('an unexpected default-team answer falls back to the first team and keeps the session', async () => {
      localStorageStore['access_token'] = 'test-token'
      // Only the profile is answered: the lookup gets undefined, like suites that mock a single GET
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profileWith(['team-a', 'team-b'])))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.currentTeamId).toBe('team-a')
      expect(mockApi.get.mock.calls.map((c) => c[0])).toEqual(['/api/auth/profile', DEFAULT_TEAM_URL])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-a')
    })

    it('a profile without teams keeps its team and sends no default-team request', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      const sent = answerGets({ ...profileWith(['team-legacy']), teams: [] }, defaultTeamIs('team-b'))

      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

      expect(result.current.currentTeamId).toBe('team-legacy')
      expect(sent.map((r) => r.url)).toEqual(['/api/auth/profile'])
      expect(localStorage.getItem('allye_current_team_id')).toBe('team-legacy')
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-legacy', hasTeams: false })
    })

    it('sends no scoped request while the default team resolves, and the stale id is out of the header source meanwhile', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      const lookup = deferred<ReturnType<typeof mockApiResponse>>()
      const sent = answerGets(null, () => lookup.promise)

      const { result, renders, requests } = renderProbe()
      await act(async () => {})
      expect(sent.map((r) => r.url)).toEqual([DEFAULT_TEAM_URL])
      expect(teamScopeStore.getState().status).toBe('pending')
      expect(result.current.isAuthenticated).toBe(false)
      expect(requests).toEqual([])
      expect(localStorage.getItem('allye_current_team_id')).toBeNull()

      await act(async () => {
        lookup.resolve(mockApiResponse({ team: { id: 'team-b', name: 'team-b', prefix: 'TB' } }))
      })
      await waitFor(() => expect(requests).toEqual(['team-b']))
      expect(renders.map((r) => r.teamId)).not.toContain('team-gone')
      expect(renders.some((r) => r.status === 'unset')).toBe(false)
      for (const r of renders.filter((x) => x.authenticated)) {
        expect(r).toMatchObject({ status: 'ready', teamId: r.currentTeamId })
      }
      expect(teamScopeStore.getState().teamId).toBe(localStorage.getItem('allye_current_team_id'))
    })

    it('under StrictMode a stale stored id still sends a single default-team request', async () => {
      localStorageStore['access_token'] = 'test-token'
      localStorageStore['allye_current_team_id'] = 'team-gone'
      vi.mocked(getCache).mockReturnValue(profileWith(['team-a', 'team-b']))
      const sent = answerGets(null, defaultTeamIs('team-b'))

      const { requests } = renderProbe({ strict: true })
      await waitFor(() => expect(requests).toEqual(['team-b']))

      expect(sent.map((r) => r.url)).toEqual([DEFAULT_TEAM_URL, '/api/auth/profile'])
      expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-b', hasTeams: true })
    })
  })

  describe('terms acceptance (ALY-244.4)', () => {
    const V = { terms: 't2', privacy: 'p2' }
    const profile = (extra: Record<string, unknown> = {}) => {
      const team = createMockTeam()
      return {
        user: createMockUser(),
        tenant: createMockTenant(),
        teams: [createMockTeamMembership({ id: team.id, name: team.name })],
        team,
        permissions: ['projects:select'],
        ...extra,
      }
    }
    const profileCalls = () => mockApi.get.mock.calls.filter((c) => c[0] === '/api/auth/profile')
    const setCacheMock = async () => (await import('@/lib/cache')).setCache as ReturnType<typeof vi.fn>
    const deferred = <T,>() => {
      let resolve!: (v: T) => void
      let reject!: (e: unknown) => void
      const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
      return { promise, resolve, reject }
    }

    it('network profile with the flag: required, with the versions', async () => {
      localStorage.setItem('access_token', 't')
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: true, termsVersions: V })))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(result.current.termsAcceptance).toBe('required')
      expect(result.current.termsVersions).toEqual(V)
    })

    it.each([[false], [undefined]])('flag %s on the network profile: satisfied', async (flag) => {
      localStorage.setItem('access_token', 't')
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile(flag === undefined ? {} : { termsAcceptanceRequired: flag })))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('satisfied'))
    })

    it('cache hit: view renders but state stays unknown until the one network profile resolves (AC-06)', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      vi.mocked(getCache).mockReturnValue(p)
      const d = deferred<ReturnType<typeof mockApiResponse>>()
      mockApi.get.mockReturnValueOnce(d.promise)
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(true))
      expect(result.current.termsAcceptance).toBe('unknown')
      expect(profileCalls()).toHaveLength(1)
      await act(async () => d.resolve(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V })))
      expect(result.current.termsAcceptance).toBe('required')
      expect(profileCalls()).toHaveLength(1)
    })

    it('cache hit under StrictMode still issues a single profile request', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      vi.mocked(getCache).mockReturnValue(p)
      mockApi.get.mockResolvedValue(mockApiResponse(p))
      const { StrictMode } = await import('react')
      const queryClient = new QueryClient()
      const { result } = renderHook(() => useAuth(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <StrictMode><QueryClientProvider client={queryClient}><AuthProvider>{children}</AuthProvider></QueryClientProvider></StrictMode>
        ),
      })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('satisfied'))
      expect(profileCalls()).toHaveLength(1)
    })

    it('cache says accepted but the network says required: required (AC-06)', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      vi.mocked(getCache).mockReturnValue({ ...p, termsAcceptanceRequired: false })
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V }))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
    })

    it('network failure on the cached path keeps the cached view and does not enforce (D-88)', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      vi.mocked(getCache).mockReturnValue(p)
      mockApi.get.mockRejectedValueOnce(new Error('Network Error'))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('satisfied'))
      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.user).toEqual(p.user)
    })

    it('a 401 on the cached path ends the session as before', async () => {
      localStorage.setItem('access_token', 't')
      vi.mocked(getCache).mockReturnValue(profile())
      mockApi.get.mockRejectedValueOnce({ response: { status: 401 } })
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
    })

    it('the flag never reaches any setCache payload nor storage (fresh, cached, token refresh, recovery)', async () => {
      const setCacheSpy = await setCacheMock()
      localStorage.setItem('access_token', 't')
      const p = profile({ termsAcceptanceRequired: true, termsVersions: V })
      mockApi.get.mockResolvedValue(mockApiResponse(p))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
      // cached path
      vi.mocked(getCache).mockReturnValue(p)
      await act(async () => {
        await result.current.refreshProfile()
      })
      // token refresh callback keeps the state fields out of the payload
      const cb = vi.mocked(setOnTokenRefreshCallback).mock.calls.map((c) => c[0]).filter(Boolean).pop()!
      act(() => cb({ user: p.user, tenant: p.tenant, team: p.team, permissions: [], teams: p.teams } as never))
      expect(setCacheSpy).toHaveBeenCalled()
      for (const call of setCacheSpy.mock.calls) {
        const json = JSON.stringify(call[1])
        expect(json).not.toMatch(/termsAcceptance|termsVersions|termsAcceptanceRequired/)
      }
      expect(JSON.stringify(localStorageStore)).not.toMatch(/termsAcceptance|termsVersions/)
      expect(result.current.termsAcceptance).toBe('required')
    })

    it('the team-header recovery site also keeps the flag out of the cache and updates the state', async () => {
      const setCacheSpy = await setCacheMock()
      localStorage.setItem('access_token', 't')
      const p = profile()
      mockApi.get.mockResolvedValue(mockApiResponse(p))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('satisfied'))
      mockApi.get.mockResolvedValue(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V }))
      setCacheSpy.mockClear()
      await act(async () => {
        await handleTeamHeaderRejected()
      })
      expect(result.current.termsAcceptance).toBe('required')
      expect(setCacheSpy).toHaveBeenCalled()
      for (const call of setCacheSpy.mock.calls) expect(JSON.stringify(call[1])).not.toMatch(/terms/i)
    })

    it('social login lands required', async () => {
      const p = profile({ termsAcceptanceRequired: true, termsVersions: V })
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      mockApi.get.mockResolvedValueOnce(mockApiResponse(p))
      await act(async () => {
        await result.current.loginWithSocialTokens('a', 'r')
      })
      expect(result.current.termsAcceptance).toBe('required')
    })

    it('password login resets to unknown, then reads the network profile', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: true, termsVersions: V })))
      await act(async () => {
        await result.current.login({ email: 'a@b.c', password: 'x' })
      })
      expect(result.current.termsAcceptance).toBe('required')
    })

    it('logout resets to unknown so a new session never inherits it', async () => {
      localStorage.setItem('access_token', 't')
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: true, termsVersions: V })))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
      act(() => result.current.logout())
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(result.current.termsAcceptance).toBe('unknown')
      expect(result.current.termsVersions).toBeNull()
    })

    it('refreshProfile awaits the in-flight fetch, then reads the network once more (second tab accepted)', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      const first = deferred<ReturnType<typeof mockApiResponse>>()
      mockApi.get.mockReturnValueOnce(first.promise)
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      let done = false
      let refresh!: Promise<void>
      act(() => {
        refresh = result.current.refreshProfile().then(() => { done = true })
      })
      expect(done).toBe(false)
      expect(profileCalls()).toHaveLength(1)
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, termsAcceptanceRequired: false }))
      await act(async () => first.resolve(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V })))
      await act(async () => {
        await refresh
      })
      expect(profileCalls()).toHaveLength(2)
      expect(result.current.termsAcceptance).toBe('satisfied')
    })

    it('refreshProfile moves required to satisfied and the new state is committed when it resolves', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V }))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, termsAcceptanceRequired: false, user: { ...p.user, name: 'New' } }))
      await act(async () => {
        await result.current.refreshProfile()
        expect(result.current.termsAcceptance).toBe('satisfied')
        expect(result.current.user?.name).toBe('New')
      })
    })

    it('refreshProfile rejects on a network or server failure and keeps the session and state', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V }))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
      mockApi.get.mockRejectedValueOnce({ response: { status: 500 } })
      await act(async () => {
        await expect(result.current.refreshProfile()).rejects.toBeTruthy()
      })
      expect(result.current.isAuthenticated).toBe(true)
      expect(result.current.termsAcceptance).toBe('required')
    })

    it('refreshProfile on a 401 follows the unauthenticated flow and rejects', async () => {
      localStorage.setItem('access_token', 't')
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: true, termsVersions: V })))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.termsAcceptance).toBe('required'))
      mockApi.get.mockRejectedValueOnce({ response: { status: 401 } })
      await act(async () => {
        await expect(result.current.refreshProfile()).rejects.toBeTruthy()
      })
      expect(result.current.isAuthenticated).toBe(false)
    })

    describe('session epoch', () => {
      it('a cached-start response that lands after logout writes no cache, terms or state', async () => {
        const setCacheSpy = await setCacheMock()
        localStorage.setItem('access_token', 't')
        const p = profile()
        vi.mocked(getCache).mockReturnValue(p)
        const d = deferred<ReturnType<typeof mockApiResponse>>()
        mockApi.get.mockReturnValueOnce(d.promise)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(true))
        act(() => result.current.logout())
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
        setCacheSpy.mockClear()
        await act(async () => d.resolve(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V })))
        expect(setCacheSpy).not.toHaveBeenCalled()
        expect(result.current.isAuthenticated).toBe(false)
        expect(result.current.termsAcceptance).toBe('unknown')
      })

      it('a stale response from a superseded social login is discarded; the new login lands', async () => {
        const setCacheSpy = await setCacheMock()
        localStorage.setItem('access_token', 'old')
        const oldP = profile({ termsAcceptanceRequired: true, termsVersions: V })
        const newP = profile({ termsAcceptanceRequired: false })
        const first = deferred<ReturnType<typeof mockApiResponse>>()
        mockApi.get.mockReturnValueOnce(first.promise)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        let login!: Promise<void>
        act(() => {
          login = result.current.loginWithSocialTokens('a', 'r')
        })
        mockApi.get.mockResolvedValueOnce(mockApiResponse(newP))
        setCacheSpy.mockClear()
        await act(async () => first.resolve(mockApiResponse(oldP)))
        await act(async () => {
          await login
        })
        // Only the new session's profile was ever cached
        expect(setCacheSpy.mock.calls.map((c) => (c[1] as { user: unknown }).user)).toEqual([newP.user])
        expect(result.current.user).toEqual(newP.user)
        expect(result.current.termsAcceptance).toBe('satisfied')
        expect(profileCalls()).toHaveLength(2)
      })

      it('refreshProfile rejects when the session changed during its request', async () => {
        localStorage.setItem('access_token', 't')
        const p = profile()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(p))
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.termsAcceptance).toBe('satisfied'))
        const d = deferred<ReturnType<typeof mockApiResponse>>()
        mockApi.get.mockReturnValueOnce(d.promise)
        let refresh!: Promise<void>
        act(() => {
          refresh = result.current.refreshProfile()
        })
        const assertion = expect(refresh).rejects.toThrow()
        act(() => result.current.logout())
        await act(async () => d.resolve(mockApiResponse({ ...p, termsAcceptanceRequired: true, termsVersions: V })))
        await assertion
        expect(result.current.termsAcceptance).toBe('unknown')
      })

      it('login reads the network profile even when a cache is present', async () => {
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isLoading).toBe(false))
        const stale = profile({ user: createMockUser({ name: 'Previous user' }) })
        vi.mocked(getCache).mockReturnValue(stale)
        const fresh = profile({ user: createMockUser({ name: 'Fresh user' }) })
        mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
        mockApi.get.mockResolvedValueOnce(mockApiResponse(fresh))
        await act(async () => {
          await result.current.login({ email: 'a@b.c', password: 'x' })
        })
        expect(result.current.user?.name).toBe('Fresh user')
        expect(profileCalls()).toHaveLength(1)
      })
    })
  })

  describe('re-authentication profile fields (ALY-250.1)', () => {
    const profile = (extra: Record<string, unknown> = {}) => {
      const team = createMockTeam()
      return {
        user: createMockUser(),
        tenant: createMockTenant(),
        teams: [createMockTeamMembership({ id: team.id, name: team.name })],
        team,
        permissions: ['projects:select'],
        ...extra,
      }
    }
    const load = async (extra: Record<string, unknown>) => {
      localStorage.setItem('access_token', 't')
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile(extra)))
      const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(hook.result.current.isAuthenticated).toBe(true))
      return hook
    }

    it('password account: hasPassword true, no providers', async () => {
      const { result } = await load({ hasPassword: true, authProviders: [] })
      expect(result.current.hasPassword).toBe(true)
      expect(result.current.authProviders).toEqual([])
    })

    it('social-only account: hasPassword false with its providers', async () => {
      const { result } = await load({ hasPassword: false, authProviders: ['google'] })
      expect(result.current.hasPassword).toBe(false)
      expect(result.current.authProviders).toEqual(['google'])
    })

    it('keeps github and drops unknown providers', async () => {
      const { result } = await load({ hasPassword: false, authProviders: ['github', 'gitlab', 7, 'google'] })
      expect(result.current.authProviders).toEqual(['github', 'google'])
    })

    it.each([[undefined], ['no'], [null]])('missing or malformed hasPassword (%s) is true', async (v) => {
      const { result } = await load(v === undefined ? {} : { hasPassword: v, authProviders: 'google' })
      expect(result.current.hasPassword).toBe(true)
      expect(result.current.authProviders).toEqual([])
    })

    it('cached view then network profile: fields come from the network', async () => {
      localStorage.setItem('access_token', 't')
      const p = profile()
      vi.mocked(getCache).mockReturnValue(p)
      mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...p, hasPassword: false, authProviders: ['github'] }))
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.hasPassword).toBe(false))
      expect(result.current.authProviders).toEqual(['github'])
    })

    it('never persisted in the profile cache', async () => {
      const setCacheSpy = (await import('@/lib/cache')).setCache as ReturnType<typeof vi.fn>
      setCacheSpy.mockClear()
      await load({ hasPassword: false, authProviders: ['google'] })
      for (const call of setCacheSpy.mock.calls) expect(JSON.stringify(call[1])).not.toMatch(/hasPassword|authProviders/)
    })

    it('social login reads the fields from the fresh profile', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ hasPassword: false, authProviders: ['google'] })))
      await act(async () => {
        await result.current.loginWithSocialTokens('a', 'r')
      })
      expect(result.current.hasPassword).toBe(false)
      expect(result.current.authProviders).toEqual(['google'])
    })

    it('logout resets to the defaults', async () => {
      const { result } = await load({ hasPassword: false, authProviders: ['google'] })
      act(() => result.current.logout())
      await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
      expect(result.current.hasPassword).toBeUndefined()
      expect(result.current.authProviders).toEqual([])
    })
  })

  // ALY-280 BR-08, D-37: a failed profile load ends the session only when the session was really rejected
  describe('session unavailable (ALY-280)', () => {
    const team = createMockTeam()
    const profile = (extra: Record<string, unknown> = {}) => ({
      user: createMockUser(),
      tenant: createMockTenant(),
      teams: [createMockTeamMembership({ id: team.id, name: team.name })],
      team,
      permissions: ['projects:select'],
      ...extra,
    })
    const deferred = <T,>() => {
      let resolve!: (v: T) => void
      let reject!: (e: unknown) => void
      const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
      return { promise, resolve, reject }
    }
    const storeTokens = () => {
      localStorage.setItem('access_token', 'access')
      localStorage.setItem('refresh_token', 'refresh')
    }
    /** A reload whose profile load ends with `failure`, with no usable cache. */
    const bootFailingWith = async (failure: unknown) => {
      storeTokens()
      mockApi.get.mockRejectedValueOnce(failure)
      const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
      return hook
    }
    const expectTodaysUnauthenticatedPath = (current: ReturnType<typeof useAuth>) => {
      expect(current.sessionFailure).toBeNull()
      expect(current.isAuthenticated).toBe(false)
      expect(clearCache).toHaveBeenCalledWith('profile_cache')
    }

    describe('at boot (AC-13)', () => {
      it('a network error records the failure, keeps the tokens and is not authenticated', async () => {
        localStorage.setItem('allye_current_team_id', 'team-1')
        const failure = networkError()
        const { result } = await bootFailingWith(failure)

        expect(result.current.sessionFailure).toBe(failure)
        expect(result.current.isAuthenticated).toBe(false)
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
        expect(localStorage.getItem('allye_current_team_id')).toBe('team-1')
        expect(clearCache).not.toHaveBeenCalled()
      })

      it.each([408, 429, 500, 503])('a %i records the failure', async (status) => {
        const failure = httpError(status)
        const { result } = await bootFailingWith(failure)

        expect(result.current.sessionFailure).toBe(failure)
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(clearCache).not.toHaveBeenCalled()
      })

      it('a refresh that timed out records the failure', async () => {
        const failure = new RefreshTimeoutError('no answer in 30000 ms')
        const { result } = await bootFailingWith(failure)
        expect(result.current.sessionFailure).toBe(failure)
      })

      // ALY-273 AC-22, D-16: a 200 that is not the API profile is read as no response (an HTML page from a proxy,
      // a captive portal or a worker's offline fallback), before anything is destructured
      it.each<[string, unknown]>([
        ['an HTML string', { data: HTML_BODY }],
        ['an empty body', { data: '' }],
        ['no body at all', {}],
        ['an object without the data envelope', { data: {} }],
        ['an envelope without a user', { data: { data: {} } }],
        ['an envelope whose user is not an object', { data: { data: { user: 'x' } } }],
      ])('a 200 with %s is read as no response: it records a network failure and keeps the tokens', async (_name, body) => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(body)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isLoading).toBe(false))

        expect(result.current.sessionFailure).toBeInstanceOf(AxiosError)
        expect(classifyFailure(result.current.sessionFailure)).toBe('network')
        expect(result.current.isAuthenticated).toBe(false)
        expect(result.current.permissions).toEqual([])
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
        expect(clearCache).not.toHaveBeenCalled()
        expect(setCache).not.toHaveBeenCalled()
      })

      // ALY-273 AC-19, AC-21, AC-27: the table of what keeps the session (status x body kind)
      it.each<[string, unknown]>([
        ['no response', networkError()],
        ['a timeout', new RefreshTimeoutError('no answer in 30000 ms')],
        ['a 500 with the API envelope', httpErrorWith(500, { statusCode: 500 })],
        ['a 502 with an HTML body', httpErrorWith(502, HTML_BODY)],
        ['a 503 with no body', httpErrorWith(503, null)],
        ['a 403 with an HTML body', httpErrorWith(403, HTML_BODY)],
        ['a 403 with no body', httpErrorWith(403, null)],
        ['a 403 with an empty string', httpErrorWith(403, '')],
        ['a 403 with an array', httpErrorWith(403, [])],
      ])('%s keeps the tokens and the drafts, records the failure and sets nothing authenticated', async (_name, failure) => {
        localStorage.setItem('allye_current_team_id', 'team-1')
        const { result } = await bootFailingWith(failure)

        expect(result.current.sessionFailure).toBe(failure)
        expect(result.current.isAuthenticated).toBe(false)
        expect(result.current.permissions).toEqual([])
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
        expect(localStorage.getItem('allye_current_team_id')).toBe('team-1')
        expect(clearCache).not.toHaveBeenCalled()
        expect(mockLocalStorage.removeItem).not.toHaveBeenCalled()
      })

      // AC-22: the profile cache expired (getCache answers null) and the device is offline
      it('an expired profile cache with the device offline leaves permissions unknown: unauthenticated, tokens kept', async () => {
        vi.mocked(getCache).mockReturnValue(null)
        const failure = networkError()
        const { result } = await bootFailingWith(failure)

        expect(result.current.sessionFailure).toBe(failure)
        expect(result.current.isAuthenticated).toBe(false)
        expect(result.current.user).toBeNull()
        expect(result.current.permissions).toEqual([])
        expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
      })

      it.each([[undefined], [null]])('a thrown %s still records a failure, as null means none', async (thrown) => {
        const { result } = await bootFailingWith(thrown)
        expect(result.current.sessionFailure).not.toBeNull()
        expect(result.current.sessionFailure).toBeDefined()
      })

      it.each([404, 410, 422])('a %i keeps the unauthenticated path', async (status) => {
        const { result } = await bootFailingWith(httpError(status))
        expectTodaysUnauthenticatedPath(result.current)
      })

      it.each([
        ['a 401', httpError(401)],
        ['a 401 with an HTML body', httpErrorWith(401, HTML_BODY)],
        ['a 403 with the API error envelope', httpErrorWith(403, { statusCode: 403, code: 'FORBIDDEN' })],
        ['a 403 with an empty JSON object', httpError(403)],
        ['a 400', httpError(400)],
        ['no refresh token', new SessionRejectedError('No refresh token')],
      ])('%s is a rejected session: the unauthenticated path', async (_, failure) => {
        const { result } = await bootFailingWith(failure)
        expectTodaysUnauthenticatedPath(result.current)
      })

      it('a cancellation records nothing, though it has no response', async () => {
        const { result } = await bootFailingWith(new CanceledError())
        expectTodaysUnauthenticatedPath(result.current)
      })

      it('records nothing when the tokens are gone by the time it fails', async () => {
        storeTokens()
        const profileLoad = deferred<never>()
        mockApi.get.mockReturnValueOnce(profileLoad.promise)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
        await act(async () => profileLoad.reject(networkError()))

        await waitFor(() => expect(result.current.isLoading).toBe(false))
        expectTodaysUnauthenticatedPath(result.current)
      })

      it('a dropped refresh after another tab ended the session goes to the unauthenticated path', async () => {
        storeTokens()
        const profileLoad = deferred<never>()
        mockApi.get.mockReturnValueOnce(profileLoad.promise)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
        await act(async () => profileLoad.reject(new RefreshDroppedError('The session changed during the refresh')))

        await waitFor(() => expect(result.current.isLoading).toBe(false))
        expectTodaysUnauthenticatedPath(result.current)
      })

      it('a dropped refresh with tokens stored offers the retry: another tab has a session to read', async () => {
        const failure = new RefreshDroppedError('The session changed during the refresh')
        const { result } = await bootFailingWith(failure)

        expect(result.current.sessionFailure).toBe(failure)
        expect(localStorage.getItem('access_token')).toBe('access')
      })
    })

    // ALY-273 AC-19, AC-27: the cached view renders at once; the one network profile that follows may fail
    describe('with a cached profile (ALY-273)', () => {
      const cachedBoot = async (outcome: { reject?: unknown; resolve?: unknown }) => {
        storeTokens()
        vi.mocked(getCache).mockReturnValue(profile())
        if ('reject' in outcome) mockApi.get.mockRejectedValueOnce(outcome.reject)
        else mockApi.get.mockResolvedValueOnce(outcome.resolve)
        const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
        return hook
      }
      // The failure path has settled once the terms guard stops holding at 'unknown' (D-88: not enforced)
      const settled = (current: ReturnType<typeof useAuth>) => waitFor(() => expect(current.termsAcceptance).toBe('satisfied'))

      it.each<[string, unknown]>([
        ['no response', networkError()],
        ['a 503', httpError(503)],
        ['a 403 with an HTML body', httpErrorWith(403, HTML_BODY)],
        ['a 403 with no body', httpErrorWith(403, null)],
      ])('%s keeps the cached view, the tokens and the cache', async (_name, failure) => {
        const { result } = await cachedBoot({ reject: failure })
        await settled(result.current)

        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.permissions).toEqual(['projects:select'])
        expect(result.current.sessionFailure).toBeNull()
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
        expect(clearCache).not.toHaveBeenCalled()
      })

      it('a 200 with an HTML body keeps the cached view and writes nothing to the cache', async () => {
        const { result } = await cachedBoot({ resolve: { data: HTML_BODY } })
        await settled(result.current)

        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.permissions).toEqual(['projects:select'])
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
        expect(setCache).not.toHaveBeenCalled()
        expect(clearCache).not.toHaveBeenCalled()
      })

      it('a 401 still ends the session', async () => {
        const { result } = await cachedBoot({ reject: httpError(401) })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(false))
        expect(clearCache).toHaveBeenCalledWith('profile_cache')
      })
    })

    describe('a signed-in user (AC-15)', () => {
      it.each([
        ['a network error', networkError()],
        ['a 503', httpError(503)],
        ['a 429', httpError(429)],
        ['a non-HTTP error', new Error('malformed')],
      ])('refreshUser failing with %s changes nothing and records nothing', async (_, failure) => {
        storeTokens()
        localStorage.setItem('allye_current_team_id', team.id)
        const V = { terms: 't2', privacy: 'p2' }
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: true, termsVersions: V, hasPassword: false, authProviders: ['google'] })))
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(true))
        const before = result.current
        const scope = teamScopeStore.getState()
        vi.mocked(clearCache).mockClear()
        vi.mocked(setCache).mockClear()

        mockApi.get.mockRejectedValueOnce(failure)
        await act(async () => {
          await result.current.refreshUser()
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.isLoading).toBe(false)
        expect(result.current.user).toBe(before.user)
        expect(result.current.teams).toBe(before.teams)
        expect(result.current.currentTeamId).toBe(before.currentTeamId)
        expect(result.current.permissions).toBe(before.permissions)
        expect(result.current.termsAcceptance).toBe('required')
        expect(result.current.termsVersions).toBe(before.termsVersions)
        expect(result.current.hasPassword).toBe(false)
        expect(result.current.authProviders).toBe(before.authProviders)
        expect(clearCache).not.toHaveBeenCalled()
        expect(setCache).not.toHaveBeenCalled()
        expect(teamScopeStore.getState()).toBe(scope)
        expect(localStorage.getItem('access_token')).toBe('access')
      })

      it('refreshUser ends the session when the tokens are gone by the time it fails', async () => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
        mockApi.get.mockRejectedValueOnce(new RefreshDroppedError('The session changed during the refresh'))
        await act(async () => {
          await result.current.refreshUser()
        })

        expectTodaysUnauthenticatedPath(result.current)
      })

      it('refreshUser failing with a 401 still ends the session', async () => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

        mockApi.get.mockRejectedValueOnce(httpError(401))
        await act(async () => {
          await result.current.refreshUser()
        })

        expectTodaysUnauthenticatedPath(result.current)
      })

      it('refreshProfile keeps rejecting on a transient failure and records nothing', async () => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

        const failure = networkError()
        mockApi.get.mockRejectedValueOnce(failure)
        await act(async () => {
          await expect(result.current.refreshProfile()).rejects.toBe(failure)
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isAuthenticated).toBe(true)
      })

    })

    // These replaced the tokens, so nothing of the old identity holds and AC-15 (a reload) does not apply
    describe('a login over a signed-in user', () => {
      const signedIn = async () => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: false, hasPassword: false, authProviders: ['google'] })))
        const hook = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(hook.result.current.termsAcceptance).toBe('satisfied'))
        vi.mocked(clearCache).mockClear()
        return hook
      }
      const expectResetWith = (current: ReturnType<typeof useAuth>, failure: unknown) => {
        expect(current.sessionFailure).toBe(failure)
        expect(current.isAuthenticated).toBe(false)
        expect(current.isLoading).toBe(false)
        expect(current.user).toBeNull()
        expect(current.currentTeamId).toBeNull()
        expect(current.permissions).toEqual([])
        expect(current.termsAcceptance).toBe('unknown')
        expect(current.hasPassword).toBeUndefined()
        expect(clearCache).toHaveBeenCalledWith('profile_cache')
        expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
      }

      it('a password login whose profile load fails transiently resets, then records the failure', async () => {
        const { result } = await signedIn()
        const failure = networkError()
        mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: samePerson(result.current), refreshToken: 'new-r' }))
        mockApi.get.mockRejectedValueOnce(failure)
        await act(async () => {
          await result.current.login({ email: 'a@b.c', password: 'x' })
        })

        expectResetWith(result.current, failure)
        expect(localStorage.getItem('access_token')).toMatch(/^new-a\./)
      })

      it('a social login whose profile load fails transiently resets, then records the failure', async () => {
        const { result } = await signedIn()
        const failure = httpError(503)
        mockApi.get.mockRejectedValueOnce(failure)
        await act(async () => {
          await result.current.loginWithSocialTokens(samePerson(result.current), 'new-r')
        })

        expectResetWith(result.current, failure)
        expect(localStorage.getItem('refresh_token')).toBe('new-r')
      })

      it('a login whose profile load is rejected takes the same reset and records nothing', async () => {
        const { result } = await signedIn()
        mockApi.get.mockRejectedValueOnce(httpError(401))
        await act(async () => {
          await result.current.loginWithSocialTokens(samePerson(result.current), 'new-r')
        })

        expectResetWith(result.current, null)
      })

      it('the mark ends with its load: a reload after that login keeps the session (AC-15)', async () => {
        const { result } = await signedIn()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: false })))
        await act(async () => {
          await result.current.loginWithSocialTokens(samePerson(result.current), 'new-r')
        })
        expect(result.current.isAuthenticated).toBe(true)
        vi.mocked(clearCache).mockClear()

        mockApi.get.mockRejectedValueOnce(networkError())
        await act(async () => {
          await result.current.refreshUser()
        })

        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.termsAcceptance).toBe('satisfied')
        expect(result.current.sessionFailure).toBeNull()
        expect(clearCache).not.toHaveBeenCalled()
      })

      it('a load that had to wait for a flight still counts as the new session', async () => {
        storeTokens()
        const boot = deferred<ReturnType<typeof mockApiResponse>>()
        mockApi.get.mockReturnValueOnce(boot.promise)
        const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
        await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(1))

        const failure = networkError()
        mockApi.get.mockRejectedValueOnce(failure)
        let login!: Promise<void>
        act(() => {
          login = result.current.loginWithSocialTokens('new-a', 'new-r')
        })
        await act(async () => {
          boot.resolve(mockApiResponse(profile()))
          await login
        })

        expect(mockApi.get).toHaveBeenCalledTimes(2)
        expect(result.current.sessionFailure).toBe(failure)
        expect(result.current.isAuthenticated).toBe(false)
        expect(clearCache).toHaveBeenCalledWith('profile_cache')
      })

      it('the retry after that failed login is no new session: it keeps the tokens and clears nothing', async () => {
        const { result } = await signedIn()
        mockApi.get.mockRejectedValueOnce(networkError())
        await act(async () => {
          await result.current.loginWithSocialTokens(samePerson(result.current), 'new-r')
        })
        vi.mocked(clearCache).mockClear()

        const second = networkError()
        mockApi.get.mockRejectedValueOnce(second)
        await act(async () => {
          await result.current.retrySession()
        })

        expect(result.current.sessionFailure).toBe(second)
        expect(localStorage.getItem('access_token')).toMatch(/^new-a\./)
        expect(clearCache).not.toHaveBeenCalled()
      })
    })

    describe('retrySession (AC-14)', () => {
      it('goes back to loading with no failure, then lands authenticated', async () => {
        const { result } = await bootFailingWith(networkError())
        const profileLoad = deferred<ReturnType<typeof mockApiResponse>>()
        mockApi.get.mockReturnValueOnce(profileLoad.promise)

        let retry!: Promise<void>
        act(() => {
          retry = result.current.retrySession()
        })
        await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2))
        expect(result.current.isLoading).toBe(true)
        expect(result.current.sessionFailure).toBeNull()

        const p = profile()
        await act(async () => {
          profileLoad.resolve(mockApiResponse(p))
          await retry
        })

        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.isLoading).toBe(false)
        expect(result.current.user).toEqual(p.user)
        expect(result.current.sessionFailure).toBeNull()
        expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: team.id, hasTeams: true })
      })

      it('reads the network, never a cache', async () => {
        const { result } = await bootFailingWith(networkError())
        vi.mocked(getCache).mockClear()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        await act(async () => {
          await result.current.retrySession()
        })
        expect(getCache).not.toHaveBeenCalled()
      })

      it('returns to the failure on another such failure', async () => {
        const { result } = await bootFailingWith(networkError())
        const second = httpError(503)
        mockApi.get.mockRejectedValueOnce(second)
        await act(async () => {
          await result.current.retrySession()
        })

        expect(result.current.sessionFailure).toBe(second)
        expect(result.current.isLoading).toBe(false)
        expect(result.current.isAuthenticated).toBe(false)
        expect(localStorage.getItem('access_token')).toBe('access')
      })

      it('a rejected session on the retry ends in the unauthenticated path', async () => {
        const { result } = await bootFailingWith(networkError())
        mockApi.get.mockRejectedValueOnce(httpError(401))
        await act(async () => {
          await result.current.retrySession()
        })
        expectTodaysUnauthenticatedPath(result.current)
      })

      it('waits for a profile load in flight instead of skipping and staying on loading', async () => {
        const { result } = await bootFailingWith(networkError())
        const inFlight = deferred<never>()
        mockApi.get.mockReturnValueOnce(inFlight.promise)
        let refresh!: Promise<void>
        act(() => {
          refresh = result.current.refreshUser()
        })
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))

        let retry!: Promise<void>
        act(() => {
          retry = result.current.retrySession()
        })
        await act(async () => {
          inFlight.reject(networkError())
          await Promise.all([refresh, retry])
        })

        expect(result.current.isAuthenticated).toBe(true)
        expect(result.current.isLoading).toBe(false)
        expect(result.current.sessionFailure).toBeNull()
      })

      it('does nothing once a logout started', async () => {
        const { result } = await bootFailingWith(networkError())
        const gate = deferred<void>()
        makeDraftMirror({ tenant: 't', user: 'u', team: team.id, entity: 'e', field: 'content', kind: 'spec' }).registerFlush(() => gate.promise)
        act(() => result.current.logout())
        const failureBefore = result.current.sessionFailure

        await act(async () => {
          await result.current.retrySession()
        })

        expect(mockApi.get).toHaveBeenCalledTimes(1)
        expect(result.current.isLoading).toBe(false)
        expect(result.current.sessionFailure).toBe(failureBefore)

        await act(async () => gate.resolve())
        await waitFor(() => expect(result.current.sessionFailure).toBeNull())
      })

      it('a logout during the retry wins: the late failure records nothing', async () => {
        const { result } = await bootFailingWith(networkError())
        const profileLoad = deferred<never>()
        mockApi.get.mockReturnValueOnce(profileLoad.promise)
        let retry!: Promise<void>
        act(() => {
          retry = result.current.retrySession()
        })
        await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2))

        act(() => result.current.logout())
        await act(async () => {
          profileLoad.reject(networkError())
          await retry
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isLoading).toBe(false)
        expect(result.current.isAuthenticated).toBe(false)
        expect(localStorage.getItem('access_token')).toBeNull()
      })
    })

    describe('what clears the failure', () => {
      it('logout, which also wipes the tokens', async () => {
        const { result } = await bootFailingWith(networkError())
        act(() => result.current.logout())

        expect(result.current.sessionFailure).toBeNull()
        expect(localStorage.getItem('access_token')).toBeNull()
        expect(localStorage.getItem('refresh_token')).toBeNull()
      })

      it('a password login', async () => {
        const { result } = await bootFailingWith(networkError())
        mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        await act(async () => {
          await result.current.login({ email: 'a@b.c', password: 'x' })
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isAuthenticated).toBe(true)
      })

      it('a social login', async () => {
        const { result } = await bootFailingWith(networkError())
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        await act(async () => {
          await result.current.loginWithSocialTokens('a', 'r')
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isAuthenticated).toBe(true)
      })

      it('any profile load that succeeds', async () => {
        const { result } = await bootFailingWith(networkError())
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        await act(async () => {
          await result.current.refreshUser()
        })

        expect(result.current.sessionFailure).toBeNull()
        expect(result.current.isAuthenticated).toBe(true)
      })

      it('any profile load that finds the session rejected', async () => {
        const { result } = await bootFailingWith(networkError())
        mockApi.get.mockRejectedValueOnce(httpError(401))
        await act(async () => {
          await result.current.refreshUser()
        })

        expectTodaysUnauthenticatedPath(result.current)
      })
    })

    it('a login whose profile load fails transiently records the failure, with the new tokens stored', async () => {
      const { result } = renderHook(() => useAuth(), { wrapper: createWrapper() })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      const failure = networkError()
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
      mockApi.get.mockRejectedValueOnce(failure)
      await act(async () => {
        await result.current.login({ email: 'a@b.c', password: 'x' })
      })

      expect(result.current.sessionFailure).toBe(failure)
      expect(result.current.isLoading).toBe(false)
      expect(localStorage.getItem('access_token')).toBe('a')
    })

    it('stays out of the storage and the profile cache', async () => {
      await bootFailingWith(httpError(503))
      expect(setCache).not.toHaveBeenCalled()
      expect(JSON.stringify(localStorageStore)).not.toMatch(/sessionFailure|status code/)
    })

    describe('through the real guard (AC-13, AC-14, the ProtectedRoute regression)', () => {
      function Where() {
        const location = useLocation()
        return <div data-testid="where">{location.pathname + location.search}</div>
      }

      function renderGuarded() {
        const Wrapper = createWrapper()
        return render(
          <MemoryRouter initialEntries={['/projects/ALY?tab=specs']}>
            <Wrapper>
              <Routes>
                <Route element={<ProtectedRoute />}>
                  <Route path="*" element={<div>Protected Content</div>} />
                </Route>
                <Route path="/login" element={<div>Login Page</div>} />
              </Routes>
              <Where />
            </Wrapper>
          </MemoryRouter>,
        )
      }

      it('a reload with tokens and a network error stays on the route, and Retry shows it once the profile loads', async () => {
        storeTokens()
        mockApi.get.mockRejectedValueOnce(networkError())
        renderGuarded()

        expect(await screen.findByText("Can't reach Allye.")).toBeInTheDocument()
        expect(screen.queryByText('Login Page')).not.toBeInTheDocument()
        expect(screen.queryByText('Protected Content')).not.toBeInTheDocument()
        expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY?tab=specs')
        expect(localStorage.getItem('access_token')).toBe('access')

        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile()))
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        expect(await screen.findByText('Protected Content')).toBeInTheDocument()
        expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY?tab=specs')
      })

      it('Retry on another such failure shows the retry state again, on the same route', async () => {
        storeTokens()
        mockApi.get.mockRejectedValueOnce(networkError())
        renderGuarded()
        await screen.findByText("Can't reach Allye.")

        mockApi.get.mockRejectedValueOnce(httpError(500))
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        expect(await screen.findByText('Something went wrong.')).toBeInTheDocument()
        expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY?tab=specs')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
      })

      it('a rejected session at boot still goes to login, as a 404 does', async () => {
        storeTokens()
        mockApi.get.mockRejectedValueOnce(httpError(401))
        renderGuarded()

        expect(await screen.findByText('Login Page')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      })

      // ALY-273 AC-22: no new access state; the unauthenticated path with a recorded failure is "permissions unknown"
      it.each<[string, () => void]>([
        ['an expired profile cache with the device offline', () => mockApi.get.mockRejectedValueOnce(networkError())],
        ['a 200 with an HTML body', () => mockApi.get.mockResolvedValueOnce({ data: HTML_BODY })],
        ['a 403 with an HTML body', () => mockApi.get.mockRejectedValueOnce(httpErrorWith(403, HTML_BODY))],
      ])('%s renders the retry state and no gated screen, with the tokens kept', async (_name, arrange) => {
        storeTokens()
        vi.mocked(getCache).mockReturnValue(null)
        arrange()
        renderGuarded()

        expect(await screen.findByRole('alert')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
        expect(screen.queryByText('Protected Content')).not.toBeInTheDocument()
        expect(screen.queryByText('Login Page')).not.toBeInTheDocument()
        expect(localStorage.getItem('access_token')).toBe('access')
        expect(localStorage.getItem('refresh_token')).toBe('refresh')
      })

      it('Sign out runs the normal logout', async () => {
        storeTokens()
        mockApi.get.mockRejectedValueOnce(networkError())
        renderGuarded()
        await screen.findByText("Can't reach Allye.")

        fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

        expect(localStorage.getItem('access_token')).toBeNull()
        expect(localStorage.getItem('refresh_token')).toBeNull()
        expect(await screen.findByText('Login Page')).toBeInTheDocument()
      })

      it('a social login over a signed-in user that fails transiently shows the retry state, never a stuck spinner', async () => {
        storeTokens()
        mockApi.get.mockResolvedValueOnce(mockApiResponse(profile({ termsAcceptanceRequired: false })))
        let auth!: ReturnType<typeof useAuth>
        function Probe() {
          auth = useAuth()
          return null
        }
        const Wrapper = createWrapper()
        const { container } = render(
          <MemoryRouter initialEntries={['/settings']}>
            <Wrapper>
              <Probe />
              <Routes>
                <Route element={<ProtectedRoute />}>
                  <Route path="*" element={<div>Protected Content</div>} />
                </Route>
                <Route path="/login" element={<div>Login Page</div>} />
              </Routes>
            </Wrapper>
          </MemoryRouter>,
        )
        await screen.findByText('Protected Content')

        mockApi.get.mockRejectedValueOnce(networkError())
        await act(async () => {
          await auth.loginWithSocialTokens(samePerson(auth), 'new-r')
        })

        expect(await screen.findByText("Can't reach Allye.")).toBeInTheDocument()
        expect(container.querySelector('.animate-spin')).not.toBeInTheDocument()
        expect(screen.queryByText('Protected Content')).not.toBeInTheDocument()

        const fresh = profile({ user: createMockUser({ name: 'New identity' }), termsAcceptanceRequired: false })
        mockApi.get.mockResolvedValueOnce(mockApiResponse(fresh))
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        expect(await screen.findByText('Protected Content')).toBeInTheDocument()
        expect(auth.user?.name).toBe('New identity')
      })
    })
  })
})
