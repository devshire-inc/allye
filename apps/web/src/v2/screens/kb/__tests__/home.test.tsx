import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbSpace } from '@/types/kb.types'
import { KbHome } from '../KbHome'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { kbHomeStrings } from '../kb-home-state'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbSpace, makeKbTree, makeKbTreeNode } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar

const SPACES: KbSpace[] = [
  makeKbSpace({ id: 's-co', space_kind: 'company', key: '_company', name: null, project_id: null, project_key: null }),
  makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye' }),
  makeKbSpace({ id: 's-sec', key: 'SECRET', name: 'Hidden', capabilities: { read: false, write: false, delete: false } }),
  makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null }),
]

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

function Dialog() {
  const { request } = useKbDialogs()
  return <output data-testid="dialog">{JSON.stringify(request)}</output>
}

function setup(spaceParam: string | null = null, caps: KbCapabilities = FULL_CAPS, path = '/kb') {
  svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a')], caps)))
  const Wrapper = kbWrapper(path)
  return render(
    <Wrapper>
      <KbDialogProvider>
        <KbHome spaceParam={spaceParam} />
        <Dialog />
      </KbDialogProvider>
    </Wrapper>,
  )
}

beforeEach(() => {
  localStorage.clear()
  stubMedia(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(SPACES)
  svc.tree.mockReset()
  svc.getPage.mockReset()
})
afterEach(() => vi.clearAllMocks())

const spaceRegion = () => screen.findByRole('region', { name: kbHomeStrings.spaces })

describe('KbHome spaces (AC-01)', () => {
  it('shows one card per readable space linking to its landing; unreadable spaces are absent', async () => {
    setup()
    const region = await spaceRegion()
    const links = within(region).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/kb/_company', '/kb/ALY', '/kb/~me'])
    expect(within(region).getByRole('link', { name: kbHomeStrings.spaceCard('Allye') })).toBeInTheDocument()
    expect(within(region).queryByText('Hidden')).toBeNull()
    expect(within(region).getByText(kbStrings.sidebar.company)).toBeInTheDocument()
  })

  it('shows a skeleton while spaces load and a retryable coded error with the server detail once', async () => {
    svc.spaces.mockReturnValueOnce(new Promise(() => {}))
    const loading = setup()
    expect(await screen.findByRole('status', { name: kbStrings.shell.loading })).toBeInTheDocument()
    loading.unmount()

    svc.spaces.mockRejectedValueOnce(kbCodedError('Detail from server 77', 429, 'KB_LIMIT_EXCEEDED'))
    setup()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getAllByText(/Detail from server 77/)).toHaveLength(1)
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_LIMIT_EXCEEDED)
    svc.spaces.mockResolvedValue(SPACES)
    await userEvent.click(within(alert).getByRole('button', { name: /try again|retry/i }))
    await spaceRegion()
  })
})

describe('KbHome pick up where you left off', () => {
  it('lists recents and favourites by title with canonical links and the space label', async () => {
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['klmnopqrst']))
    svc.getPage.mockImplementation((id: string) =>
      Promise.resolve(
        id === 'abcdefghij'
          ? makeKbPage({ short_id: 'abcdefghij', title: 'Fav page', url_path: '/kb/ALY/fav-page-abcdefghij' })
          : makeKbPage({ short_id: 'klmnopqrst', title: 'Recent page', url_path: '/kb/_company/recent-page-klmnopqrst' }),
      ),
    )
    setup()
    const recent = await screen.findByRole('region', { name: kbHomeStrings.pickUp })
    expect(await within(recent).findByRole('link', { name: /Recent page/ })).toHaveAttribute(
      'href',
      '/kb/_company/recent-page-klmnopqrst',
    )
    expect(within(recent).getByText(kbStrings.shell.spaceCompany)).toBeInTheDocument()
    const fav = screen.getByRole('region', { name: kbHomeStrings.favourites })
    expect(await within(fav).findByRole('link', { name: /Fav page/ })).toHaveAttribute('href', '/kb/ALY/fav-page-abcdefghij')
  })

  it('shows an empty hint without recents and hides the favourites section without favourites', async () => {
    setup()
    expect(await screen.findByText(kbHomeStrings.pickUpEmpty)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: kbHomeStrings.favourites })).toBeNull()
  })

  it('skips a stale id (404 is forgotten, 403 stays stored but is not shown)', async () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij', 'klmnopqrst', 'zzzzzzzzzz']))
    svc.getPage.mockImplementation((id: string) =>
      id === 'abcdefghij'
        ? Promise.reject(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
        : id === 'klmnopqrst'
          ? Promise.reject(kbCodedError('forbidden', 403, 'KB_FORBIDDEN'))
          : Promise.resolve(makeKbPage({ short_id: 'zzzzzzzzzz', title: 'Alive', url_path: '/kb/ALY/alive-zzzzzzzzzz' })),
    )
    setup()
    await screen.findByRole('link', { name: /Alive/ })
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1') ?? '[]')).toEqual(['klmnopqrst', 'zzzzzzzzzz']),
    )
    const region = screen.getByRole('region', { name: kbHomeStrings.pickUp })
    expect(within(region).getAllByRole('link')).toHaveLength(1)
  })

  it('hides and forgets entries of trashed pages (200 with deleted_at, 404) in recents and favourites without an error state', async () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij', 'klmnopqrst', 'zzzzzzzzzz']))
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['abcdefghij', 'klmnopqrst', 'zzzzzzzzzz']))
    svc.getPage.mockImplementation((id: string) =>
      id === 'abcdefghij'
        ? Promise.resolve(makeKbPage({ short_id: 'abcdefghij', title: 'Trashed', deleted_at: '2026-10-02T00:00:00Z' }))
        : id === 'klmnopqrst'
          ? Promise.reject(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
          : Promise.resolve(makeKbPage({ short_id: 'zzzzzzzzzz', title: 'Alive', url_path: '/kb/ALY/alive-zzzzzzzzzz' })),
    )
    setup()
    await screen.findAllByRole('link', { name: /Alive/ })
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1') ?? '[]')).toEqual(['zzzzzzzzzz'])
      expect(JSON.parse(localStorage.getItem('allye:kb:favourites:t1:u1') ?? '[]')).toEqual(['zzzzzzzzzz'])
    })
    expect(screen.queryByText('Trashed')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getAllByRole('link', { name: /Alive/ })).toHaveLength(2)
  })

  it('drops a page whose url_path is not a kb path (no link)', async () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij']))
    svc.getPage.mockResolvedValue(makeKbPage({ title: 'Evil', url_path: 'https://evil.test/x' }))
    setup()
    const region = await screen.findByRole('region', { name: kbHomeStrings.pickUp })
    await within(region).findByText('Evil')
    expect(within(region).queryByRole('link')).toBeNull()
  })
})

