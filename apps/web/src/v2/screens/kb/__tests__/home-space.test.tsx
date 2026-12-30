import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbSpace, KbTreeNode } from '@/types/kb.types'
import { KbSpaceHome } from '../KbSpaceHome'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { kbHomeStrings } from '../kb-home-state'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbSpace, makeKbTree, makeKbTreeNode } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u1', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), spaceActivity: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const o = kbHomeStrings.overview
/** The cards of an overview region, in order (ALY-253 F27). */
const cardsOf = (region: HTMLElement) => Array.from(region.querySelectorAll<HTMLElement>(':scope > ul > li > *'))

const SPACES: KbSpace[] = [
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

function setup(spaceKey: string, nodes: KbTreeNode[] = [], caps: KbCapabilities = FULL_CAPS, treeError?: unknown) {
  svc.tree.mockImplementation(() => (treeError ? Promise.reject(treeError) : Promise.resolve(makeKbTree(nodes, caps))))
  const Wrapper = kbWrapper(`/kb/${spaceKey}`)
  return render(
    <Wrapper>
      <KbDialogProvider>
        <KbSpaceHome spaceKey={spaceKey} spaceParam={null} />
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
  svc.spaceActivity.mockReset().mockRejectedValue(new Error('no activity'))
})
afterEach(() => vi.clearAllMocks())

describe('KbSpaceHome (AC-01)', () => {
  it('lists the root pages in order with canonical links, not the nested ones', async () => {
    setup('ALY', [
      makeKbTreeNode('b', { title: 'Second', position: 'b' }),
      makeKbTreeNode('a', { title: 'First', position: 'a' }),
      makeKbTreeNode('c', { title: 'Nested', parent_id: 'a' }),
    ])
    const region = await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    const links = within(region).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('title'))).toEqual(['First', 'Second'])
    expect(links[0]).toHaveAttribute('href', '/kb/ALY/a-axxxxxxxxx')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Allye')
  })

  it('an empty space shows the empty state with the new note entry opening the store', async () => {
    setup('ALY')
    await screen.findByText(kbStrings.create.emptySpaceTitle)
    await userEvent.click(await screen.findByRole('button', { name: t.newNoteLabel }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'create', spaceKey: 'ALY', parentId: null }))
  })

  it('a read-only empty space shows the read-only copy and no create entries', async () => {
    setup('ALY', [], { read: true, write: false, delete: false })
    await screen.findByText(kbStrings.create.emptySpaceReadOnly)
    expect(screen.queryByRole('button', { name: t.newNoteLabel })).toBeNull()
    expect(screen.queryByRole('button', { name: kbStrings.create.templatesLabel })).toBeNull()
    expect(screen.queryByRole('link', { name: t.trashLabel })).toBeNull()
  })

  it('shows a skeleton, then a retryable error when the tree fails (not a not-found)', async () => {
    svc.tree.mockReturnValueOnce(new Promise(() => {}))
    const Wrapper = kbWrapper('/kb/ALY')
    const view = render(
      <Wrapper>
        <KbDialogProvider>
          <KbSpaceHome spaceKey="ALY" spaceParam={null} />
        </KbDialogProvider>
      </Wrapper>,
    )
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    expect(screen.getByRole('status', { name: kbStrings.shell.loading })).toBeInTheDocument()
    view.unmount()

    svc.tree.mockRejectedValueOnce(kbCodedError('Tree detail 5', 429, 'KB_LIMIT_EXCEEDED'))
    const Fresh = kbWrapper('/kb/ALY')
    render(
      <Fresh>
        <KbDialogProvider>
          <KbSpaceHome spaceKey="ALY" spaceParam={null} />
        </KbDialogProvider>
      </Fresh>,
    )
    const alert = await screen.findByRole('alert')
    expect(within(alert).getAllByText(/Tree detail 5/)).toHaveLength(1)
    expect(screen.queryByText(kbStrings.shell.notFoundTitle)).toBeNull()
  })

  it('shows a retryable error when the spaces list fails', async () => {
    svc.spaces.mockRejectedValueOnce(kbCodedError('Spaces detail 9', 429, 'KB_LIMIT_EXCEEDED'))
    setup('ALY')
    const alert = await screen.findByRole('alert')
    expect(within(alert).getAllByText(/Spaces detail 9/)).toHaveLength(1)
    expect(within(alert).getByRole('button', { name: /try again|retry/i })).toBeInTheDocument()
  })
})

