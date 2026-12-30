import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KbLayout } from '../KbLayout'
import { useKbDialogs } from '../dialog-store'
import type { KbResolveState } from '../useKbResolve'
import { FULL_CAPS, kbWrapper, makeKbPage, makeKbSpace, makeKbTree, makeKbTreeNode } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar

function stubMedia(mdUp: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('min-width: 768px') ? mdUp : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia
}

const ready = (over: Partial<KbResolveState> = {}): KbResolveState => ({
  status: 'ready',
  error: null,
  refetch: () => {},
  spaceKey: 'ALY',
  page: makeKbPage(),
  capabilities: FULL_CAPS,
  canonicalPath: '/kb/ALY/intro-abcdefghij',
  ...over,
})

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>
}
function OpenDialog() {
  const { show, request } = useKbDialogs()
  return (
    <>
      <button onClick={() => show({ kind: 'shortcuts' })}>probe-open</button>
      <output data-testid="request">{request?.kind ?? 'none'}</output>
    </>
  )
}

function setup(state: KbResolveState, extra: { rail?: boolean; dialogs?: boolean; at?: string } = {}) {
  const Wrapper = kbWrapper(extra.at ?? '/kb/ALY/intro-abcdefghij')
  return render(
    <Wrapper>
      <ConfirmProvider>
        <KbLayout
          state={state}
          rail={extra.rail ? <aside aria-label="rail-slot">rail</aside> : undefined}
          dialogs={extra.dialogs ? <p>dialog-host-slot</p> : undefined}
        >
          <article>page-body</article>
          <OpenDialog />
        </KbLayout>
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
}

let restoreViewport: () => void
const originalMatchMedia = window.matchMedia
beforeAll(() => {
  restoreViewport = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restoreViewport()
  window.matchMedia = originalMatchMedia
})
beforeEach(() => {
  localStorage.clear()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue([makeKbSpace()])
  svc.tree.mockReset().mockResolvedValue(makeKbTree([makeKbTreeNode('a')]))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
})
afterEach(() => vi.clearAllMocks())

describe('KbLayout (AC-01)', () => {
  it('at md and above shows the sidebar next to the main region, no drawer button', async () => {
    stubMedia(true)
    setup(ready())
    const aside = await screen.findByRole('complementary', { name: kbStrings.shell.sidebarLabel })
    await within(aside).findByRole('treeitem', { name: 'A' })
    const main = screen.getByRole('region', { name: kbStrings.shell.mainLabel })
    expect(within(main).getByText('page-body')).toBeInTheDocument()
    expect(main.tagName).toBe('SECTION')
    expect(screen.queryAllByRole('main')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: t.openDrawer })).not.toBeInTheDocument()
  })

  it('below md there is no drawer and no menu button: the page is the main content', async () => {
    stubMedia(false)
    setup(ready())
    expect(within(screen.getByRole('region', { name: kbStrings.shell.mainLabel })).getByText('page-body')).toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: kbStrings.shell.sidebarLabel })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: t.openDrawer })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('treeitem')).not.toBeInTheDocument()
  })

  it.each(['/kb/search', '/kb/trash/ALY'])(
    'below md %s keeps a way back to the knowledge base root',
    async (at) => {
      stubMedia(false)
      setup(ready(), { at })
      const back = screen.getByRole('link', { name: kbStrings.shell.menuLabel })
      expect(back).toHaveAttribute('href', '/kb')
      expect(back).toHaveClass('min-h-ay-52')
      fireEvent.click(back)
      expect(screen.getByTestId('path')).toHaveTextContent(/^\/kb$/)
    },
  )

  it.each(['/kb', '/kb/ALY', '/kb/ALY/intro-abcdefghij'])('below md %s renders no back link: the phone screens are the navigation', async (at) => {
    stubMedia(false)
    setup(ready(), { at })
    expect(screen.queryByTestId('kb-back-link')).not.toBeInTheDocument()
  })

  it('at md and above no back link is added to the search route', async () => {
    stubMedia(true)
    setup(ready(), { at: '/kb/search' })
    await screen.findByRole('complementary', { name: kbStrings.shell.sidebarLabel })
    expect(screen.queryByTestId('kb-back-link')).not.toBeInTheDocument()
  })

  it('keeps the sidebar visible and shows not-found in the main region', async () => {
    stubMedia(true)
    setup(ready({ status: 'not-found', page: null, capabilities: { read: false, write: false, delete: false } }))
    const aside = await screen.findByRole('complementary', { name: kbStrings.shell.sidebarLabel })
    expect(aside).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: kbStrings.shell.mainLabel })).getByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
    expect(screen.queryByText('page-body')).not.toBeInTheDocument()
  })

  it('shows a retryable error in the main region while the sidebar stays', async () => {
    stubMedia(true)
    setup(ready({ status: 'error', page: null, error: new Error('x') }))
    await screen.findByRole('complementary', { name: kbStrings.shell.sidebarLabel })
    expect(await within(screen.getByRole('region', { name: kbStrings.shell.mainLabel })).findByRole('alert')).toBeInTheDocument()
  })

  it('mounts the rail and dialog slots, and provides the dialog store to children', async () => {
    stubMedia(true)
    setup(ready(), { rail: true, dialogs: true })
    expect(await screen.findByRole('complementary', { name: 'rail-slot' })).toBeInTheDocument()
    expect(screen.getByText('dialog-host-slot')).toBeInTheDocument()
    expect(screen.getByTestId('request')).toHaveTextContent('none')
    await userEvent.click(screen.getByRole('button', { name: 'probe-open' }))
    expect(screen.getByTestId('request')).toHaveTextContent('shortcuts')
  })

  it('records the open page as recent below md, where no pane is mounted', async () => {
    stubMedia(false)
    setup(ready())
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1') ?? '[]')).toEqual(['abcdefghij']),
    )
  })

  it('mounts the same-origin referrer policy while a KB location is shown', async () => {
    stubMedia(true)
    setup(ready({ status: 'not-found', page: null }))
    await screen.findByText(kbStrings.shell.notFoundTitle)
    expect(document.head.querySelectorAll('meta[name="referrer"]')).toHaveLength(1)
  })
})
