import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { Editor } from '@tiptap/react'
import { notifyError, toast } from '@v2/ui'
import {
  KbPageSession,
  createEditorPort,
  getActiveKbSession,
  setActiveKbSession,
  type KbConfirmedPatch,
  type KbRecoveryIdentity,
} from '@/components/kb/editor/page-context'
import { isKbImageTargetRefusal } from '@/components/kb/editor/sanitize'
import { useOptionalAuth } from '@/contexts/auth.context'
import { queryKeys } from '@/lib/query-keys'
import { kbStrings } from '@/lib/kb-strings'
import { kbService } from '@/services/kb.service'
import type { KbPage } from '@/types/kb.types'
import { registerDirtyWork } from '@v2/patterns/shared/dirty-work'
import { patchKbNodeTitle } from './kb-tree-cache'

/**
 * Session of one open page (ALY-73.4), the v2 copy of the wiring v1's `KbPageView` does (the state
 * machine itself, `KbPageSession`, is shared: autosave, merge, conflicts, recovery, lifecycle).
 *
 * Mount it in a component keyed by `${page.id}:${canWrite}`: the first snapshot (`opened`) seeds BOTH
 * the editor document and the session base, so they never describe different versions; later server
 * copies are applied by the session (`adoptRemote`). The session exists only for writers; it is created
 * after mount (an effect owns its lifecycle: bind, publish as the active session, leave and dispose on
 * unmount). The editor is attached once both exist, whichever comes first.
 *
 * Failure surfaces (AC-14): a save/rename failure is ONE toast through `notifyError` (the mapped KB copy
 * plus the server detail) or, for a remote image the server refused, its fixed copy. A merge is the one
 * informational toast shared with v1 (`kbStrings.editor.merged`).
 */

/** Mirrors what the server now holds into every cached copy of the page and its tree node. */
export function patchKbCaches(queryClient: QueryClient, pageId: string, patch: KbConfirmedPatch): void {
  queryClient.setQueriesData({ queryKey: queryKeys.kb.all }, (old: unknown) => {
    if (!old || typeof old !== 'object') return old
    const data = old as Record<string, unknown>
    if (data.id === pageId && typeof data.content_md === 'string') {
      return {
        ...data,
        revision: patch.revision,
        ...(patch.version !== undefined ? { version: patch.version } : {}),
        ...(patch.updated_at !== undefined ? { updated_at: patch.updated_at } : {}),
        ...(patch.content_md !== undefined ? { content_md: patch.content_md } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
      }
    }
    return old
  })
  // The tree node's title, in the one space tree that holds the page; no tree is refetched (ALY-253 AC-14).
  if (patch.title !== undefined) patchKbNodeTitle(queryClient, pageId, patch.title)
}

export interface OpenedKbPage {
  id: string
  revision: number
  title: string
  content_md: string
}

/** Session states whose text is not (yet) on the server. */
const UNSAVED_STATES = new Set<string>(['dirty', 'saving', 'failed', 'offline', 'conflict'])

export interface UseKbPageSession {
  /** The seed: never changes for the life of the component. */
  opened: OpenedKbPage
  identity: KbRecoveryIdentity | null
  /** The writer's session, `null` for readers and until the effect created it. */
  session: KbPageSession | null
  /** `onEditorReady` of the Document: attaches the editor to the session. */
  onEditorReady: (editor: Editor) => void
  /** The live editor once the Document reported it. */
  editor: Editor | null
}

export function useKbPageSession(page: KbPage, canWrite: boolean): UseKbPageSession {
  const queryClient = useQueryClient()
  const auth = useOptionalAuth()
  const userId = auth?.user?.id
  const tenantId = auth?.tenant?.id
  const identity = useMemo<KbRecoveryIdentity | null>(
    () => (userId && tenantId ? { userId, tenantId } : null),
    [userId, tenantId],
  )
  const [opened] = useState<OpenedKbPage>(() => ({
    id: page.id,
    revision: page.revision,
    title: page.title,
    content_md: page.content_md,
  }))
  const [session, setSession] = useState<KbPageSession | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)

  useEffect(() => {
    if (!canWrite) return undefined
    const next = new KbPageSession({
      pageId: opened.id,
      page: { revision: opened.revision, title: opened.title, content_md: opened.content_md },
      canWrite: true,
      identity,
      api: kbService,
      hooks: {
        onConfirmed: (patch) => patchKbCaches(queryClient, opened.id, patch),
        onMerged: () => void toast.info(kbStrings.editor.merged),
        onError: (error) => {
          if (isKbImageTargetRefusal(error)) toast.error(kbStrings.editor.remoteImageRefused)
          else notifyError(error, { operation: 'kb.save' })
        },
      },
    })
    const unbind = next.bindLifecycle(window, document)
    setActiveKbSession(next)
    setSession(next)
    // Flag only (ALY-292.2, AC-04): unsaved text, a failed or conflicting save, or a rename no session took yet holds the
    // stale-chunk reload back. No flusher: flushAll, logout and the user's Reload are unchanged.
    const unregisterDirty = registerDirtyWork(() => {
      if (UNSAVED_STATES.has(next.getState())) return true
      const title = pendingTitles.get(opened.id)
      return title !== undefined && !title.delivered
    })
    return () => {
      unregisterDirty()
      unbind()
      setActiveKbSession(null, next)
      setSession(null)
      void next.leave()
      next.dispose()
    }
  }, [opened, canWrite, queryClient, identity])

  // The attach waits for both halves: the editor chunk loads asynchronously.
  useEffect(() => {
    if (session && editor) session.attach(createEditorPort(editor))
  }, [session, editor])

  useEffect(() => {
    session?.adoptRemote({ revision: page.revision, content_md: page.content_md, title: page.title })
  }, [session, page.revision, page.content_md, page.title])

  const onEditorReady = useCallback((ready: Editor) => setEditor(ready), [])
  return { opened, identity, session, onEditorReady, editor }
}

