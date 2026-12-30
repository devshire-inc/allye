import { act, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { toast } from '@v2/ui'
import type { EditorServices } from '@v2/patterns'
import * as attachments from '@/lib/kb-attachments'
import { kbService, KbApiError } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { reportKbAttachmentIssue } from '../kb-attachments-adapter'
import { FULL_CAPS, kbPageWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

// ALY-73.4 (AC-02, AC-14): the screen adapts lib/kb-attachments and the KB search onto the editor's injected
// contracts (a pattern cannot import them) and reports each attachment failure through ONE toast.

interface Props {
  [key: string]: unknown
}
const captured = vi.hoisted(() => ({
  editor: [] as Props[],
  viewer: [] as Props[],
  resolver: { url: vi.fn() },
  fakeEditor: { isDestroyed: false },
}))
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { tree: vi.fn(), search: vi.fn(), updatePage: vi.fn(), closeSession: vi.fn(), presence: vi.fn() } }
})
vi.mock('@/lib/kb-attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kb-attachments')>()
  return {
    ...actual,
    getKbAttachmentResolver: vi.fn(() => captured.resolver),
    uploadKbAttachment: vi.fn(),
    openKbAttachment: vi.fn(),
    bindKbAttachments: vi.fn(() => () => {}),
  }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})
vi.mock('@/components/kb/editor/page-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/kb/editor/page-context')>()
  return {
    ...actual,
    createEditorPort: () => ({
      getMarkdown: () => '# Intro',
      applyMarkdown: () => true,
      insertMarkdown: () => {},
      focus: () => {},
      setEditable: () => {},
      headings: () => [],
    }),
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: (props: Props) => {
    captured.viewer.push(props)
    return <div data-testid="viewer" />
  },
  Editor: (props: Props) => {
    captured.editor.push(props)
    useEffect(() => {
      ;(props.onEditorReady as ((editor: unknown) => void) | undefined)?.(captured.fakeEditor)
    }, [props.onEditorReady])
    return <div data-testid="editor" />
  },
}))

const svc = vi.mocked(kbService)
const lib = vi.mocked(attachments)
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const READER: KbCapabilities = { read: true, write: false, delete: false }
const servicesOf = () => captured.editor[captured.editor.length - 1].services as EditorServices
const errorToast = () => vi.mocked(toast.error).mock.calls

function mount(capabilities: KbCapabilities, client = makeQueryClient()) {
  const page = makeKbPage({ capabilities })
  const Wrapper = kbPageWrapper(page, client)
  return render(<KbPage />, { wrapper: Wrapper })
}

beforeEach(() => {
  captured.editor.length = 0
  captured.viewer.length = 0
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockReset()
  svc.tree.mockResolvedValue(makeKbTree([]))
  svc.search.mockReset()
  lib.uploadKbAttachment.mockReset()
  lib.openKbAttachment.mockReset()
  lib.getKbAttachmentResolver.mockClear()
  vi.mocked(toast.error).mockClear()
})
afterEach(() => vi.clearAllMocks())

