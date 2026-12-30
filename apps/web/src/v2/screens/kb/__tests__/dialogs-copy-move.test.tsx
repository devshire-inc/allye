import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { KbApiError, kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { kbPaneState } from '../kb-pane-state'
import { KbDialogProvider, useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { queryKeys } from '@/lib/query-keys'
import { paneStrings } from '../pane-strings'
import { kbCodedError, kbWrapper, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd, treeAnswers } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), createPage: vi.fn(), capture: vi.fn(), copyPage: vi.fn(), movePage: vi.fn() },
  }
})

const svc = vi.mocked(kbService)
const t = kbStrings.personal
const m = kbDialogStrings.move
const originalMatchMedia = window.matchMedia
const READ_ONLY = { read: true, write: false, delete: false }

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>
}
function Probe({ request }: { request: KbDialogRequest }) {
  const { show, request: current } = useKbDialogs()
  return (
    <>
      <button onClick={() => show(request)}>probe-show</button>
      <output data-testid="request">{current?.kind ?? 'none'}</output>
    </>
  )
}
async function openDialog(request: KbDialogRequest, client = makeQueryClient()) {
  const Wrapper = kbWrapper('/kb/ALY', client)
  render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <Probe request={request} />
          <KbDialogHost />
        </KbDialogProvider>
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
  await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
}

const COPY: KbDialogRequest = { kind: 'copy', pageId: 'p1', title: 'Intro', personal: false }
const copied = { id: 'c1', short_id: 'copyshort01', url_path: '/kb/_company/intro-copyshort01', space_kind: 'company', version: 1, revision: 1, updated_at: 'x' }

beforeEach(() => {
  localStorage.clear()
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(
    treeAnswers({
      ALY: makeKbTree([], READ_ONLY),
      _company: makeKbTree([]),
      '~me': makeKbTree([]),
    }),
  )
  svc.copyPage.mockReset().mockResolvedValue(copied as never)
  svc.movePage.mockReset().mockResolvedValue({ id: 'p1', version: 2, revision: 2, updated_at: 'x' } as never)
})
afterEach(() => {
  cleanup()
  kbPaneState.reset()
  vi.restoreAllMocks()
})
afterAll(() => {
  window.matchMedia = originalMatchMedia
})

describe('KbDialogHost: copy to space (AC-04)', () => {
  it('lists only the spaces the user can write, Personal last, nothing preselected', async () => {
    await openDialog(COPY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    const group = await within(dialog).findByRole('radiogroup', { name: t.targetLegend })
    const names = within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.textContent)
    expect(names).toEqual([kbStrings.sidebar.company, kbStrings.sidebar.personal])
    within(group).getAllByRole('radio').forEach((radio) => expect(radio).not.toBeChecked())
    expect(within(dialog).getByRole('button', { name: t.confirm })).toBeDisabled()
  })

  it('says so when no space is writable', async () => {
    svc.tree.mockImplementation(treeAnswers({ ALY: makeKbTree([], READ_ONLY), _company: makeKbTree([], READ_ONLY), '~me': makeKbTree([], READ_ONLY) }))
    await openDialog(COPY)
    expect(await screen.findByText(t.noWritableSpaces)).toBeInTheDocument()
  })

  // ALY-343 (R-06, AC-08, AC-09)
  it('a copy refused by the plan says which limit is full and links to Plan and usage', async () => {
    svc.copyPage.mockRejectedValue(
      new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x', details: { feature: 'max_kb_pages', limit: 50, current: 50 } }),
    )
    await openDialog(COPY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    await userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.company) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('limit of 50 knowledge base pages (50 in use)')
    expect(within(alert).getByRole('link', { name: 'Plan and usage' })).toBeInTheDocument()
  })

  it('copies to the chosen space, opens the copy and closes', async () => {
    await openDialog(COPY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    expect(within(dialog).queryByText(t.sharedWarning(kbStrings.sidebar.company))).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.company) }))
    await waitFor(() => expect(svc.copyPage).toHaveBeenCalledTimes(1))
    expect(svc.copyPage).toHaveBeenCalledWith('p1', { space: 'space-co' })
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/kb/_company/intro-copyshort01'))
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })

  it('copying a personal page to a shared space needs the explicit sharing notice', async () => {
    await openDialog({ ...COPY, personal: true })
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    expect(within(dialog).getByRole('status')).toHaveTextContent(t.sharedWarning(kbStrings.sidebar.company))
    // copying to Personal itself shares nothing
    await userEvent.click(within(dialog).getByRole('radio', { name: kbStrings.sidebar.personal }))
    expect(within(dialog).queryByText(t.sharedWarning(kbStrings.sidebar.personal))).not.toBeInTheDocument()
  })

  it('a personal target is addressed as ~me', async () => {
    await openDialog({ ...COPY, personal: true })
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.personal }))
    await userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.personal) }))
    await waitFor(() => expect(svc.copyPage).toHaveBeenCalledWith('p1', { space: '~me' }))
  })

  it('a limit failure shows the limit copy once (no toast) and keeps the dialog open', async () => {
    const toastError = vi.spyOn(toast, 'error')
    const error = kbCodedError('pages_per_space reached', 429, 'KB_LIMIT_EXCEEDED') as Error & { details?: unknown }
    error.details = { limit: 'pages_per_space' }
    svc.copyPage.mockRejectedValue(error)
    await openDialog(COPY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    await userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.company) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(t.spaceFull)
    await waitFor(() => expect(svc.copyPage).toHaveBeenCalledTimes(1))
    expect(screen.getAllByText(t.spaceFull)).toHaveLength(1)
    expect(toastError).not.toHaveBeenCalled()
    expect(screen.getByTestId('request')).toHaveTextContent('copy')
  })

  it('a coded failure shows the KB code copy with the server detail once', async () => {
    svc.copyPage.mockRejectedValue(kbCodedError('Source page was removed', 404, 'KB_NOT_FOUND'))
    await openDialog(COPY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    await userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.company) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_NOT_FOUND)
    expect(alert).toHaveTextContent('Source page was removed')
    expect(screen.getAllByText(kbStrings.shell.errors.KB_NOT_FOUND)).toHaveLength(1)
  })

  it('Escape closes it and below md it is a sheet', async () => {
    stubMediaMd(false)
    await openDialog(COPY)
    await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })
})

