import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { CommandPalette } from '@v2/shell/CommandPalette'
import { paletteStore } from '@v2/shell/palette-store'
import { kbService } from '@/services/kb.service'
import type { KbSearchHit } from '@/types/kb.types'
import { KbSearch } from '../KbSearch'

// BR-07 / D-02 / AC-06: the global v2 palette is the only quick switcher on the KB search page.
const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.value, useOptionalAuth: () => auth.value }))
vi.mock('@/hooks/use-projects', () => ({ useProjects: () => ({ data: [] }) }))
vi.mock('@/hooks/use-specs', () => ({ useSpecs: () => ({ data: [] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { search: vi.fn(), getPage: vi.fn() } }
})

const search = vi.mocked(kbService.search)
const hit = {
  id: 'h1',
  short_id: 'abcdefghij',
  url_path: '/kb/ALY/release-notes-abcdefghij',
  space_kind: 'project',
  space_key: 'ALY',
  title: 'Release notes',
  stale: false,
  breadcrumb: 'ALY > Docs',
  heading_path: [],
  snippet: '',
  rank: 1,
  mode: 'fts',
} as KbSearchHit

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/kb/search?q=release']}>
        <CommandPalette />
        <Routes>
          <Route path="/kb/search" element={<KbSearch spaceParam={null} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  paletteStore.reset()
  auth.value = { ...roleAuth('admin'), user: { id: 'u1' }, tenant: { id: 't1' }, currentTeamId: 'team-a' }
  search.mockResolvedValue([hit])
  vi.stubEnv('VITE_KB_WEB_ORIGIN', 'https://app.example/hq')
})
afterEach(() => vi.unstubAllEnvs())

describe('KB search page with the global palette', () => {
  it('Cmd/Ctrl+K typed inside the page input opens the ONE v2 palette (the page does not swallow it)', async () => {
    mount()
    await screen.findByRole('list', { name: 'Search results' })
    for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
      fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search query' }), { key: 'k', ...mod })
      await waitFor(() => expect(paletteStore.getState().open).toBe(true))
      expect(screen.getAllByRole('combobox')).toHaveLength(1)
      act(() => paletteStore.getState().close())
    }
  })

  it('the palette KB section uses the same service and params shape as the page, and Cmd/Ctrl+Enter opens a new tab', async () => {
    const winOpen = vi.spyOn(window, 'open').mockReturnValue(null)
    mount()
    await screen.findByRole('list', { name: 'Search results' })
    expect(search).toHaveBeenCalledWith({ q: 'release', include_personal: true, limit: 20 })
    search.mockClear()
    act(() => paletteStore.openPalette())
    await userEvent.type(screen.getByRole('combobox'), 'release')
    const group = await screen.findByRole('group', { name: 'NOTES' })
    await waitFor(() => expect(within(group).getAllByRole('option')).toHaveLength(1))
    // Same service method and base params; only the page size differs (palette 10, page 20).
    expect(search).toHaveBeenCalledWith({ q: 'release', include_personal: true, limit: 10 })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', ctrlKey: true })
    expect(winOpen).toHaveBeenCalledWith(
      'https://app.example/hq/kb/ALY/release-notes-abcdefghij',
      '_blank',
      'noopener,noreferrer',
    )
    winOpen.mockRestore()
  })

  it('the v1 KB quick switcher is not mounted: one palette, no v1 dialog, and no v2 source imports it', async () => {
    mount()
    await screen.findByRole('list', { name: 'Search results' })
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    await waitFor(() => expect(paletteStore.getState().open).toBe(true))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.queryByText('Quick switcher')).not.toBeInTheDocument()

    const sources = import.meta.glob('/src/v2/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
    const offenders = Object.entries(sources)
      .filter(([file]) => !/__tests__|\.test\.|\/testing\//.test(file))
      .filter(([, code]) => /from\s+['"]@\/components\/kb\/KbCommandPalette['"]/.test(code))
      .map(([file]) => file)
    expect(offenders).toEqual([])
  })
})
