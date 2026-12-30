import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import { shellStrings } from '@/lib/kb-strings/shell'
import type { KbSearchHit } from '@/types/kb.types'
import { KbSearch } from '../KbSearch'
import { highlightSegments, hitTarget, searchTerms } from '../kb-search-state'
import { kbHomeStrings } from '../kb-home-state'
import { kbPaneState } from '../kb-pane-state'
import { kbCodedError, kbWrapper, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

vi.mock('@/contexts/auth.context', () => {
  const value = { user: { id: 'u1' }, tenant: { id: 't1' } }
  return { useAuth: () => value, useOptionalAuth: () => value }
})
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { search: vi.fn(), spaces: vi.fn(), tree: vi.fn() } }
})

const search = vi.mocked(kbService.search)
const spaces = vi.mocked(kbService.spaces)
const tree = vi.mocked(kbService.tree)
const ts = kbHomeStrings.search
const t = kbStrings.search
const ID_A = 'abcdefghij'
const ID_B = 'bcdefghijk'

function hit(overrides: Partial<KbSearchHit> = {}): KbSearchHit {
  return {
    id: 'h1',
    short_id: ID_B,
    url_path: `/kb/ALY/guide-${ID_B}`,
    space_kind: 'project',
    space_key: 'ALY',
    title: 'Install guide',
    stale: false,
    breadcrumb: 'ALY > Guide',
    heading_path: ['Requirements'],
    snippet: 'How to install the app',
    rank: 1,
    mode: 'fts',
    ...overrides,
  } as KbSearchHit
}

const Where = () => {
  const location = useLocation()
  return <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>
}

const FOLDER = makeKbTreeNode('guide', { has_children: true })
const TREE = [FOLDER, makeKbTreeNode('intro', { parent_id: 'guide' }), makeKbTreeNode('ops')]
const FOLDER_ID = FOLDER.short_id

function renderSearch(path = '/kb/search?q=install') {
  const Wrapper = kbWrapper(path)
  return render(
    <Wrapper>
      <Routes>
        <Route path="/kb/search" element={<KbSearch spaceParam={null} />} />
        <Route path="*" element={<span>elsewhere</span>} />
      </Routes>
      <Where />
    </Wrapper>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  search.mockResolvedValue([hit()])
  spaces.mockResolvedValue(makeKbSpaceSet())
  tree.mockResolvedValue(makeKbTree(TREE))
})
afterEach(() => vi.restoreAllMocks())

describe('KbSearch: request parity with v1', () => {
  it('reads ?q= and requests exactly include_personal=true and limit 20 once', async () => {
    renderSearch('/kb/search?q=%20install%20')
    await screen.findByRole('list', { name: t.resultsLabel })
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    expect(search).toHaveBeenCalledWith({ q: 'install', include_personal: true, limit: 20 })
    expect(screen.getByRole('searchbox', { name: t.queryLabel })).toHaveValue(' install ')
  })

  it('does not search without a query and shows the tip', () => {
    renderSearch('/kb/search')
    expect(screen.getByText(t.emptyQuery)).toBeInTheDocument()
    expect(search).not.toHaveBeenCalled()
  })

  it('does not search a whitespace-only query', () => {
    renderSearch('/kb/search?q=%20%20')
    expect(search).not.toHaveBeenCalled()
  })

  it('bounds the query to 500 characters', async () => {
    renderSearch(`/kb/search?q=${'a'.repeat(600)}`)
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    expect(search.mock.calls[0][0].q).toHaveLength(500)
  })

  it('submitting updates ?q= with replace (no new history entry) and searches the new query', async () => {
    const user = userEvent.setup()
    renderSearch('/kb/search?q=install')
    await screen.findByRole('list', { name: t.resultsLabel })
    const box = screen.getByRole('searchbox', { name: t.queryLabel })
    await user.clear(box)
    await user.type(box, 'deploy{Enter}')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=deploy'))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'deploy', include_personal: true, limit: 20 }))
    expect(window.history.length).toBeLessThan(3)
  })

  it('submitting an empty draft clears ?q=', async () => {
    const user = userEvent.setup()
    renderSearch('/kb/search?q=install')
    await screen.findByRole('list', { name: t.resultsLabel })
    await user.clear(screen.getByRole('searchbox', { name: t.queryLabel }))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/kb\/search$/))
    expect(screen.getByText(t.emptyQuery)).toBeInTheDocument()
  })

  it('never shows a stale answer: a slow older query does not replace the newer one', async () => {
    const user = userEvent.setup()
    let resolveOld: (hits: KbSearchHit[]) => void = () => undefined
    search.mockImplementation(({ q }) =>
      q === 'install' ? new Promise((resolve) => (resolveOld = resolve)) : Promise.resolve([hit({ id: 'new', title: 'Brand new page' })]),
    )
    renderSearch('/kb/search?q=install')
    const box = screen.getByRole('searchbox', { name: t.queryLabel })
    await user.clear(box)
    await user.type(box, 'fresh{Enter}')
    await screen.findByText('Brand new page')
    resolveOld([hit({ id: 'old', title: 'Stale page' })])
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Stale page')).not.toBeInTheDocument()
    expect(screen.getByText('Brand new page')).toBeInTheDocument()
  })
})

