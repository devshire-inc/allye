import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { toast } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import type { KbCapabilities, KbDiff, KbDiffItem, KbPage, KbTree, KbVersionListItem } from '@/types/kb.types'
import { KbHistory } from '../KbHistory'
import { KbPageContextProvider, useKbPageContext } from '../kb-page-context'
import { FULL_CAPS, kbCodedError, kbPageWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

// ALY-73.7 (AC-05, AC-14, BR-03, BR-09): the history sheet by capability set: versions, compare, restore.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const editor = vi.hoisted(() => ({ saveState: 'idle' as string }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u1', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { versions: vi.fn(), diff: vi.fn(), restoreVersion: vi.fn(), getPage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})
vi.mock('@/components/kb/editor/page-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/kb/editor/page-context')>()
  return { ...actual, useKbPageEditor: () => ({ saveState: editor.saveState, conflict: null }) }
})

const svc = vi.mocked(kbService)
const h = kbStrings.history

const row = (over: Partial<KbVersionListItem> = {}): KbVersionListItem => ({
  version: 3,
  title: 'Deploy guide',
  actor_id: 'u1',
  source: 'human',
  actor_client: null,
  mission_ref: null,
  started_at: '2026-10-01T10:00:00Z',
  last_save_at: '2026-10-01T10:05:00Z',
  closed_at: null,
  restored_from: null,
  redacted_at: null,
  ...over,
})
const listOf = (items: KbVersionListItem[], next: string | null = null) => ({
  id: 'page-1',
  short_id: 'abcdefghij',
  url_path: '/kb/ALY/intro-abcdefghij',
  space_kind: 'project' as const,
  items,
  next_cursor: next,
})

const session = { adoptRemote: vi.fn() }

function Host({ page, canWrite, withSession = true }: { page: KbPage; canWrite: boolean; withSession?: boolean }) {
  const ctx = useKbPageContext()
  return (
    <>
      <button onClick={ctx.openHistory}>open-history</button>
      <button onClick={() => ctx.setSession(withSession ? (session as never) : null)}>set-session</button>
      <output data-testid="open">{String(ctx.historyOpen)}</output>
      <KbHistory />
      <span hidden>{page.id + String(canWrite)}</span>
    </>
  )
}

function setup(caps: KbCapabilities = FULL_CAPS, over: Partial<KbPage> = {}, client = makeQueryClient()) {
  const page = makeKbPage({ revision: 5, capabilities: caps, ...over })
  const Wrapper = kbPageWrapper(page, client)
  const tree = (p: KbPage) => (
    <Wrapper>
      <KbPageContextProvider page={p} canWrite={caps.write}>
        <Host page={p} canWrite={caps.write} />
      </KbPageContextProvider>
    </Wrapper>
  )
  const view = render(tree(page))
  return { ...view, page, client, rerenderPage: (p: KbPage) => view.rerender(tree(p)) }
}

async function openSheet() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'set-session' }))
  await user.click(screen.getByRole('button', { name: 'open-history' }))
  return user
}
const versionsList = () => screen.findByRole('list', { name: h.listLabel })
const restoreButton = (n: number) => screen.getByRole('button', { name: h.restoreLabel.replace('{n}', String(n)) })
const select = (n: number) => screen.getByRole('checkbox', { name: h.selectLabel.replace('{n}', String(n)) })

beforeEach(() => {
  stubMediaMd(true)
  editor.saveState = 'idle'
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.versions.mockReset().mockResolvedValue(
    listOf([
      row({ version: 3, actor_id: 'u1', source: 'agent', mission_ref: 'ALY-44' }),
      row({ version: 2, actor_id: 'ghost-uuid-1234', source: 'migration' }),
      row({ version: 1, source: 'human' }),
    ]),
  )
  svc.diff.mockReset()
  svc.getPage.mockReset().mockResolvedValue(makeKbPage({ revision: 9, content_md: '# Restored', title: 'Restored title' }))
  svc.restoreVersion
    .mockReset()
    .mockResolvedValue({ id: 'page-1', revision: 9, version: 4, updated_at: 'x', created: true, restored_from: 2 })
  session.adoptRemote.mockReset()
})
afterEach(() => vi.clearAllMocks())

