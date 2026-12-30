import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { ReactNode } from 'react'

// Mock dependencies before importing the module under test
vi.mock('@/services/api', () => ({
  default: {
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
  setOnSudoRequiredCallback: vi.fn(),
}))

vi.mock('@/components/auth/SudoVerifyDialog', () => ({
  SudoVerifyDialog: ({ open, onSuccess, onCancel }: {
    open: boolean
    onSuccess: () => void
    onCancel: () => void
  }) => {
    // Expose handlers for testing via data attributes
    if (!open) return null
    return (
      <div data-testid="sudo-dialog">
        <button data-testid="sudo-success" onClick={onSuccess}>Verify</button>
        <button data-testid="sudo-cancel" onClick={onCancel}>Cancel</button>
      </div>
    )
  },
}))

import { SudoProvider, useSudo } from '@/contexts/sudo.context'
import { setOnSudoRequiredCallback } from '@/services/api'

function wrapper({ children }: { children: ReactNode }) {
  return <SudoProvider>{children}</SudoProvider>
}

describe('SudoContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useSudo outside provider', () => {
    it('throws when used outside SudoProvider', () => {
      expect(() => {
        renderHook(() => useSudo())
      }).toThrow('useSudo must be used within SudoProvider')
    })
  })

  describe('provider', () => {
    it('renders children without crashing', () => {
      const { result } = renderHook(() => useSudo(), { wrapper })
      expect(result.current).toBeDefined()
      expect(typeof result.current.requestSudo).toBe('function')
    })

    it('registers the sudo callback on mount', () => {
      renderHook(() => useSudo(), { wrapper })
      expect(setOnSudoRequiredCallback).toHaveBeenCalledWith(expect.any(Function))
    })
  })

  describe('requestSudo', () => {
    it('returns a promise', () => {
      const { result } = renderHook(() => useSudo(), { wrapper })

      let promise: Promise<boolean> | undefined
      act(() => {
        promise = result.current.requestSudo()
      })

      expect(promise).toBeInstanceOf(Promise)
    })
  })
})