describe('KbSpaceHome eyebrow and grid (AC-09, AC-12)', () => {
  it('shows the "$ kb / <space>" eyebrow without the team name and the page grid on desktop', async () => {
    auth.current = { ...auth.current, team: { id: 'tm', name: 'Acme Dev' } }
    const { container } = setup('ALY', [makeKbTreeNode('a', { title: 'Only' })])
    await screen.findByRole('link', { name: /Only/ })
    expect(screen.getByText('$ kb / allye')).toBeInTheDocument()
    expect(screen.queryByText(/acme/i)).toBeNull()
    expect(container.querySelector('[data-tone="b"]')).not.toBeNull()
  })
})

const READ_ONLY: KbCapabilities = { read: true, write: false, delete: false }

function tree(): KbTreeNode[] {
  return [
    makeKbTreeNode('b', { title: 'Second', position: 'b', updated_at: '2026-10-03T00:00:00Z' }),
    makeKbTreeNode('a', { title: 'First', position: 'a', updated_at: '2026-10-01T00:00:00Z', has_children: true }),
    makeKbTreeNode('a1', { title: 'Alpha', parent_id: 'a', position: 'a', has_children: true }),
    makeKbTreeNode('a2', { title: 'Beta', parent_id: 'a', position: 'b' }),
    makeKbTreeNode('a3', { title: 'Gamma', parent_id: 'a', position: 'c' }),
    makeKbTreeNode('a4', { title: 'Delta', parent_id: 'a', position: 'd' }),
    makeKbTreeNode('a11', { title: 'Deep', parent_id: 'a1' }),
  ]
}

describe('KbSpaceHome composition (ALY-160.4, BR-02, AC-03; ALY-253 AC-25, D-22)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-04T00:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('shows the eyebrow, the h1 with the cursor and the visibility pill (ALY-253 F23, F24)', async () => {
    setup('ALY', tree())
    const region = await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Allye_$/)
    expect(screen.getByText('$ kb / allye')).toBeInTheDocument()
    expect(document.querySelector('[data-kb-visibility="shared"]')).toHaveTextContent('ALY members')
    expect(within(region).getByText(o.insideCount(2))).toBeInTheDocument()
  })

  it('shows one card per top-level page in tree order: a page its age, a folder its direct-children count', async () => {
    setup('ALY', tree())
    const region = await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    const [first, second] = cardsOf(region)
    expect(first).toHaveAttribute('href', '/kb/ALY?level=axxxxxxxxx')
    expect(within(first).getByText('4')).toBeInTheDocument()
    expect(within(first).queryByText('Alpha')).toBeNull()
    expect(second).toHaveAttribute('href', '/kb/ALY/b-bxxxxxxxxx')
    const age = within(second).getByText('1d')
    expect(age).toHaveAttribute('title', expect.stringContaining('2026'))
  })

  it('leaves the agent line slot between the visibility pill and the cards', async () => {
    setup('ALY', tree())
    const region = await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    const pill = document.querySelector('[data-kb-visibility]') as HTMLElement
    const slot = screen.getByTestId('kb-agent-line-slot')
    expect(pill.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(slot.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('gives writers New page and Templates that open the dialog store; Trash lives in the pane', async () => {
    setup('ALY', tree())
    await userEvent.click(await screen.findByRole('button', { name: o.newPage }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'create', spaceKey: 'ALY', parentId: null }))
    await userEvent.click(screen.getByRole('button', { name: o.templates }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'template', spaceKey: 'ALY', parentId: null }))
    expect(screen.queryByRole('link', { name: t.trashLabel })).toBeNull()
    expect(screen.queryByRole('img', { name: o.readOnly })).toBeNull()
  })

  it('a read-only space with pages shows exactly one lock and no create, template or trash entry (K91)', async () => {
    setup('ALY', tree(), READ_ONLY)
    await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    expect(screen.getAllByRole('img', { name: o.readOnly })).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link', { name: t.trashLabel })).toBeNull()
  })

  it('renders hostile titles and urls as text, never as markup or a link', async () => {
    const hostile = '<img src=x onerror=alert(1)>'
    const { container } = setup('ALY', [
      makeKbTreeNode('a', { title: hostile, has_children: true }),
      makeKbTreeNode('a1', { title: '<script>x</script>', parent_id: 'a' }),
      makeKbTreeNode('b', { title: 'Bad link', position: 'b', url_path: 'javascript:alert(1)' }),
    ])
    const region = await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    expect(within(region).getByTitle(hostile)).toHaveAttribute('href', '/kb/ALY?level=axxxxxxxxx')
    expect(within(region).getByText(hostile)).toBeInTheDocument()
    expect(container.querySelector('img, script')).toBeNull()
    expect(within(region).queryByRole('link', { name: 'Bad link' })).toBeNull()
    expect(within(region).getByText('Bad link')).toBeInTheDocument()
    expect(container.querySelector('a[href^="javascript"]')).toBeNull()
  })
})

