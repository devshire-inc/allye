import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KbPage } from '../KbPage'
import { KbPageContextProvider } from '../kb-page-context'
import { KbRailProvider, useKbRail } from '../kb-rail-context'
import { kbPageWrapper, makeKbPage, makeKbTree, makeQueryClient } from './harness'

// ALY-73.11 integration: the rail toggle in the page header and the dock "Links" action (below lg).

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { tree: vi.fn(), presence: vi.fn(), getPage: vi.fn(), search: vi.fn() } }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: () => <div data-testid="viewer" />,
  Editor: () => <div data-testid="editor" />,
}))

const svc = vi.mocked(kbService)
const originalMatchMedia = window.matchMedia
const r = kbStrings.rail

function stubMedia(lg: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('1024px') ? lg : query.includes('768px'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia
}

function SheetState() {
  return <output data-testid="sheet">{String(useKbRail().sheetOpen)}</output>
}

function setup() {
  const page = makeKbPage({ capabilities: { read: true, write: false, delete: false } })
  const Wrapper = kbPageWrapper(page, makeQueryClient())
  render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={false}>
        <KbRailProvider>
          <KbPage />
          <SheetState />
        </KbRailProvider>
      </KbPageContextProvider>
    </Wrapper>,
  )
}

beforeEach(() => {
  localStorage.clear()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockResolvedValue(makeKbTree([]))
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  vi.clearAllMocks()
})

describe('KbPage rail integration (ALY-73.11)', () => {
  it('below lg the dock has a Links action that opens the rail sheet, and the header has no toggle', async () => {
    stubMedia(false)
    setup()
    expect(screen.getByTestId('sheet')).toHaveTextContent('false')
    expect(screen.queryByRole('button', { name: r.hide })).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(r.tabs.links) }))
    expect(screen.getByTestId('sheet')).toHaveTextContent('true')
  })

  it('on desktop the header carries the rail toggle and the dock has no Links action', async () => {
    stubMedia(true)
    setup()
    const toggle = await screen.findByRole('button', { name: r.hide })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(toggle)
    expect(screen.getByRole('button', { name: r.show })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('button', { name: new RegExp(`^${r.tabs.links}`) })).toBeNull()
  })
})
