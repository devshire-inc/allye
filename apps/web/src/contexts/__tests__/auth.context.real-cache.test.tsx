import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockAccessToken, createMockTenant, createMockTeamMembership, createMockUser } from '@/test/mocks/factories'
import { mockApiResponse } from '@/test/mocks/api'

// ALY-280, with the real lib/cache (auth.context.test.tsx mocks it): what a later reload adopts from the
// stored profile cache is the behavior under test, so the cache must be the real one.

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    get: vi.fn(),
    post: vi.fn(),
    defaults: { headers: { common: {} } },
    interceptors: {
      request: { use: vi.fn(), eject: vi.fn() },
      response: { use: vi.fn(), eject: vi.fn() },
    },
  },
}))

vi.mock('@/services/api', () => ({ default: mockApi, setOnTokenRefreshCallback: vi.fn() }))
vi.mock('sonner', () => ({ toast: { info: vi.fn() } }))
vi.mock('@/lib/kb-attachment-resolver', () => ({ resetKbAttachmentResolvers: vi.fn() }))
vi.mock('@/components/kb/kb-title-store', () => ({ resetKbTitleState: vi.fn() }))
vi.mock('@/lib/sse-service', () => ({
  sseService: { connect: vi.fn(), disconnect: vi.fn(), isConnected: vi.fn().mockReturnValue(false), on: vi.fn(), off: vi.fn() },
}))

import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { getCache, setCache } from '@/lib/cache'

const PROFILE_CACHE = 'profile_cache'

const store = new Map<string, string>()
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
  clear: () => store.clear(),
  key: (index: number) => [...store.keys()][index] ?? null,
  get length() {
    return store.size
  },
}

function profileOf(name: string) {
  const teamId = `team-${name}`
  return {
    user: createMockUser({ id: name, name }),
    tenant: createMockTenant(),
    teams: [createMockTeamMembership({ id: teamId, name: teamId })],
    team: { id: teamId, name: teamId },
    permissions: [`perm-${name}`],
  }
}

const networkError = () => new AxiosError('Network Error', 'ERR_NETWORK')
const cachedUserId = () => getCache<{ user: { id: string } }>(PROFILE_CACHE, 'profile')?.user.id

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <AuthProvider>{children}</AuthProvider>
  </QueryClientProvider>
)

async function mountSettled() {
  const hook = renderHook(() => useAuth(), { wrapper })
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
  return hook
}

describe('the profile cache across a failed session start (ALY-280)', () => {
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', storage)
    vi.clearAllMocks()
    mockApi.get.mockReset()
    mockApi.post.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a password login that fails transiently drops the cache of the previous user, so a reload shows the new one', async () => {
    // Force-logged-out by the interceptor: the tokens went, the cache of A stayed
    setCache(PROFILE_CACHE, profileOf('alice'))
    const first = await mountSettled()

    mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'bob-at', refreshToken: 'bob-rt' }))
    mockApi.get.mockRejectedValueOnce(networkError())
    await act(async () => {
      await first.result.current.login({ email: 'bob@x.y', password: 'p' })
    })
    expect(first.result.current.sessionFailure).not.toBeNull()
    expect(cachedUserId()).toBeUndefined()
    first.unmount()

    mockApi.get.mockResolvedValue(mockApiResponse(profileOf('bob')))
    const second = await mountSettled()

    expect(second.result.current.user?.id).toBe('bob')
    expect(second.result.current.permissions).toEqual(['perm-bob'])
    expect(second.result.current.currentTeamId).toBe('team-bob')
    expect(cachedUserId()).toBe('bob')
  })

  it('a social login that fails transiently drops it too', async () => {
    setCache(PROFILE_CACHE, profileOf('alice'))
    const first = await mountSettled()

    mockApi.get.mockRejectedValueOnce(networkError())
    await act(async () => {
      await first.result.current.loginWithSocialTokens('bob-at', 'bob-rt')
    })
    first.unmount()

    expect(store.get('access_token')).toBe('bob-at')
    expect(cachedUserId()).toBeUndefined()
  })

  // ALY-331 D-10: the same person, but the cache was written in organization A
  it('does not trust a profile of another organization, and keeps the list of organizations in memory only', async () => {
    const inA = { ...profileOf('alice'), tenant: createMockTenant({ id: 'org-a' }) }
    const organizations = [{ id: 'org-a', name: 'A' }, { id: 'org-b', name: 'B' }]
    const inB = { ...profileOf('alice'), tenant: createMockTenant({ id: 'org-b' }), permissions: ['perm-in-b'], organizations }
    setCache(PROFILE_CACHE, inA)
    store.set('access_token', createMockAccessToken('alice', 'at', 'org-b'))
    let answer!: (value: unknown) => void
    mockApi.get.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
    expect(result.current.tenant).toBeNull()

    await act(async () => answer(mockApiResponse(inB)))
    expect([result.current.tenant?.id, result.current.permissions]).toEqual(['org-b', ['perm-in-b']])
    expect(result.current.organizations).toEqual(organizations)
    expect(getCache(PROFILE_CACHE, 'profile')).not.toHaveProperty('organizations')
  })

  it('a sign-in after the session of another organization ended shows no team of it', async () => {
    setCache('teams_list', [{ id: 'team-of-b' }])
    store.set('allye_current_team_id', 'team-of-b')
    const { result } = await mountSettled()
    mockApi.get.mockResolvedValue(mockApiResponse({ ...profileOf('alice'), teams: [], team: undefined }))
    await act(async () => {
      await result.current.loginWithSocialTokens(createMockAccessToken('alice', 'at', 'org-a'), 'rt')
    })
    expect(getCache('teams_list', 'teams')).toBeNull()
    expect(store.get('allye_current_team_id')).toBeUndefined()
  })

  it('a reload that fails transiently keeps the cache of the same user (AC-15)', async () => {
    store.set('access_token', 'alice-at')
    store.set('refresh_token', 'alice-rt')
    mockApi.get.mockResolvedValueOnce(mockApiResponse(profileOf('alice')))
    const { result } = await mountSettled()
    expect(cachedUserId()).toBe('alice')

    mockApi.get.mockRejectedValueOnce(networkError())
    await act(async () => {
      await result.current.refreshUser()
    })

    expect(result.current.user?.id).toBe('alice')
    expect(result.current.sessionFailure).toBeNull()
    expect(cachedUserId()).toBe('alice')
  })
})
