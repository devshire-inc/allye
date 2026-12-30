import { createContext, createElement, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

/**
 * Dialog store of the v2 KB screens (ALY-73.3 produces requests, ALY-73.6's `KbDialogHost` consumes them).
 *
 * Contract: ONE dialog at a time. A producer (sidebar, tree row, page header, palette) calls
 * `show(request)`; the host renders the dialog for `request.kind` and calls `close()` when it is
 * dismissed or finished. Requests are plain data (ids and titles, never nodes or callbacks), so the host
 * re-derives everything else from the query cache. Showing while another request is active replaces it.
 *
 * | kind       | payload                                    | opened by                                  |
 * | ---------- | ------------------------------------------ | ------------------------------------------ |
 * | `create`   | `spaceKey`, `parentId` (null = top level)  | New note, tree "+", empty-space button     |
 * | `template` | `spaceKey`, `parentId`                     | sidebar Templates                          |
 * | `capture`  | none (always the personal Inbox)           | personal-space capture                     |
 * | `move`     | `pageIds` (1..50), `spaceKey`              | row/page menu, bulk bar "Move to..."       |
 * | `copy`     | `pageId`, `title`, `personal`, `pageIds?`  | node menu, bulk bar "Copy to space..."     |
 * | `shortcuts`| none                                       | `?` shortcut sheet                         |
 *
 * Outside a `KbDialogProvider` the hook returns a store that never has a request and ignores `show`
 * (isolated renders of a single component). `KbLayout` mounts the provider.
 */
export type KbDialogRequest =
  | { kind: 'create'; spaceKey: string; parentId: string | null }
  | { kind: 'template'; spaceKey: string; parentId: string | null }
  | { kind: 'capture' }
  | { kind: 'move'; pageIds: string[]; spaceKey: string }
  /** `pageIds` (2..50, list order) is set by the bulk bar; `pageId` and `title` then name the first page. */
  | { kind: 'copy'; pageId: string; title: string; personal: boolean; pageIds?: string[] }
  | { kind: 'shortcuts' }

export type KbDialogKind = KbDialogRequest['kind']

export const KB_DIALOG_KINDS = ['create', 'template', 'capture', 'move', 'copy', 'shortcuts'] as const satisfies readonly KbDialogKind[]

export interface KbDialogStore {
  /** The open dialog, or `null`. */
  request: KbDialogRequest | null
  /** Shows `request`, replacing the open dialog. (Not named `open`: KB screens lint bans `open()` calls.) */
  show: (request: KbDialogRequest) => void
  close: () => void
  /**
   * The last pages a bulk Copy finished (plain data, `seq` changes on every report): the pane takes them out of
   * its selection, so the pages that failed are the ones that stay selected (ALY-161.5).
   */
  copied: { seq: number; ids: string[] } | null
  markCopied: (ids: string[]) => void
}

const NOOP_STORE: KbDialogStore = { request: null, show: () => {}, close: () => {}, copied: null, markCopied: () => {} }

const KbDialogContext = createContext<KbDialogStore>(NOOP_STORE)

export function KbDialogProvider({ children }: { children?: ReactNode }) {
  const [request, setRequest] = useState<KbDialogRequest | null>(null)
  const show = useCallback((next: KbDialogRequest) => setRequest(next), [])
  const close = useCallback(() => setRequest(null), [])
  const [copied, setCopied] = useState<KbDialogStore['copied']>(null)
  const markCopied = useCallback((ids: string[]) => setCopied((last) => ({ seq: (last?.seq ?? 0) + 1, ids })), [])
  const value = useMemo<KbDialogStore>(
    () => ({ request, show, close, copied, markCopied }),
    [request, show, close, copied, markCopied],
  )
  return createElement(KbDialogContext.Provider, { value }, children)
}

export function useKbDialogs(): KbDialogStore {
  return useContext(KbDialogContext)
}
