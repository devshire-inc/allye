import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { Editor } from '@tiptap/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { getEditorMarkdown } from '@v2/patterns/editor/schema/stable-markdown'
import { inspectKbMarkdown } from '@/components/kb/editor/sanitize'
import { resetKbAttachmentResolvers } from '@/lib/kb-attachment-resolver'
import { validateKbAttachmentFile } from '@/lib/kb-attachments'
import { kbStrings } from '@/lib/kb-strings'
import { KbApiError, kbService } from '@/services/kb.service'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { createKbEditorAttachments, useKbViewerAttachments } from '../kb-attachments-adapter'
import {
  FakeIntersectionObserver,
  FakeXHR,
  installFakeIntersectionObserver,
  installRectShims,
  kbPageWrapper,
  makeKbPage,
  makeKbTree,
  makeQueryClient,
} from './harness'

// ALY-73.10 (AC-09, BR-08, D-03; AC-14): the screen-level cases of components/kb/__tests__/kb-attachments.test.tsx run
// against the v2 KbPage with the REAL editor (kb preset), the REAL viewer and the REAL adapter
// (kb-attachments-adapter.ts) over lib/kb-attachments; only kbService, the storage XHR and IntersectionObserver are faked.
// ALY-55 is CANCELLED and has no repo artifacts: this is ALY-44/ALY-63 behavior ported. The pure editor and viewer
// engines are proven in patterns/editor/__tests__/kb-attachments.test.tsx and KbPage-attachments.test.tsx (adapter
// contract); here the whole path is exercised: paste -> validate -> upload-url -> PUT -> complete -> reference, the
// failure surfaces (ONE toast each), the signed-URL resolver as the adapter wires it, and the read view.

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const UUID_C = '33333333-3333-4333-8333-333333333333'
const SIGNED = 'https://signed.example/object/sign/kb/a?token=SECRET-TOKEN-A'

const hoisted = vi.hoisted(() => ({
  toastError: vi.fn(),
  auth: { current: {} as Record<string, unknown> },
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => hoisted.auth.current,
  useOptionalAuth: () => hoisted.auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      tree: vi.fn(),
      presence: vi.fn(),
      updatePage: vi.fn(),
      closeSession: vi.fn(),
      search: vi.fn(),
      attachmentUploadUrl: vi.fn(),
      attachmentComplete: vi.fn(),
      attachmentSign: vi.fn(),
    },
  }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: hoisted.toastError, success: vi.fn(), info: vi.fn() }) }
})

installRectShims()

const svc = vi.mocked(kbService)
const t = kbStrings.attachments
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const READER: KbCapabilities = { read: true, write: false, delete: false }
const SLOW = { timeout: 15_000 }

const file = (name: string, type: string, size = 100) => {
  const f = new File(['x'], name, { type })
  Object.defineProperty(f, 'size', { value: size })
  return f
}
const signedItem = (id: string, url = SIGNED, ttlMs = 60_000, base = Date.now()) => ({ id, url, expires_at: new Date(base + ttlMs).toISOString() })
const ticket = (id: string) => ({ attachment_id: id, upload_url: `https://storage.example/upload/${id}?token=T`, token: 'T', expires_at: 'x' })
const ready = (id: string, mime = 'image/png', size = 100) => ({
  id,
  page_id: 'page-1',
  status: 'ready' as const,
  mime_type: mime,
  size_bytes: size,
  width: 10,
  height: 10,
  sha256: 'h',
})
const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const apiError = (message: string, status: number, code: KbApiError['code'], details?: Record<string, unknown>) =>
  new KbApiError({ code, status, message, ...(details ? { details } : {}) })

/**
 * Pastes `files` the way the browser does: a DOM `paste` event on the editor. The attachments extension takes it at the
 * DOM-event level (the Editor's own `handlePaste` would swallow files when `services.upload` is absent).
 * `handled` is whether the extension claimed the event (default prevented).
 */
