import { useMemo } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { toUserError, toast } from '@v2/ui'
import type {
  EditorAttachmentIssue,
  EditorAttachmentsService,
  EditorPageHit,
  EditorServices,
  ViewerAttachmentBinder,
  ViewerAttachmentResolver,
} from '@v2/patterns'
import { useOptionalAuth } from '@/contexts/auth.context'
import {
  KB_FILE_MIME_TYPES,
  KB_IMAGE_MIME_TYPES,
  KbAttachmentClientError,
  bindKbAttachments,
  getKbAttachmentResolver,
  isKbUploadAborted,
  kbAttachmentErrorMessage,
  kbAttachmentLabel,
  kbAttachmentRef,
  openKbAttachment,
  uploadKbAttachment,
  validateKbAttachmentFile,
  type KbClientRejection,
} from '@/lib/kb-attachments'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { scopeEnabled, withActiveTeam } from '@/lib/team-scope'
import { teamScopeStore } from '@/lib/team-scope-store'
import { kbService, KbApiError } from '@/services/kb.service'
import type { KbPage, KbTree } from '@/types/kb.types'

/**
 * Data adapters of the KB page (ALY-73.4): the patterns cannot import `lib/kb-attachments` nor a
 * service (BR-01), so the screen maps them onto the editor's injected contracts (`EditorServices`,
 * the viewer's `attachments` + `bindAttachments`). Pure builders plus one hook per use; every callback
 * is stable for the page (the editor reads its services once at mount).
 */

/** The upload flow of ONE page as the editor's attachments service. */
export function createKbEditorAttachments(pageId: string, resolver: ViewerAttachmentResolver): EditorAttachmentsService {
  return {
    validate: validateKbAttachmentFile,
    upload: async (file, options) => {
      const result = await uploadKbAttachment(pageId, file, { signal: options.signal, onProgress: options.onProgress })
      return { id: result.attachment.id, kind: result.kind }
    },
    isAborted: isKbUploadAborted,
    accept: { image: KB_IMAGE_MIME_TYPES, file: KB_FILE_MIME_TYPES },
    label: kbAttachmentLabel,
    ref: kbAttachmentRef,
    // `openKbAttachment` reports a failure through `onFileError`: throwing there rejects the promise.
    openAttachment: (id) =>
      openKbAttachment(resolver, id, {
        onFileError: () => {
          throw new Error('kb attachment: could not open')
        },
      }),
  }
}

/**
 * ONE toast per attachment failure (AC-14): the fixed attachment copy of the failure (client reason,
 * `details.limit`/`rule`, status or code) as the title, and for an API rejection the server's own detail
 * (the message `toUserError` keeps for mapped copy) as the description.
 */
export function reportKbAttachmentIssue(issue: EditorAttachmentIssue): void {
  if (issue.type === 'open') {
    toast.error(kbStrings.attachments.file.openFailed)
    return
  }
  if (issue.type === 'rejected') {
    toast.error(kbAttachmentErrorMessage(new KbAttachmentClientError(issue.reason as KbClientRejection)))
    return
  }
  const detail = issue.error instanceof KbApiError ? toUserError(issue.error, { operation: 'kb.attachment' })?.message : undefined
  toast.error(kbAttachmentErrorMessage(issue.error), detail ? { description: detail } : undefined)
}

export interface KbViewerAttachments {
  attachments?: ViewerAttachmentResolver
  bindAttachments?: ViewerAttachmentBinder
  onAttachmentError?: () => void
}

/** Signed-URL resolver of the page for the read view (images lazily, file links on click; AC-39). */
export function useKbViewerAttachments(pageId: string | undefined): KbViewerAttachments {
  const tenantId = useOptionalAuth()?.tenant?.id
  return useMemo(
    () =>
      pageId
        ? {
            attachments: getKbAttachmentResolver(pageId, tenantId),
            bindAttachments: bindKbAttachments,
            onAttachmentError: () => void toast.error(kbStrings.attachments.file.openFailed),
          }
        : {},
    [pageId, tenantId],
  )
}

const PICKER_LIMIT = 10
const LOCAL_LIMIT = 8

function cachedPages(queryClient: QueryClient, query: string, currentShortId: string): EditorPageHit[] {
  const needle = query.trim().toLowerCase()
  const hits: EditorPageHit[] = []
  const seen = new Set<string>()
  for (const [, tree] of queryClient.getQueriesData<KbTree>({ queryKey: queryKeys.kb.trees() })) {
    for (const node of tree?.nodes ?? []) {
      if (node.short_id === currentShortId || seen.has(node.short_id)) continue
      if (needle && !node.title.toLowerCase().includes(needle)) continue
      seen.add(node.short_id)
      hits.push({ shortId: node.short_id, title: node.title, personal: node.space_kind === 'personal' })
      if (hits.length >= LOCAL_LIMIT) return hits
    }
  }
  return hits
}

/**
 * Services of the `kb` editor preset for one page. `canWrite` is the live capability (`capabilities.write`
 * of the page: BR-04), read at every use through a ref-like function.
 */
export function useKbEditorServices(page: KbPage, canWrite: () => boolean): EditorServices {
  const queryClient = useQueryClient()
  const tenantId = useOptionalAuth()?.tenant?.id
  const pageId = page.id
  const shortId = page.short_id
  const urlPath = page.url_path
  const personal = page.space_kind === 'personal'
  return useMemo<EditorServices>(() => {
    const resolver = getKbAttachmentResolver(pageId, tenantId)
    return {
      attachments: createKbEditorAttachments(pageId, resolver),
      resolver,
      bindAttachments: bindKbAttachments,
      onAttachmentError: reportKbAttachmentIssue,
      // The team is read from the store at each search (ALY-156 AC-20, D-17): the editor keeps these
      // services for the page, across team changes. No hits and no request while it is pending.
      searchPages: async (query) => {
        const scope = teamScopeStore.getState()
        if (!scopeEnabled(scope)) return []
        const hits = await kbService.search(withActiveTeam({ q: query, include_personal: true, limit: PICKER_LIMIT }, scope))
        return hits.map((hit) => ({
          shortId: hit.short_id,
          title: hit.title,
          headingPath: hit.heading_path,
          personal: hit.space_kind === 'personal',
        }))
      },
      localPages: (query) => cachedPages(queryClient, query, shortId),
      describeError: (error) => toUserError(error, { operation: 'kb.search' }) ?? { title: kbStrings.shell.errors.generic, isUnexpected: false },
      hostPersonal: personal,
      urlPath,
      canWrite,
    }
  }, [pageId, tenantId, queryClient, shortId, urlPath, personal, canWrite])
}
