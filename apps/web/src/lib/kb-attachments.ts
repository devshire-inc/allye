/**
 * KB attachments (ALY-44.5): client-side upload flow, lazy batched signing and the DOM binding that
 * turns `kb-attachment:` placeholders into images / file buttons.
 *
 * Rules kept here:
 * - Signed URLs live in memory only: never logged, never persisted, refreshed ~10 s before expiry.
 * - The only `<img>` this module creates carries a signed URL resolved for an attachment id of the page
 *   (`referrerpolicy=no-referrer`, `loading=lazy`); alt text is text only. The HTML sanitizer never
 *   allows a remote `src` (AC-08); the swap happens after sanitizing, with DOM APIs.
 * - The bytes are PUT to the signed upload URL by XHR with no Authorization / team headers and not
 *   through the shared axios instance.
 */
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import {
  createKbAttachmentResolver,
  isKbAttachmentId,
  isSafeKbUrl,
  pageResolvers,
  type KbAttachmentResolver,
} from '@/lib/kb-attachment-resolver'
import { describeProjectsError } from '@/lib/projects/error-messages'
import type { KbAttachment } from '@/types/kb.types'

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export const KB_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export const KB_FILE_MIME_TYPES = ['application/pdf', 'text/plain', 'text/csv'] as const
export const KB_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const KB_FILE_MAX_BYTES = 25 * 1024 * 1024

/** The reference written to the page for an attachment. */
export function kbAttachmentRef(id: string): string {
  return `kb-attachment:${id}`
}

// ---------------------------------------------------------------------------------------------
// Labels (alt text / link text): the file name, cleaned of everything the content guard rejects
// ---------------------------------------------------------------------------------------------

const LABEL_MAX = 100
// C0/C1 controls, bidi controls, zero width characters, Unicode tag characters and markup brackets.
const UNPRINTABLE = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]|[\\u{e0000}-\\u{e007f}]',
  'gu',
)
const BRACKETS = /[[\]<>]/g

/** Alt text / link label of an uploaded file; text only, one line, bounded. */
export function kbAttachmentLabel(filename: string, fallback: string): string {
  const cleaned = String(filename ?? '')
    .replace(UNPRINTABLE, ' ')
    .replace(BRACKETS, '')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned.length > LABEL_MAX ? cleaned.slice(0, LABEL_MAX).trim() : cleaned) || fallback
}

// ---------------------------------------------------------------------------------------------
// Validation (fixed messages; the server stays the authority)
// ---------------------------------------------------------------------------------------------

export type KbAttachmentKind = 'image' | 'file'
export type KbClientRejection = 'type' | 'imageSize' | 'fileSize' | 'empty'

/** `ok` with `kind`, or not `ok` with `reason` (a plain shape: this project compiles without strictNullChecks). */
export interface KbFileValidation {
  ok: boolean
  kind?: KbAttachmentKind
  reason?: KbClientRejection
}

