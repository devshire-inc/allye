import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useHref, useLocation, useNavigate } from 'react-router-dom'
import { useCan } from '@v2/access'
import { Document, type DocumentDockAction } from '@v2/patterns'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { defaultKbPageHref, parseKbNavTarget } from '@/components/kb/editor/sanitize'
import { KB_PAGE_CONTENT_ATTR, applyKbHeadingIds, observeKbHeadingIds, useKbFragmentScroll } from '@/components/kb/editor/page-links'
import { useIsDesktop, useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import type { KbPage as KbPageData } from '@/types/kb.types'
import { useKbEditorServices, useKbViewerAttachments } from './kb-attachments-adapter'
import { KbPageContextProvider, useHasKbPageContext, useKbPageContext } from './kb-page-context'
import { useKbPageSession, useKbPageTitle } from './kb-page-session'
import { useKbRail } from './kb-rail-context'
import { useKbShell } from './kb-shell-context'
import { KbConflictPanel, KbRecoveredText } from './KbConflictPanels'
import { KbPageHeader, KbPageMeta, KbPagePathLine } from './KbPageHeader'
import { KbEmptyPage } from './KbEmptyPage'

/**
 * Page content of `/kb/:spaceKey/:slugAndShortId` for a READY location (ALY-73.4; AC-02, BR-04, NFR-01).
 * It renders only the page: the sidebar, the frame (loading, not-found, error: `KbPageFrame`, so an
 * unreadable page never reaches this component) and the right rail belong to the composition
 * (ALY-73.11), which resolves the location with `useKbResolve`, feeds `KbLayout` and mounts
 * `KbPageContextProvider` above it (see `kb-page-context.ts` for what the rail and the history read).
 * The page is read from the shell value `KbPageFrame` provides; the route props are not needed.
 *
 * The page head bar (`KbPageHeader`: the desktop crumbs bar with presence, menu and save state, or the phone top bar)
 * sits above one `Document`: cover (the phone path line), icon tile, title, the meta line (`KbPageMeta`, ALY-253 F32:
 * it replaces the author / updated property pills), body and the History dock action. Writers (capability
 * `kb.page.edit`, from the page's own capabilities) get the `kb` editor preset in `uncontrolled` mode, seeded once; a
 * `KbPageSession` owns autosave (debounce 0 here: the session debounces), merge, conflicts and recovery.
 * Readers get the same Document read-only with the KB page policy (page links routed through the router,
 * attachments bound lazily). The component is keyed by `${page.id}:${canEdit}`, which re-seeds it like v1.
 * It loads the editor only through Document's lazy chunk: this file imports no editor internals.
 *
 * Dropped from the prototype (no data or API): the status pill and `+ property`, spec and tag pills, the
 * Comments dock action, Share, the Allye dock action. The Links dock action exists only below `lg`, where the
 * rail is a Sheet (`useKbRail().openSheet()`); on desktop the header's `KbRailToggle` shows the rail.
 */

const HREF_PROBE = 'KBPAGEPROBE'
const ICON_FALLBACK = 'KB'
const t = {
  history: 'History',
  links: kbStrings.rail.tabs.links,
}

function tileText(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return ICON_FALLBACK
  return Array.from(words.length === 1 ? words[0] : words[0][0] + words[1][0])
    .slice(0, 2)
    .join('')
    .toUpperCase()
}

interface KbPageBodyProps {
  page: KbPageData
  canEdit: boolean
}

function KbPageBody({ page, canEdit }: KbPageBodyProps) {
  const navigate = useNavigate()
  const location = useLocation()
  const context = useKbPageContext()
  const desktop = useIsDesktop()
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  const { openSheet } = useKbRail()
  const { setEditor, setSession, openHistory, closeHistory, historyOpen, saveState } = context
  const kbCapabilities = page.capabilities
  const canRename = useCan('kb.page.title.edit', { kbCapabilities })
  const canHistory = useCan('kb.page.read', { kbCapabilities })

  // Declared BEFORE the session hook on purpose: effect cleanups run in declaration order, so on unmount a
  // pending rename reaches the session while it is still alive (the session's own cleanup then leaves
  // and drains it). After the session was disposed a rename would be dropped.
  const flushTitleRef = useRef<() => void>(() => {})
  useEffect(() => () => flushTitleRef.current(), [])

  const { opened, identity, session, onEditorReady, editor } = useKbPageSession(page, canEdit)
  const sessionRef = useRef(session)
  sessionRef.current = session
  const title = useKbPageTitle(page, session, saveState)
  flushTitleRef.current = title.flush
  // Live emptiness of the document (seeded from the opened text, then from every editor change).
  const [empty, setEmpty] = useState(() => opened.content_md.trim() === '')

  // Publish the live editor and session for the rail and the history (kb-page-context.ts).
  useEffect(() => {
    setSession(session)
    return () => setSession(null)
  }, [session, setSession])
  useEffect(() => {
    setEditor(editor)
    return () => setEditor(null)
  }, [editor, setEditor])

  // Page links go through the router (basename /hq on web, hash router on desktop); the rendered href
  // carries the router's own prefix so middle-click lands on the right URL and a plain click navigates in-app.
  const hrefProbe = useHref(defaultKbPageHref(HREF_PROBE, null))
  const pageHref = useCallback(
    (shortId: string, fragment: string | null) =>
      hrefProbe.replace(HREF_PROBE, shortId) + (fragment ? `#${encodeURIComponent(fragment)}` : ''),
    [hrefProbe],
  )
  const onPageNavigate = useCallback(
    (shortId: string, fragment: string | null) => {
      // The DOM is not a trusted source: the short id and the fragment are validated again.
      const target = parseKbNavTarget(shortId, fragment)
      if (target) navigate(defaultKbPageHref(target.shortId, target.fragment))
    },
    [navigate],
  )
  const viewerAttachments = useKbViewerAttachments(page.id)
  const kb = useMemo(() => ({ pageHref, onPageNavigate, ...viewerAttachments }), [pageHref, onPageNavigate, viewerAttachments])

  const canWriteRef = useRef(canEdit)
  canWriteRef.current = canEdit
  const readCanWrite = useCallback(() => canWriteRef.current, [])
  const editorServices = useKbEditorServices(page, readCanWrite)
  const services = useMemo(() => ({ ...editorServices, pageHref, onPageNavigate }), [editorServices, pageHref, onPageNavigate])

  const bodyRef = useRef<HTMLDivElement>(null)
  // Reader: heading ids are set after sanitizing, from the computed slug (never from content), and kept
  // right whenever the viewer swaps its HTML. The editor sets its own (KbPageLinks).
  useLayoutEffect(() => {
    const root = bodyRef.current
    if (canEdit || !root) return undefined
    applyKbHeadingIds(root)
    return observeKbHeadingIds(root)
  }, [canEdit, page.content_md])
  useKbFragmentScroll(location.hash, `${page.id}:${location.pathname}`, bodyRef)

  const dockActions = useMemo<DocumentDockAction[]>(() => {
    const actions: DocumentDockAction[] = []
    if (canHistory && !desktop) actions.push({ id: 'links', label: t.links, icon: 'link', onSelect: openSheet })
    if (canHistory) {
      actions.push({
        id: 'history',
        label: t.history,
        icon: 'history',
        count: `v${page.version}`,
        active: historyOpen,
        onSelect: () => (historyOpen ? closeHistory() : openHistory()),
      })
    }
    return actions
  }, [canHistory, desktop, openSheet, page.version, historyOpen, openHistory, closeHistory])

  const renameEnabled = canEdit && canRename
  const bodyProps = canEdit
    ? ({
        [KB_PAGE_CONTENT_ATTR]: page.id,
        'data-testid': 'kb-page-editor',
        role: 'group',
        'aria-label': kbStrings.editor.bodyLabel,
      } as const)
    : ({ [KB_PAGE_CONTENT_ATTR]: page.id, role: 'group', 'aria-label': kbStrings.editor.bodyLabel } as const)

  const bodyBefore = (
    <>
      <KbPageMeta page={page} />
      {canEdit && session ? (
        <>
          <KbRecoveredText
            pageId={opened.id}
            currentMd={opened.content_md}
            identity={identity}
            onSeen={() => session.acknowledgeRecovery()}
          />
          <KbConflictPanel session={session} />
          <KbEmptyPage session={session} kbCapabilities={kbCapabilities} empty={empty} />
        </>
      ) : null}
    </>
  )

  const shownTitle = renameEnabled ? title.value : page.title || kbStrings.shell.untitled
  return (
    <div className="flex h-full min-h-ay-0 flex-col">
      <KbPageHeader page={page} saveState={saveState} />
      <div className="min-h-ay-0 flex-1">
        <Document
          title={shownTitle}
          titleLabel={kbStrings.create.titleLabel}
          onTitleChange={renameEnabled ? title.onChange : undefined}
          icon={{ text: tileText(renameEnabled ? title.value : page.title) }}
          cover={wide ? undefined : { bar: <KbPagePathLine page={page} /> }}
          readOnly={!canEdit}
          value={canEdit ? opened.content_md : page.content_md}
          kb={kb}
          preset={canEdit ? 'kb' : undefined}
          mode={canEdit ? 'uncontrolled' : undefined}
          changeDebounceMs={canEdit ? 0 : undefined}
          services={canEdit ? services : undefined}
          onChange={
            canEdit
              ? (markdown) => {
                  setEmpty(markdown.trim() === '')
                  sessionRef.current?.edit(markdown)
                }
              : undefined
          }
          onSave={canEdit ? () => sessionRef.current?.flushNow() : undefined}
          onEditorReady={canEdit ? onEditorReady : undefined}
          placeholder={canEdit ? kbStrings.create.typeSlash : undefined}
          bodyProps={bodyProps}
          bodyRef={bodyRef}
          bodyBefore={bodyBefore}
          dockActions={dockActions}
          onBlur={renameEnabled ? title.flush : undefined}
          onKeyDown={
            renameEnabled
              ? (event) => {
                  // Enter in the title commits the rename and moves to the body (v1 `KbTitleInput`).
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  const target = event.target
                  if (target instanceof HTMLTextAreaElement && target.getAttribute('aria-label') === kbStrings.create.titleLabel) {
                    title.flush()
                    sessionRef.current?.focusBody()
                  }
                }
              : undefined
          }
        />
      </div>
    </div>
  )
}

/** The page of the open location (see the file header). */
export function KbPage() {
  const { page } = useKbShell()
  const hasContext = useHasKbPageContext()
  const canEdit = useCan('kb.page.edit', { kbCapabilities: page?.capabilities })
  if (!page) return null
  const body = <KbPageBody key={`${page.id}:${canEdit}`} page={page} canEdit={canEdit} />
  return hasContext ? (
    body
  ) : (
    <KbPageContextProvider page={page} canWrite={canEdit}>
      {body}
    </KbPageContextProvider>
  )
}

export default KbPage
