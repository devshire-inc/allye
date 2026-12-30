import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const setTheme = vi.fn()
const navigate = vi.fn()
const success = vi.fn()
vi.mock('@/hooks/use-theme', () => ({ useTheme: () => ({ theme: 'dark', setTheme }) }))
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}))
vi.mock('@v2/ui', () => ({ toast: { success: (m: string) => success(m) } }))

import { useLeaveGuard } from '@v2/patterns/document/use-leave-guard'
import { useContextMenuActions } from '../use-context-menu-actions'

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter>

beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  delete window.electronAPI
})

describe('useContextMenuActions', () => {
  it('lists the v1 items in order (web: no Open in browser)', () => {
    const { result } = renderHook(() => useContextMenuActions(), { wrapper })
    expect(result.current.map((i) => i.id)).toEqual([
      'back', 'forward', 'reload', 'dashboard', 'copy-link', 'theme',
    ])
    expect(result.current.map((i) => i.label).slice(0, 5)).toEqual([
      'Back', 'Forward', 'Reload', 'Dashboard', 'Copy page link',
    ])
  })

  it('navigates and themes', () => {
    const { result } = renderHook(() => useContextMenuActions(), { wrapper })
    const by = (id: string) => result.current.find((i) => i.id === id)!
    by('back').onSelect()
    expect(navigate).toHaveBeenCalledWith(-1)
    by('forward').onSelect()
    expect(navigate).toHaveBeenCalledWith(1)
    by('dashboard').onSelect()
    expect(navigate).toHaveBeenCalledWith('/')
    const kids = by('theme').children!
    expect(kids.map((k) => [k.label, k.checked])).toEqual([
      ['Light', false], ['Dark', true], ['System', false],
    ])
    kids[0].onSelect()
    expect(setTheme).toHaveBeenCalledWith('light')
  })

  it('copies the link with a toast', () => {
    const writeText = vi.fn()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { result } = renderHook(() => useContextMenuActions(), { wrapper })
    result.current.find((i) => i.id === 'copy-link')!.onSelect()
    expect(writeText).toHaveBeenCalledWith(window.location.href)
    expect(success).toHaveBeenCalledWith('Link copied!')
  })

  it('adds Open in browser on desktop', () => {
    window.electronAPI = { platform: 'linux' } as never
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { result } = renderHook(() => useContextMenuActions(), { wrapper })
    const item = result.current.find((i) => i.id === 'open-in-browser')!
    expect(item.label).toBe('Open in browser')
    item.onSelect()
    expect(open).toHaveBeenCalledWith(window.location.href, '_blank', 'noopener,noreferrer')
  })

  describe('leave guard (ALY-292.1, AC-01, AC-02)', () => {
    const dirtyHook = (confirm: () => Promise<boolean>, onDiscard?: () => void) =>
      renderHook(
        () => {
          useLeaveGuard(true, { confirm, onDiscard })
          return useContextMenuActions()
        },
        { wrapper },
      )

    it('Dashboard asks over a dirty Document and stays on cancel', async () => {
      const confirm = vi.fn().mockResolvedValue(false)
      const { result } = dirtyHook(confirm)
      result.current.find((i) => i.id === 'dashboard')!.onSelect()
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
      expect(navigate).not.toHaveBeenCalled()
    })

    it('Dashboard discards and navigates on confirm', async () => {
      const confirm = vi.fn().mockResolvedValue(true)
      const onDiscard = vi.fn()
      const { result } = dirtyHook(confirm, onDiscard)
      result.current.find((i) => i.id === 'dashboard')!.onSelect()
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'))
      expect(onDiscard).toHaveBeenCalledTimes(1)
    })

    it('Back and Forward stay unguarded (the popstate guard already covers them)', () => {
      const confirm = vi.fn().mockResolvedValue(false)
      const { result } = dirtyHook(confirm)
      result.current.find((i) => i.id === 'back')!.onSelect()
      result.current.find((i) => i.id === 'forward')!.onSelect()
      expect(navigate).toHaveBeenCalledWith(-1)
      expect(navigate).toHaveBeenCalledWith(1)
      expect(confirm).not.toHaveBeenCalled()
    })
  })
})