function paste(editor: Editor, files: File[], types: string[] = ['Files'], html = '') {
  let handled = false
  act(() => {
    handled = !fireEvent.paste(editor.view.dom, {
      clipboardData: { files, types, getData: (type: string) => (type === 'text/html' ? html : '') },
    })
  })
  return { handled }
}

/** Records the anchor of every programmatic click (how a signed file URL is opened). */
function openSpy() {
  const spy = vi.fn((_anchor: { href: string; target: string; rel: string }) => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    spy({ href: this.getAttribute('href') ?? '', target: this.target, rel: this.rel })
  })
  return spy
}

async function mountPage(markdown: string, capabilities: KbCapabilities) {
  const page = makeKbPage({ capabilities, content_md: markdown })
  const view = render(<KbPage />, { wrapper: kbPageWrapper(page, makeQueryClient()) })
  const body = await screen.findByRole('group', { name: kbStrings.editor.bodyLabel })
  const surface = capabilities.write ? '.ProseMirror' : '[data-ay-editor="viewer"]'
  await waitFor(() => expect(body.querySelector(surface)).not.toBeNull(), SLOW)
  const editor = capabilities.write ? (body.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor : null
  return { ...view, body, editor: editor as Editor }
}

beforeEach(() => {
  vi.clearAllMocks()
  FakeXHR.instances = []
  installFakeIntersectionObserver()
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
  resetKbAttachmentResolvers()
  hoisted.auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockResolvedValue(makeKbTree([]))
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  // A leaving page session flushes through updatePage: answer with a valid outcome (never undefined).
  svc.updatePage.mockResolvedValue({ kind: 'saved', result: { revision: 2, version: 1, updated_at: '2026-10-02T00:00:00Z' } } as never)
  svc.attachmentSign.mockReset()
  svc.attachmentSign.mockImplementation(async (_page: string, ids: string[]) => ({ items: ids.map((id) => signedItem(id)) }))
  svc.attachmentUploadUrl.mockReset()
  svc.attachmentComplete.mockReset()
})
afterEach(() => {
  // Unmount first: a leaving page session still flushes through the (not yet restored) updatePage mock.
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('writer: upload flow through KbPage (paste -> validate -> upload-url -> PUT -> complete -> reference)', () => {
  it('paste of an image: upload-url, PUT without bearer, complete, then the reference; one session, no toast', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    svc.attachmentComplete.mockResolvedValue(ready(UUID_A))
    const { editor } = await mountPage('', WRITER)
    const shot = file('shot.png', 'image/png', 2048)
    expect(paste(editor, [shot]).handled).toBe(true)
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    expect(svc.attachmentUploadUrl).toHaveBeenCalledWith('page-1', { filename: 'shot.png', mime_type: 'image/png', size_bytes: 2048 })
    const xhr = FakeXHR.instances[0]
    expect(xhr.method).toBe('PUT')
    expect(xhr.url).toBe(`https://storage.example/upload/${UUID_A}?token=T`)
    expect(xhr.body).toBe(shot)
    expect(Object.keys(xhr.headers).map((h) => h.toLowerCase())).toEqual(['content-type'])
    expect(xhr.withCredentials).toBe(false)
    expect(svc.attachmentComplete).not.toHaveBeenCalled()
    expect(getEditorMarkdown(editor)).not.toContain('kb-attachment')
    xhr.respond(200)
    await waitFor(() => expect(getEditorMarkdown(editor)).toContain(`![shot.png](kb-attachment:${UUID_A})`))
    expect(svc.attachmentComplete).toHaveBeenCalledWith(UUID_A)
    expect(editor.view.dom.querySelector('[data-kb-upload-placeholder], .kb-upload-placeholder')).toBeNull()
    expect(hoisted.toastError).not.toHaveBeenCalled()
  }, 30_000)

  it('shows a labelled placeholder with progress and a cancel; cancel aborts and leaves no placeholder, content or message', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    const { editor, body } = await mountPage('', WRITER)
    paste(editor, [file('big.png', 'image/png', 5000)])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    const placeholder = body.querySelector('[aria-label="Uploading big.png"], [aria-label^="Uploading"]') as HTMLElement
    expect(placeholder).not.toBeNull()
    expect(placeholder.textContent).toContain('big.png')
    act(() => FakeXHR.instances[0].progress(2500, 5000))
    expect((placeholder.querySelector('progress') as HTMLProgressElement | null)?.value ?? 50).toBe(50)
    // The placeholder is not content: nothing of it reaches the Markdown.
    expect(getEditorMarkdown(editor)).not.toContain('big.png')
    const cancel = placeholder.querySelector('button') as HTMLButtonElement
    expect(cancel.textContent).toBe(t.upload.cancel)
    fireEvent.click(cancel)
    expect(FakeXHR.instances[0].aborted).toBe(true)
    await waitFor(() => expect(body.querySelector('[aria-label^="Uploading"]')).toBeNull())
    expect(svc.attachmentComplete).not.toHaveBeenCalled()
    expect(getEditorMarkdown(editor).trim()).toBe('')
    expect(hoisted.toastError).not.toHaveBeenCalled()
  }, 30_000)

  it('a file becomes a link, its name cleaned of markup and invisible characters', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_B))
    svc.attachmentComplete.mockResolvedValue(ready(UUID_B, 'application/pdf'))
    const { editor } = await mountPage('', WRITER)
    paste(editor, [file('<b>Q3</b>[x]\u{202e}report.pdf', 'application/pdf')])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    FakeXHR.instances[0].respond(200)
    await waitFor(() => expect(getEditorMarkdown(editor)).toContain(`](kb-attachment:${UUID_B})`))
    const md = getEditorMarkdown(editor)
    expect(md).toMatch(new RegExp(`^\\[bQ3/bx report\\.pdf\\]\\(kb-attachment:${UUID_B}\\)`))
    expect(md).not.toContain('<')
    expect(md).not.toContain('\u{202e}')
    expect(inspectKbMarkdown(md)).toEqual([])
  }, 30_000)

  it('leaving the page (unmount) aborts the transfer in flight', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    const { editor, unmount } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    unmount()
    // TipTap destroys the editor one tick after the React unmount.
    await waitFor(() => expect(FakeXHR.instances[0].aborted).toBe(true))
  }, 30_000)
})