describe('sheet', () => {
  it('renders nothing until the page context opens it, then labels the dialog and closes with Escape', async () => {
    setup()
    expect(screen.queryByRole('dialog')).toBeNull()
    const user = await openSheet()
    expect(await screen.findByRole('dialog', { name: h.title })).toBeInTheDocument()
    await versionsList()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByTestId('open')).toHaveTextContent('false')
  })

  it('has one desktop padding layer: the Sheet padded variant, 24px as max(24px, inset) (AC-06, AC-13)', async () => {
    setup()
    await openSheet()
    const dialog = await screen.findByRole('dialog', { name: h.title })
    await versionsList()
    const padding = /(^|\s)(md:)?p[xytblr]?-ay-(?!0(\s|$))\d+(\s|$)/
    const layers = [dialog, ...Array.from(dialog.children)].filter((el) => padding.test(el.getAttribute('class') ?? ''))
    expect(layers).toEqual([dialog])
    // The padded variant keeps the insets that a bare md:p-ay-24 override stripped (ALY-272.6).
    for (const cls of ['md:pl-ay-24', 'md:pt-ay-inset-24-top', 'md:pr-ay-inset-24-right', 'md:pb-ay-inset-24-bottom'])
      expect(dialog.className).toContain(cls)
    expect(dialog.className).not.toContain('md:p-ay-24')
    // The own gap-ay-12 stays (it also applies below md); padded adds md:gap-ay-12 beside it.
    expect(dialog.className).toContain('gap-ay-12')
  })

  it('is the bottom sheet below md with the same content', async () => {
    stubMediaMd(false)
    setup()
    await openSheet()
    expect(await screen.findByRole('dialog', { name: h.title })).toBeInTheDocument()
    expect(await versionsList()).toBeInTheDocument()
  })

  it('renders nothing for a caller without read access', async () => {
    setup({ read: false, write: false, delete: false })
    await userEvent.click(screen.getByRole('button', { name: 'open-history' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(svc.versions).not.toHaveBeenCalled()
  })

  it('shows a loading status, then an empty state when the page has no versions', async () => {
    svc.versions.mockReturnValueOnce(new Promise(() => {}))
    setup()
    await openSheet()
    expect(await screen.findByRole('status', { name: h.loading })).toBeInTheDocument()
  })

  it('shows the empty state for a page without versions', async () => {
    svc.versions.mockResolvedValue(listOf([]))
    setup()
    await openSheet()
    expect(await screen.findByText(h.empty)).toBeInTheDocument()
  })

  it('shows the mapped load error once with retry', async () => {
    svc.versions.mockRejectedValueOnce(kbCodedError('db is down', 500))
    svc.versions.mockResolvedValueOnce(listOf([row()]))
    setup()
    const user = await openSheet()
    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(alert).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('db is down')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await versionsList()).toBeInTheDocument()
  })
})

describe('version list', () => {
  it('lists versions with name, source pill, mission reference and relative plus absolute time', async () => {
    setup()
    await openSheet()
    const rows = within(await versionsList()).getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]).getByText(h.source.agent)).toBeInTheDocument()
    expect(within(rows[0]).getByText('Mission ALY-44')).toBeInTheDocument()
    expect(within(rows[0]).getByText(/Ana Souza/)).toBeInTheDocument()
    expect(within(rows[0]).getByText(/ago/)).toBeInTheDocument()
    expect(within(rows[1]).getByText(h.source.migration)).toBeInTheDocument()
    expect(within(rows[2]).getByText(h.source.human)).toBeInTheDocument()
    expect(within(rows[0]).getByText(new Date('2026-10-01T10:05:00Z').toLocaleString())).toBeInTheDocument()
  })

  it('marks only the newest version as current', async () => {
    setup()
    await openSheet()
    const list = await versionsList()
    expect(within(list).getAllByText(h.current)).toHaveLength(1)
    expect(within(within(list).getAllByRole('listitem')[0]).getByText(h.current)).toBeInTheDocument()
  })

  it('truncates long mission refs and actor clients with a title', async () => {
    const long = 'M'.repeat(300)
    svc.versions.mockResolvedValue(listOf([row({ mission_ref: long, actor_client: 'C'.repeat(300) })]))
    setup()
    await openSheet()
    const badge = await screen.findByTitle(`Mission ${long}`)
    expect(badge.className).toMatch(/truncate/)
    expect(screen.getByTitle('C'.repeat(300)).className).toMatch(/truncate/)
  })

  it('never shows a raw user id', async () => {
    setup()
    await openSheet()
    await versionsList()
    expect(screen.queryByText(/ghost-uuid-1234/)).toBeNull()
    expect(screen.getByText(new RegExp(kbStrings.shell.unknownUser))).toBeInTheDocument()
  })

  it('paginates with the cursor', async () => {
    svc.versions
      .mockResolvedValueOnce(listOf([row({ version: 3 })], 'cur-1'))
      .mockResolvedValueOnce(listOf([row({ version: 2 })], null))
    setup()
    const user = await openSheet()
    await screen.findByText(h.versionLabel.replace('{n}', '3'))
    await user.click(screen.getByRole('button', { name: h.loadMore }))
    await screen.findByText(h.versionLabel.replace('{n}', '2'))
    expect(svc.versions).toHaveBeenLastCalledWith('page-1', expect.objectContaining({ cursor: 'cur-1' }))
    expect(screen.queryByRole('button', { name: h.loadMore })).toBeNull()
  })

  it('stops offering older pages at the hard limit', async () => {
    let n = 100
    svc.versions.mockImplementation(async () => listOf([row({ version: n-- })], 'more'))
    setup()
    const user = await openSheet()
    await screen.findByText(h.versionLabel.replace('{n}', '100'))
    for (let i = 0; i < 9; i += 1) {
      await user.click(await screen.findByRole('button', { name: h.loadMore }))
      await screen.findByText(h.versionLabel.replace('{n}', String(99 - i)))
    }
    await waitFor(() => expect(screen.queryByRole('button', { name: h.loadMore })).toBeNull())
    expect(screen.getByText(h.versionsLimit.replace('{n}', '10'))).toBeInTheDocument()
  })
})

