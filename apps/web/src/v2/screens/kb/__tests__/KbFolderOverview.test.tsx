import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import type { KbCapabilities, KbSpace, KbTreeNode } from '@/types/kb.types'
import { KbGroupRouter, type KbPages } from '../KbGroupRouter'
import { KbHome } from '../KbHome'
import { KbSpaceHome } from '../KbSpaceHome'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { kbHomeStrings } from '../kb-home-state'
import { kbExpansion } from '../kb-pane-state'
import { FULL_CAPS, makeKbSpace, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

// ALY-253.4 (AC-07, AC-09, AC-21, AC-24, AC-25, AC-27, AC-29; F22-F28): the root, space and folder overviews,
// reached through the KB routes `/kb`, `/kb/:space` and `/kb/:space?level=<short id>`.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), spaceActivity: vi.fn() } }
})

const svc = vi.mocked(kbService)
const o = kbHomeStrings.overview
const READ_ONLY: KbCapabilities = { read: true, write: false, delete: false }

const SPACES: KbSpace[] = [
  makeKbSpace({ id: 's-co', space_kind: 'company', key: '_company', name: null, project_id: null, project_key: null }),
  makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye' }),
  makeKbSpace({ id: 's-demo', key: 'DEMO', name: 'Demo', project_id: 'p-demo', project_key: 'DEMO' }),
  makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null }),
]

/** Allye: README (page), Decisions (folder: D1 page, Sub folder with Deep), Architecture (folder: A1). */
function allyeNodes(): KbTreeNode[] {
  return [
    makeKbTreeNode('readme', { title: 'README', position: 'a', updated_at: '2026-10-01T00:00:00Z' }),
    makeKbTreeNode('decisions', { title: 'Decisions', position: 'b', has_children: true }),
    makeKbTreeNode('arch', { title: 'Architecture', position: 'c', has_children: true }),
    makeKbTreeNode('d1', { title: 'D1', parent_id: 'decisions', position: 'a', updated_at: '2026-10-03T00:00:00Z' }),
    makeKbTreeNode('sub', { title: 'Sub', parent_id: 'decisions', position: 'b', has_children: true }),
    makeKbTreeNode('deep', { title: 'Deep', parent_id: 'sub', position: 'a' }),
    makeKbTreeNode('a1', { title: 'A1', parent_id: 'arch', position: 'a' }),
  ]
}

function answerTrees(caps: Partial<Record<string, KbCapabilities>> = {}) {
  svc.tree.mockImplementation(async (key: string) => {
    if (key === 'ALY') return makeKbTree(allyeNodes(), caps.ALY ?? FULL_CAPS)
    if (key === 'DEMO') return makeKbTree([makeKbTreeNode('demo')], caps.DEMO ?? READ_ONLY)
    if (key === '~me') return makeKbTree([makeKbTreeNode('mine', { url_path: '/kb/~me/mine-minexxxxxx', space_kind: 'personal' })])
    return makeKbTree([], caps[key] ?? FULL_CAPS)
  })
}

const stub = (label: string) =>
  function Stub() {
    return <p>{label}</p>
  }
const PAGES: KbPages = {
  home: KbHome,
  search: stub('search'),
  trash: stub('trash'),
  space: KbSpaceHome,
  page: ({ spaceKey, slugAndShortId }) => <p>{`page ${spaceKey} ${slugAndShortId}`}</p>,
}

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

function Dialog() {
  const { request } = useKbDialogs()
  return <output data-testid="dialog">{JSON.stringify(request)}</output>
}