export function validateKbAttachmentFile(file: { type: string; size: number }): KbFileValidation {
  const type = (file.type ?? '').toLowerCase()
  const kind: KbAttachmentKind | null = (KB_IMAGE_MIME_TYPES as readonly string[]).includes(type)
    ? 'image'
    : (KB_FILE_MIME_TYPES as readonly string[]).includes(type)
      ? 'file'
      : null
  if (!kind) return { ok: false, reason: 'type' }
  if (!(file.size > 0)) return { ok: false, reason: 'empty' }
  if (kind === 'image' && file.size > KB_IMAGE_MAX_BYTES) return { ok: false, reason: 'imageSize' }
  if (kind === 'file' && file.size > KB_FILE_MAX_BYTES) return { ok: false, reason: 'fileSize' }
  return { ok: true, kind }
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type KbAttachmentClientReason = KbClientRejection | 'network' | 'upload' | 'aborted'

/** Raised by the client side of the flow (validation, the byte upload, cancel). */
export class KbAttachmentClientError extends Error {
  readonly reason: KbAttachmentClientReason
  readonly status?: number

  constructor(reason: KbAttachmentClientReason, status?: number) {
    super(`kb attachment: ${reason}`)
    this.name = 'KbAttachmentClientError'
    this.reason = reason
    this.status = status
  }
}

export function isKbUploadAborted(error: unknown): boolean {
  return error instanceof KbAttachmentClientError && error.reason === 'aborted'
}

const LIMIT_MESSAGE: Record<string, keyof typeof kbStrings.attachments.errors> = {
  attachment_size: 'tooLarge',
  tenant_attachment_storage: 'storageFull',
  personal_attachment_storage: 'personalFull',
  attachments_per_page: 'perPage',
  uploads_per_minute: 'tooManyUploads',
  attachment_completes_in_flight: 'tooManyUploads',
  pending_attachment_bytes: 'tooManyUploads',
}

const RULE_MESSAGE: Record<string, keyof typeof kbStrings.attachments.errors> = {
  'attachment.type_not_allowed': 'typeNotAllowed',
  'attachment.type_mismatch': 'typeNotAllowed',
  'attachment.size_mismatch': 'tooLarge',
  'attachment.markup_content': 'markup',
  'attachment.text_encoding': 'textEncoding',
  'attachment.image_unreadable': 'imageUnreadable',
  'attachment.dimensions_exceeded': 'dimensions',
  'attachment.upload_expired': 'expired',
}

/**
 * Fixed copy for any failure of the upload flow. The server text is never used: the message is chosen
 * from the client reason, `details.limit`, `details.rule`, the HTTP status and the closed error code.
 */
export function kbAttachmentErrorMessage(error: unknown): string {
  const strings = kbStrings.attachments
  if (error instanceof KbAttachmentClientError) {
    switch (error.reason) {
      case 'type':
        return strings.rejected.type
      case 'imageSize':
        return strings.rejected.imageSize
      case 'fileSize':
        return strings.rejected.fileSize
      case 'empty':
        return strings.rejected.empty
      case 'network':
        return strings.errors.network
      case 'upload':
        // The storage refused the bytes (expired token, too large): same copy the API rules use.
        return error.status === 413 ? strings.errors.tooLarge : strings.errors.generic
      default:
        return strings.errors.generic
    }
  }
  const e = (error ?? {}) as { code?: unknown; serverCode?: unknown; status?: unknown; details?: unknown }
  if (e.serverCode === 'PLAN_LIMIT_REACHED') {
    // ALY-239.6 (AC-09): the plan-limit sentence is the one shared mapping (used/total MB for storage_mb), never the server text.
    const view = describeProjectsError({ code: e.serverCode, message: '', details: e.details })
    if (view.known && view.description) return view.description
  }
  const details = (e.details && typeof e.details === 'object' ? e.details : {}) as { limit?: unknown; rule?: unknown }
  if (typeof details.limit === 'string' && Object.hasOwn(LIMIT_MESSAGE, details.limit)) {
    return strings.errors[LIMIT_MESSAGE[details.limit]]
  }
  if (typeof details.rule === 'string' && Object.hasOwn(RULE_MESSAGE, details.rule)) {
    return strings.errors[RULE_MESSAGE[details.rule]]
  }
  if (e.status === 413) return strings.errors.tooLarge
  if (e.code === 'KB_FORBIDDEN') return strings.errors.forbidden
  if (e.code === 'KB_NOT_FOUND') return strings.errors.notFound
  if (e.code === 'KB_LIMIT_EXCEEDED') return strings.errors.tooManyUploads
  return strings.errors.generic
}

// ---------------------------------------------------------------------------------------------
// Upload flow: upload-url -> PUT bytes -> complete
// ---------------------------------------------------------------------------------------------

/** An upload that reports no progress for this long is aborted (an in-order batch is never held forever). */
export const KB_UPLOAD_STALL_MS = 30_000

export interface KbUploadOptions {
  signal?: AbortSignal
  /** Override of `KB_UPLOAD_STALL_MS`. */
  stallMs?: number
  /** 0..1 */
  onProgress?: (fraction: number) => void
}

/** PUT of the bytes to the signed upload URL. No auth / team headers; progress through XHR. */
export function putKbAttachmentBytes(url: string, file: Blob, options: KbUploadOptions = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const { signal, onProgress } = options
    if (signal?.aborted) {
      reject(new KbAttachmentClientError('aborted'))
      return
    }
    // The storage only needs the staging token in the URL; connect-src / CORS of this host is a
    // deployment concern (a global CSP must allow the storage origin for PUT).
    if (!isSafeKbUrl(url)) {
      reject(new KbAttachmentClientError('upload'))
      return
    }
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    // A transfer that reports nothing for `stallMs` is given up as a network failure (a cancel still works).
    const stallMs = options.stallMs ?? KB_UPLOAD_STALL_MS
    let stalled = false
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      if (stallTimer !== null) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        stalled = true
        xhr.abort()
      }, stallMs)
    }
    const done = () => {
      if (stallTimer !== null) clearTimeout(stallTimer)
      stallTimer = null
      signal?.removeEventListener('abort', onAbort)
    }
    xhr.open('PUT', url)
    if (file.type) xhr.setRequestHeader('Content-Type', file.type)
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        arm()
        if (event.lengthComputable && event.total > 0) onProgress?.(Math.min(1, event.loaded / event.total))
      }
    }
    xhr.onload = () => {
      done()
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1)
        resolve()
      } else reject(new KbAttachmentClientError('upload', xhr.status))
    }
    xhr.onerror = () => {
      done()
      reject(new KbAttachmentClientError('network'))
    }
    xhr.onabort = () => {
      done()
      reject(new KbAttachmentClientError(stalled && !signal?.aborted ? 'network' : 'aborted'))
    }
    arm()
    xhr.send(file)
  })
}