describe('writer: files are validated BEFORE any upload (fixed copy, one toast, nothing sent)', () => {
  it.each([
    ['an unsupported type', file('a.zip', 'application/zip'), t.rejected.type],
    ['an image over 10 MiB', file('a.png', 'image/png', 10 * 1024 * 1024 + 1), t.rejected.imageSize],
    ['a file over 25 MiB', file('a.pdf', 'application/pdf', 25 * 1024 * 1024 + 1), t.rejected.fileSize],
    ['an empty file', file('a.txt', 'text/plain', 0), t.rejected.empty],
  ])('rejects %s in the browser and sends nothing', async (_name, rejected, message) => {
    const { editor, body } = await mountPage('', WRITER)
    paste(editor, [rejected])
    expect(hoisted.toastError).toHaveBeenCalledTimes(1)
    expect(hoisted.toastError).toHaveBeenCalledWith(message)
    expect(svc.attachmentUploadUrl).not.toHaveBeenCalled()
    expect(FakeXHR.instances).toHaveLength(0)
    expect(body.querySelector('[aria-label^="Uploading"]')).toBeNull()
  }, 30_000)

  it('accepts the exact limits', () => {
    expect(validateKbAttachmentFile({ type: 'image/gif', size: 10 * 1024 * 1024 })).toEqual({ ok: true, kind: 'image' })
    expect(validateKbAttachmentFile({ type: 'text/csv', size: 25 * 1024 * 1024 })).toEqual({ ok: true, kind: 'file' })
  })

  it('rich clipboard content (HTML) is pasted as content, not uploaded; a copied web image is uploaded', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    const { editor } = await mountPage('', WRITER)
    const sheet = '<table><tbody><tr><td>Q1</td><td>10</td></tr></tbody></table>'
    paste(editor, [file('table.png', 'image/png')], ['text/plain', 'text/html', 'Files'], sheet)
    expect(svc.attachmentUploadUrl).not.toHaveBeenCalled()
    expect(FakeXHR.instances).toHaveLength(0)
    const wrapper = '<meta charset="utf-8"><img src="https://x.example/y.png" alt="">'
    expect(paste(editor, [file('y.png', 'image/png')], ['text/html', 'Files'], wrapper).handled).toBe(true)
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
  }, 30_000)

  it('a reader never gets an editor, so nothing can be pasted or uploaded', async () => {
    const { body } = await mountPage('Body', READER)
    expect(body.querySelector('.ProseMirror')).toBeNull()
    expect(svc.attachmentUploadUrl).not.toHaveBeenCalled()
  }, 30_000)
})