// ── Title (AC-27) ───────────────────────────────────────────────────────────────────────────────────

/** Delay between the last keystroke and the rename (the session itself single-flights the save). */
export const KB_TITLE_DEBOUNCE_MS = 600
/** API title maximum (`title_length`). */
export const KB_TITLE_MAX_LENGTH = 200
/** While the page session is not up yet the rename is retried at this pace, a bounded number of times. */
export const KB_TITLE_RETRY_MS = 250
export const KB_TITLE_RETRY_MAX = 40
/** A delivered rename whose session settled on another title is dropped after this grace. */
export const KB_TITLE_SETTLE_MS = 500
const SETTLED = new Set(['idle', 'saved', 'failed'])

interface PendingTitle {
  text: string
  /** Handed to the page session; kept until the server title echoes it. */
  delivered: boolean
}

/** v2-owned, per page, outliving the component: a rename is never dropped before a session took it. */
const pendingTitles = new Map<string, PendingTitle>()
const orphanRetries = new Map<string, ReturnType<typeof setTimeout>>()

/** Drops every pending rename and retry timer (tests, identity change). */
export function resetKbPageTitleState(): void {
  orphanRetries.forEach((timer) => clearTimeout(timer))
  orphanRetries.clear()
  pendingTitles.clear()
}

function deliverAfterUnmount(pageId: string, getSession: () => KbPageSession | null, attempt = 0): void {
  if (orphanRetries.has(pageId) && attempt === 0) return
  const entry = pendingTitles.get(pageId)
  if (!entry || entry.delivered || attempt >= KB_TITLE_RETRY_MAX) {
    orphanRetries.delete(pageId)
    return
  }
  const session = getSession()
  if (session && session.pageId === pageId) {
    entry.delivered = true
    orphanRetries.delete(pageId)
    session.saveTitle(entry.text)
    return
  }
  orphanRetries.set(
    pageId,
    setTimeout(() => {
      orphanRetries.delete(pageId)
      deliverAfterUnmount(pageId, getSession, attempt + 1)
    }, KB_TITLE_RETRY_MS),
  )
}

export interface KbPageTitle {
  /** What the input shows. */
  value: string
  /** Every keystroke; an empty (after trim) title is allowed and shows as "Untitled". */
  onChange: (next: string) => void
  /** Hands the pending rename to the session now (blur, Enter, leave). */
  flush: () => void
}

