import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { KbApiError, kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import type { KbPage, KbTrashItem, KbTrashList } from '@/types/kb.types'
import { kbHomeStrings } from '../kb-home-state'
import { KbNotFound } from '../KbNotFound'
import { KbTrash } from '../KbTrash'
import { kbPaneState } from '../kb-pane-state'
import { useRestoreKbTrashed } from '../kb-trash-queries'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbTree, makeQueryClient, stubMediaMd } from './harness'

// ALY-73.7 (AC-05, AC-14, BR-05): the trash of a space: list, restore, hidden-space parity.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u9', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { trash: vi.fn(), restorePage: vi.fn(), tree: vi.fn(), purgePage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})

const svc = vi.mocked(kbService)
const t = kbStrings.trash

const item = (over: Partial<KbTrashItem> = {}): KbTrashItem => ({
  id: 'p1',
  short_id: 'k7Xp3mQ9ab',
  url_path: '/kb/ALY/a-k7Xp3mQ9ab',
  space_kind: 'project',
  title: 'Old plan',
  parent_id: null,
  deleted_at: '2026-10-01T10:00:00Z',
  deleted_by: 'u9',
  delete_batch_id: 'b1',
  ...over,
})

function setup(client = makeQueryClient(), spaceKey = 'ALY') {
  const Wrapper = kbWrapper(`/kb/trash/${spaceKey}`, client)
  const view = render(
    <Wrapper>
      <ConfirmProvider>
        <KbTrash spaceKey={spaceKey} spaceParam={null} />
      </ConfirmProvider>
    </Wrapper>,
  )
  return { ...view, client }
}

beforeEach(() => {
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.trash.mockReset()
  svc.restorePage.mockReset().mockResolvedValue({ id: 'p1', restored_count: 2, delete_batch_id: 'b1' } as never)
  svc.tree.mockReset().mockResolvedValue(makeKbTree([], FULL_CAPS))
  svc.purgePage.mockReset().mockResolvedValue({ purged_count: 1, remaining: false } as never)
})
afterEach(() => vi.clearAllMocks())

describe('KbTrash list', () => {
  it('lists trashed batch roots with the member name and labels the region', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item(), item({ id: 'p2', title: 'Second', delete_batch_id: 'b2' })] })
    setup()
    expect(svc.trash).toHaveBeenCalledWith('ALY')
    const list = await screen.findByRole('list', { name: t.viewLabel })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(list).getByText('Old plan')).toBeInTheDocument()
    expect(list.textContent).toContain('Ana Souza')
    expect(list.textContent).not.toContain('u9')
    expect(screen.getByRole('region', { name: 'Trash' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('trash_')
  })

  it('lists the batch roots newest deletion first (AC-12)', async () => {
    svc.trash.mockResolvedValue({
      space_id: 's1',
      items: [
        item({ id: 'p1', title: 'Oldest', delete_batch_id: 'b1', deleted_at: '2026-09-01T10:00:00Z' }),
        item({ id: 'p2', title: 'Newest', delete_batch_id: 'b2', deleted_at: '2026-10-05T10:00:00Z' }),
        item({ id: 'p3', title: 'Middle', delete_batch_id: 'b3', deleted_at: '2026-09-20T10:00:00Z' }),
      ],
    })
    setup()
    const list = await screen.findByRole('list', { name: t.viewLabel })
    expect(within(list).getAllByRole('listitem').map((li) => li.querySelector('p')?.textContent)).toEqual(['Newest', 'Middle', 'Oldest'])
  })

  it('shows a loading status then the empty state for an empty trash', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [] })
    setup()
    expect(screen.getByRole('status', { name: kbStrings.shell.loading })).toBeInTheDocument()
    expect(await screen.findByText(t.emptyTitle)).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('renders hostile titles and replacement patterns as literal text', async () => {
    const hostile = '<img src=x onerror=alert(1)>'
    svc.trash.mockResolvedValue({
      space_id: 's1',
      items: [item({ title: hostile }), item({ id: 'p2', delete_batch_id: 'b2', title: "cost $& $' $1" })],
    })
    const user = userEvent.setup()
    const { container } = setup()
    expect(await screen.findByText(hostile)).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText("cost $& $' $1")).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: "Restore cost $& $' $1" }))
    await waitFor(() => expect(svc.restorePage).toHaveBeenCalledWith('p2'))
  })

  it('shows the mapped load error with retry on 5xx, not the empty or not-found screen', async () => {
    svc.trash.mockRejectedValueOnce(kbCodedError('boom detail', 500))
    svc.trash.mockResolvedValueOnce({ space_id: 's1', items: [item()] })
    const user = userEvent.setup()
    setup()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/something went wrong/i)
    expect(document.body).not.toHaveTextContent('boom detail')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.queryByText(t.emptyTitle)).toBeNull()
    expect(screen.queryByText(kbStrings.shell.notFoundTitle)).toBeNull()
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Old plan')).toBeInTheDocument()
  })

  it('renders the same KbNotFound DOM for 403 and 404 and for the shared component', async () => {
    const dom: string[] = []
    for (const [status, code] of [
      [403, 'KB_FORBIDDEN'],
      [404, 'KB_NOT_FOUND'],
    ] as const) {
      svc.trash.mockReset().mockRejectedValue(kbCodedError('secret ' + status, status, code))
      const { container, unmount } = setup()
      await screen.findByText(kbStrings.shell.notFoundTitle)
      dom.push(container.innerHTML)
      expect(container.innerHTML).not.toContain('secret')
      unmount()
    }
    expect(dom[0]).toBe(dom[1])
    const shared = render(<KbNotFound />, { wrapper: kbWrapper('/kb') })
    expect(shared.container.innerHTML).toBe(dom[0])
    expect(toast.error).not.toHaveBeenCalled()
  })
})