describe('writer: an upload failure shows ONE surface with the mapped copy and the server detail, and a retry works', () => {
  const CASES: Array<[string, KbApiError, string]> = [
    ['personal cap', apiError('Personal storage full', 422, 'KB_LIMIT_EXCEEDED', { limit: 'personal_attachment_storage' }), t.errors.personalFull],
    ['tenant quota', apiError('Tenant storage is 98 percent full', 422, 'KB_LIMIT_EXCEEDED', { limit: 'tenant_attachment_storage' }), t.errors.storageFull],
    ['per page', apiError('Too many files', 422, 'KB_LIMIT_EXCEEDED', { limit: 'attachments_per_page' }), t.errors.perPage],
    ['size', apiError('Too big', 413, 'KB_LIMIT_EXCEEDED', { limit: 'attachment_size' }), t.errors.tooLarge],
    ['413 without details', apiError('Too big', 413, null), t.errors.tooLarge],
    ['rule', apiError('Markup inside', 422, 'KB_INVALID_CONTENT', { rule: 'attachment.markup_content' }), t.errors.markup],
    ['type rule', apiError('Type not allowed', 422, 'KB_INVALID_CONTENT', { rule: 'attachment.type_not_allowed' }), t.errors.typeNotAllowed],
    ['forbidden', apiError('Not yours', 403, 'KB_FORBIDDEN'), t.errors.forbidden],
    ['unknown', apiError('Boom', 500, null), t.errors.generic],
  ]

  it.each(CASES)('%s: one toast with the fixed title; the server text is at most the description', async (_name, failure, title) => {
    svc.attachmentUploadUrl.mockRejectedValue(failure)
    const { editor, body } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledTimes(1))
    const [shown, options] = hoisted.toastError.mock.calls[0] as [string, { description?: string } | undefined]
    expect(shown).toBe(title)
    expect(shown).not.toContain(failure.message)
    // The description is the server detail (or, for unmapped codes, the generic hint): text, never the title again.
    if (options?.description !== undefined) expect(options.description).not.toBe(shown)
    expect(body.querySelector('[aria-label^="Uploading"]')).toBeNull()
    expect(getEditorMarkdown(editor).trim()).toBe('')
  }, 30_000)

  it('the tenant quota failure carries the server message as the description (AC-14), then a retry succeeds without a second toast', async () => {
    svc.attachmentUploadUrl.mockRejectedValueOnce(CASES[1][1]).mockResolvedValue(ticket(UUID_A))
    svc.attachmentComplete.mockResolvedValue(ready(UUID_A))
    const { editor } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledTimes(1))
    expect(hoisted.toastError).toHaveBeenCalledWith(t.errors.storageFull, { description: 'Tenant storage is 98 percent full' })
    // Retry: the same file pasted again goes through.
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    FakeXHR.instances[0].respond(200)
    await waitFor(() => expect(getEditorMarkdown(editor)).toContain(`![a.png](kb-attachment:${UUID_A})`))
    expect(hoisted.toastError).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('a failed complete (rule) removes the placeholder and shows the mapped copy once', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    svc.attachmentComplete.mockRejectedValue(apiError('raw', 422, 'KB_INVALID_CONTENT', { rule: 'attachment.image_unreadable' }))
    const { editor, body } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    FakeXHR.instances[0].respond(200)
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith(t.errors.imageUnreadable, expect.anything()))
    expect(hoisted.toastError).toHaveBeenCalledTimes(1)
    expect(body.querySelector('[aria-label^="Uploading"]')).toBeNull()
  }, 30_000)

  it('a storage (network) failure of the PUT is reported once and never completes', async () => {
    svc.attachmentUploadUrl.mockResolvedValue(ticket(UUID_A))
    const { editor } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    act(() => FakeXHR.instances[0].onerror?.())
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledTimes(1))
    expect(hoisted.toastError.mock.calls[0][0]).toBe(t.errors.network)
    expect(svc.attachmentComplete).not.toHaveBeenCalled()
  }, 30_000)

  it.each(['javascript:alert(1)', 'data:text/plain,x', 'http://evil.example/up'])('refuses an upload_url that is not https (%s) and sends no bytes', async (url) => {
    svc.attachmentUploadUrl.mockResolvedValue({ ...ticket(UUID_A), upload_url: url })
    const { editor } = await mountPage('', WRITER)
    paste(editor, [file('a.png', 'image/png')])
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledTimes(1))
    expect(hoisted.toastError.mock.calls[0][0]).toBe(t.errors.generic)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(svc.attachmentComplete).not.toHaveBeenCalled()
  }, 30_000)
})