describe('KbSpaceHome empty states (ALY-160.4, BR-04, AC-04, AC-05)', () => {
  it('a project space without pages offers the standard structure, New page and Template to writers', async () => {
    setup('ALY')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.create.standardStructureLabel }))
    expect(screen.getByTestId('dialog')).toHaveTextContent(JSON.stringify({ kind: 'template', spaceKey: 'ALY', parentId: null }))
    expect(screen.getAllByRole('button', { name: t.newNoteLabel })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: kbStrings.create.templatesLabel })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: o.newPage })).toBeNull()
  })

  it('a personal space without pages offers New page and Template but no standard structure', async () => {
    setup('~me')
    await screen.findByText(kbStrings.create.emptySpaceTitle)
    expect(await screen.findByRole('button', { name: t.newNoteLabel })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: kbStrings.create.templatesLabel })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: kbStrings.create.standardStructureLabel })).toBeNull()
  })

  it('a read-only empty space shows the sentence, exactly one lock and no entry', async () => {
    setup('ALY', [], READ_ONLY)
    await screen.findByText(kbStrings.create.emptySpaceReadOnly)
    expect(screen.getAllByRole('img', { name: o.readOnly })).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link', { name: t.trashLabel })).toBeNull()
  })
})

describe('KbSpaceHome not-found (AC-07, BR-05)', () => {
  async function html(spaceKey: string, treeError?: unknown) {
    const view = setup(spaceKey, [], FULL_CAPS, treeError)
    await screen.findByText(kbStrings.shell.notFoundTitle)
    await waitFor(() => expect(svc.spaces).toHaveBeenCalled())
    const out = view.container.innerHTML
    view.unmount()
    return out
  }

  it('a missing space (not listed), an unreadable one (read false) and a tree 404 / 403 render the identical DOM', async () => {
    const missing = await html('NOPE')
    expect(await html('SECRET')).toBe(missing)
    expect(
      await html('ALY', kbCodedError('SECRET detail', 404, 'KB_NOT_FOUND')),
    ).toBe(missing)
    expect(missing).not.toMatch(/NOPE|SECRET|ALY/)
  })

  it('a tree 403 and a tree 404 are indistinguishable', async () => {
    const run = async (status: number, code: 'KB_FORBIDDEN' | 'KB_NOT_FOUND') => {
      svc.tree.mockReset().mockImplementation(() => Promise.reject(kbCodedError('x', status, code)))
      const Wrapper = kbWrapper('/kb/ALY')
      const view = render(
        <Wrapper>
          <KbDialogProvider>
            <KbSpaceHome spaceKey="ALY" spaceParam={null} />
          </KbDialogProvider>
        </Wrapper>,
      )
      await screen.findByText(kbStrings.shell.notFoundTitle)
      const out = view.container.innerHTML
      view.unmount()
      return out
    }
    expect(await run(403, 'KB_FORBIDDEN')).toBe(await run(404, 'KB_NOT_FOUND'))
  })
})

describe('KbSpaceHome agent line (ALY-160.5)', () => {
  it('mounts the agent line between the visibility pill and the cards when the activity has agent items', async () => {
    svc.spaceActivity.mockResolvedValue({
      space_id: 's-aly',
      agent_updates_24h: 2,
      items: [
        {
          ...makeKbTreeNode('a'),
          title: 'First',
          updated_at: '2026-10-19T10:00:00Z',
          actor_id: 'u1',
          source: 'agent',
          actor_client: null,
          mission_ref: 'ALY-160',
        },
      ],
    })
    setup('ALY', [makeKbTreeNode('a', { title: 'First' })])
    const slot = await screen.findByTestId('kb-agent-line-slot')
    const line = await within(slot).findByTestId('kb-agent-line')
    await waitFor(() => expect(line).toHaveTextContent('2 agent updates today in First by Ana Souza mission ALY-160'))
  })

  it('shows no line and no error when the activity request fails', async () => {
    setup('ALY', [makeKbTreeNode('a', { title: 'First' })])
    await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    await waitFor(() => expect(svc.spaceActivity).toHaveBeenCalled())
    expect(screen.queryByTestId('kb-agent-line')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a brand-new space shows the new-space sentence', async () => {
    setup('ALY')
    expect(await screen.findByTestId('kb-agent-line-new')).toBeInTheDocument()
  })
})