// ALY-120.6 (AC-07, BR-05, D-05): mono heading and back link with v2-local strings.
describe('KbTrash heading and back link', () => {
  it('shows a mono heading and a back link to the space', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [] })
    setup()
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('trash_')
    expect(heading.className).toContain('font-mono')
    expect(screen.getByRole('link', { name: 'Back to space' })).toHaveAttribute('href', '/kb/ALY')
    await screen.findByText(t.emptyTitle)
  })

  it('encodes an untrusted space key in the back link', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [] })
    setup(makeQueryClient(), 'a/../b?x=1#h')
    const link = screen.getByRole('link', { name: 'Back to space' })
    expect(link.getAttribute('href')).toBe('/kb/a%2F..%2Fb%3Fx%3D1%23h')
    await screen.findByText(t.emptyTitle)
  })
})

describe('KbTrash restore', () => {
  it('restores one page, refreshes the tree and trash of the space and links the restored page', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    const client = makeQueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    const user = userEvent.setup()
    setup(client)
    await user.click(await screen.findByRole('button', { name: t.restoreLabel.replace('{title}', 'Old plan') }))
    await waitFor(() => expect(svc.restorePage).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(t.restoredNotice))
    const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown }).queryKey))
    expect(keys).toContain(JSON.stringify(queryKeys.kb.tree('ALY')))
    expect(keys).toContain(JSON.stringify(queryKeys.kb.trash('ALY')))
    expect(keys).not.toContain(JSON.stringify(['kb']))
    const link = await screen.findByRole('link', { name: /Old plan/ })
    expect(link).toHaveAttribute('href', '/kb/ALY/a-k7Xp3mQ9ab')
  })

  it('never links a restored page whose path is not a safe KB path', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item({ url_path: 'javascript:alert(1)' })] })
    const user = userEvent.setup()
    setup()
    await user.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(screen.queryByRole('link', { name: /Old plan/ })).toBeNull()
    expect(document.querySelector('a[href^="javascript"]')).toBeNull()
  })

  // ALY-343.1 (AC-08): not a permission or general error.
  it('a restore refused by the plan says which limit is full', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    svc.restorePage.mockRejectedValue(
      new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x', details: { feature: 'max_kb_pages', limit: 50, current: 48, requested: 3 } }),
    )
    const user = userEvent.setup()
    setup()
    await user.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(
      'Plan limit reached.',
      expect.objectContaining({
        description: 'You have reached the limit of 50 knowledge base pages (48 in use, 3 more asked). Move a page you no longer need to the trash, then try again.',
      }),
    )
  })

  it('shows a failed restore ONCE as one toast with mapped copy and server detail, and no success', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    svc.restorePage.mockRejectedValue(kbCodedError('page was purged', 404, 'KB_NOT_FOUND'))
    const user = userEvent.setup()
    setup()
    await user.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(kbStrings.shell.errors.KB_NOT_FOUND, expect.objectContaining({ description: 'page was purged' }))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Old plan')).toBeInTheDocument()
  })

  it('reveals the restored page in the pane for that space only (AC-13)', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    const user = userEvent.setup()
    kbPaneState.reset()
    setup()
    expect(kbPaneState.getReveal(null)).toBeNull()
    await user.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(kbPaneState.getReveal(null)).toEqual(expect.objectContaining({ spaceKey: 'ALY', pageId: 'p1' }))
    kbPaneState.reset()
  })

  it('does not reveal anything when the restore fails', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    svc.restorePage.mockRejectedValue(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    const user = userEvent.setup()
    kbPaneState.reset()
    setup()
    await user.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(kbPaneState.getReveal(null)).toBeNull()
  })
})