export interface KbUploadResult {
  attachment: KbAttachment
  kind: KbAttachmentKind
}

/** The whole flow for one file of a page. Throws `KbAttachmentClientError` or the typed API error. */
export async function uploadKbAttachment(pageId: string, file: File, options: KbUploadOptions = {}): Promise<KbUploadResult> {
  const checked = validateKbAttachmentFile(file)
  if (!checked.ok) throw new KbAttachmentClientError(checked.reason as KbClientRejection)
  const aborted = () => options.signal?.aborted === true
  const ticket = await kbService.attachmentUploadUrl(pageId, {
    filename: file.name,
    mime_type: file.type,
    size_bytes: file.size,
  })
  if (aborted()) throw new KbAttachmentClientError('aborted')
  await putKbAttachmentBytes(ticket.upload_url, file, options)
  if (aborted()) throw new KbAttachmentClientError('aborted')
  // kbService calls take no AbortSignal: a cancel during complete is honoured by ignoring the result.
  const attachment = await kbService.attachmentComplete(ticket.attachment_id)
  if (aborted()) throw new KbAttachmentClientError('aborted')
  if (!isKbAttachmentId(attachment?.id)) throw new KbAttachmentClientError('upload')
  return { attachment, kind: checked.kind as KbAttachmentKind }
}

// ---------------------------------------------------------------------------------------------
// Shared resolver of a page
// ---------------------------------------------------------------------------------------------

const RESOLVER_PAGES_MAX = 8