describe('KbSearch: results mapping', () => {
  it('lists rows with link, space chip, breadcrumb, highlighted snippet, section fragment and the full-text note', async () => {
    search.mockResolvedValue([
      hit(),
      hit({ id: 'h2', url_path: `/kb/~me/diary-${ID_A}`, space_kind: 'personal', space_key: '~me', title: 'Diary', heading_path: [] }),
      hit({ id: 'h3', url_path: `/kb/_company/policy-${ID_A}`, space_kind: 'company', space_key: '_company', title: 'Policy', heading_path: [] }),
    ])
    renderSearch()
    const list = await screen.findByRole('list', { name: t.resultsLabel })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(screen.getByText(t.resultsCount(3))).toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent(t.fullTextOnlyNote)
    const link = within(rows[0]).getByRole('link', { name: 'Install guide' })
    expect(link).toHaveAttribute('href', `/kb/ALY/guide-${ID_B}#requirements`)
    expect(within(rows[0]).getByText('ALY > Guide')).toBeInTheDocument()
    expect(within(rows[0]).getByText('install', { selector: 'mark' })).toBeInTheDocument()
    expect(within(rows[0]).getByLabelText(t.spaceChip('ALY'))).toBeInTheDocument()
    // personal and company markers as v1
    expect(within(rows[1]).getByLabelText(t.spaceChip(t.private))).toHaveTextContent(t.private)
    expect(within(rows[2]).getByLabelText(t.spaceChip(t.company))).toHaveTextContent(t.company)
    expect(within(rows[1]).getByRole('link', { name: 'Diary' })).toHaveAttribute('href', `/kb/~me/diary-${ID_A}`)
  })

  it('omits the full-text note for hybrid mode and the stale marker unless stale', async () => {
    search.mockResolvedValue([hit({ mode: 'hybrid' as never }), hit({ id: 'h2', stale: true, mode: 'hybrid' as never })])
    renderSearch()
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    expect(screen.getAllByText(t.stale)).toHaveLength(1)
  })

  it('keeps the server order of the hits', async () => {
    search.mockResolvedValue([hit({ id: 'a', title: 'Zeta' }), hit({ id: 'b', title: 'Alpha' })])
    renderSearch()
    const list = await screen.findByRole('list', { name: t.resultsLabel })
    const titles = within(list)
      .getAllByRole('listitem')
      .map((row) => within(row).getAllByRole('link')[0].textContent)
    expect(titles).toEqual(['Zeta', 'Alpha'])
  })

  it('shows the no-results empty state', async () => {
    search.mockResolvedValue([])
    renderSearch()
    expect(await screen.findByText(t.noResults)).toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('shows a loading skeleton while pending', () => {
    search.mockReturnValue(new Promise(() => undefined))
    renderSearch()
    expect(screen.getByRole('status', { name: t.searching })).toBeInTheDocument()
  })
})

describe('KbSearch: hostile content is text only and links go through helpers', () => {
  it('renders script/img/javascript markup in snippet and title as literal text', async () => {
    search.mockResolvedValue([
      hit({
        title: '<script>alert(1)</script> install',
        snippet: '<img src=x onerror=alert(1)> install <a href="javascript:alert(1)">x</a>',
        breadcrumb: '<b>ALY</b>',
      }),
    ])
    const { container } = renderSearch()
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(container.querySelector('script, img, b')).toBeNull()
    expect(container.querySelector('a[href^="javascript"]')).toBeNull()
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })

  it.each([
    ['javascript:alert(1)'],
    ['//evil.test/kb/x'],
    ['https://evil.test/kb/x'],
    ['/kb/ALY/x\\evil'],
    ['/kb/ALY/x\u{0}y'],
    ['/kb/ALY/x\ny'],
    [''],
  ])('renders a hit with url_path %j inert (no link)', async (url_path) => {
    search.mockResolvedValue([hit({ url_path })])
    renderSearch()
    const list = await screen.findByRole('list', { name: t.resultsLabel })
    expect(within(list).queryByRole('link')).not.toBeInTheDocument()
    expect(within(list).getByTitle(t.unavailable)).toHaveTextContent('Install guide')
  })

  it('a hostile heading path cannot add anything but an encoded fragment', () => {
    const target = hitTarget(hit({ heading_path: ['"><img src=x onerror=1>'] }))
    expect(target?.pathname).toBe(`/kb/ALY/guide-${ID_B}`)
    expect(target?.hash).not.toMatch(/[<>"\s]/)
  })

  it('pure helpers: terms, highlight split and refusal', () => {
    expect(searchTerms('"Foo" -bar OR baz foo')).toEqual(['foo', 'bar', 'baz'])
    expect(highlightSegments('a.b a.b', ['a.b'])).toEqual([
      { text: 'a.b', match: true },
      { text: ' ', match: false },
      { text: 'a.b', match: true },
    ])
    expect(hitTarget(hit({ url_path: 'javascript:alert(1)' }))).toBeNull()
  })
})

describe('KbSearch: keyboard', () => {
  async function twoHits() {
    search.mockResolvedValue([hit({ id: 'a', title: 'First' }), hit({ id: 'b', title: 'Second', url_path: `/kb/ALY/second-${ID_A}` })])
    renderSearch()
    await screen.findByRole('list', { name: t.resultsLabel })
  }

  it('ArrowDown from the input and Arrow Up/Down move between result links', async () => {
    const user = userEvent.setup()
    await twoHits()
    screen.getByRole('searchbox', { name: t.queryLabel }).focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('link', { name: 'First' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('link', { name: 'Second' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('link', { name: 'Second' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('link', { name: 'First' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('searchbox', { name: t.queryLabel })).toHaveFocus()
  })

  it('Enter opens the page in the same tab', async () => {
    const user = userEvent.setup()
    await twoHits()
    screen.getByRole('link', { name: 'First' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/kb/ALY/guide-${ID_B}#requirements`))
  })

  it('Cmd/Ctrl+Enter clicks the row anchor that opens a new tab (noopener noreferrer) and stays on the page', async () => {
    await twoHits()
    const row = screen.getByRole('link', { name: 'First' }).closest('li') as HTMLElement
    const newTab = row.querySelector('a[target="_blank"]') as HTMLAnchorElement
    expect(newTab).toHaveAttribute('rel', 'noopener noreferrer')
    expect(newTab).toHaveAttribute('href', `/kb/ALY/guide-${ID_B}#requirements`)
    const clicked = vi.fn((event: Event) => event.preventDefault())
    newTab.addEventListener('click', clicked)
    for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
      screen.getByRole('link', { name: 'First' }).focus()
      fireEvent.keyDown(screen.getByRole('link', { name: 'First' }), { key: 'Enter', ...mod })
    }
    expect(clicked).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=install')
  })

  it('does not call window.open', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await twoHits()
    fireEvent.keyDown(screen.getByRole('link', { name: 'First' }), { key: 'Enter', metaKey: true })
    expect(open).not.toHaveBeenCalled()
  })

  it.each([{ metaKey: true }, { ctrlKey: true }])('does not handle Cmd/Ctrl+K (%j): not prevented, still bubbles', async (mod) => {
    await twoHits()
    const seen = vi.fn()
    window.addEventListener('keydown', seen)
    for (const el of [screen.getByRole('searchbox', { name: t.queryLabel }), screen.getByRole('link', { name: 'First' })]) {
      const notPrevented = fireEvent.keyDown(el, { key: 'k', ...mod })
      expect(notPrevented).toBe(true)
    }
    expect(seen).toHaveBeenCalledTimes(2)
    window.removeEventListener('keydown', seen)
  })
})

describe('KbSearch: errors and access', () => {
  it('maps a coded error to its copy plus the server detail once and offers retry', async () => {
    const user = userEvent.setup()
    search.mockRejectedValueOnce(kbCodedError('Slow down please', 429, 'KB_LIMIT_EXCEEDED'))
    renderSearch()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getAllByText(/A limit was reached|Slow down please/).length).toBeGreaterThanOrEqual(1)
    expect(alert.textContent).toContain(shellStrings.errors.KB_LIMIT_EXCEEDED.replace(/\.$/, ''))
    expect(alert.textContent?.split('Slow down please')).toHaveLength(2)
    search.mockResolvedValueOnce([hit()])
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('list', { name: t.resultsLabel })).toBeInTheDocument()
  })

  it.each([
    ['KB_FORBIDDEN', 403],
    ['KB_NOT_FOUND', 404],
  ] as const)('a user without read access (%s) sees the non-revealing empty result, not an error', async (code, status) => {
    search.mockRejectedValue(kbCodedError('secret reason', status, code))
    renderSearch()
    expect(await screen.findByText(t.noResults)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('secret reason')
  })
})

describe('KbSearch: team scope (ALY-156 AC-06, AC-13)', () => {
  const TEAM_A = 'team-a'
  const TEAM_B = 'team-b'
  const SCOPE = { tenant: 't1', user: 'u1' }
  const BASE = { include_personal: true, limit: 20 }

  function renderScoped(path: string) {
    const client = makeQueryClient()
    const Wrapper = kbWrapper(path, client)
    render(
      <Wrapper>
        <Routes>
          <Route path="/kb/search" element={<KbSearch spaceParam={null} />} />
        </Routes>
      </Wrapper>,
    )
    return client
  }

  it('sends the selected team in the request and keys the search by it', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    const client = renderScoped('/kb/search?q=install')
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith({ q: 'install', ...BASE, team_id: TEAM_A })
    const key = queryKeys.kb.search({ q: 'install', ...BASE, team_id: TEAM_A, scope: SCOPE })
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined()
    for (const query of client.getQueryCache().findAll({ queryKey: [...queryKeys.kb.all, 'search'] })) {
      expect(query.queryKey[2]).toMatchObject({ team_id: TEAM_A })
    }
  })

  it("never shows the previous team's results while the new team's search loads", async () => {
    let resolveB: (hits: KbSearchHit[]) => void = () => undefined
    search.mockImplementation((params) =>
      params.team_id === TEAM_A
        ? Promise.resolve([hit({ id: 'a', title: 'Release A' })])
        : new Promise((resolve) => (resolveB = resolve)),
    )
    teamScopeStore.setReady(TEAM_A, true)
    renderScoped('/kb/search?q=release')
    expect(await screen.findByRole('link', { name: 'Release A' })).toBeInTheDocument()

    act(() => teamScopeStore.setReady(TEAM_B, true))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'release', ...BASE, team_id: TEAM_B }))
    expect(screen.queryByText('Release A')).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: t.searching })).toBeInTheDocument()

    await act(async () => resolveB([hit({ id: 'b', title: 'Release B' })]))
    expect(await screen.findByRole('link', { name: 'Release B' })).toBeInTheDocument()
    expect(screen.queryByText('Release A')).not.toBeInTheDocument()
  })

  it('sends no search while the team is pending, then searches the ready team', async () => {
    teamScopeStore.setPending()
    renderScoped('/kb/search?q=install')
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(search).not.toHaveBeenCalled()
    expect(screen.getByRole('status', { name: t.searching })).toBeInTheDocument()

    act(() => teamScopeStore.setReady(TEAM_A, true))
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith({ q: 'install', ...BASE, team_id: TEAM_A })
  })
})

describe('KbSearch: tokens from the URL (ALY-160.7, AC-08, BR-05)', () => {
  const urlWith = (extra: string) => `/kb/search?q=install&space=ALY${extra}`

  it('requests exactly q, space, under_page, include_personal and limit once and shows the in: and under: buttons', async () => {
    renderSearch(urlWith(`&under=${FOLDER_ID}`))
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith({ q: 'install', space: 'ALY', under_page: FOLDER_ID, include_personal: true, limit: 20 })
    expect(screen.getByRole('button', { name: `Remove ${ts.tokenIn('ALY')}` })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: `Remove ${ts.tokenUnder('GUIDE')}` })).toBeInTheDocument()
  })

  it('waits for the tree before judging under: no request while it loads', async () => {
    let release: () => void = () => undefined
    tree.mockImplementation(() => new Promise((resolve) => (release = () => resolve(makeKbTree(TREE)))))
    renderSearch(urlWith(`&under=${FOLDER_ID}`))
    await waitFor(() => expect(tree).toHaveBeenCalled())
    expect(search).not.toHaveBeenCalled()
    release()
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0][0]).toMatchObject({ under_page: FOLDER_ID })
  })

  it('ignores an under that is not in the space tree and searches the space', async () => {
    renderSearch(urlWith('&under=zzzzzzzzzz'))
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith({ q: 'install', space: 'ALY', include_personal: true, limit: 20 })
    expect(screen.queryByRole('button', { name: /Remove under:/ })).not.toBeInTheDocument()
  })

  it('ignores a malformed under without loading any tree', async () => {
    renderSearch(urlWith('&under=%3Cscript%3E'))
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledWith({ q: 'install', space: 'ALY', include_personal: true, limit: 20 })
    expect(tree).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Remove under:/ })).not.toBeInTheDocument()
  })

  it('ignores under when the tree cannot be read', async () => {
    tree.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    renderSearch(urlWith(`&under=${FOLDER_ID}`))
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(search).toHaveBeenCalledWith({ q: 'install', space: 'ALY', include_personal: true, limit: 20 })
  })

  it('renders a hostile space value as text and still sends it as given (the server decides)', async () => {
    renderSearch('/kb/search?q=install&space=%3Cimg%20src%3Dx%3E')
    await screen.findByRole('list', { name: t.resultsLabel })
    expect(screen.getByRole('button', { name: 'Remove in:<img src=x>' })).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('removing the under: button replaces the URL without it and searches the space', async () => {
    const user = userEvent.setup()
    renderSearch(urlWith(`&under=${FOLDER_ID}`))
    await screen.findByRole('list', { name: t.resultsLabel })
    await user.click(screen.getByRole('button', { name: `Remove ${ts.tokenUnder('GUIDE')}` }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=install&space=ALY'))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', space: 'ALY', include_personal: true, limit: 20 }))
    expect(window.history.length).toBeLessThan(4)
  })

  it('removing the in: button drops both tokens (an under needs its space)', async () => {
    const user = userEvent.setup()
    renderSearch(urlWith(`&under=${FOLDER_ID}`))
    await screen.findByRole('list', { name: t.resultsLabel })
    await user.click(screen.getByRole('button', { name: `Remove ${ts.tokenIn('ALY')}` }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/kb\/search\?q=install$/))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', include_personal: true, limit: 20 }))
  })
})