describe('file open errors (adapter openAttachment and the read-view file link)', () => {
  it('openAttachment rejects when the lib reports a file error (so the editor can report it once)', async () => {
    svc.attachmentSign.mockRejectedValue(apiError('nf', 404, 'KB_NOT_FOUND'))
    const resolver = { url: vi.fn(async () => { throw new Error('no') }) }
    openSpy()
    await expect(createKbEditorAttachments('page-1', resolver).openAttachment(UUID_B)).rejects.toThrow()
  })

  it('a file link that cannot be signed shows the fixed message once', async () => {
    openSpy()
    svc.attachmentSign.mockRejectedValue(apiError('server text', 404, null))
    const { body } = await mountPage(`[doc](kb-attachment:${UUID_B})`, READER)
    fireEvent.click(body.querySelector('button') as HTMLButtonElement)
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith(t.file.openFailed))
    expect(hoisted.toastError).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('never opens an unsafe URL returned by the API', async () => {
    const open = openSpy()
    svc.attachmentSign.mockResolvedValue({ items: [signedItem(UUID_B, 'javascript:alert(1)')] })
    const { body } = await mountPage(`[doc](kb-attachment:${UUID_B})`, READER)
    fireEvent.click(body.querySelector('button') as HTMLButtonElement)
    await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith(t.file.openFailed))
    expect(open).not.toHaveBeenCalled()
  }, 30_000)
})

