/**
 * Knowledge base service (ALY-42 API, prefix `/api/kb`). Page parameters accept the page UUID or its
 * short id; the SPA resolves pages by short id and always navigates with the server's `url_path`.
 *
 * Errors: every failure is rethrown as `KbApiError { code, status, details }`; the code is read from
 * `error.message.code` of the API's global filter. `updatePage` returns the two 409 answers as data.
 */

import { maySend, requestsStopped } from '@/lib/session-takeover'
import { isAxiosError } from 'axios'
import api from './api'
import { handleTeamHeaderRejected, isTeamHeaderRejected, mayRetryAfterRecovery } from '@/lib/team-header-rejected'
import { buildQuery, enc, extractData } from './projects-api'
import { KB_ERROR_CODES } from '@/types/kb.types'
import type {
  KbApiErrorShape,
  KbAttachment,
  KbBacklinkList,
  KbCaptureRequest,
  KbConflictBody,
  KbCopyPageRequest,
  KbCreatePageRequest,
  KbCreateResult,
  KbDeleteResult,
  KbDiff,
  KbErrorCode,
  KbLinkListQuery,
  KbMergeResult,
  KbMovePageRequest,
  KbMutationResult,
  KbOutline,
  KbPage,
  KbPresence,
  KbPurgeRequest,
  KbPurgeResult,
  KbRestoreTrashResult,
  KbRestoreVersionRequest,
  KbRestoreVersionResult,
  KbSaveOutcome,
  KbSavePageRequest,
  KbSearchHit,
  KbSearchQuery,
  KbSessionCloseResult,
  KbSignedUrlBatch,
  KbSpace,
  KbSpaceActivity,
  KbSpaceActivityQuery,
  KbSpaceList,
  KbSpecPageList,
  KbStaleRevisionDetails,
  KbTrashList,
  KbTree,
  KbTreeQuery,
  KbUploadUrl,
  KbUploadUrlRequest,
  KbVersion,
  KbVersionList,
  KbVersionListQuery,
} from '@/types/kb.types'

const P = '/api/kb'
const API_URL = import.meta.env.VITE_API_URL || ''
/** Keepalive request bodies are limited to 64 KB by browsers; stay below. */
const KEEPALIVE_BODY_MAX_BYTES = 60_000

/** Same auth as the axios client (bearer from localStorage, `X-Team-Id`), read at call time. */
function keepaliveHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = localStorage.getItem('access_token')
  if (!maySend(token)) throw new Error('The session was replaced')
  if (token) headers.Authorization = `Bearer ${token}`
  const teamId = localStorage.getItem('allye_current_team_id')
  if (teamId) headers['X-Team-Id'] = teamId
  headers['X-Allye-Channel'] = 'app'
  return headers
}

/**
 * A raw keepalive fetch with the ALY-222 recovery: after 403 TEAM_HEADER_REJECTED the shared handler runs and the
 * request is sent once more with freshly built headers (`init` is rebuilt, so the new team id is read). A second
 * answer, whatever it is, is returned as is. Writes are repeated too: the page in the URL decides the target, never the
 * team header, and without the repeat the last text of a closed page would be lost. `fetch` is called synchronously: it must start before unload.
 */
async function keepaliveFetch(url: string, init: () => RequestInit): Promise<Response> {
  const first = await fetch(url, init())
  if (first.status !== 403) return first
  let data: unknown
  try {
    data = await first.clone().json()
  } catch {
    return first
  }
  if (!isTeamHeaderRejected(first.status, data)) return first
  const sentTeamId = (init().headers as Record<string, string> | undefined)?.['X-Team-Id']
  if (!mayRetryAfterRecovery(await handleTeamHeaderRejected(sentTeamId)) || requestsStopped()) return first
  return fetch(url, init())
}

/** Typed API error: `code` is a closed KB code (or `null` when the answer carried none). */
export class KbApiError extends Error implements KbApiErrorShape {
  readonly code: KbErrorCode | null
  readonly status: number
  readonly details?: unknown
  /** The server's own code string when it is not a closed KB code (e.g. `PLAN_LIMIT_REACHED`); absent otherwise. */
  readonly serverCode?: string

  constructor(init: { code: KbErrorCode | null; status: number; message: string; details?: unknown; serverCode?: string }) {
    super(init.message)
    this.name = 'KbApiError'
    this.code = init.code
    this.status = init.status
    this.details = init.details
    if (init.serverCode !== undefined) this.serverCode = init.serverCode
  }
}

interface RawErrorBody {
  code?: unknown
  message?: unknown
  details?: unknown
}

function isKbCode(value: unknown): value is KbErrorCode {
  return typeof value === 'string' && (KB_ERROR_CODES as readonly string[]).includes(value)
}