/** The shared resolver of a page (the editor and the read view of one page share one cache). */
export function getKbAttachmentResolver(pageId: string, tenantId?: string | null): KbAttachmentResolver {
  // Keyed by tenant too, and reset on logout (`resetKbAttachmentResolvers`): signed URLs and failures
  // of one identity are never served to another.
  const key = `${tenantId ?? ''}:${pageId}`
  const existing = pageResolvers.get(key)
  if (existing) {
    pageResolvers.delete(key)
    pageResolvers.set(key, existing)
    return existing
  }
  const created = createKbAttachmentResolver(pageId, {
    sign: (page, ids) => kbService.attachmentSign(page, ids),
  })
  pageResolvers.set(key, created)
  if (pageResolvers.size > RESOLVER_PAGES_MAX) {
    const oldest = pageResolvers.keys().next().value
    if (oldest !== undefined) pageResolvers.delete(oldest)
  }
  return created
}

// ---------------------------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------------------------

export interface KbVisibilityObserver {
  observe: (element: Element, onVisible: () => void) => () => void
  disconnect: () => void
}

/**
 * Calls back once when an element comes near the viewport. Without IntersectionObserver every
 * element is considered visible (the batching still sends one call for many images).
 */
export function createKbVisibilityObserver(): KbVisibilityObserver {
  const callbacks = new Map<Element, () => void>()
  const supported = typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
  const observer = supported
    ? new window.IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue
            const callback = callbacks.get(entry.target)
            if (!callback) continue
            callbacks.delete(entry.target)
            observer?.unobserve(entry.target)
            callback()
          }
        },
        { rootMargin: '200px' },
      )
    : null
  return {
    observe(element, onVisible) {
      if (!observer) {
        let cancelled = false
        queueMicrotask(() => {
          if (!cancelled) onVisible()
        })
        return () => {
          cancelled = true
        }
      }
      callbacks.set(element, onVisible)
      observer.observe(element)
      return () => {
        callbacks.delete(element)
        observer.unobserve(element)
      }
    },
    disconnect() {
      callbacks.clear()
      observer?.disconnect()
    },
  }
}

// ---------------------------------------------------------------------------------------------
// DOM binding
// ---------------------------------------------------------------------------------------------

const IMAGE_CLASS = 'max-w-full rounded-lg my-2'

function buildImage(doc: Document, url: string, alt: string): HTMLImageElement {
  const img = doc.createElement('img')
  img.setAttribute('referrerpolicy', 'no-referrer')
  img.setAttribute('loading', 'lazy')
  img.setAttribute('alt', alt)
  img.className = IMAGE_CLASS
  img.src = url
  return img
}

function buildFailure(doc: Document, id: string, alt: string, onRetry: () => void): HTMLElement {
  const slot = doc.createElement('span')
  slot.className = 'kb-attachment-image kb-attachment-failed inline-flex items-center gap-2 rounded bg-muted px-2 py-1 text-xs text-muted-foreground'
  slot.setAttribute('role', 'img')
  slot.setAttribute('aria-label', alt)
  slot.setAttribute('data-kb-attachment-image', id)
  slot.setAttribute('data-kb-state', 'failed')
  const text = doc.createElement('span')
  text.textContent = kbStrings.attachments.image.failed
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.className = 'underline'
  retry.textContent = kbStrings.attachments.image.retry
  retry.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onRetry()
  })
  slot.append(text, retry)
  return slot
}

/**
 * Resolves one image placeholder (`data-kb-attachment-image`) when it becomes visible and swaps it for
 * an `<img>` with the signed URL. A failure (signing, or the image itself) becomes a "could not load"
 * placeholder with a retry that asks for a fresh URL. Returns a disposer.
 */
export function mountKbAttachmentImage(
  slot: HTMLElement,
  resolver: KbAttachmentResolver,
  visibility: KbVisibilityObserver,
): () => void {
  const id = slot.getAttribute('data-kb-attachment-image')
  if (!isKbAttachmentId(id)) return () => undefined
  const alt = slot.getAttribute('aria-label') ?? slot.textContent ?? ''
  const doc = slot.ownerDocument
  let current: HTMLElement = slot
  let disposed = false

  const swap = (next: HTMLElement) => {
    if (disposed || !current.parentNode) return
    current.replaceWith(next)
    current = next
  }
  const fail = () => swap(buildFailure(doc, id, alt, () => load(true)))
  const load = (fresh: boolean) => {
    current.setAttribute('aria-busy', 'true')
    resolver.url(id, { fresh }).then(
      (url) => {
        if (disposed) return
        const img = buildImage(doc, url, alt)
        img.addEventListener('error', fail, { once: true })
        swap(img)
      },
      () => fail(),
    )
  }
  const stop = visibility.observe(slot, () => load(false))
  return () => {
    disposed = true
    stop()
  }
}