describe('KbSearch: typed in: and under: (ALY-160.7, AC-09)', () => {
  async function type(path: string, text: string) {
    const user = userEvent.setup()
    renderSearch(path)
    const box = screen.getByRole('searchbox', { name: t.queryLabel })
    await user.clear(box)
    await user.type(box, `${text}{Enter}`)
    return user
  }

  it('in:KEY resolves against the readable spaces and becomes a token with the free text as q', async () => {
    await type('/kb/search', 'deploy in:aly')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=deploy&space=ALY'))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'deploy', space: 'ALY', include_personal: true, limit: 20 }))
    expect(screen.getByRole('searchbox', { name: t.queryLabel })).toHaveValue('deploy')
  })

  it('under:title resolves against the loaded tree of the in: space', async () => {
    await type('/kb/search', 'deploy in:ALY under:guide')
    await waitFor(() =>
      expect(search).toHaveBeenLastCalledWith({ q: 'deploy', space: 'ALY', under_page: FOLDER_ID, include_personal: true, limit: 20 }),
    )
    expect(screen.getByRole('button', { name: `Remove ${ts.tokenUnder('GUIDE')}` })).toBeInTheDocument()
  })

  it('under:title uses the space of the URL when no in: is typed', async () => {
    await type('/kb/search?q=old&space=ALY', 'deploy under:guide')
    await waitFor(() => expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'deploy', space: 'ALY', under_page: FOLDER_ID })))
  })

  it('an in: that matches no readable space shows the message and sends no request nor URL change', async () => {
    await type('/kb/search?q=old&space=ALY', 'deploy in:NOPE')
    expect(await screen.findByText(ts.noSpaceMatch)).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=old&space=ALY')
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('an under: that matches no page shows the message and sends no request', async () => {
    await type('/kb/search', 'deploy in:ALY under:zzz')
    expect(await screen.findByText(ts.noPageMatch)).toBeInTheDocument()
    expect(search).not.toHaveBeenCalled()
  })
})

