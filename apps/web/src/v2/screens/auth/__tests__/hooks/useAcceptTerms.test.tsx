import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ accept: vi.fn(), navigate: vi.fn(), logout: vi.fn(), refreshProfile: vi.fn() }))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/lib/api/legal', () => ({ acceptTerms: mocks.accept, getLegalVersions: vi.fn() }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({ logout: mocks.logout, refreshProfile: mocks.refreshProfile }),
}))

import { useAcceptTerms } from '../../hooks/use-accept-terms'

const V = { terms: 't1', privacy: 'p1' }
const wrapper = ({ children }: PropsWithChildren) => createElement(MemoryRouter, { initialEntries: ['/accept-terms'] }, children)
const legal = (over = {}) => ({ versions: V, status: 'ready' as const, refetch: vi.fn().mockResolvedValue(undefined), ...over })

describe('useAcceptTerms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.accept.mockResolvedValue({ termsAcceptanceRequired: false })
    mocks.refreshProfile.mockResolvedValue(undefined)
  })

  it('cannot submit until ticked with ready versions', () => {
    const { result } = renderHook(() => useAcceptTerms(legal()), { wrapper })
    expect(result.current.canSubmit).toBe(false)
    act(() => result.current.setChecked(true))
    expect(result.current.canSubmit).toBe(true)
  })

  it('does not submit when unticked or while versions are not ready', async () => {
    const { result } = renderHook(() => useAcceptTerms(legal({ versions: null, status: 'loading' })), { wrapper })
    act(() => result.current.setChecked(true))
    await act(() => result.current.submit())
    expect(mocks.accept).not.toHaveBeenCalled()
  })

  it('unticks when the versions change', () => {
    const { result, rerender } = renderHook((p: ReturnType<typeof legal>) => useAcceptTerms(p), {
      wrapper,
      initialProps: legal(),
    })
    act(() => result.current.setChecked(true))
    expect(result.current.checked).toBe(true)
    rerender(legal({ versions: { terms: 't2', privacy: 'p1' } }))
    expect(result.current.checked).toBe(false)
  })

  it('submits the shown versions once under concurrent calls', async () => {
    let release: () => void = () => {}
    mocks.accept.mockImplementationOnce(() => new Promise((r) => (release = () => r({ termsAcceptanceRequired: false }))))
    const { result } = renderHook(() => useAcceptTerms(legal()), { wrapper })
    act(() => result.current.setChecked(true))
    act(() => {
      void result.current.submit()
      void result.current.submit()
    })
    expect(mocks.accept).toHaveBeenCalledTimes(1)
    expect(mocks.accept).toHaveBeenCalledWith(V)
    release()
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true }))
    await waitFor(() => expect(result.current.submitting).toBe(false))
  })

  it('signOut logs out to /login', () => {
    const { result } = renderHook(() => useAcceptTerms(legal()), { wrapper })
    result.current.signOut()
    expect(mocks.logout).toHaveBeenCalledWith('/login')
  })
})