describe('editor services of the kb preset', () => {
  it('maps lib/kb-attachments onto the editor attachments contract', async () => {
    mount(WRITER)
    await screen.findByTestId('editor')
    const services = servicesOf()
    expect(lib.getKbAttachmentResolver).toHaveBeenCalledWith('page-1', 't1')
    expect(services.resolver).toBe(captured.resolver)
    expect(services.bindAttachments).toBe(attachments.bindKbAttachments)
    const a = services.attachments!
    expect(a.validate).toBe(attachments.validateKbAttachmentFile)
    expect(a.isAborted).toBe(attachments.isKbUploadAborted)
    expect(a.label).toBe(attachments.kbAttachmentLabel)
    expect(a.ref).toBe(attachments.kbAttachmentRef)
    expect(a.accept).toEqual({ image: attachments.KB_IMAGE_MIME_TYPES, file: attachments.KB_FILE_MIME_TYPES })
    expect(a.validate({ type: 'image/png', size: 10 } as File)).toEqual({ ok: true, kind: 'image' })
    expect(a.validate({ type: 'application/x-msdownload', size: 10 } as File)).toEqual({ ok: false, reason: 'type' })
  })

  it('upload goes to the page with the signal and progress, and resolves { id, kind }', async () => {
    lib.uploadKbAttachment.mockResolvedValue({ attachment: { id: 'att-1' }, kind: 'image' } as never)
    mount(WRITER)
    await screen.findByTestId('editor')
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    const signal = new AbortController().signal
    const onProgress = vi.fn()
    await expect(servicesOf().attachments!.upload(file, { signal, onProgress })).resolves.toEqual({ id: 'att-1', kind: 'image' })
    expect(lib.uploadKbAttachment).toHaveBeenCalledWith('page-1', file, { signal, onProgress })
  })

  it('openAttachment resolves when opened and rejects when the lib reports a file error', async () => {
    mount(WRITER)
    await screen.findByTestId('editor')
    lib.openKbAttachment.mockResolvedValueOnce(undefined)
    await expect(servicesOf().attachments!.openAttachment('att-1')).resolves.toBeUndefined()
    expect(lib.openKbAttachment).toHaveBeenCalledWith(captured.resolver, 'att-1', expect.objectContaining({ onFileError: expect.any(Function) }))
    lib.openKbAttachment.mockImplementationOnce(async (_resolver, _id, options) => options?.onFileError?.())
    await expect(servicesOf().attachments!.openAttachment('att-2')).rejects.toThrow()
  })

  it('the page picker searches the KB (personal included) and maps hits; local pages come from cached trees', async () => {
    svc.search.mockResolvedValue([
      { short_id: 'abcdefghij', title: 'Found', heading_path: ['A', 'B'], space_kind: 'personal' },
    ] as never)
    const client = makeQueryClient()
    const tree = makeKbTree([
      makeKbTreeNode('hand', { title: 'Handbook', short_id: 'hhhhhhhhhh' }),
      makeKbTreeNode('page-1', { title: 'Handbook of self', short_id: 'abcdefghij' }),
    ])
    svc.tree.mockResolvedValue(tree)
    mount(WRITER, client)
    await screen.findByTestId('editor')
    await waitFor(() => expect(client.getQueryData(queryKeys.kb.tree('ALY'))).toEqual(tree))
    const services = servicesOf()
    await expect(services.searchPages!('hand', { signal: new AbortController().signal })).resolves.toEqual([
      { shortId: 'abcdefghij', title: 'Found', headingPath: ['A', 'B'], personal: true },
    ])
    expect(svc.search).toHaveBeenCalledWith({ q: 'hand', include_personal: true, limit: 10 })
    // The page itself is never offered as a link target.
    expect(services.localPages!('hand')).toEqual([{ shortId: 'hhhhhhhhhh', title: 'Handbook', personal: false }])
    expect(services.describeError!(new KbApiError({ code: 'KB_FORBIDDEN', status: 403, message: 'no' })).title).toBe(
      kbStrings.shell.errors.KB_FORBIDDEN,
    )
  })

  it('canWrite is a live function of the page capability', async () => {
    mount(WRITER)
    await screen.findByTestId('editor')
    expect(typeof servicesOf().canWrite).toBe('function')
    expect((servicesOf().canWrite as () => boolean)()).toBe(true)
  })

  it('the personal space is hosted as personal', async () => {
    const page = makeKbPage({ capabilities: FULL_CAPS, space_kind: 'personal', url_path: '/kb/~me/note-abcdefghij' })
    render(<KbPage />, { wrapper: kbPageWrapper(page) })
    await screen.findByTestId('editor')
    expect(servicesOf()).toMatchObject({ hostPersonal: true, urlPath: '/kb/~me/note-abcdefghij' })
  })
})