function at(entry: string | { pathname: string; state: unknown }) {
  return render(
    <QueryClientProvider client={makeQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <KbDialogProvider>
          <Routes>
            <Route path="*" element={<KbGroupRouter pages={PAGES} />} />
          </Routes>
          <Dialog />
        </KbDialogProvider>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const where = () => screen.getByTestId('where').textContent
const cardsOf = (region: HTMLElement) => Array.from(region.querySelectorAll<HTMLElement>('ul > li > a'))
const inside = (title: string) => screen.findByRole('region', { name: o.insideLabel(title) })

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-04T00:00:00Z'))
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' }, team: { id: 'tm', name: 'Acme Dev' } }
  svc.spaces.mockReset().mockResolvedValue(SPACES)
  svc.tree.mockReset()
  svc.getPage.mockReset()
  svc.spaceActivity.mockReset().mockRejectedValue(new Error('no activity'))
  answerTrees()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('root overview at /kb (AC-24, AC-29, F22, F27)', () => {
  it('shows the kb_ heading, SPACES · n cards in group order, then the Pinned and Recent sections; no team name', async () => {
    at('/kb')
    const spaces = await screen.findByRole('region', { name: kbHomeStrings.spaces })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^kb_$/)
    expect(within(spaces).getByText(o.spacesCount(4))).toBeInTheDocument()
    const cards = cardsOf(spaces)
    expect(cards.map((c) => c.getAttribute('href'))).toEqual(['/kb/_company', '/kb/ALY', '/kb/DEMO', '/kb/~me'])
    expect(cards[1]).toHaveAccessibleName(kbHomeStrings.spaceCard('Allye'))
    const recent = screen.getByRole('region', { name: kbHomeStrings.pickUp })
    expect(spaces.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText(/acme/i)).toBeNull()
    expect(screen.queryByRole('button', { name: o.newPage })).toBeNull()
  })

  it('a space card shows the BR-12 tile, the summary with the page count and the direct-children count', async () => {
    at('/kb')
    const spaces = await screen.findByRole('region', { name: kbHomeStrings.spaces })
    const [company, allye, demo, personal] = cardsOf(spaces)
    await waitFor(() => expect(within(allye).getByText('project · 7 pages')).toBeInTheDocument())
    expect(allye.querySelector('[data-kb-tile]')).toHaveTextContent('ALY')
    expect(within(allye).getByText('3')).toBeInTheDocument()
    expect(company.querySelector('[data-kb-tile="company"]')).toHaveTextContent('CO')
    expect(personal.querySelector('[data-kb-tile="personal"]')).toHaveTextContent('ME')
    expect(within(personal).getByRole('img', { name: o.private })).toBeInTheDocument()
    await waitFor(() => expect(within(demo).getByText('project · read only · 1 page')).toBeInTheDocument())
    expect(within(demo).getByRole('img', { name: o.readOnly })).toBeInTheDocument()
    // Every listed tree once, nothing else.
    expect(svc.tree.mock.calls.map((c) => c[0]).sort()).toEqual(['ALY', 'DEMO', '_company', '~me'])
  })

  it('a space card click expands that space and opens its overview (AC-24)', async () => {
    const expand = vi.spyOn(kbExpansion, 'expand')
    at('/kb')
    const spaces = await screen.findByRole('region', { name: kbHomeStrings.spaces })
    await userEvent.click(within(spaces).getByRole('link', { name: kbHomeStrings.spaceCard('Allye') }))
    expect(expand).toHaveBeenCalledWith('ALY', ['space:ALY'])
    expect(where()).toBe('/kb/ALY')
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/^Allye_$/)
  })

  it.each([
    ['recent', kbHomeStrings.pickUp],
    ['pinned', kbHomeStrings.favourites],
  ])('the footer %s entry focuses that section of the root overview (AC-27)', async (focus, title) => {
    at({ pathname: '/kb', state: { kbHomeFocus: focus } })
    const region = await screen.findByRole('region', { name: title })
    const heading = within(region).getByRole('heading', { level: 2 })
    await waitFor(() => expect(heading).toHaveFocus())
  })
})

describe('space overview at /kb/:space (AC-07, AC-25, D-22)', () => {
  it('renders the eyebrow, the h1, the visibility pill, INSIDE · n with New page and the cards in tree order', async () => {
    at('/kb/ALY')
    const region = await inside('Allye')
    expect(screen.getByText('$ kb / allye')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Allye_$/)
    const pill = document.querySelector('[data-kb-visibility]')
    expect(pill).toHaveAttribute('data-kb-visibility', 'shared')
    expect(pill).toHaveTextContent('ALY members')
    expect(within(cardsOf(region)[0]).getByText('ALY members')).toBeInTheDocument()
    expect(within(region).getByText(o.insideCount(3))).toBeInTheDocument()
    const cards = cardsOf(region)
    expect(cards.map((c) => c.getAttribute('href'))).toEqual([
      '/kb/ALY/readme-readmexxxx',
      '/kb/ALY?level=decisionsx',
      '/kb/ALY?level=archxxxxxx',
    ])
    // Page card: its age; folder card: its direct-children count and a chevron.
    expect(within(cards[0]).getByText('3d')).toBeInTheDocument()
    expect(cards[0].querySelector('[data-glyph="docs"]')).not.toBeNull()
    expect(cards[0].querySelector('[data-glyph="chevronright"]')).toBeNull()
    expect(within(cards[1]).getByText('2')).toBeInTheDocument()
    expect(cards[1].querySelector('[data-glyph="folderopen"]')).not.toBeNull()
    expect(cards[1].querySelector('[data-glyph="chevronright"]')).not.toBeNull()
    expect(screen.queryByRole('link', { name: o.openPage })).toBeNull()
    expect(screen.getByTestId('kb-agent-line-slot')).toBeInTheDocument()
  })

  it('New page opens the create dialog at the space root', async () => {
    at('/kb/ALY')
    await inside('Allye')
    await userEvent.click(screen.getByRole('button', { name: o.newPage }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'create', spaceKey: 'ALY', parentId: null }))
  })

  it('Templates on a writable space overview opens the template dialog at the space root (standard structure, D-06)', async () => {
    at('/kb/ALY')
    await inside('Allye')
    await userEvent.click(screen.getByRole('button', { name: o.templates }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'template', spaceKey: 'ALY', parentId: null }))
  })

  it('a Personal overview shows the red "only you" pill', async () => {
    at('/kb/~me')
    await inside('Personal')
    expect(screen.getByText('$ kb / personal')).toBeInTheDocument()
    const pill = document.querySelector('[data-kb-visibility]')
    expect(pill).toHaveAttribute('data-kb-visibility', 'private')
    expect(pill).toHaveTextContent('only you')
    expect(pill).toHaveClass('text-ay-red')
  })

  it('a folder card click expands the folder and its ancestors and opens its overview (F28)', async () => {
    const expand = vi.spyOn(kbExpansion, 'expand')
    at('/kb/ALY')
    const region = await inside('Allye')
    await userEvent.click(cardsOf(region)[1])
    expect(expand).toHaveBeenCalledWith('ALY', ['space:ALY', 'decisions'])
    expect(where()).toBe('/kb/ALY?level=decisionsx')
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/^Decisions_$/)
  })
})

