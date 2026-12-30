/**
 * KB attachment signing (ALY-44.5): the lazy, batched, cached resolver and the per-page cache. Kept apart from
 * `kb-attachments` (which needs the KB service, its strings and the upload flow) so the auth context can clear it on
 * logout without pulling them into the start page (ALY-307.5): import types only from there, never the KB service.
 * Signed URLs live in memory only: never logged, never persisted, refreshed ~10 s before expiry.
 */
import type { KbSignedUrl, KbSignedUrlBatch } from '@/types/kb.types'

/** Most ids the signing route accepts in one call (AC-55). */
export const KB_SIGN_BATCH_MAX = 50
/** Ids that become visible within this window go out in one call. */
export const KB_SIGN_DEBOUNCE_MS = 30
/** A cached URL is renewed this long before it expires. */
export const KB_URL_REFRESH_MARGIN_MS = 10_000

const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** True for the attachment id format (UUID); anything else is never signed nor mounted. */
export function isKbAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && ATTACHMENT_ID.test(value)
}

/**
 * URLs returned by the API (signed read URLs, signed upload URLs) are used only when they are https
 * (http only for a local development storage). A `javascript:` / `data:` / foreign-scheme value is
 * never fetched, rendered or opened, whatever the server says.
 */
export function isSafeKbUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw === '') return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

// ---------------------------------------------------------------------------------------------
// Lazy, batched, cached signing
// ---------------------------------------------------------------------------------------------

export interface KbAttachmentResolver {
  /** A signed URL for the attachment (cached until ~10 s before it expires). `fresh` skips the cache. */
  url: (id: string, options?: { fresh?: boolean }) => Promise<string>
}

export interface KbResolverOptions {
  sign: (pageId: string, ids: string[]) => Promise<KbSignedUrlBatch>
  now?: () => number
  debounceMs?: number
}

interface Waiter {
  resolve: (url: string) => void
  reject: (error: unknown) => void
}

/** How long an id that failed to sign is not asked again (a remount does not hit the API again). */
export const KB_SIGN_FAILURE_TTL_MS = 45_000
/** Most ids remembered as failed per resolver (oldest evicted). */
export const KB_SIGN_FAILURE_MAX = 200
/** Extra calls one flush may spend looking for the bad id(s) of a rejected batch. */
const SPLIT_CALL_BUDGET = 4

/** HTTP statuses that reject a call because of its ids (an unknown id fails the whole batch). */
const ID_REJECTION_STATUSES = [400, 404, 422]

/** True when a failed batch is worth splitting: not a permission failure, not load, not transport. */
function isIdRejection(error: unknown): boolean {
  const e = (error ?? {}) as { status?: unknown; code?: unknown }
  if (e.code === 'KB_FORBIDDEN' || e.status === 403) return false
  return typeof e.status === 'number' && ID_REJECTION_STATUSES.includes(e.status)
}

/**
 * One resolver per page: ids asked within the debounce window go out in one call (at most 50), one
 * call at a time, a cached URL is reused until ~10 s before `expires_at`, and one id is never in flight
 * twice. The API rejects a whole batch when one id is unknown, so a rejected batch is split to save
 * the good ids, within a fixed budget (at most 3 calls when every id is bad, 5 in total otherwise);
 * what is not saved fails and is remembered for 45 s, so remounting the view never re-asks.
 * A page-level refusal (403) is never split.
 */