describe('attachment failures: ONE toast each (AC-14)', () => {
  const file = new File(['x'], 'a.exe', { type: 'application/x-msdownload' })

  it('a client rejection shows its fixed copy', () => {
    reportKbAttachmentIssue({ type: 'rejected', file, reason: 'imageSize' })
    expect(errorToast()).toHaveLength(1)
    expect(errorToast()[0][0]).toBe(kbStrings.attachments.rejected.imageSize)
  })

  it('an API upload failure shows the attachment copy of its limit plus the server detail', () => {
    const error = new KbApiError({ code: 'KB_LIMIT_EXCEEDED', status: 422, message: 'Tenant storage is 98 percent full', details: { limit: 'tenant_attachment_storage' } })
    reportKbAttachmentIssue({ type: 'upload', file, error })
    expect(errorToast()).toHaveLength(1)
    const [title, options] = errorToast()[0] as [string, { description?: string }]
    expect(title).toBe(kbStrings.attachments.errors.storageFull)
    expect(options.description).toBe('Tenant storage is 98 percent full')
  })

  it('a PLAN_LIMIT_REACHED storage_mb refusal shows the mapped MB message once, per error, without stacking (ALY-239.6)', () => {
    const error = new KbApiError({
      code: null,
      serverCode: 'PLAN_LIMIT_REACHED',
      status: 403,
      message: 'Plan limit reached',
      details: { feature: 'storage_mb', limit: 500, current: 498 },
    })
    const sentence = 'Storage is full: used 498 of 500 MB. Delete attachments you no longer need, then try again.'
    reportKbAttachmentIssue({ type: 'upload', file, error })
    expect(errorToast()).toHaveLength(1)
    expect(errorToast()[0][0]).toBe(sentence)
    expect(errorToast()[0][1]).toBeUndefined()
    reportKbAttachmentIssue({ type: 'upload', file, error })
    expect(errorToast()).toHaveLength(2)
    expect(errorToast().map((c) => c[0])).toEqual([sentence, sentence])
  })

  it('a network/upload failure of the client flow shows its copy without a description', () => {
    reportKbAttachmentIssue({ type: 'upload', file, error: new attachments.KbAttachmentClientError('network') })
    expect(errorToast()).toHaveLength(1)
    expect(errorToast()[0][0]).toBe(kbStrings.attachments.errors.network)
    expect(errorToast()[0][1]).toBeUndefined()
  })

  it('an attachment that cannot be opened says so once', () => {
    reportKbAttachmentIssue({ type: 'open', id: 'att-1', error: new Error('x') })
    expect(errorToast()).toHaveLength(1)
    expect(errorToast()[0][0]).toBe(kbStrings.attachments.file.openFailed)
  })

  it('the editor reports through the services handler', async () => {
    mount(WRITER)
    await screen.findByTestId('editor')
    servicesOf().onAttachmentError!({ type: 'rejected', file, reason: 'type' })
    expect(errorToast()).toHaveLength(1)
    expect(errorToast()[0][0]).toBe(kbStrings.attachments.rejected.type)
  })
})

describe('viewer attachments of a reader', () => {
  it('binds the page resolver and the lib binder to the viewer and reports an unopenable file once', async () => {
    mount(READER)
    await screen.findByTestId('viewer')
    const kb = captured.viewer[captured.viewer.length - 1].kb as {
      attachments: unknown
      bindAttachments: unknown
      onAttachmentError: () => void
    }
    expect(lib.getKbAttachmentResolver).toHaveBeenCalledWith('page-1', 't1')
    expect(kb.attachments).toBe(captured.resolver)
    expect(kb.bindAttachments).toBe(attachments.bindKbAttachments)
    kb.onAttachmentError()
    await waitFor(() => expect(errorToast()).toHaveLength(1))
    expect(errorToast()[0][0]).toBe(kbStrings.attachments.file.openFailed)
  })
})

describe('page picker team scope (ALY-156 AC-06, AC-20)', () => {
  const BASE = { q: 'hand', include_personal: true, limit: 10 }
  const signal = () => new AbortController().signal

  it('sends the team of the team-scope store, read when the picker searches', async () => {
    svc.search.mockResolvedValue([])
    teamScopeStore.setReady('team-a', true)
    mount(WRITER)
    await screen.findByTestId('editor')
    // The editor reads its services once at mount: the same functions must follow a later team change.
    const services = servicesOf()
    await services.searchPages!('hand', { signal: signal() })
    expect(svc.search).toHaveBeenLastCalledWith({ ...BASE, team_id: 'team-a' })

    act(() => teamScopeStore.setReady('team-b', true))
    await services.searchPages!('hand', { signal: signal() })
    expect(svc.search).toHaveBeenLastCalledWith({ ...BASE, team_id: 'team-b' })
    expect(svc.search).toHaveBeenCalledTimes(2)
  })

  it('returns no hits and sends no request while the team is pending', async () => {
    svc.search.mockResolvedValue([{ short_id: 'abcdefghij', title: 'Found', heading_path: [], space_kind: 'project' }] as never)
    teamScopeStore.setPending()
    mount(WRITER)
    await screen.findByTestId('editor')
    await expect(servicesOf().searchPages!('hand', { signal: signal() })).resolves.toEqual([])
    expect(svc.search).not.toHaveBeenCalled()
  })
})