describe('folder overview at /kb/:space?level= (AC-09, AC-25, D-12)', () => {
  it('renders the folder path eyebrow, its h1, Open page to its own page and the cards of its children', async () => {
    at('/kb/ALY?level=decisionsx')
    const region = await inside('Decisions')
    expect(screen.getByText('$ kb / allye / decisions')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Decisions_$/)
    expect(screen.getByRole('link', { name: o.openPage })).toHaveAttribute('href', '/kb/ALY/decisions-decisionsx')
    expect(within(region).getByText(o.insideCount(2))).toBeInTheDocument()
    expect(cardsOf(region).map((c) => c.getAttribute('href'))).toEqual(['/kb/ALY/d1-d1xxxxxxxx', '/kb/ALY?level=subxxxxxxx'])
    expect(within(cardsOf(region)[0]).getByText('1d')).toBeInTheDocument()
    expect(screen.queryByTestId('kb-agent-line-slot')).toBeNull()
    expect(screen.queryByRole('button', { name: o.templates })).toBeNull()
  })

  it('a nested folder lists every folder of its path in the eyebrow', async () => {
    at('/kb/ALY?level=subxxxxxxx')
    await inside('Sub')
    expect(screen.getByText('$ kb / allye / decisions / sub')).toBeInTheDocument()
  })

  it('New page creates under the folder', async () => {
    at('/kb/ALY?level=decisionsx')
    await inside('Decisions')
    await userEvent.click(screen.getByRole('button', { name: o.newPage }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'create', spaceKey: 'ALY', parentId: 'decisions' }))
  })

  it('a page card click expands its ancestors and opens the page (F28)', async () => {
    const expand = vi.spyOn(kbExpansion, 'expand')
    at('/kb/ALY?level=decisionsx')
    const region = await inside('Decisions')
    await userEvent.click(cardsOf(region)[0])
    expect(expand).toHaveBeenCalledWith('ALY', ['space:ALY', 'decisions'])
    expect(where()).toBe('/kb/ALY/d1-d1xxxxxxxx')
    expect(screen.getByText('page ALY d1-d1xxxxxxxx')).toBeInTheDocument()
  })

  it('a nested folder card expands the whole path down to it', async () => {
    const expand = vi.spyOn(kbExpansion, 'expand')
    at('/kb/ALY?level=decisionsx')
    const region = await inside('Decisions')
    await userEvent.click(cardsOf(region)[1])
    expect(expand).toHaveBeenCalledWith('ALY', ['space:ALY', 'decisions', 'sub'])
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/^Sub_$/)
  })

  it.each([
    ['a page', 'readmexxxx'],
    ['an unknown id', 'zzzzzzzzzz'],
    ['a malformed value', 'not-a-short-id'],
  ])('?level= naming %s is the space overview', async (_label, level) => {
    at(`/kb/ALY?level=${level}`)
    await inside('Allye')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Allye_$/)
    expect(screen.queryByRole('link', { name: o.openPage })).toBeNull()
  })
})

describe('overviews of a read-only space (AC-21)', () => {
  it('hide New page on the space and folder overviews and show the lock; Open page stays', async () => {
    answerTrees({ ALY: READ_ONLY })
    const space = at('/kb/ALY')
    await inside('Allye')
    expect(screen.getByRole('img', { name: o.readOnly })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: o.newPage })).toBeNull()
    expect(screen.queryByRole('button', { name: o.templates })).toBeNull()
    space.unmount()

    at('/kb/ALY?level=decisionsx')
    await inside('Decisions')
    expect(screen.queryByRole('button', { name: o.newPage })).toBeNull()
    expect(screen.getByRole('link', { name: o.openPage })).toBeInTheDocument()
  })
})
