import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbHeadingSlugs } from '@/components/kb/editor/page-context'
import { extractKbHeadings, findKbPageContent, readKbHeadings, type KbOutlineHeading } from '@/components/kb/editor/page-links'
import { getKbPrefsVersion, getKbRailVisible, setKbRailVisible, subscribeKbPrefs } from '@/lib/kb-local-prefs'
import type { KbPage } from '@/types/kb.types'
import { useKbPageContext } from './kb-page-context'
import { useKbPrefsScope } from './kb-queries'

/** Minimum number of headings for the Outline tab (v1 AC-30). */
export const KB_OUTLINE_MIN_HEADINGS = 3

/** Each mention and link list shows this many at first; only visible items are resolved. */
export const KB_LINKS_PAGE_SIZE = 10

/** Backlinks page size (v1). */
export const KB_BACKLINKS_LIMIT = 25

/** Short id resolution shares the shell's cache key (`/kb/_/<short_id>`). */
export const kbResolvePathFor = (shortId: string) => `/kb/_/${shortId}`

/** Router target of a page path (plus an optional heading fragment); `null` unless it is an in-app `/kb/...` path. */
export function kbPageLinkTo(
  urlPath: string | null | undefined,
  fragment?: string | null,
): { pathname: string; hash: string } | null {
  const pathname = safeKbPath(urlPath)
  if (!pathname || /\s/.test(pathname)) return null
  return { pathname, hash: fragment ? `#${encodeURIComponent(fragment)}` : '' }
}

/**
 * Whether the rail is shown on desktop; remembered per tenant and user under the `allye:kb:` prefix
 * (`lib/kb-local-prefs`, so `clearKbLocalPrefs` clears it). Visible by default.
 */
export function useKbRailVisible(): [boolean, (visible: boolean) => void] {
  const scope = useKbPrefsScope()
  useSyncExternalStore(subscribeKbPrefs, getKbPrefsVersion, getKbPrefsVersion)
  const visible = getKbRailVisible(scope)
  const set = useCallback((next: boolean) => setKbRailVisible(scope, next), [scope])
  return [visible, set]
}

/**
 * Headings of the open page: from the live document once the page has an editing session (read from the
 * rendered content, whose ids are the scroll targets; re-read on every editor update), else from the
 * page's markdown (readers, and before the editor chunk loads).
 */
export function useKbOutlineHeadings(page: KbPage): KbOutlineHeading[] {
  // Re-renders on every context change (typing and saving move `saveState`) and on editor updates.
  const { editor, session } = useKbPageContext()
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!editor) return undefined
    const bump = () => setTick((n) => n + 1)
    editor.on('update', bump)
    return () => {
      editor.off('update', bump)
    }
  }, [editor])
  const fromMarkdown = useMemo(() => extractKbHeadings(page.content_md), [page.content_md])
  if (editor || session) {
    const root = findKbPageContent(page.id)
    if (root) return readKbHeadings(root)
    const live = session?.headings() ?? []
    if (live.length > 0) {
      const slugs = kbHeadingSlugs(live.map((h) => h.text))
      return live.map((h, i) => ({ level: h.level, text: h.text, slug: slugs[i] }))
    }
  }
  return fromMarkdown
}