describe('compare', () => {
  const diff: KbDiff = {
    id: 'page-1',
    short_id: 'abcdefghij',
    url_path: '/kb/ALY/intro-abcdefghij',
    space_kind: 'project',
    from_version: 1,
    to_version: 3,
    items: [
      { type: 'unchanged', from_index: 0, to_index: 0, text: null, from_text: null },
      { type: 'added', from_index: null, to_index: 1, text: 'New paragraph', from_text: null },
      { type: 'removed', from_index: 1, to_index: null, text: 'Gone paragraph', from_text: null },
      { type: 'changed', from_index: 2, to_index: 2, text: 'After text', from_text: 'Before text' },
    ],
  }

  async function selectBoth() {
    const user = await openSheet()
    await versionsList()
    await user.click(select(3))
    await user.click(select(1))
    return user
  }

  it('compares two selected versions through the server diff, older as from', async () => {
    svc.diff.mockResolvedValue(diff)
    setup()
    await selectBoth()
    const region = await screen.findByRole('region', { name: h.diffRegion })
    expect(svc.diff).toHaveBeenCalledWith('page-1', 1, 3)
    for (const text of ['New paragraph', 'Gone paragraph', 'Before text', 'After text']) {
      expect(within(region).getByText(text)).toBeInTheDocument()
    }
    for (const label of [h.blockType.added, h.blockType.removed, h.blockType.changed]) {
      expect(within(region).getByText(label)).toBeInTheDocument()
    }
  })

  it('offers a raw Markdown view of the diff', async () => {
    svc.diff.mockResolvedValue(diff)
    setup()
    const user = await selectBoth()
    await screen.findByRole('region', { name: h.diffRegion })
    await user.click(screen.getByRole('button', { name: h.viewRaw }))
    const raw = await screen.findByRole('region', { name: h.rawRegion })
    for (const line of ['+ New paragraph', '- Gone paragraph', '- Before text', '+ After text', h.rawUnchanged.replace('{n}', '1')]) {
      expect(raw.textContent).toContain(line)
    }
    expect(screen.getByRole('button', { name: h.viewRaw })).toHaveAttribute('aria-pressed', 'true')
  })

  it('drops the oldest selection when a third version is ticked', async () => {
    svc.diff.mockResolvedValue(diff)
    setup()
    const user = await selectBoth()
    await screen.findByRole('region', { name: h.diffRegion })
    await user.click(select(2))
    expect(select(3)).not.toBeChecked()
    expect(select(1)).toBeChecked()
    await waitFor(() => expect(svc.diff).toHaveBeenLastCalledWith('page-1', 1, 2))
  })

  it('caps a 5000-item diff at 200 with a show more control, and long blocks at 2000 chars', async () => {
    const items: KbDiffItem[] = Array.from({ length: 5000 }, (_, i) => ({
      type: 'added',
      from_index: null,
      to_index: i,
      text: i === 0 ? 'x'.repeat(5000) : `block ${i}`,
      from_text: null,
    }))
    svc.diff.mockResolvedValue({ ...diff, items })
    setup()
    const user = await selectBoth()
    const region = await screen.findByRole('region', { name: h.diffRegion })
    expect(within(region).getAllByRole('listitem')).toHaveLength(200)
    expect(region.textContent).not.toContain('x'.repeat(2001))
    await user.click(within(region).getByRole('button', { name: h.showFull }))
    expect(region.textContent).toContain('x'.repeat(5000))
    await user.click(screen.getByRole('button', { name: h.showMore.replace('{n}', '4800') }))
    expect(within(region).getAllByRole('listitem')).toHaveLength(400)
    await user.click(screen.getByRole('button', { name: h.viewRaw }))
    const raw = await screen.findByRole('region', { name: h.rawRegion })
    expect(raw.textContent?.split('\n\n').length).toBe(400)
  })

  it('renders diff text as text nodes, never as HTML', async () => {
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>'
    svc.diff.mockResolvedValue({ ...diff, items: [{ type: 'added', from_index: null, to_index: 0, text: hostile, from_text: null }] })
    const { container } = setup()
    await selectBoth()
    await screen.findByRole('region', { name: h.diffRegion })
    expect(document.body.querySelector('img, script')).toBeNull()
    expect(screen.getByText(hostile)).toBeInTheDocument()
    expect(container.querySelector('[onerror]')).toBeNull()
  })

  it('shows the mapped error once with retry when the diff request fails', async () => {
    svc.diff.mockRejectedValueOnce(kbCodedError('boom detail', 500))
    svc.diff.mockResolvedValueOnce(diff)
    setup()
    const user = await selectBoth()
    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(document.body).not.toHaveTextContent('boom detail')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('region', { name: h.diffRegion })).toBeInTheDocument()
  })

  it('says the versions are the same when nothing changed', async () => {
    svc.diff.mockResolvedValue({ ...diff, items: [] })
    setup()
    const user = await openSheet()
    await versionsList()
    await user.click(select(3))
    await user.click(select(2))
    expect(await screen.findByRole('group', { name: h.viewLabel })).toBeInTheDocument()
    expect(await screen.findByText(h.diffNoChanges)).toBeInTheDocument()
  })
})