export function createKbAttachmentResolver(pageId: string, options: KbResolverOptions): KbAttachmentResolver {
  const now = options.now ?? (() => Date.now())
  const debounceMs = options.debounceMs ?? KB_SIGN_DEBOUNCE_MS
  const cache = new Map<string, { url: string; expiresAt: number }>()
  const failed = new Map<string, { error: unknown; until: number }>()
  const inFlight = new Map<string, Promise<string>>()
  const waiting = new Map<string, Waiter>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let busy = false

  const succeed = (id: string, item: KbSignedUrl, waiter: Waiter) => {
    cache.set(id, { url: item.url, expiresAt: Date.parse(item.expires_at) })
    waiter.resolve(item.url)
  }
  const fail = (ids: string[], waiters: Map<string, Waiter>, error: unknown) => {
    // Only a verdict about the id (rejected, not signed) is remembered; a transport error, 429, 5xx or
    // 403 is transient and the next ask goes to the API again.
    const remember = (error as { notSigned?: boolean } | null)?.notSigned === true || isIdRejection(error)
    const until = now() + KB_SIGN_FAILURE_TTL_MS
    for (const id of ids) {
      if (remember) {
        failed.delete(id)
        failed.set(id, { error, until })
        if (failed.size > KB_SIGN_FAILURE_MAX) failed.delete(failed.keys().next().value as string)
      }
      waiters.get(id)?.reject(error)
    }
  }

  interface Attempt {
    ok: boolean
    items?: Map<string, KbSignedUrl>
    error?: unknown
  }
  const attempt = async (ids: string[]): Promise<Attempt> => {
    try {
      const batch = await options.sign(pageId, ids)
      const items = new Map<string, KbSignedUrl>()
      for (const item of batch?.items ?? []) items.set(item.id, item)
      return { ok: true, items }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /** Settles every id of a successful call; an id the answer does not carry (or with an unsafe URL) fails. */
  const settleAll = (ids: string[], items: Map<string, KbSignedUrl>, waiters: Map<string, Waiter>) => {
    const notSigned: string[] = []
    for (const id of ids) {
      const item = items.get(id)
      const expiresAt = item ? Date.parse(item.expires_at) : NaN
      if (item && isSafeKbUrl(item.url) && Number.isFinite(expiresAt)) succeed(id, item, waiters.get(id) as Waiter)
      else notSigned.push(id)
    }
    if (notSigned.length > 0) fail(notSigned, waiters, Object.assign(new Error('kb attachment: not signed'), { notSigned: true }))
  }

  const pick = (ids: string[], waiters: Map<string, Waiter>) => new Map(ids.map((id) => [id, waiters.get(id) as Waiter]))

  const splitFailed = async (ids: string[], error: unknown, waiters: Map<string, Waiter>, budget: { calls: number }) => {
    if (ids.length === 1 || budget.calls < 2) {
      fail(ids, waiters, error)
      return
    }
    budget.calls -= 2
    const middle = Math.ceil(ids.length / 2)
    const halves = [ids.slice(0, middle), ids.slice(middle)]
    const results: Attempt[] = []
    for (const half of halves) results.push(await attempt(half))
    const bad: Array<{ ids: string[]; error: unknown }> = []
    results.forEach((result, index) => {
      if (result.ok) settleAll(halves[index], result.items as Map<string, KbSignedUrl>, waiters)
      else bad.push({ ids: halves[index], error: result.error })
    })
    if (bad.length === 2) {
      // Both sides refuse: it is not one bad id (most likely the page): stop looking.
      for (const part of bad) fail(part.ids, waiters, part.error)
      return
    }
    for (const part of bad) await splitFailed(part.ids, part.error, waiters, budget)
  }

  const flush = async () => {
    timer = null
    if (busy) return
    const ids = [...waiting.keys()].slice(0, KB_SIGN_BATCH_MAX)
    if (ids.length === 0) return
    const waiters = new Map<string, Waiter>()
    for (const id of ids) {
      waiters.set(id, waiting.get(id) as Waiter)
      waiting.delete(id)
    }
    busy = true
    try {
      const first = await attempt(ids)
      if (first.ok) settleAll(ids, first.items as Map<string, KbSignedUrl>, waiters)
      else if (ids.length > 1 && isIdRejection(first.error)) {
        await splitFailed(ids, first.error, pick(ids, waiters), { calls: SPLIT_CALL_BUDGET })
      } else fail(ids, waiters, first.error)
    } finally {
      busy = false
      if (waiting.size > 0 && timer === null) timer = setTimeout(() => void flush(), 0)
    }
  }

  return {
    url(id, opts = {}) {
      if (!isKbAttachmentId(id)) return Promise.reject(new Error('kb attachment: invalid id'))
      if (!opts.fresh) {
        const hit = cache.get(id)
        if (hit && hit.expiresAt - KB_URL_REFRESH_MARGIN_MS > now()) return Promise.resolve(hit.url)
        const miss = failed.get(id)
        if (miss) {
          if (miss.until > now()) return Promise.reject(miss.error)
          failed.delete(id)
        }
      } else {
        cache.delete(id)
        failed.delete(id)
      }
      const pending = inFlight.get(id)
      if (pending) return pending
      const promise = new Promise<string>((resolve, reject) => {
        waiting.set(id, { resolve, reject })
      }).finally(() => {
        inFlight.delete(id)
      })
      inFlight.set(id, promise)
      if (timer === null && !busy) timer = setTimeout(() => void flush(), debounceMs)
      return promise
    },
  }
}

/** The shared resolver of each page, filled by `getKbAttachmentResolver`. */
export const pageResolvers = new Map<string, KbAttachmentResolver>()

/** Forgets every cached resolver (signed URLs, failures). Called on logout / identity change. */
export function resetKbAttachmentResolvers(): void {
  pageResolvers.clear()
}