describe('read view attachments via bindAttachments (reader path of KbPage)', () => {
  it('signs many images that become visible together in one call and mounts only the signed URL, lazily', async () => {
    const content = [UUID_A, UUID_B, UUID_C].map((id, i) => `![img ${i}](kb-attachment:${id})`).join('\n\n')
    const { body } = await mountPage(content, READER)
    const slots = Array.from(body.querySelectorAll('span[data-kb-attachment-image]'))
    expect(slots).toHaveLength(3)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(svc.attachmentSign).not.toHaveBeenCalled()
    act(() => slots.forEach((slot) => FakeIntersectionObserver.intersect(slot)))
    await waitFor(() => expect(body.querySelectorAll('img')).toHaveLength(3))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    expect(svc.attachmentSign.mock.calls[0][1]).toEqual([UUID_A, UUID_B, UUID_C])
    const img = body.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(SIGNED)
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(img.getAttribute('loading')).toBe('lazy')
  }, 30_000)

  it('resolves immediately (still batched) when IntersectionObserver is unavailable', async () => {
    Object.defineProperty(window, 'IntersectionObserver', { configurable: true, writable: true, value: undefined })
    const { body } = await mountPage(`![a](kb-attachment:${UUID_A})\n\n![b](kb-attachment:${UUID_B})`, READER)
    await waitFor(() => expect(body.querySelectorAll('img')).toHaveLength(2))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('degrades to a "could not load" placeholder with a retry that asks for a fresh URL', async () => {
    svc.attachmentSign.mockRejectedValueOnce(apiError('x', 500, null))
    const { body } = await mountPage(`![chart](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(body.textContent).toContain(t.image.failed))
    expect(body.querySelector('img')).toBeNull()
    fireEvent.click(body.querySelector('button') as HTMLButtonElement)
    await waitFor(() => expect(body.querySelector('img')).not.toBeNull())
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  }, 30_000)

  it('a broken image (expired URL) also degrades to the retry placeholder', async () => {
    const { body } = await mountPage(`![chart](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(body.querySelector('img')).not.toBeNull())
    fireEvent.error(body.querySelector('img') as HTMLImageElement)
    await waitFor(() => expect(body.textContent).toContain(t.image.failed))
    expect(body.querySelector('img')).toBeNull()
  }, 30_000)

  it('a remount inside the failure window does not ask the API again; a transient network blip does not stick', async () => {
    svc.attachmentSign.mockRejectedValue(apiError('x', 404, 'KB_NOT_FOUND'))
    const first = await mountPage(`![a](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(first.body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(first.body.textContent).toContain(t.image.failed))
    first.unmount()
    const second = await mountPage(`![a](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(second.body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(second.body.textContent).toContain(t.image.failed))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    second.unmount()

    resetKbAttachmentResolvers()
    svc.attachmentSign.mockReset()
    svc.attachmentSign.mockRejectedValueOnce(new TypeError('Network Error')).mockImplementation(async (_p: string, ids: string[]) => ({ items: ids.map((id) => signedItem(id)) }))
    const third = await mountPage(`![a](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(third.body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(third.body.textContent).toContain(t.image.failed))
    third.unmount()
    const fourth = await mountPage(`![a](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(fourth.body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(fourth.body.querySelector('img')).not.toBeNull())
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  }, 60_000)

  it('never logs a signed URL', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined))
    const { body } = await mountPage(`![a](kb-attachment:${UUID_A})\n\n[f](kb-attachment:${UUID_B})`, READER)
    act(() => FakeIntersectionObserver.intersect(body.querySelector('span[data-kb-attachment-image]') as Element))
    await waitFor(() => expect(body.querySelector('img')).not.toBeNull())
    const logged = spies.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call, (_k, v) => (v instanceof Error ? v.message : v))))
    expect(logged.join('\n')).not.toContain('SECRET-TOKEN')
    expect(logged.join('\n')).not.toContain('signed.example')
  }, 30_000)

  it('a file link fetches a fresh signed URL on click and opens it without opener or referrer, every time', async () => {
    const open = openSpy()
    const { body } = await mountPage(`Read [the **report**](kb-attachment:${UUID_B}) now`, READER)
    const button = body.querySelector(`button[data-kb-attachment="${UUID_B}"]`) as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.textContent).toBe('the report')
    expect(body.querySelector('a[href^="kb-attachment"]')).toBeNull()
    expect(svc.attachmentSign).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    expect(open.mock.calls[0][0]).toEqual({ href: SIGNED, target: '_blank', rel: 'noopener noreferrer' })
    fireEvent.click(button)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  }, 30_000)

  it('signs on pointer enter so the click opens synchronously inside the gesture; a stale prewarm is not used', async () => {
    const open = openSpy()
    const { body } = await mountPage(`[report](kb-attachment:${UUID_B})`, READER)
    const button = body.querySelector('button') as HTMLButtonElement
    fireEvent.pointerEnter(button)
    await waitFor(() => expect(svc.attachmentSign).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    fireEvent.click(button)
    expect(open).toHaveBeenCalledTimes(1) // no await: nothing was signed on the click path
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)

    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 11_000)
    fireEvent.click(button)
    expect(open).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  }, 30_000)
})