describe('KbSearch: scope pills and include personal (ALY-160.7, AC-10)', () => {
  const full = `/kb/search?q=install&space=ALY&under=${FOLDER_ID}`

  it('offers the current scope plus the wider ones, nearest first', async () => {
    renderSearch(full)
    await screen.findByRole('list', { name: t.resultsLabel })
    const group = screen.getByRole('group', { name: ts.scopeLabel })
    expect(within(group).getByText(ts.scopeFolder).closest('[aria-current]')).toHaveAttribute('aria-current', 'true')
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([ts.scopeSpace, ts.scopeAll])
  })

  it('this space drops under with replace and searches again; all spaces drops the space too', async () => {
    const user = userEvent.setup()
    renderSearch(full)
    await screen.findByRole('list', { name: t.resultsLabel })
    await user.click(screen.getByRole('button', { name: ts.widenTo(ts.scopeSpace) }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=install&space=ALY'))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', space: 'ALY', include_personal: true, limit: 20 }))
    await user.click(screen.getByRole('button', { name: ts.widenTo(ts.scopeAll) }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/kb\/search\?q=install$/))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', include_personal: true, limit: 20 }))
    expect(window.history.length).toBeLessThan(5)
  })

  it('a slower older answer never replaces the newer one', async () => {
    const user = userEvent.setup()
    const pending: Record<string, (hits: KbSearchHit[]) => void> = {}
    search.mockImplementation((params) => new Promise((resolve) => (pending[params.under_page ? 'folder' : params.space ? 'space' : 'all'] = resolve)))
    renderSearch(full)
    await waitFor(() => expect(pending.folder).toBeDefined())
    await user.click(screen.getByRole('button', { name: ts.widenTo(ts.scopeSpace) }))
    await waitFor(() => expect(pending.space).toBeDefined())
    await act(async () => pending.space([hit({ id: 's', title: 'Space answer' })]))
    await screen.findByText('Space answer')
    await act(async () => pending.folder([hit({ id: 'f', title: 'Folder answer' })]))
    expect(screen.queryByText('Folder answer')).not.toBeInTheDocument()
    expect(screen.getByText('Space answer')).toBeInTheDocument()
  })

  it('include personal is on by default; off omits the parameter and writes the URL, on again restores it', async () => {
    const user = userEvent.setup()
    renderSearch('/kb/search?q=install')
    await screen.findByRole('list', { name: t.resultsLabel })
    const toggle = screen.getByRole('switch', { name: ts.includePersonal })
    expect(toggle).toBeChecked()
    await user.click(toggle)
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=install&personal=0'))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', limit: 20 }))
    expect(screen.getByRole('switch', { name: ts.includePersonal })).not.toBeChecked()
    await user.click(screen.getByRole('switch', { name: ts.includePersonal }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/kb\/search\?q=install$/))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: 'install', include_personal: true, limit: 20 }))
  })
})