describe('KbHome root overview has no create entry (ALY-253 F26, AC-21)', () => {
  it.each([null, 'ALY'])('the root overview offers no New page, Templates or Trash entry (?space= %s)', async (spaceParam) => {
    setup(spaceParam)
    await spaceRegion()
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link', { name: t.trashLabel })).toBeNull()
    expect(screen.queryByRole('link', { name: t.searchLabel })).toBeNull()
  })

  it('an unknown or unreadable ?space= renders the same not-found view', async () => {
    const missing = setup('NOPE')
    await screen.findByText(kbStrings.shell.notFoundTitle)
    const missingHtml = missing.container.innerHTML
    missing.unmount()
    const hidden = setup('SECRET')
    await screen.findByText(kbStrings.shell.notFoundTitle)
    expect(hidden.container.innerHTML).toBe(missingHtml)
  })
})

describe('KbHome eyebrow and grid', () => {
  it('shows the "$ kb /" eyebrow without a team name and the page grid on desktop', async () => {
    auth.current = { ...auth.current, team: { id: 'tm', name: 'Acme Dev' } }
    const { container } = setup()
    await screen.findByRole('heading', { level: 1 })
    expect(screen.getByText('$ kb /')).toBeInTheDocument()
    expect(screen.queryByText(/acme/i)).toBeNull()
    expect(container.querySelector('[data-tone="b"]')).not.toBeNull()
  })

  it('renders the desktop heading at md and above', async () => {
    setup()
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(`${kbHomeStrings.overview.rootTitle}_`)
  })
})

describe('KbHome root overview composition (ALY-253 AC-24, F22, D-21)', () => {
  it('shows the eyebrow, the kb_ title and the description, then the space cards, then Continue, in that order', async () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij']))
    svc.getPage.mockResolvedValue(makeKbPage({ title: 'Resume me', url_path: '/kb/ALY/resume-me-abcdefghij' }))
    setup('ALY')
    const spaces = await spaceRegion()
    const eyebrow = screen.getByText('$ kb /')
    const heading = screen.getByRole('heading', { level: 1 })
    const description = screen.getByText(kbHomeStrings.overview.rootDescription)
    const pickUp = await screen.findByRole('region', { name: kbHomeStrings.pickUp })
    await within(pickUp).findByRole('link', { name: /Resume me/ })
    const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(follows(eyebrow, heading)).toBe(true)
    expect(follows(heading, description)).toBe(true)
    expect(follows(description, spaces)).toBe(true)
    expect(follows(spaces, pickUp)).toBe(true)
    expect(within(spaces).getAllByRole('link')).toHaveLength(3)
  })

  it('renders hostile titles of Continue and favourites as text, never as markup', async () => {
    const hostile = '<img src=x onerror=alert(1)><b>boom</b>'
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['abcdefghij']))
    svc.getPage.mockResolvedValue(makeKbPage({ title: hostile, url_path: '/kb/ALY/x-abcdefghij' }))
    const { container } = setup()
    await screen.findByRole('region', { name: kbHomeStrings.favourites })
    expect(await screen.findAllByText(hostile)).toHaveLength(2)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
  })

})