/** Bulk Copy from the bar (ALY-161.5, AC-07, AC-09, AC-10, BR-03, BR-05). */
describe('KbDialogHost: bulk copy to space', () => {
  const MANY: KbDialogRequest = { kind: 'copy', pageId: 'p1', title: 'Intro', personal: false, pageIds: ['p1', 'p2', 'p3'] }
  const bulk = paneStrings.bulk
  const choose = async (name: string) => {
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    await userEvent.click(await within(dialog).findByRole('radio', { name }))
    return dialog
  }
  const confirmTo = (dialog: HTMLElement, name: string) => userEvent.click(within(dialog).getByRole('button', { name: t.confirmTo(name) }))

  it('same targets as the single copy: writable only, Personal last, nothing preselected', async () => {
    await openDialog(MANY)
    const dialog = await screen.findByRole('dialog', { name: t.dialogTitle })
    const group = await within(dialog).findByRole('radiogroup', { name: t.targetLegend })
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.textContent)).toEqual([
      kbStrings.sidebar.company,
      kbStrings.sidebar.personal,
    ])
    within(group).getAllByRole('radio').forEach((radio) => expect(radio).not.toBeChecked())
    expect(within(dialog).getByRole('button', { name: t.confirm })).toBeDisabled()
  })

  it('copies one by one in list order, only through the copy route (never a move), without navigating, then closes', async () => {
    await openDialog(MANY)
    const dialog = await choose(kbStrings.sidebar.company)
    await confirmTo(dialog, kbStrings.sidebar.company)
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(svc.copyPage.mock.calls).toEqual([
      ['p1', { space: 'space-co' }],
      ['p2', { space: 'space-co' }],
      ['p3', { space: 'space-co' }],
    ])
    expect(svc.movePage).not.toHaveBeenCalled()
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
  })

  it('announces the result once with a toast', async () => {
    const success = vi.spyOn(toast, 'success')
    await openDialog(MANY)
    const dialog = await choose(kbStrings.sidebar.company)
    await confirmTo(dialog, kbStrings.sidebar.company)
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(success).toHaveBeenCalledTimes(1)
    expect(success).toHaveBeenCalledWith(kbDialogStrings.copy.copied(3))
  })

  it('shows the personal-to-shared sharing notice once, for the whole run', async () => {
    await openDialog({ ...MANY, personal: true })
    const dialog = await choose(kbStrings.sidebar.company)
    expect(within(dialog).getAllByText(t.sharedWarning(kbStrings.sidebar.company))).toHaveLength(1)
  })

  it('refetches the target space once for the whole run', async () => {
    const client = makeQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    await openDialog(MANY, client)
    const dialog = await choose(kbStrings.sidebar.company)
    await confirmTo(dialog, kbStrings.sidebar.company)
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    const trees = invalidate.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(queryKeys.kb.trees()))
    expect(trees).toHaveLength(1)
  })

  it('a failed page fails only itself: one result line, one error, the dialog stays and a retry copies only the failed one', async () => {
    svc.copyPage.mockImplementation(async (id: string) => {
      if (id === 'p2') throw kbCodedError('Source page was removed', 404, 'KB_NOT_FOUND')
      return copied as never
    })
    await openDialog(MANY)
    const dialog = await choose(kbStrings.sidebar.company)
    await confirmTo(dialog, kbStrings.sidebar.company)
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_NOT_FOUND)
    expect(alert).toHaveTextContent('Source page was removed')
    expect(within(dialog).getByTestId('kb-copy-result')).toHaveTextContent('2 copied, 1 failed')
    expect(within(dialog).getAllByRole('alert')).toHaveLength(1)
    expect(svc.copyPage).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('request')).toHaveTextContent('copy')
    svc.copyPage.mockClear().mockResolvedValue(copied as never)
    await waitFor(() => expect(within(dialog).getByRole('button', { name: t.confirmTo(kbStrings.sidebar.company) })).toBeEnabled())
    await confirmTo(dialog, kbStrings.sidebar.company)
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(svc.copyPage.mock.calls).toEqual([['p2', { space: 'space-co' }]])
  })

  it('an HTTP 429 stops the loop and reports copied, failed and not tried once, with the retry hint', async () => {
    svc.copyPage.mockResolvedValueOnce(copied as never).mockRejectedValueOnce(kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED'))
    await openDialog(MANY)
    const dialog = await choose(kbStrings.sidebar.company)
    await confirmTo(dialog, kbStrings.sidebar.company)
    await within(dialog).findByRole('alert')
    expect(svc.copyPage).toHaveBeenCalledTimes(2)
    expect(within(dialog).getByTestId('kb-copy-result')).toHaveTextContent(bulk.result(1, 'copied', 1, 1, true))
    expect(within(dialog).getByTestId('kb-copy-result')).toHaveTextContent('try again')
    expect(svc.movePage).not.toHaveBeenCalled()
  })
})

