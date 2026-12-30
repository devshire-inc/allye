import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'

// Use vi.hoisted so mocks are available inside vi.mock factories
const { mockConnect, mockDisconnect, mockIsConnected, mockAuthValues } = vi.hoisted(() => {
  const mockConnect = vi.fn()
  const mockDisconnect = vi.fn()
  const mockIsConnected = vi.fn().mockReturnValue(false)
  const mockAuthValues = {
    isAuthenticated: false,
    user: null as { id: string; name: string; email: string } | null,
    tenant: null,
    teams: [],
    currentTeamId: null,
    team: null,
    permissions: [],
    isLoading: false,
    login: vi.fn(),
    loginWithSocialTokens: vi.fn(),
    logout: vi.fn(),
    refreshUser: vi.fn(),
    switchTeam: vi.fn(),
  }
  return { mockConnect, mockDisconnect, mockIsConnected, mockAuthValues }
})

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    connect: mockConnect,
    disconnect: mockDisconnect,
    isConnected: mockIsConnected,
    on: vi.fn(),
    off: vi.fn(),
  },
}))

vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => mockAuthValues,
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import { SSEProvider, useSSE } from '@/contexts/sse.context'

function wrapper({ children }: { children: ReactNode }) {
  return <SSEProvider>{children}</SSEProvider>
}

// localStorage mock (jsdom doesn't always provide it reliably in hoisted context)
const localStorageStore: Record<string, string> = {}

const mockLocalStorage = {
  getItem: vi.fn((key: string) => localStorageStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { localStorageStore[key] = value }),
  removeItem: vi.fn((key: string) => { delete localStorageStore[key] }),
  clear: vi.fn(() => { Object.keys(localStorageStore).forEach((k) => delete localStorageStore[k]) }),
  get length() { return Object.keys(localStorageStore).length },
  key: vi.fn((i: number) => Object.keys(localStorageStore)[i] ?? null),
}

describe('SSEContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuthValues.isAuthenticated = false
    mockAuthValues.user = null
    mockIsConnected.mockReturnValue(false)
    // Clear our localStorage store
    Object.keys(localStorageStore).forEach((k) => delete localStorageStore[k])
    Object.defineProperty(globalThis, 'localStorage', {
      value: mockLocalStorage,
      writable: true,
      configurable: true,
    })
  })

  describe('useSSE outside provider', () => {
    it('throws when used outside SSEProvider', () => {
      expect(() => {
        renderHook(() => useSSE())
      }).toThrow('useSSE must be used within an SSEProvider')
    })
  })

  describe('provider renders', () => {
    it('renders children and returns isConnected false by default', () => {
      const { result } = renderHook(() => useSSE(), { wrapper })
      expect(result.current.isConnected).toBe(false)
    })
  })

  describe('when user is authenticated', () => {
    it('connects to SSE when token is in localStorage', () => {
      mockAuthValues.isAuthenticated = true
      mockAuthValues.user = { id: '1', name: 'Test', email: 'test@test.com' }
      localStorageStore['access_token'] = 'test-token'

      renderHook(() => useSSE(), { wrapper })

      expect(mockConnect).toHaveBeenCalledWith('test-token')
    })

    it('does not connect when no token in localStorage', () => {
      mockAuthValues.isAuthenticated = true
      mockAuthValues.user = { id: '1', name: 'Test', email: 'test@test.com' }
      // No token in localStorage

      renderHook(() => useSSE(), { wrapper })

      expect(mockConnect).not.toHaveBeenCalled()
    })
  })

  describe('when user is not authenticated', () => {
    it('does not connect to SSE', () => {
      mockAuthValues.isAuthenticated = false
      mockAuthValues.user = null

      renderHook(() => useSSE(), { wrapper })

      expect(mockConnect).not.toHaveBeenCalled()
    })
  })

  describe('isConnected state', () => {
    it('reflects sseService.isConnected()', () => {
      mockIsConnected.mockReturnValue(true)

      const { result } = renderHook(() => useSSE(), { wrapper })

      expect(result.current.isConnected).toBe(true)
    })
  })
})
