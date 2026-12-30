import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Editor } from '@tiptap/react'
import { useKbPageEditor, type KbConflictView, type KbPageSession, type KbSaveState } from '@/components/kb/editor/page-context'
import type { KbPage } from '@/types/kb.types'

/**
 * Page context of the v2 KB page (ALY-73.4). It is the ONE place where the open page's editor, session
 * and save state are published for the parts of the page that live OUTSIDE the `KbPage` subtree: the
 * right rail (ALY-73.5, a sibling of the main region in `KbLayout`), the history sheet (ALY-73.7) and
 * the title/header.
 *
 * Contract:
 * - The composition (ALY-73.11) mounts `<KbPageContextProvider page canWrite>` ABOVE `KbLayout`, with the
 *   resolved page (`useKbResolve().page`) and `capabilities.write`, so the rail and `KbPage` share it.
 *   Rendered alone (tests, isolated use) `KbPage` mounts its own provider.
 * - `page`: the live (cached, refetched) page, or `null` while the location does not resolve a page.
 * - `canWrite`: `capabilities.write` of the page (the session and the editor exist only then).
 * - `editor`: the live TipTap editor once the editor chunk mounted it; `null` for readers, before the
 *   chunk loads and after the page changed. Use it for outline/links/backlinks that read the document.
 * - `session`: the `KbPageSession` of this page (writers only), `null` otherwise. Its `headings()`,
 *   `insertMarkdown()` and `focusBody()` are the way to touch the document; never write the editor
 *   directly.
 * - `saveState`/`conflict`: the live state of the session (`'read-only'`/`'idle'` without one).
 * - `historyOpen` / `openHistory()` / `closeHistory()` / `setHistoryOpen(open)`: the history sheet is
 *   rendered by ALY-73.7's `KbHistory` from `historyOpen`; the dock action and the page menu call
 *   `openHistory()`. It closes by itself when the page changes.
 * - `setEditor` / `setSession`: for `KbPage` ONLY (it publishes and retires them); readers of the context
 *   never call them.
 * Outside a provider the hook returns an inert value (no page, no rights), so a component can be
 * rendered on its own.
 */
export interface KbPageContextValue {
  page: KbPage | null
  canWrite: boolean
  editor: Editor | null
  session: KbPageSession | null
  saveState: KbSaveState
  conflict: KbConflictView | null
  historyOpen: boolean
  openHistory: () => void
  closeHistory: () => void
  setHistoryOpen: (open: boolean) => void
  setEditor: (editor: Editor | null) => void
  setSession: (session: KbPageSession | null) => void
}

const noop = () => {}

const INERT: KbPageContextValue = {
  page: null,
  canWrite: false,
  editor: null,
  session: null,
  saveState: 'idle',
  conflict: null,
  historyOpen: false,
  openHistory: noop,
  closeHistory: noop,
  setHistoryOpen: noop,
  setEditor: noop,
  setSession: noop,
}

const KbPageContext = createContext<KbPageContextValue | null>(null)

interface KbPageContextProviderProps {
  page: KbPage | null
  canWrite: boolean
  children?: ReactNode
}

export function KbPageContextProvider({ page, canWrite, children }: KbPageContextProviderProps) {
  const { saveState, conflict } = useKbPageEditor()
  const [editor, setEditor] = useState<Editor | null>(null)
  const [session, setSession] = useState<KbPageSession | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const pageId = page?.id ?? null

  // History belongs to the page it was opened for.
  useEffect(() => setHistoryOpen(false), [pageId])

  const openHistory = useCallback(() => setHistoryOpen(true), [])
  const closeHistory = useCallback(() => setHistoryOpen(false), [])

  const value = useMemo<KbPageContextValue>(
    () => ({
      page,
      canWrite,
      editor,
      session,
      saveState: session ? saveState : canWrite ? 'idle' : 'read-only',
      conflict: session ? conflict : null,
      historyOpen,
      openHistory,
      closeHistory,
      setHistoryOpen,
      setEditor,
      setSession,
    }),
    [page, canWrite, editor, session, saveState, conflict, historyOpen, openHistory, closeHistory],
  )
  return createElement(KbPageContext.Provider, { value }, children)
}

export function useKbPageContext(): KbPageContextValue {
  return useContext(KbPageContext) ?? INERT
}

/** True under a `KbPageContextProvider`; `KbPage` mounts its own only when there is none. */
export function useHasKbPageContext(): boolean {
  return useContext(KbPageContext) !== null
}