describe('restore by capability set', () => {
  const sets: Array<[string, KbCapabilities, boolean]> = [
    ['writer', { read: true, write: true, delete: false }, true],
    ['full', FULL_CAPS, true],
    ['read-only', { read: true, write: false, delete: false }, false],
    ['deleter without write', { read: true, write: false, delete: true }, false],
  ]
  it.each(sets)('%s: restore control visible = %s', async (_name, caps, visible) => {
    setup(caps)
    await openSheet()
    await versionsList()
    const found = screen.queryAllByRole('button', { name: /Restore version/ })
    expect(found.length > 0).toBe(visible)
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
  })

  it('disables restore on a redacted version with the reason as its label', async () => {
    svc.versions.mockResolvedValue(listOf([row({ version: 2, redacted_at: '2026-10-02T00:00:00Z' })]))
    setup()
    await openSheet()
    await versionsList()
    expect(screen.getByText(h.redacted)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: h.restoreRedactedLabel.replace('{n}', '2') })).toHaveAttribute('aria-disabled', 'true')
  })
})

describe('restore', () => {
  async function ask(user: ReturnType<typeof userEvent.setup>, n = 2) {
    await versionsList()
    await user.click(restoreButton(n))
    return screen.findByRole('alertdialog')
  }
  const confirmLabel = () => ({ name: h.restoreConfirm })

  it('asks for confirmation; cancel is a no-op and the sheet stays', async () => {
    setup()
    const user = await openSheet()
    const dialog = await ask(user)
    expect(within(dialog).getByText(h.restoreTitle.replace('{n}', '2'))).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: h.restoreCancel }))
    expect(svc.restoreVersion).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('dialog', { name: h.title })).toBeInTheDocument()
  })

  it('restores after confirmation, refreshes the page queries and hands the session the new copy', async () => {
    const client = makeQueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    setup(FULL_CAPS, { title: 'Deploy guide' }, client)
    const user = await openSheet()
    const dialog = await ask(user)
    await user.click(within(dialog).getByRole('button', confirmLabel()))
    await waitFor(() => expect(svc.restoreVersion).toHaveBeenCalledWith('page-1', 2, { base_revision: 5 }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(h.restoredNotice))
    await waitFor(() =>
      expect(session.adoptRemote).toHaveBeenCalledWith({ revision: 9, content_md: '# Restored', title: 'Restored title' }),
    )
    const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown }).queryKey))
    for (const key of [
      queryKeys.kb.page('page-1'),
      queryKeys.kb.versions('page-1'),
      queryKeys.kb.resolvedAll(),
      queryKeys.kb.outline('page-1'),
      queryKeys.kb.backlinks('page-1'),
    ]) {
      expect(keys).toContain(JSON.stringify(key))
    }
    // No tree is refetched: the restored title is patched into the cached tree (ALY-253 AC-14).
    expect(keys).not.toContain(JSON.stringify(queryKeys.kb.tree('ALY')))
    expect(keys).not.toContain(JSON.stringify(queryKeys.kb.trees()))
    expect(keys).not.toContain(JSON.stringify(['kb']))
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ predicate: expect.any(Function) }))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('patches the restored title into the cached tree of the page instead of refetching any tree (ALY-253 AC-14)', async () => {
    svc.versions.mockResolvedValue(listOf([row({ version: 3 }), row({ version: 2, title: 'Older title' })]))
    const client = makeQueryClient()
    client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree([makeKbTreeNode('page-1', { title: 'Intro' })]))
    const spy = vi.spyOn(client, 'invalidateQueries')
    setup(FULL_CAPS, {}, client)
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    await waitFor(() => expect(client.getQueryData<KbTree>(queryKeys.kb.tree('ALY'))?.nodes[0].title).toBe('Restored title'))
    const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown }).queryKey))
    expect(keys.some((key) => (key ?? '').includes('"tree"'))).toBe(false)
  })

  it('sends the revision seen when the dialog opened, not a later one', async () => {
    const { page, rerenderPage } = setup()
    const user = await openSheet()
    const dialog = await ask(user)
    rerenderPage({ ...page, revision: 9 })
    await user.click(within(dialog).getByRole('button', confirmLabel()))
    await waitFor(() => expect(svc.restoreVersion).toHaveBeenCalledWith('page-1', 2, { base_revision: 5 }))
  })

  it('says nothing changed when the content already equalled the version', async () => {
    svc.restoreVersion.mockResolvedValue({ id: 'page-1', revision: 5, version: 3, updated_at: 'x', created: false, restored_from: 2 })
    setup()
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(h.restoredNoChange))
  })

  it('reads the save state at success time, not at click', async () => {
    let resolve: (v: unknown) => void = () => undefined
    svc.restoreVersion.mockReturnValue(new Promise((r) => (resolve = r)))
    const { rerenderPage, page } = setup()
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    await waitFor(() => expect(svc.restoreVersion).toHaveBeenCalled())
    editor.saveState = 'dirty'
    rerenderPage({ ...page })
    resolve({ id: 'page-1', revision: 6, version: 4, updated_at: 'x', created: true, restored_from: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(h.restoredWithUnsaved))
  })

  it.each(['dirty', 'saving', 'conflict', 'offline', 'failed'])('warns in the confirmation when the save state is %s', async (state) => {
    editor.saveState = state
    setup()
    const user = await openSheet()
    const dialog = await ask(user)
    expect(within(dialog).getByText(new RegExp(h.restoreUnsavedWarning.replace('{n}', '2').slice(0, 30)))).toBeInTheDocument()
  })

  it.each(['idle', 'saved', 'read-only'])('does not warn when the save state is %s', async (state) => {
    editor.saveState = state
    setup()
    const user = await openSheet()
    const dialog = await ask(user)
    expect(within(dialog).queryByText(/unsaved edits/)).toBeNull()
  })

  it('shows a stale-revision conflict ONCE (mapped copy + server detail, no toast) and refetches the page', async () => {
    svc.restoreVersion.mockRejectedValue(kbCodedError('server detail: revision 6 > 5', 409, 'KB_STALE_REVISION'))
    const client = makeQueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    setup(FULL_CAPS, {}, client)
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_STALE_REVISION)
    expect(alert).toHaveTextContent('server detail: revision 6 > 5')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.kb.page('page-1') }))
  })

  it.each([
    ['KB_FORBIDDEN', 403],
    ['KB_INVALID_CONTENT', 422],
    ['KB_LIMIT_EXCEEDED', 429],
  ] as const)('shows %s as mapped copy plus server detail in one inline surface', async (code, status) => {
    svc.restoreVersion.mockRejectedValue(kbCodedError('detail for ' + code, status, code))
    setup()
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors[code])
    expect(alert).toHaveTextContent('detail for ' + code)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('renders a hostile server message as inert text', async () => {
    svc.restoreVersion.mockRejectedValue(kbCodedError('<b>server text</b><img src=x onerror=alert(1)>', 422, 'KB_INVALID_CONTENT'))
    setup()
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    const alert = await screen.findByRole('alert')
    expect(alert.querySelector('b, img')).toBeNull()
  })

  it('clears the previous failure when another restore is asked', async () => {
    svc.restoreVersion.mockRejectedValueOnce(kbCodedError('first', 403, 'KB_FORBIDDEN'))
    setup()
    const user = await openSheet()
    await user.click(within(await ask(user)).getByRole('button', confirmLabel()))
    await screen.findByRole('alert')
    await user.click(restoreButton(1))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', confirmLabel()))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