/**
 * Debounced rename of the page through its session (v1 `KbTitleInput` semantics): an edit is never
 * dropped before a session of THIS page accepted it, it survives unmount, is flushed on blur, on
 * pagehide/visibilitychange and on unmount, and the shown value follows the server title unless the
 * user's own rename is still waiting for its echo. The failure of a rename is the session's `onError`
 * (one toast) or its conflict panel: nothing is reported here.
 */
export function useKbPageTitle(
  page: KbPage,
  session: KbPageSession | null,
  saveState: string,
): KbPageTitle {
  const pageId = page.id
  const [value, setValue] = useState(() => {
    const entry = pendingTitles.get(pageId)
    // A rename already handed to an earlier (now gone) session is not ours to show: the server decides.
    if (entry?.delivered) pendingTitles.delete(pageId)
    return pendingTitles.get(pageId)?.text ?? page.title
  })
  const titleRef = useRef(page.title)
  titleRef.current = page.title
  const sessionRef = useRef(session)
  sessionRef.current = session
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retries = useRef(0)

  const deliver = (): void => {
    const entry = pendingTitles.get(pageId)
    if (!entry || entry.delivered) return
    const current = sessionRef.current
    if (current && current.pageId === pageId) {
      entry.delivered = true
      current.saveTitle(entry.text)
      // Equal to what the server holds: nothing to wait for (the session drops a no-op rename).
      if (entry.text === titleRef.current) pendingTitles.delete(pageId)
      return
    }
    if (retry.current || retries.current >= KB_TITLE_RETRY_MAX) return
    retry.current = setTimeout(() => {
      retry.current = null
      retries.current += 1
      deliverRef.current()
    }, KB_TITLE_RETRY_MS)
  }
  const deliverRef = useRef(deliver)
  deliverRef.current = deliver

  const flush = useCallback(() => {
    if (debounce.current) {
      clearTimeout(debounce.current)
      debounce.current = null
    }
    deliverRef.current()
  }, [])

  // Server title changed: follow it, unless the user's own rename is still waiting for its echo.
  useEffect(() => {
    const entry = pendingTitles.get(pageId)
    if (entry) {
      if (page.title === entry.text) pendingTitles.delete(pageId)
      return
    }
    setValue(page.title)
  }, [pageId, page.title])

  // A rename left by an earlier mount is taken over as soon as this page's session exists.
  useEffect(() => {
    if (session && pendingTitles.get(pageId) && !pendingTitles.get(pageId)!.delivered) deliverRef.current()
  }, [pageId, session])

  // The session settled (saved or failed) without the title becoming the user's: stop masking the
  // server title and follow it again. A short grace lets the confirmed title reach the page first.
  useEffect(() => {
    const entry = pendingTitles.get(pageId)
    if (!entry || !entry.delivered || entry.text === page.title || !SETTLED.has(saveState)) return undefined
    const timer = setTimeout(() => {
      const current = pendingTitles.get(pageId)
      if (current && current.delivered && current.text !== titleRef.current) {
        pendingTitles.delete(pageId)
        setValue(titleRef.current)
      }
    }, KB_TITLE_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [pageId, page.title, saveState])

  useEffect(() => {
    const onHide = () => flush()
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', onHide, true)
    document.addEventListener('visibilitychange', onVisibility, true)
    return () => {
      window.removeEventListener('pagehide', onHide, true)
      document.removeEventListener('visibilitychange', onVisibility, true)
      // Unmount: one last attempt; what no session took stays pending for the next mount.
      if (debounce.current) {
        clearTimeout(debounce.current)
        debounce.current = null
      }
      deliverRef.current()
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
      const left = pendingTitles.get(pageId)
      // The page's session is gone with this component: the next mount's (same page) takes it over.
      if (left && !left.delivered) deliverAfterUnmount(pageId, getActiveKbSession)
    }
  }, [flush, pageId])

  const onChange = useCallback(
    (next: string) => {
      const text = next.slice(0, KB_TITLE_MAX_LENGTH)
      setValue(text)
      pendingTitles.set(pageId, { text: text.trim(), delivered: false })
      retries.current = 0
      if (debounce.current) clearTimeout(debounce.current)
      debounce.current = setTimeout(flush, KB_TITLE_DEBOUNCE_MS)
    },
    [pageId, flush],
  )

  return { value, onChange, flush }
}
