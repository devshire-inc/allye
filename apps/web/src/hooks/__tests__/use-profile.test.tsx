import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const mockRefreshUser = vi.fn().mockResolvedValue(undefined)

type AuthValue = ReturnType<typeof useAuth>

const fullAuth = (): AuthValue => ({
  user: {
    id: 'u1',
    name: 'Test User',
    email: 'test@test.com',
    type: 'enterprise',
    status: 'active',
    language: 'en-US',
    metadata: '',
    created_at: '2025-01-01',
    updated_at: '2025-01-01',
  },
  tenant: {
    id: 't1',
    name: 'Test Tenant',
    type: 'individual',
    plan: { id: 'p1', name: 'Pro', type: 'paid' as const },
  },
  team: { id: 'team1', name: 'Dev', description: 'Dev team' },
  isLoading: false,
  refreshUser: mockRefreshUser,
}) as unknown as AuthValue

vi.mock('@/contexts/auth.context', () => ({
  useAuth: vi.fn(() => fullAuth()),
}))

// Mock profile service
vi.mock('@/services/profile.service', () => ({
  profileService: {
    updateProfile: vi.fn().mockResolvedValue(undefined),
    changePassword: vi.fn().mockResolvedValue(undefined),
    updateLanguage: vi.fn().mockResolvedValue(undefined),
  },
}))

import { useAuth } from '@/contexts/auth.context'
import { profileService } from '@/services/profile.service'
import { useProfile } from '@/hooks/use-profile'

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('use-profile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useAuth).mockImplementation(() => fullAuth())
  })

  it('returns profile data built from auth context', () => {
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    expect(result.current.profile).not.toBeNull()
    expect(result.current.profile!.user.id).toBe('u1')
    expect(result.current.profile!.user.name).toBe('Test User')
    expect(result.current.profile!.tenant.id).toBe('t1')
    expect(result.current.profile!.team.id).toBe('team1')
  })

  it('returns loading false when auth is not loading', () => {
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    expect(result.current.loading).toBe(false)
  })

  it('returns null error', () => {
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    expect(result.current.error).toBeNull()
  })

  it('updateProfile calls the service and refreshes user', async () => {
    vi.mocked(profileService.updateProfile).mockResolvedValueOnce({ message: 'ok', user: null })

    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.updateProfile({ name: 'New Name' })
    })

    expect(profileService.updateProfile).toHaveBeenCalledWith({ name: 'New Name' })
    expect(mockRefreshUser).toHaveBeenCalled()
  })

  it('changePassword calls the service', async () => {
    vi.mocked(profileService.changePassword).mockResolvedValueOnce({ message: 'ok' })

    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.changePassword({ currentPassword: 'old', newPassword: 'new' })
    })

    expect(profileService.changePassword).toHaveBeenCalled()
  })

  it('updateLanguage calls the service and refreshes user', async () => {
    vi.mocked(profileService.updateLanguage).mockResolvedValueOnce({ message: 'ok', user: null })

    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.updateLanguage({ language: 'pt-BR' })
    })

    expect(profileService.updateLanguage).toHaveBeenCalledWith({ language: 'pt-BR' })
    expect(mockRefreshUser).toHaveBeenCalled()
  })

  it('returns updating state', () => {
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })

    expect(result.current.updating).toBe(false)
  })

  it('returns null profile when user is missing', () => {
    vi.mocked(useAuth).mockReturnValue({
      ...fullAuth(),
      user: null,
    })
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })
    expect(result.current.profile).toBeNull()
  })

  it('returns null profile when tenant is missing', () => {
    vi.mocked(useAuth).mockReturnValue({
      ...fullAuth(),
      tenant: null,
    })
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })
    expect(result.current.profile).toBeNull()
  })

  it('returns null profile when team is missing', () => {
    vi.mocked(useAuth).mockReturnValue({
      ...fullAuth(),
      team: null,
    })
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })
    expect(result.current.profile).toBeNull()
  })

  it('maps user fallbacks when optional fields omitted', () => {
    vi.mocked(useAuth).mockReturnValue({
      ...fullAuth(),
      user: {
        id: 'u2',
        name: 'U',
        email: 'e@e.com',
        metadata: undefined,
        created_at: undefined,
        updated_at: undefined,
      },
      tenant: {
        id: 't1',
        name: 'T',
        type: 'enterprise',
        plan: undefined,
      },
    })
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })
    const p = result.current.profile!
    expect(p.user.type).toBe('individual')
    expect(p.user.status).toBe('active')
    expect(p.user.language).toBe('en-US')
    expect(p.user.metadata).toBe('')
    expect(p.tenant.plan.name).toBe('Free')
    expect(p.tenant.plan.type).toBe('free')
  })

  it('getProfile delegates to refreshUser', () => {
    const { result } = renderHook(() => useProfile(), { wrapper: createWrapper() })
    void result.current.getProfile()
    expect(mockRefreshUser).toHaveBeenCalled()
  })
})