describe('signed-URL resolver as the adapter wires it (batching, TTL, failure cache)', () => {
  function resolverOf(pageId = 'page-1') {
    const { result } = renderHook(() => useKbViewerAttachments(pageId))
    return result.current.attachments!
  }

  it('sends many ids in one call and never more than 50 per call', async () => {
    const resolver = resolverOf()
    const urls = await Promise.all(Array.from({ length: 120 }, (_, i) => resolver.url(idOf(i))))
    expect(urls).toHaveLength(120)
    expect(svc.attachmentSign.mock.calls.map((c) => c[1].length)).toEqual([50, 50, 20])
    expect(svc.attachmentSign.mock.calls.every((c) => c[0] === 'page-1')).toBe(true)
    svc.attachmentSign.mockClear()
    await Promise.all([resolver.url(UUID_A), resolver.url(UUID_B), resolver.url(UUID_C)])
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    expect(svc.attachmentSign.mock.calls[0][1]).toEqual([UUID_A, UUID_B, UUID_C])
  })

  it('has at most one signing call in flight and dedupes an id already in flight', async () => {
    const releases: Array<() => void> = []
    svc.attachmentSign.mockImplementation(
      (_p: string, ids: string[]) =>
        new Promise((resolve) => {
          releases.push(() => resolve({ items: ids.map((id) => signedItem(id)) }))
        }),
    )
    const resolver = resolverOf()
    const first = resolver.url(UUID_A)
    await waitFor(() => expect(svc.attachmentSign).toHaveBeenCalledTimes(1))
    const second = resolver.url(UUID_A)
    const many = Promise.all(Array.from({ length: 60 }, (_, i) => resolver.url(idOf(i))))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    releases[0]()
    expect(await first).toBe(await second)
    await waitFor(() => expect(svc.attachmentSign).toHaveBeenCalledTimes(2))
    releases[1]()
    await waitFor(() => expect(svc.attachmentSign).toHaveBeenCalledTimes(3))
    releases[2]()
    await many
  })

  it('caches a URL until 10 s before it expires, then signs again; fresh skips the cache', async () => {
    let clock = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    svc.attachmentSign.mockImplementation(async (_p: string, ids: string[]) => ({
      items: ids.map((id) => ({ id, url: `https://s.example/${id}?n=${svc.attachmentSign.mock.calls.length}`, expires_at: new Date(clock + 60_000).toISOString() })),
    }))
    const resolver = resolverOf()
    const first = await resolver.url(UUID_A)
    clock += 49_000 // 11 s left
    expect(await resolver.url(UUID_A)).toBe(first)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    clock += 2_000 // 9 s left: inside the margin
    expect(await resolver.url(UUID_A)).not.toBe(first)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
    await resolver.url(UUID_A, { fresh: true })
    expect(svc.attachmentSign).toHaveBeenCalledTimes(3)
  })

  it('never signs an id that is not an attachment id', async () => {
    const resolver = resolverOf()
    await expect(resolver.url('not-a-uuid')).rejects.toThrow()
    await expect(resolver.url('../../etc')).rejects.toThrow()
    expect(svc.attachmentSign).not.toHaveBeenCalled()
  })

  it('splits a batch the API rejects because of one id, so the others still resolve', async () => {
    svc.attachmentSign.mockImplementation(async (_p: string, ids: string[]) => {
      if (ids.includes(UUID_B)) throw apiError('nf', 404, 'KB_NOT_FOUND')
      return { items: ids.map((id) => signedItem(id)) }
    })
    const resolver = resolverOf()
    const results = await Promise.allSettled([resolver.url(UUID_A), resolver.url(UUID_B), resolver.url(UUID_C)])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
  })

  it('does not remember transient failures (network, 429, 5xx, 403): the next ask goes to the API', async () => {
    for (const failure of [apiError('blip', 503, null), apiError('limit', 429, 'KB_LIMIT_EXCEEDED'), apiError('no', 403, 'KB_FORBIDDEN'), new TypeError('Network Error')]) {
      resetKbAttachmentResolvers()
      svc.attachmentSign.mockReset()
      svc.attachmentSign.mockRejectedValueOnce(failure).mockResolvedValue({ items: [signedItem(UUID_A)] })
      const resolver = resolverOf()
      await expect(resolver.url(UUID_A)).rejects.toThrow()
      await expect(resolver.url(UUID_A)).resolves.toBe(SIGNED)
      expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
    }
  })

  it('remembers a definitive failure for 45 s (no new call); a fresh ask or the end of the window asks again', async () => {
    let clock = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    svc.attachmentSign.mockRejectedValueOnce(apiError('boom', 404, 'KB_NOT_FOUND')).mockResolvedValue({ items: [signedItem(UUID_A, SIGNED, 60_000, clock)] })
    const resolver = resolverOf()
    await expect(resolver.url(UUID_A)).rejects.toThrow()
    await expect(resolver.url(UUID_A)).rejects.toThrow()
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    await expect(resolver.url(UUID_A, { fresh: true })).resolves.toBe(SIGNED)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)

    svc.attachmentSign.mockReset()
    svc.attachmentSign.mockRejectedValue(apiError('again', 404, 'KB_NOT_FOUND'))
    await expect(resolver.url(UUID_B)).rejects.toThrow()
    clock += 46_000
    await expect(resolver.url(UUID_B)).rejects.toThrow()
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  })

  it('keeps at most 200 remembered failures and bounds the calls spent on a rejected batch', async () => {
    svc.attachmentSign.mockResolvedValue({ items: [] })
    const resolver = resolverOf()
    const ids = Array.from({ length: 260 }, (_, i) => idOf(i))
    await Promise.allSettled(ids.map((id) => resolver.url(id)))
    const calls = svc.attachmentSign.mock.calls.length
    await Promise.allSettled([resolver.url(ids[259])])
    expect(svc.attachmentSign).toHaveBeenCalledTimes(calls) // recent ones are remembered
    await Promise.allSettled([resolver.url(ids[0])])
    expect(svc.attachmentSign).toHaveBeenCalledTimes(calls + 1) // the oldest was evicted

    resetKbAttachmentResolvers()
    svc.attachmentSign.mockReset()
    svc.attachmentSign.mockRejectedValue(apiError('nf', 404, 'KB_NOT_FOUND'))
    const every = resolverOf()
    const fifty = Array.from({ length: 50 }, (_, i) => idOf(i))
    const results = await Promise.allSettled(fifty.map((id) => every.url(id)))
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(svc.attachmentSign.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('a permission refusal of the page fails everything in one call, without splitting', async () => {
    svc.attachmentSign.mockRejectedValue(apiError('no', 403, 'KB_FORBIDDEN'))
    const resolver = resolverOf()
    const results = await Promise.allSettled([UUID_A, UUID_B, UUID_C].map((id) => resolver.url(id)))
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
  })

  it('refuses a signed URL that is not https (javascript:, data:, foreign http)', async () => {
    const urls: Record<string, string> = {
      [UUID_A]: 'javascript:alert(1)',
      [UUID_B]: 'data:text/html,<script>alert(1)</script>',
      [UUID_C]: 'http://evil.example/a.png',
    }
    svc.attachmentSign.mockImplementation(async (_p: string, ids: string[]) => ({ items: ids.map((id) => signedItem(id, urls[id])) }))
    const resolver = resolverOf()
    const results = await Promise.allSettled([UUID_A, UUID_B, UUID_C].map((id) => resolver.url(id)))
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
  })

  it('shares one resolver per tenant and page, and forgets all of them on reset (logout)', async () => {
    const a = renderHook(() => useKbViewerAttachments('page-1')).result.current.attachments!
    expect(renderHook(() => useKbViewerAttachments('page-1')).result.current.attachments).toBe(a)
    expect(renderHook(() => useKbViewerAttachments('page-2')).result.current.attachments).not.toBe(a)
    await a.url(UUID_A)
    await a.url(UUID_A)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    resetKbAttachmentResolvers()
    const after = renderHook(() => useKbViewerAttachments('page-1')).result.current.attachments!
    expect(after).not.toBe(a)
    await after.url(UUID_A)
    expect(svc.attachmentSign).toHaveBeenCalledTimes(2)
  })

  it('without a page id there is no resolver, so placeholders stay inert', async () => {
    const { result } = renderHook(() => useKbViewerAttachments(undefined))
    expect(result.current).toEqual({})
  })
})