/** The body can sit at `error.message`, `data.error.message` or `message` depending on the filter. */
function findBody(data: unknown): RawErrorBody | undefined {
  const root = data as Record<string, unknown> | undefined
  if (!root || typeof root !== 'object') return undefined
  const nested = (root.data as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined
  const candidates = [(root.error as Record<string, unknown> | undefined)?.message, nested?.message, root.message, root]
  return candidates.find(
    (c): c is RawErrorBody => !!c && typeof c === 'object' && 'code' in (c as object),
  )
}

/** Numeric `Retry-After` (seconds, capped at 600); HTTP-date values are ignored. */
function retryAfterSeconds(headers: unknown): number | null {
  const bag = headers as { get?: (name: string) => unknown } & Record<string, unknown>
  const raw = typeof bag?.get === 'function' ? bag.get('retry-after') : (bag?.['retry-after'] ?? bag?.['Retry-After'])
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return null
  const seconds = Number(text)
  return seconds > 0 ? Math.min(seconds, 600) : null
}

export function toKbApiError(error: unknown): KbApiError {
  if (error instanceof KbApiError) return error
  if (isAxiosError(error) || (error as { isAxiosError?: boolean })?.isAxiosError) {
    const response = (error as { response?: { status?: number; data?: unknown; headers?: unknown } }).response
    const body = findBody(response?.data)
    const retryAfter = response?.status === 429 ? retryAfterSeconds(response.headers) : null
    const baseDetails = body?.details
    const details =
      retryAfter === null
        ? baseDetails
        : { ...(baseDetails && typeof baseDetails === 'object' ? baseDetails : {}), retry_after: retryAfter }
    return new KbApiError({
      code: isKbCode(body?.code) ? body.code : null,
      serverCode: !isKbCode(body?.code) && typeof body?.code === 'string' ? body.code : undefined,
      status: response?.status ?? 0,
      message: typeof body?.message === 'string' ? body.message : 'Request failed',
      details,
    })
  }
  return new KbApiError({ code: null, status: 0, message: error instanceof Error ? error.message : 'Request failed' })
}

async function call<T>(run: () => Promise<{ data: unknown }>): Promise<T> {
  try {
    return extractData<T>(await run()) as T
  } catch (error) {
    throw toKbApiError(error)
  }
}

class KbService {
  /** `team_id` lists that team's project spaces plus company and personal (ALY-156); without it, every space. */
  async spaces(query: { team_id?: string } = {}): Promise<KbSpace[]> {
    const result = await call<KbSpaceList>(() => api.get(`${P}/spaces${buildQuery(query)}`))
    return result?.items ?? []
  }

  tree(space: string, query: KbTreeQuery = {}): Promise<KbTree> {
    return call(() => api.get(`${P}/spaces/${enc(space)}/tree${buildQuery(query)}`))
  }

  createPage(dto: KbCreatePageRequest): Promise<KbCreateResult> {
    return call(() => api.post(`${P}/pages`, dto))
  }

  /** `path` is `/kb/<space-key>/<slug>-<short_id>`; only the short id is used by the server. */
  resolvePage(path: string): Promise<KbPage> {
    return call(() => api.get(`${P}/pages/resolve${buildQuery({ path })}`))
  }

  getPage(page: string): Promise<KbPage> {
    return call(() => api.get(`${P}/pages/${enc(page)}`))
  }

  /** Saved, merged, block conflict or stale revision as data; anything else throws `KbApiError`. */
  async updatePage(page: string, dto: KbSavePageRequest): Promise<KbSaveOutcome> {
    try {
      const result = extractData<KbMutationResult | KbMergeResult>(await api.put(`${P}/pages/${enc(page)}`, dto))
      if ((result as KbMergeResult)?.merged === true) return { kind: 'merged', result: result as KbMergeResult }
      return { kind: 'saved', result: result as KbMutationResult }
    } catch (error) {
      const err = toKbApiError(error)
      if (err.code === 'KB_BLOCK_CONFLICT' && err.details) {
        return { kind: 'conflict', conflict: err.details as KbConflictBody }
      }
      if (err.code === 'KB_STALE_REVISION' && err.details) {
        return { kind: 'stale', stale: err.details as KbStaleRevisionDetails }
      }
      throw err
    }
  }

  movePage(page: string, dto: KbMovePageRequest): Promise<KbMutationResult> {
    return call(() => api.post(`${P}/pages/${enc(page)}/move`, dto))
  }

  deletePage(page: string): Promise<KbDeleteResult> {
    return call(() => api.delete(`${P}/pages/${enc(page)}`))
  }

  restorePage(page: string): Promise<KbRestoreTrashResult> {
    return call(() => api.post(`${P}/pages/${enc(page)}/restore`))
  }

  trash(space: string): Promise<KbTrashList> {
    return call(() => api.get(`${P}/spaces/${enc(space)}/trash`))
  }

  spaceActivity(space: string, query: KbSpaceActivityQuery = {}): Promise<KbSpaceActivity> {
    return call(() => api.get(`${P}/spaces/${enc(space)}/activity${buildQuery(query)}`))
  }

  purgePage(page: string, dto: KbPurgeRequest): Promise<KbPurgeResult> {
    return call(() => api.post(`${P}/pages/${enc(page)}/purge`, dto))
  }

  copyPage(page: string, dto: KbCopyPageRequest): Promise<KbCreateResult> {
    return call(() => api.post(`${P}/pages/${enc(page)}/copy`, dto))
  }

  capture(dto: KbCaptureRequest): Promise<KbCreateResult> {
    return call(() => api.post(`${P}/personal/capture`, dto))
  }

  /**
   * Fire-and-forget session close for unload/navigation. A plain `fetch` with `keepalive` and the same
   * auth as the axios client (bearer from localStorage, `X-Team-Id`); no refresh flow on purpose.
   */
  closeSession(page: string): void {
    void (async () => {
      try {
        await keepaliveFetch(`${API_URL}${P}/pages/${enc(page)}/session/close`, () => ({
          method: 'POST',
          headers: keepaliveHeaders(),
          keepalive: true,
          referrerPolicy: 'no-referrer',
        }))
      } catch {
        // best effort: the server closes idle sessions on its own
      }
    })()
  }

  /**
   * Last-chance save for `pagehide`/`unload`: the same PUT as `updatePage` but a keepalive fetch, which the
   * browser lets finish after the page is gone. The promise settles with the request (so the caller can
   * order the session close after it; best effort, the page may be gone first and the server's sweeper then
   * closes the session) and is `true` only when the server accepted the save. Browsers cap keepalive
   * bodies at 64 KB: above 60 KB (bytes) nothing is sent and `false` is returned.
   */
  async updatePageKeepalive(page: string, dto: KbSavePageRequest): Promise<boolean> {
    let body: string
    try {
      body = JSON.stringify(dto)
      if (new TextEncoder().encode(body).length > KEEPALIVE_BODY_MAX_BYTES) return false
    } catch {
      return false
    }
    try {
      const response = await keepaliveFetch(`${API_URL}${P}/pages/${enc(page)}`, () => ({
        method: 'PUT',
        headers: keepaliveHeaders(),
        body,
        keepalive: true,
        referrerPolicy: 'no-referrer',
      }))
      return response?.ok === true
    } catch {
      return false
    }
  }

  presence(page: string): Promise<KbPresence> {
    return call(() => api.post(`${P}/pages/${enc(page)}/presence`))
  }

  versions(page: string, query: KbVersionListQuery = {}): Promise<KbVersionList> {
    return call(() => api.get(`${P}/pages/${enc(page)}/versions${buildQuery(query)}`))
  }

  version(page: string, version: number): Promise<KbVersion> {
    return call(() => api.get(`${P}/pages/${enc(page)}/versions/${version}`))
  }

  diff(page: string, from: number, to: number): Promise<KbDiff> {
    return call(() => api.get(`${P}/pages/${enc(page)}/diff${buildQuery({ from, to })}`))
  }

  restoreVersion(page: string, version: number, dto: KbRestoreVersionRequest = {}): Promise<KbRestoreVersionResult> {
    return call(() => api.post(`${P}/pages/${enc(page)}/versions/${version}/restore`, dto))
  }

  outline(page: string): Promise<KbOutline> {
    return call(() => api.get(`${P}/pages/${enc(page)}/outline`))
  }

  backlinks(page: string, query: KbLinkListQuery = {}): Promise<KbBacklinkList> {
    return call(() => api.get(`${P}/pages/${enc(page)}/backlinks${buildQuery(query)}`))
  }

  /** Pages that mention the spec; `specUuid` is the spec's UUID (not its key). */
  specPages(specUuid: string, query: KbLinkListQuery = {}): Promise<KbSpecPageList> {
    return call(() => api.get(`${P}/specs/${enc(specUuid)}/pages${buildQuery(query)}`))
  }

  async search(query: KbSearchQuery): Promise<KbSearchHit[]> {
    const result = await call<{ items: KbSearchHit[] }>(() => api.get(`${P}/search${buildQuery(query)}`))
    return result?.items ?? []
  }

  attachmentUploadUrl(page: string, dto: KbUploadUrlRequest): Promise<KbUploadUrl> {
    return call(() => api.post(`${P}/pages/${enc(page)}/attachments/upload-url`, dto))
  }

  attachmentComplete(attachmentId: string): Promise<KbAttachment> {
    return call(() => api.post(`${P}/attachments/${enc(attachmentId)}/complete`))
  }

  attachmentSign(page: string, attachmentIds: string[]): Promise<KbSignedUrlBatch> {
    return call(() => api.post(`${P}/pages/${enc(page)}/attachments/sign`, { attachment_ids: attachmentIds }))
  }
}

export const kbService = new KbService()