describe('KbSearch: Alt+Enter reveals the hit in the pane (ALY-160.7, AC-11, BR-06)', () => {
  it('requests a reveal of the focused hit page and neither navigates nor opens a tab', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const reveal = vi.spyOn(kbPaneState, 'requestReveal')
    search.mockResolvedValue([hit({ id: 'a', title: 'First' }), hit({ id: 'page-b', space_key: 'OPS', title: 'Second', url_path: `/kb/OPS/second-${ID_A}` })])
    renderSearch()
    await screen.findByRole('list', { name: t.resultsLabel })
    const second = screen.getByRole('link', { name: 'Second' })
    second.focus()
    fireEvent.keyDown(second, { key: 'Enter', altKey: true })
    expect(reveal).toHaveBeenCalledWith(null, 'OPS', 'page-b')
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=install')
    expect(open).not.toHaveBeenCalled()
  })

  it('a hit without a safe link is not revealed', async () => {
    const reveal = vi.spyOn(kbPaneState, 'requestReveal')
    search.mockResolvedValue([hit({ url_path: 'javascript:alert(1)', title: 'Bad' })])
    renderSearch()
    await screen.findByText('Bad')
    fireEvent.keyDown(screen.getByRole('list', { name: t.resultsLabel }), { key: 'Enter', altKey: true })
    expect(reveal).not.toHaveBeenCalled()
  })
})