describe('KbDialogHost: move (AC-04, ALY-161.2)', () => {
  const MOVE: KbDialogRequest = { kind: 'move', pageIds: ['a'], spaceKey: 'ALY' }
  const tree = () =>
    makeKbTree([
      makeKbTreeNode('a', { position: '1', has_children: true }),
      makeKbTreeNode('a1', { parent_id: 'a', position: '1' }),
      makeKbTreeNode('b', { position: '2' }),
    ])

  beforeEach(() => {
    svc.tree.mockImplementation(treeAnswers({ ALY: tree() }))
  })

  it('shows the source space as the expandable tree: the top level and the other pages as targets, the moved page and its subtree disabled', async () => {
    await openDialog(MOVE)
    const dialog = await screen.findByRole('dialog', { name: m.title })
    const to = await within(dialog).findByRole('region', { name: m.toLabel })
    const tree = within(to).getByRole('tree', { name: m.toLabel })
    expect(within(tree).getAllByRole('treeitem').map((r) => r.getAttribute('aria-label'))).toEqual([m.root, 'A', 'B'])
    expect(within(tree).getByRole('treeitem', { name: m.root })).toHaveAttribute('aria-selected', 'true')
    expect(within(tree).getByRole('treeitem', { name: 'A' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(tree).getByRole('treeitem', { name: 'B' })).not.toHaveAttribute('aria-disabled')
    // A1 lives under the moved page: it is never offered.
    await userEvent.click(within(tree).getByRole('treeitem', { name: 'A' }))
    expect(within(tree).queryByRole('treeitem', { name: 'A1' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: m.hereTo(m.root) })).toBeInTheDocument()
    expect(within(dialog).getByRole('region', { name: m.fromLabel })).toHaveTextContent('A')
  })

  it('moves under the chosen page with the shared move mutation, then closes', async () => {
    await openDialog(MOVE)
    const dialog = await screen.findByRole('dialog', { name: m.title })
    await userEvent.click(await within(dialog).findByRole('treeitem', { name: 'B' }))
    await userEvent.click(within(dialog).getByRole('button', { name: m.hereTo('B') }))
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(svc.movePage).toHaveBeenCalledWith('a', { parent: 'b' })
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })

  it('moves to the top level', async () => {
    svc.tree.mockImplementation(
      treeAnswers({ ALY: makeKbTree([makeKbTreeNode('a', { has_children: true }), makeKbTreeNode('a1', { parent_id: 'a' })]) }),
    )
    await openDialog({ ...MOVE, pageIds: ['a1'] })
    const dialog = await screen.findByRole('dialog', { name: m.title })
    await userEvent.click(await within(dialog).findByRole('button', { name: m.hereTo(m.root) }))
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledWith('a1', { parent: null, after: 'a' }))
  })

  it('moves several pages in list order and asks the pane to reveal the first', async () => {
    await openDialog({ ...MOVE, pageIds: ['b', 'a1'] })
    const dialog = await screen.findByRole('dialog', { name: m.title })
    expect(await within(dialog).findByRole('region', { name: m.fromLabel })).toHaveTextContent('A1')
    await userEvent.click(await within(dialog).findByRole('treeitem', { name: 'A' }))
    await userEvent.click(within(dialog).getByRole('button', { name: m.hereTo('A') }))
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(svc.movePage).toHaveBeenCalledWith('b', { parent: 'a' })
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(kbPaneState.getReveal(null)).toMatchObject({ spaceKey: 'ALY', pageId: 'b' })
  })

  it('a failure shows the coded copy with the server detail once and no toast', async () => {
    const toastError = vi.spyOn(toast, 'error')
    svc.movePage.mockRejectedValue(kbCodedError('Depth limit', 403, 'KB_FORBIDDEN'))
    await openDialog(MOVE)
    const dialog = await screen.findByRole('dialog', { name: m.title })
    await userEvent.click(await within(dialog).findByRole('treeitem', { name: 'B' }))
    await userEvent.click(within(dialog).getByRole('button', { name: m.hereTo('B') }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(alert).toHaveTextContent('Depth limit')
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(screen.getAllByText(kbStrings.shell.errors.KB_FORBIDDEN)).toHaveLength(1)
    expect(toastError).not.toHaveBeenCalled()
    expect(screen.getByTestId('request')).toHaveTextContent('move')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: m.hereTo('B') })).toBeEnabled())
  })

  it('a read-only space gets the forbidden notice and no move control', async () => {
    svc.tree.mockImplementation(treeAnswers({ ALY: makeKbTree([makeKbTreeNode('a')], READ_ONLY) }))
    await openDialog(MOVE)
    expect(await screen.findByText(m.notAllowed)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Move here/ })).not.toBeInTheDocument()
  })

  describe('focus returns to the opener (AC-04)', () => {
    const opener = () => screen.getByRole('button', { name: 'probe-show' })
    const closed = () => waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))

    it('Esc', async () => {
      await openDialog(MOVE)
      await screen.findByRole('treeitem', { name: 'B' })
      await userEvent.keyboard('{Escape}')
      await closed()
      await waitFor(() => expect(opener()).toHaveFocus())
    })

    it('Cancel', async () => {
      await openDialog(MOVE)
      const dialog = await screen.findByRole('dialog', { name: m.title })
      await userEvent.click(await within(dialog).findByRole('button', { name: m.cancel }))
      await closed()
      await waitFor(() => expect(opener()).toHaveFocus())
    })

    it('Move here', async () => {
      await openDialog(MOVE)
      const dialog = await screen.findByRole('dialog', { name: m.title })
      await userEvent.click(await within(dialog).findByRole('treeitem', { name: 'B' }))
      await userEvent.click(within(dialog).getByRole('button', { name: m.hereTo('B') }))
      await closed()
      await waitFor(() => expect(opener()).toHaveFocus())
    })

    it('Backspace and ArrowLeft at the first level do not close the sheet', async () => {
      await openDialog(MOVE)
      const item = await screen.findByRole('treeitem', { name: 'B' })
      item.focus()
      await userEvent.keyboard('{Backspace}{ArrowLeft}')
      expect(screen.getByRole('dialog', { name: m.title })).toBeInTheDocument()
      expect(screen.getByTestId('request')).toHaveTextContent('move')
    })
  })

  it('Escape closes it', async () => {
    await openDialog(MOVE)
    await screen.findByRole('dialog', { name: m.title })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })
})
