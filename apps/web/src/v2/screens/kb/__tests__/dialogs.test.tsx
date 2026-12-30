import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { hasDirtyWork } from '@v2/patterns/shared/dirty-work'
import { ConfirmProvider, toast } from '@v2/ui'
import { KbApiError, kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KB_STANDARD_STRUCTURE, KB_TEMPLATES } from '@/lib/kb-templates'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { KbDialogProvider, useKbDialogs, type KbDialogRequest } from '../dialog-store'
import {
  kbCodedError,
  kbWrapper,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  stubMediaMd,
  treeAnswers,
} from './harness'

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
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      createPage: vi.fn(),
      capture: vi.fn(),
      copyPage: vi.fn(),
      movePage: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)
const s = kbDialogStrings.create
const originalMatchMedia = window.matchMedia

const created = (title = 'plan') => ({
  id: 'new-id',
  short_id: 'newshortid1',
  url_path: `/kb/ALY/${title}-newshortid1`,
  space_kind: 'project' as const,
  version: 1,
  revision: 1,
  updated_at: '2026-10-01T00:00:00Z',
})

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

async function openDialog(request: KbDialogRequest, path = '/kb/ALY', show = true) {
  const Wrapper = kbWrapper(path)
  const view = render(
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
  if (show) await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
  return view
}

const CREATE: KbDialogRequest = { kind: 'create', spaceKey: 'ALY', parentId: null }
const writableTrees = () => ({
  ALY: makeKbTree([makeKbTreeNode('p1')]),
  _company: makeKbTree([]),
  '~me': makeKbTree([]),
})

beforeEach(() => {
  localStorage.clear()
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(treeAnswers(writableTrees()))
  svc.createPage.mockReset().mockResolvedValue(created())
  svc.capture.mockReset().mockResolvedValue({ ...created('capture'), space_kind: 'personal' })
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => {
  window.matchMedia = originalMatchMedia
})

describe('KbDialogHost: create dirty work (ALY-292.2)', () => {
  it('holds the stale-chunk reload back while the title has text, and releases it once the page is created', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    expect(hasDirtyWork()).toBe(false)
    const title = within(dialog).getByRole('textbox', { name: s.titleLabel })
    fireEvent.change(title, { target: { value: 'plan' } })
    expect(hasDirtyWork()).toBe(true)
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(hasDirtyWork()).toBe(false)
  })

  it('unregisters when the dialog unmounts with a title typed', async () => {
    const view = await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    fireEvent.change(within(dialog).getByRole('textbox', { name: s.titleLabel }), { target: { value: 'plan' } })
    expect(hasDirtyWork()).toBe(true)
    view.unmount()
    expect(hasDirtyWork()).toBe(false)
  })
})

describe('KbDialogHost: create (AC-04)', () => {
  it('renders nothing without a request and the Composer for `create`', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    expect(within(dialog).getByRole('textbox', { name: s.titleLabel })).toBeInTheDocument()
    expect(within(dialog).getByRole('radiogroup', { name: s.templateLabel })).toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: kbStrings.create.templates['meeting-notes'] })).toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: s.blank })).toBeChecked()
  })

  it('offers the writable spaces, the requested one checked', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    const group = await within(dialog).findByRole('radiogroup', { name: s.spaceLabel })
    expect(within(group).getByRole('radio', { name: 'Allye' })).toBeChecked()
    expect(within(group).getByRole('radio', { name: kbStrings.sidebar.company })).not.toBeChecked()
    expect(within(group).getByRole('radio', { name: kbStrings.sidebar.personal })).not.toBeChecked()
  })

  it('creates the page at the top level and opens it (default), then closes', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'plan')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    expect(svc.createPage).toHaveBeenCalledWith({ space: 'ALY', parent: null, title: 'plan' })
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY/plan-newshortid1'))
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('"Stay here" creates without navigating', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'plan')
    await userEvent.click(within(dialog).getByRole('radio', { name: s.stay }))
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
  })

  it('creates under the requested parent', async () => {
    await openDialog({ kind: 'create', spaceKey: 'ALY', parentId: 'p1' })
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'child')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledWith({ space: 'ALY', parent: 'p1', title: 'child' }))
  })

  it('another space is a top-level page there (personal included)', async () => {
    await openDialog({ kind: 'create', spaceKey: 'ALY', parentId: 'p1' })
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.personal }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'note')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledWith({ space: '~me', parent: null, title: 'note' }))
  })

  it('a chosen template sends its Markdown, and an empty title falls back to the template name', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.click(within(dialog).getByRole('radio', { name: kbStrings.create.templates['decision-record'] }))
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    const decision = KB_TEMPLATES.find((t) => t.id === 'decision-record')
    expect(svc.createPage).toHaveBeenCalledWith({
      space: 'ALY',
      parent: null,
      title: kbStrings.create.templates['decision-record'],
      content_md: decision?.markdown,
    })
  })

  it('an empty title with a blank page is a field error and sends nothing', async () => {
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    expect(await within(dialog).findByText(s.titleRequired)).toBeInTheDocument()
    expect(svc.createPage).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: s.prompt })).toBeInTheDocument()
  })

  it('Escape closes a pristine dialog and restores focus', async () => {
    await openDialog(CREATE)
    await screen.findByRole('dialog', { name: s.prompt })
    await waitFor(() => expect(screen.getByRole('textbox', { name: s.titleLabel })).toHaveFocus())
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'probe-show' })).toHaveFocus())
  })

  it('shows a read-only notice, never the Composer, when the space is not writable', async () => {
    svc.tree.mockImplementation(
      treeAnswers({
        ALY: makeKbTree([], { read: true, write: false, delete: false }),
        _company: makeKbTree([], { read: true, write: false, delete: false }),
        '~me': makeKbTree([], { read: true, write: false, delete: false }),
      }),
    )
    await openDialog(CREATE)
    expect(await screen.findByText(s.notAllowed)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: s.titleLabel })).not.toBeInTheDocument()
    expect(svc.createPage).not.toHaveBeenCalled()
  })

  it('a coded API failure shows the KB copy with the server detail once, and no toast', async () => {
    const toastError = vi.spyOn(toast, 'error')
    svc.createPage.mockRejectedValue(kbCodedError('Too many pages in this space', 429, 'KB_LIMIT_EXCEEDED'))
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'plan')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_LIMIT_EXCEEDED)
    expect(alert).toHaveTextContent('Too many pages in this space')
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    expect(screen.getAllByText(kbStrings.shell.errors.KB_LIMIT_EXCEEDED)).toHaveLength(1)
    expect(toastError).not.toHaveBeenCalled()
    // the input is kept and the dialog stays open
    expect(within(dialog).getByRole('textbox', { name: s.titleLabel })).toHaveValue('plan')
  })

  // ALY-343.1 (AC-06, AC-09, BR-06)
  it('a plan refusal says what is full, links to Plan and usage and keeps the title', async () => {
    svc.createPage.mockRejectedValue(
      new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x', details: { feature: 'max_kb_pages', limit: 50, current: 50 } }),
    )
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    const title = within(dialog).getByRole('textbox', { name: s.titleLabel })
    await userEvent.type(title, 'plan')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    expect(await within(dialog).findByText(/limit of 50 knowledge base pages \(50 in use\)/)).toBeInTheDocument()
    expect(title).toHaveValue('plan')
    // R-02 (BR-06): the link asks before the typed title is lost.
    await userEvent.click(within(dialog).getByRole('link', { name: 'Plan and usage' }))
    const ask = await screen.findByRole('alertdialog')
    await userEvent.click(within(ask).getByRole('button', { name: 'Keep editing' }))
    expect(title).toHaveValue('plan')
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    await userEvent.click(within(dialog).getByRole('link', { name: 'Plan and usage' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/settings'))
  })

  it('below md it is a bottom sheet and still creates', async () => {
    stubMediaMd(false)
    await openDialog(CREATE)
    const dialog = await screen.findByRole('dialog', { name: s.prompt })
    // fireEvent: vaul's pointer-up handler reads a computed transform jsdom does not provide
    fireEvent.change(within(dialog).getByRole('textbox', { name: s.titleLabel }), { target: { value: 'plan' } })
    fireEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    expect(svc.createPage).toHaveBeenCalledWith({ space: 'ALY', parent: null, title: 'plan' })
  })
})

describe('KbDialogHost: template (AC-04)', () => {
  const TEMPLATE: KbDialogRequest = { kind: 'template', spaceKey: 'ALY', parentId: null }

  it('lists the four templates and the standard structure of a project space, no blank page', async () => {
    await openDialog(TEMPLATE)
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    for (const name of Object.values(kbStrings.create.templates)) {
      expect(within(dialog).getByRole('radio', { name })).toBeInTheDocument()
    }
    expect(within(dialog).getByRole('radio', { name: s.standard })).toBeInTheDocument()
    expect(within(dialog).queryByRole('radio', { name: s.blank })).not.toBeInTheDocument()
    // the space is fixed by the request
    expect(within(dialog).queryByRole('radiogroup', { name: s.spaceLabel })).not.toBeInTheDocument()
  })

  it('creates a page from the chosen template', async () => {
    await openDialog(TEMPLATE)
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    await userEvent.click(within(dialog).getByRole('radio', { name: kbStrings.create.templates.runbook }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: s.titleLabel }), 'Deploy')
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(1))
    expect(svc.createPage).toHaveBeenCalledWith({
      space: 'ALY',
      parent: null,
      title: 'Deploy',
      content_md: KB_TEMPLATES.find((t) => t.id === 'runbook')?.markdown,
    })
  })

  it('creates the missing pages of the standard structure, skipping existing ones', async () => {
    svc.tree.mockImplementation(
      treeAnswers({ ...writableTrees(), ALY: makeKbTree([makeKbTreeNode('ov', { title: 'overview' })]) }),
    )
    const success = vi.spyOn(toast, 'success')
    await openDialog(TEMPLATE)
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    await userEvent.click(within(dialog).getByRole('radio', { name: s.standard }))
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    await waitFor(() => expect(svc.createPage).toHaveBeenCalledTimes(KB_STANDARD_STRUCTURE.length - 1))
    const titles = svc.createPage.mock.calls.map(([dto]) => dto.title)
    expect(titles).toEqual(KB_STANDARD_STRUCTURE.filter((t) => t !== 'Overview'))
    await waitFor(() => expect(success).toHaveBeenCalledWith(kbStrings.create.standardDone(KB_STANDARD_STRUCTURE.length - 1)))
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })

  it('a standard-structure failure reports what was created, once', async () => {
    const toastError = vi.spyOn(toast, 'error')
    svc.createPage
      .mockResolvedValueOnce(created('overview'))
      .mockRejectedValue(kbCodedError('Not allowed here', 403, 'KB_FORBIDDEN'))
    await openDialog(TEMPLATE)
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    await userEvent.click(within(dialog).getByRole('radio', { name: s.standard }))
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Created: Overview')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(toastError).not.toHaveBeenCalled()
  })

  // ALY-343.1 (AC-09)
  it('a plan refusal half way through the standard structure links to Plan and usage', async () => {
    svc.createPage
      .mockResolvedValueOnce(created('overview'))
      .mockRejectedValue(
        new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x', details: { feature: 'max_kb_pages', limit: 50, current: 50 } }),
      )
    await openDialog(TEMPLATE)
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    await userEvent.click(within(dialog).getByRole('radio', { name: s.standard }))
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${s.submit}`) }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Created: Overview')
    expect(within(alert).getByRole('link', { name: 'Plan and usage' })).toBeInTheDocument()
  })

  it('a company space has no standard structure', async () => {
    await openDialog({ kind: 'template', spaceKey: '_company', parentId: null })
    const dialog = await screen.findByRole('dialog', { name: s.promptTemplate })
    expect(within(dialog).queryByRole('radio', { name: s.standard })).not.toBeInTheDocument()
  })
})

describe('KbDialogHost: capture (AC-04)', () => {
  it('captures into the personal Inbox, opens the note, toasts and closes', async () => {
    const success = vi.spyOn(toast, 'success')
    await openDialog({ kind: 'capture' })
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(1))
    expect(svc.capture).toHaveBeenCalledWith({ content_md: '' })
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY/capture-newshortid1'))
    expect(success).toHaveBeenCalledWith(kbStrings.personal.captureCreated)
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a full Inbox says so by limit name, once', async () => {
    const toastError = vi.spyOn(toast, 'error')
    const error = kbCodedError('children limit', 429, 'KB_LIMIT_EXCEEDED') as Error & { details?: unknown }
    error.details = { limit: 'children_per_parent' }
    svc.capture.mockRejectedValue(error)
    await openDialog({ kind: 'capture' })
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(kbStrings.personal.inboxFull)
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
  })

  it('any other failure goes through the mapped error copy and server detail, once', async () => {
    const toastError = vi.spyOn(toast, 'error')
    svc.capture.mockRejectedValue(kbCodedError('No personal space for you', 403, 'KB_FORBIDDEN'))
    await openDialog({ kind: 'capture' })
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(toastError.mock.calls[0][1]).toMatchObject({ description: 'No personal space for you' })
  })

  it('Alt+N captures', async () => {
    await openDialog(CREATE, '/kb/ALY', false)
    await userEvent.keyboard('{Alt>}n{/Alt}')
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(1))
  })

  it('Alt+N is ignored while another dialog is open', async () => {
    await openDialog(CREATE)
    await screen.findByRole('dialog', { name: s.prompt })
    await userEvent.keyboard('{Alt>}n{/Alt}')
    expect(svc.capture).not.toHaveBeenCalled()
  })
})

describe('KbDialogHost: source rules (AC-08)', () => {
  const sources = import.meta.glob('../dialogs/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

  it.each(Object.entries(sources))('%s has no .open() call, raw HTML or Cmd/Ctrl+K binding', (_file, source) => {
    expect(source).not.toMatch(/\.open\(/)
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
    expect(source).not.toMatch(/key\s*===?\s*['"]k['"]/i)
  })
})
