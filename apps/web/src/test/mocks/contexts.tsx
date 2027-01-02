/**
 * Mock context providers for tests.
 *
 * Instead of importing the real providers (which have side effects like API
 * calls, localStorage access, and SSE connections), tests use these lightweight
 * mock providers that expose the same context shape with controllable values.
 *
 * Usage:
 *
 * ```tsx
 * // In renderWithProviders (preferred — see src/test/render.tsx)
 * renderWithProviders(<MyComponent />, {
 *   authState: { isAuthenticated: true, user: createMockUser() },
 * })
 *
 * // Standalone
 * render(
 *   <MockAuthProvider value={{ isAuthenticated: false }}>
 *     <LoginForm />
 *   </MockAuthProvider>
 * )
 * ```
 */

import { createContext, useContext, type ReactNode } from 'react'
import type { AuthState } from '@/types/auth'
import { createMockAuthState } from './factories'

// ---------------------------------------------------------------------------
// Auth Context
// ---------------------------------------------------------------------------

interface AuthContextType extends AuthState {
  login: (credentials: { email: string; password: string }) => Promise<{ mfaRequired?: boolean; mfaEnrolled?: boolean }>
  loginWithCode: (entry: { email: string; code: string }) => Promise<{ mfaRequired?: boolean; mfaEnrolled?: boolean }>
  loginWithPasskey: (entry: { inviteLinkToken?: string }) => Promise<{ mfaRequired?: boolean; mfaEnrolled?: boolean }>
  loginWithSocialTokens: (accessToken: string, refreshToken: string) => Promise<void>
  logout: () => void
  refreshUser: () => Promise<void>
  switchTeam: (teamId: string) => void
}

const MockAuthContext = createContext<AuthContextType | null>(null)

/** Default no-op auth methods. Override via `overrides` param. */
function createMockAuthMethods(overrides: Partial<AuthContextType> = {}): AuthContextType {
  const state = createMockAuthState(overrides)
  return {
    ...state,
    login: overrides.login ?? vi.fn().mockResolvedValue({}),
    loginWithCode: overrides.loginWithCode ?? vi.fn().mockResolvedValue({}),
    loginWithPasskey: overrides.loginWithPasskey ?? vi.fn().mockResolvedValue({}),
    loginWithSocialTokens: overrides.loginWithSocialTokens ?? vi.fn().mockResolvedValue(undefined),
    logout: overrides.logout ?? vi.fn(),
    refreshUser: overrides.refreshUser ?? vi.fn().mockResolvedValue(undefined),
    switchTeam: overrides.switchTeam ?? vi.fn(),
  }
}

interface MockAuthProviderProps {
  children: ReactNode
  value?: Partial<AuthContextType>
}

export function MockAuthProvider({ children, value = {} }: MockAuthProviderProps) {
  const ctx = createMockAuthMethods(value)
  return <MockAuthContext.Provider value={ctx}>{children}</MockAuthContext.Provider>
}

/**
 * Drop-in replacement for `useAuth()` in tests.
 * Components that call `useAuth()` will need the mock module — see
 * `src/test/render.tsx` which mocks `@/contexts/auth.context` automatically.
 */
export function useMockAuth(): AuthContextType {
  const context = useContext(MockAuthContext)
  if (!context) {
    throw new Error('useMockAuth must be used within a MockAuthProvider')
  }
  return context
}

// Re-export context for vi.mock usage
export { MockAuthContext }

// ---------------------------------------------------------------------------
// SSE Context
// ---------------------------------------------------------------------------

interface SSEContextType {
  isConnected: boolean
}

const MockSSEContext = createContext<SSEContextType | null>(null)

interface MockSSEProviderProps {
  children: ReactNode
  value?: Partial<SSEContextType>
}

export function MockSSEProvider({ children, value = {} }: MockSSEProviderProps) {
  const ctx: SSEContextType = {
    isConnected: value.isConnected ?? false,
  }
  return <MockSSEContext.Provider value={ctx}>{children}</MockSSEContext.Provider>
}

export function useMockSSE(): SSEContextType {
  const context = useContext(MockSSEContext)
  if (!context) {
    throw new Error('useMockSSE must be used within a MockSSEProvider')
  }
  return context
}

export { MockSSEContext }


// ---------------------------------------------------------------------------
// Sudo Context
// ---------------------------------------------------------------------------

interface SudoContextType {
  requestSudo: () => Promise<boolean>
}

const MockSudoContext = createContext<SudoContextType | null>(null)

interface MockSudoProviderProps {
  children: ReactNode
  value?: Partial<SudoContextType>
}

export function MockSudoProvider({ children, value = {} }: MockSudoProviderProps) {
  const ctx: SudoContextType = {
    requestSudo: value.requestSudo ?? vi.fn().mockResolvedValue(true),
  }
  return <MockSudoContext.Provider value={ctx}>{children}</MockSudoContext.Provider>
}

export function useMockSudo(): SudoContextType {
  const context = useContext(MockSudoContext)
  if (!context) {
    throw new Error('useMockSudo must be used within a MockSudoProvider')
  }
  return context
}

export { MockSudoContext }