export interface KbBindOptions {
  /** A file link could not be opened (signing failed). */
  onFileError?: () => void
  /** Opens the signed URL; defaults to a `target=_blank rel="noopener noreferrer"` anchor click. */
  openUrl?: (url: string) => void
}

/** How long a URL signed on hover / focus may be used by the click that follows. */
export const KB_PREWARM_TTL_MS = 10_000

/**
 * Opens a signed URL in a new tab without opener or referrer. An anchor click (not `window.open`)
 * because `window.open(..., 'noopener')` after an await is the call popup blockers refuse most.
 */
function openSigned(url: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

/**
 * Binds the attachment placeholders of an already sanitized read view: lazy images and file buttons.
 * A file button signs a URL on pointer enter / focus (kept at most 10 s), so the click that follows
 * opens it synchronously, inside the user gesture; without it the click signs a fresh URL first.
 * Idempotent per element (already swapped nodes are not placeholders any more). Returns a disposer.
 */
export function bindKbAttachments(root: HTMLElement, resolver: KbAttachmentResolver, options: KbBindOptions = {}): () => void {
  const visibility = createKbVisibilityObserver()
  const disposers: Array<() => void> = []
  const doc = root.ownerDocument
  const open = options.openUrl ?? openSigned

  root.querySelectorAll<HTMLElement>('span[data-kb-attachment-image]').forEach((slot) => {
    if (slot.getAttribute('data-kb-state') === 'failed') return
    disposers.push(mountKbAttachmentImage(slot, resolver, visibility))
  })

  root.querySelectorAll<HTMLElement>('span[data-kb-attachment]').forEach((span) => {
    const id = span.getAttribute('data-kb-attachment')
    if (!isKbAttachmentId(id)) return
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'kb-attachment-link text-primary underline underline-offset-2 hover:text-primary/80'
    button.setAttribute('data-kb-attachment', id)
    button.setAttribute('title', kbStrings.attachments.file.open)
    while (span.firstChild) button.appendChild(span.firstChild)

    let warm: { url: string; at: number } | null = null
    let warming = false
    const prewarm = () => {
      if (warming || (warm && Date.now() - warm.at < KB_PREWARM_TTL_MS)) return
      warming = true
      resolver.url(id, { fresh: true }).then(
        (url) => {
          warming = false
          warm = { url, at: Date.now() }
        },
        () => {
          warming = false
        },
      )
    }
    button.addEventListener('pointerenter', prewarm)
    button.addEventListener('focus', prewarm)
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (warm && Date.now() - warm.at < KB_PREWARM_TTL_MS && isSafeKbUrl(warm.url)) {
        const url = warm.url
        warm = null
        open(url)
        return
      }
      void openKbAttachment(resolver, id, options)
    })
    span.replaceWith(button)
  })

  return () => {
    disposers.forEach((dispose) => dispose())
    visibility.disconnect()
  }
}

/** Fetches a fresh signed URL and opens it without opener / referrer; a failure is reported once. */
export async function openKbAttachment(resolver: KbAttachmentResolver, id: string, options: KbBindOptions = {}): Promise<void> {
  try {
    const url = await resolver.url(id, { fresh: true })
    if (!isSafeKbUrl(url)) throw new Error('kb attachment: unsafe url')
    ;(options.openUrl ?? openSigned)(url)
  } catch {
    options.onFileError?.()
  }
}