// ALY-160.10 (BR-08, AC-14..AC-17, D-07, D-09): "Delete forever" per trashed batch root.
describe('KbTrash Delete forever', () => {
  const local = kbHomeStrings.trash
  const deleteBtn = (title = 'Old plan') => screen.findByRole('button', { name: local.purgeLabel(title) })
  const withCaps = (caps: { read: boolean; write: boolean; delete: boolean }) => svc.tree.mockResolvedValue(makeKbTree([], caps))

  it('offers Delete forever on every row only with the delete capability of the space', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item(), item({ id: 'p2', title: 'Second', delete_batch_id: 'b2' })] })
    setup()
    expect(await deleteBtn()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: local.purgeLabel('Second') })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Restore Old plan/ })).toBeInTheDocument()
  })

  it('renders no Delete forever without the delete capability, and keeps Restore', async () => {
    withCaps({ read: true, write: true, delete: false })
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    setup()
    await screen.findByRole('button', { name: /Restore Old plan/ })
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /delete forever/i })).toBeNull()
  })

  it('opens a labelled destructive dialog naming the title as text and warning it is irreversible; cancel calls nothing and returns focus', async () => {
    const hostile = '<img src=x onerror=alert(1)>'
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item({ title: hostile })] })
    const user = userEvent.setup()
    const { container } = setup()
    const trigger = await deleteBtn(hostile)
    await user.click(trigger)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName(local.purgeConfirmTitle)
    expect(dialog).toHaveTextContent(local.purgeConfirmBody(hostile))
    expect(dialog).toHaveTextContent(/everything below it will be deleted too/)
    expect(dialog).toHaveTextContent(/cannot be undone/)
    expect(container.querySelector('img')).toBeNull()
    expect(document.querySelector('img')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: local.purgeCancel }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(svc.purgePage).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('confirms with "Delete forever", calls purge once with the row id and batch id, and says nothing on success', async () => {
    svc.trash.mockResolvedValueOnce({ space_id: 's1', items: [item(), item({ id: 'p2', title: 'Second', delete_batch_id: 'b2' })] })
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item({ id: 'p2', title: 'Second', delete_batch_id: 'b2' })] })
    const user = userEvent.setup()
    setup()
    await user.click(await deleteBtn())
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: local.purgeAction }))
    await waitFor(() => expect(svc.purgePage).toHaveBeenCalledTimes(1))
    expect(svc.purgePage).toHaveBeenCalledWith('p1', { delete_batch_id: 'b1' })
    await waitFor(() => expect(screen.queryByText('Old plan')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  async function confirmPurge() {
    const user = userEvent.setup()
    setup()
    await user.click(await deleteBtn())
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: local.purgeAction }))
    await waitFor(() => expect(svc.purgePage).toHaveBeenCalled())
    return user
  }

  it('gone (coded KB_NOT_FOUND): refreshes the list silently with no signal', async () => {
    svc.trash.mockResolvedValueOnce({ space_id: 's1', items: [item()] })
    svc.trash.mockResolvedValue({ space_id: 's1', items: [] })
    svc.purgePage.mockRejectedValue(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    await confirmPurge()
    expect(await screen.findByText(t.emptyTitle)).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('partial: ONE neutral note and the refreshed list', async () => {
    svc.trash.mockResolvedValueOnce({ space_id: 's1', items: [item()] })
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item({ title: 'Old plan (rest)' })] })
    svc.purgePage.mockResolvedValueOnce({ purged_count: 2, remaining: true } as never)
    svc.purgePage.mockRejectedValueOnce(kbCodedError('gone', 404))
    await confirmPurge()
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info).toHaveBeenCalledWith(local.purgePartial)
    expect(toast.error).not.toHaveBeenCalled()
    expect(await screen.findByText('Old plan (rest)')).toBeInTheDocument()
  })

  it('unavailable (uncoded 404 on the first call): ONE "not available yet" error and the row stays', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    svc.purgePage.mockRejectedValue(kbCodedError('Cannot POST', 404))
    await confirmPurge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(local.purgeUnavailable)
    expect(screen.getByText('Old plan')).toBeInTheDocument()
  })

  it.each([
    [403, 'KB_FORBIDDEN'],
    [429, null],
    [500, null],
  ] as const)('error %i: ONE mapped error, no other signal, and the row stays', async (status, code) => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    svc.purgePage.mockRejectedValue(kbCodedError('detail ' + status, status, code))
    await confirmPurge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    if (code) expect(toast.error).toHaveBeenCalledWith(kbStrings.shell.errors.KB_FORBIDDEN, expect.anything())
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('Old plan')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: local.purgeLabel('Old plan') })).toBeEnabled()
  })

  it('a double click on the trigger opens one dialog and calls the API once', async () => {
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item()] })
    let release!: () => void
    svc.purgePage.mockImplementation(() => new Promise((res) => (release = () => res({ purged_count: 1, remaining: false } as never))))
    const user = userEvent.setup()
    setup()
    const trigger = await deleteBtn()
    await user.dblClick(trigger)
    const dialogs = await screen.findAllByRole('alertdialog')
    expect(dialogs).toHaveLength(1)
    await user.click(within(dialogs[0]).getByRole('button', { name: local.purgeAction }))
    await waitFor(() => expect(trigger).toHaveAttribute('aria-busy', 'true'))
    expect(trigger).toHaveAttribute('aria-disabled', 'true')
    await user.click(trigger)
    expect(svc.purgePage).toHaveBeenCalledTimes(1)
    release()
  })

  it('after a stale list the batch id is the CURRENT row batch id, never the old one (AC-16)', async () => {
    svc.trash.mockResolvedValueOnce({ space_id: 's1', items: [item({ delete_batch_id: 'old-batch' })] })
    svc.trash.mockResolvedValue({ space_id: 's1', items: [item({ delete_batch_id: 'new-batch' })] })
    svc.purgePage.mockRejectedValueOnce(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    const user = userEvent.setup()
    setup()
    await user.click(await deleteBtn())
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: local.purgeAction }))
    await waitFor(() => expect(svc.purgePage).toHaveBeenCalledWith('p1', { delete_batch_id: 'old-batch' }))
    await waitFor(() => expect(svc.trash).toHaveBeenCalledTimes(2))
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: local.purgeLabel('Old plan') })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: local.purgeLabel('Old plan') }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: local.purgeAction }))
    await waitFor(() => expect(svc.purgePage).toHaveBeenCalledTimes(2))
    expect(svc.purgePage).toHaveBeenLastCalledWith('p1', { delete_batch_id: 'new-batch' })
  })
})

// ALY-118.3 (AC-03, AC-06, AC-07, AC-09, BR-01, BR-07): optimistic removal from the real `KbTrashList` cache.
describe('KbTrash optimistic restore', () => {
  const trashKey = queryKeys.kb.trash('ALY')
  const two = (): KbTrashList => ({ space_id: 's1', items: [item(), item({ id: 'p2', title: 'Second', delete_batch_id: 'b2' })] })
  const never = () => new Promise<never>(() => {})
  const deferred = <T,>() => {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
  const ids = (client: ReturnType<typeof makeQueryClient>) => client.getQueryData<KbTrashList>(trashKey)?.items.map((i) => i.id)

  function seeded(page?: KbPage) {
    const client = makeQueryClient()
    client.setQueryData(trashKey, two())
    if (page) client.setQueryData(queryKeys.kb.page(page.id), page)
    svc.trash.mockReset().mockImplementation(never)
    const Wrapper = kbWrapper('/kb', client)
    const hook = renderHook(() => useRestoreKbTrashed('ALY'), { wrapper: Wrapper })
    return { client, hook }
  }

  it('removes the restored page from the trash cache before the request resolves', async () => {
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const { client, hook } = seeded()
    act(() => void hook.result.current.mutate('p1'))
    await waitFor(() => expect(ids(client)).toEqual(['p2']))
    expect(client.getQueryData<KbTrashList>(trashKey)?.space_id).toBe('s1')
    d.resolve({ id: 'p1', restored_count: 1, delete_batch_id: 'b1' } as never)
    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true))
    expect(ids(client)).toEqual(['p2'])
  })

  it.each([
    [404, 'KB_NOT_FOUND', 'page was purged'],
    [409, 'KB_BLOCK_CONFLICT', 'parent is gone'],
  ] as const)('puts the entry back and toasts the specific message once on a %i restore', async (status, code, detail) => {
    svc.trash.mockResolvedValue(two())
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const client = makeQueryClient()
    const user = userEvent.setup()
    setup(client)
    await screen.findByText('Old plan')
    const snapshot = client.getQueryData<KbTrashList>(trashKey)
    svc.trash.mockImplementation(never)
    await user.click(screen.getByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(ids(client)).toEqual(['p2']))
    expect(screen.queryByText('Old plan')).toBeNull()
    d.reject(kbCodedError(detail, status, code))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: detail }))
    expect(client.getQueryData(trashKey)).toEqual(snapshot)
    expect(await screen.findByText('Old plan')).toBeInTheDocument()
  })

  it('cancels an in-flight trash fetch first so a stale SSE refetch cannot resurrect the entry', async () => {
    const stale = deferred<KbTrashList>()
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const { client, hook } = seeded()
    svc.trash.mockReset().mockReturnValue(stale.promise)
    const cancel = vi.spyOn(client, 'cancelQueries')
    void client.fetchQuery({ queryKey: trashKey, queryFn: () => svc.trash('ALY'), staleTime: 0 }).catch(() => {})
    await waitFor(() => expect(svc.trash).toHaveBeenCalled())
    act(() => void hook.result.current.mutate('p1'))
    await waitFor(() => expect(ids(client)).toEqual(['p2']))
    expect(cancel).toHaveBeenCalledWith({ queryKey: trashKey })
    stale.resolve(two())
    await new Promise((r) => setTimeout(r, 20))
    expect(ids(client)).toEqual(['p2'])
  })

  it('rolls back only its own id when restores overlap', async () => {
    const a = deferred<never>()
    const b = deferred<never>()
    svc.restorePage.mockImplementation(((id: string) => (id === 'p1' ? a.promise : b.promise)) as never)
    const { client, hook } = seeded()
    act(() => {
      hook.result.current.mutate('p1')
      hook.result.current.mutate('p2')
    })
    await waitFor(() => expect(ids(client)).toEqual([]))
    a.reject(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    await waitFor(() => expect(ids(client)).toEqual(['p1']))
    b.resolve({ id: 'p2', restored_count: 1, delete_batch_id: 'b2' } as never)
    await new Promise((r) => setTimeout(r, 20))
    expect(ids(client)).toEqual(['p1'])
  })

  it('writes nothing when the cache was cleared between onMutate and the rejection', async () => {
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const { client, hook } = seeded()
    act(() => void hook.result.current.mutate('p1'))
    await waitFor(() => expect(ids(client)).toEqual(['p2']))
    client.clear()
    d.reject(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    await waitFor(() => expect(hook.result.current.isError).toBe(true))
    expect(client.getQueryData(trashKey)).toBeUndefined()
    expect(client.getQueryData(queryKeys.kb.page('p1'))).toBeUndefined()
  })

  it('clears and rolls back deleted_at in the entry cached under the short id too, and leaves other pages alone', async () => {
    const page = makeKbPage({ id: 'p1', short_id: 'k7Xp3mQ9ab', deleted_at: '2026-10-01T10:00:00Z' })
    const other = makeKbPage({ id: 'p9', short_id: 'zzz', deleted_at: '2026-10-02T10:00:00Z' })
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const { client, hook } = seeded(page)
    client.setQueryData(queryKeys.kb.page(page.short_id), page)
    client.setQueryData(queryKeys.kb.page(other.short_id), other)
    const del = (k: string) => client.getQueryData<KbPage>(queryKeys.kb.page(k))?.deleted_at
    act(() => void hook.result.current.mutate('p1'))
    await waitFor(() => expect(del('k7Xp3mQ9ab')).toBeNull())
    expect(del('p1')).toBeNull()
    expect(del('zzz')).toBe(other.deleted_at)
    d.reject(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    await waitFor(() => expect(del('k7Xp3mQ9ab')).toBe(page.deleted_at))
    expect(del('p1')).toBe(page.deleted_at)
    expect(del('zzz')).toBe(other.deleted_at)
  })

  it('clears deleted_at in an existing page entry, restores it on failure and never creates one', async () => {
    const page = makeKbPage({ id: 'p1', deleted_at: '2026-10-01T10:00:00Z' })
    const d = deferred<never>()
    svc.restorePage.mockReturnValue(d.promise)
    const { client, hook } = seeded(page)
    act(() => void hook.result.current.mutate('p1'))
    await waitFor(() => expect(client.getQueryData<KbPage>(queryKeys.kb.page('p1'))?.deleted_at).toBeNull())
    d.reject(kbCodedError('gone', 409, 'KB_BLOCK_CONFLICT'))
    await waitFor(() => expect(client.getQueryData<KbPage>(queryKeys.kb.page('p1'))?.deleted_at).toBe(page.deleted_at))

    const other = seeded()
    svc.restorePage.mockReturnValue(never())
    act(() => void other.hook.result.current.mutate('p2'))
    await waitFor(() => expect(ids(other.client)).toEqual(['p1']))
    expect(other.client.getQueryData(queryKeys.kb.page('p2'))).toBeUndefined()
  })
})
