import { useEffect, useState } from 'react'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { IconButton, Sheet, SheetContent, SheetDescription, SheetTitle, Tabs, TabsContent, TabsList, TabsTrigger } from '@v2/ui'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { useIsDesktop, useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import type { KbPage } from '@/types/kb.types'
import { KbLinksPanel } from './KbBacklinks'
import { KbOutline } from './KbOutline'
import { KbPageInfo } from './KbPageInfo'
import { KbPlaceCard } from './KbPlaceCard'
import { useKbPageContext } from './kb-page-context'
import { useKbRail } from './kb-rail-context'
import { KB_OUTLINE_MIN_HEADINGS, useKbOutlineHeadings, useKbRailVisible } from './kb-rail-state'

/**
 * Right rail of the open page (ALY-73.5; KB-Note links panel and outline, KB-Mobile-Note links sheet).
 * Mounted in `KbLayout`'s `rail` slot under `KbPageContextProvider` (ALY-73.11), it reads the page, its
 * capabilities and the live editor from `useKbPageContext()`; it takes no props.
 *
 * Tabs (v1 parity): Outline (3 or more headings), Links (specs and pages mentioned + backlinks) and Info.
 * Every control is gated with `kb.page.read` and the page's own capabilities (BR-04): a page the caller
 * cannot read renders nothing. Desktop (`lg` and up): an inline `<aside>` the header toggle shows or hides
 * (the preference persists under `allye:kb:`). Below it: the same tabs inside a `Sheet` driven by
 * `useKbRail()` (the page dock's "Links" action calls `openSheet()`).
 *
 * Dropped from the prototype: the floating "REFERENCED BY" popover chrome (it is the Links tab), the
 * per-backlink kind badge and context line (the API gives title and snippet only). Width 300 -> the 280
 * token (`w-ay-palette-aside`), the nearest SIZES step.
 *
 * ALY-253.5 (F33, D-23): the "WHERE THIS PAGE LIVES" card (`KbPlaceCard`) is the first block of the column, above the
 * tabs; between md and lg it heads the sheet, and below md (the phone page, F39) it is not drawn.
 */

const r = kbStrings.rail
const ICON = 16 as const

type RailTab = 'outline' | 'links' | 'info'

function RailTabs({ page }: { page: KbPage }) {
  const headings = useKbOutlineHeadings(page)
  const [tab, setTab] = useState<RailTab>('outline')
  const hasOutline = headings.length >= KB_OUTLINE_MIN_HEADINGS
  const active: RailTab = tab === 'outline' && !hasOutline ? 'links' : tab
  return (
    <Tabs value={active} onValueChange={(value) => setTab(value as RailTab)} className="flex flex-col gap-ay-12">
      <TabsList aria-label={r.tabsLabel} className="w-full">
        {hasOutline ? <TabsTrigger value="outline">{r.tabs.outline}</TabsTrigger> : null}
        <TabsTrigger value="links">{r.tabs.links}</TabsTrigger>
        <TabsTrigger value="info">{r.tabs.info}</TabsTrigger>
      </TabsList>
      {hasOutline ? (
        <TabsContent value="outline">
          <KbOutline pageId={page.id} headings={headings} />
        </TabsContent>
      ) : null}
      <TabsContent value="links">
        <KbLinksPanel page={page} />
      </TabsContent>
      <TabsContent value="info">
        <KbPageInfo page={page} />
      </TabsContent>
    </Tabs>
  )
}

function Rail({ page }: { page: KbPage }) {
  const canRead = useCan('kb.page.read', { kbCapabilities: page.capabilities })
  const desktop = useIsDesktop()
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  const [visible] = useKbRailVisible()
  const { sheetOpen, setSheetOpen } = useKbRail()

  // Growing to desktop shows the inline rail: drop a stale open sheet.
  useEffect(() => {
    if (desktop && sheetOpen) setSheetOpen(false)
  }, [desktop, sheetOpen, setSheetOpen])

  if (!canRead) return null
  if (desktop) {
    if (!visible) return null
    return (
      <aside
        aria-label={r.label}
        className="flex w-ay-palette-aside shrink-0 flex-col gap-ay-16 overflow-auto border-l border-ay-b bg-ay-p p-ay-16"
      >
        <KbPlaceCard page={page} />
        <RailTabs page={page} />
      </aside>
    )
  }
  return (
    <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
      <SheetContent>
        <SheetTitle>{r.label}</SheetTitle>
        <SheetDescription className="sr-only">{r.tabsLabel}</SheetDescription>
        {wide ? <KbPlaceCard page={page} /> : null}
        <RailTabs page={page} />
      </SheetContent>
    </Sheet>
  )
}

/** The rail of the page in `KbPageContext`; nothing without a page or without read access. */
export function KbRightRail() {
  const { page } = useKbPageContext()
  return page ? <Rail key={page.id} page={page} /> : null
}

/** Header action that shows or hides the desktop rail (not rendered below it: the dock opens the sheet). */
export function KbRailToggle() {
  const { page } = useKbPageContext()
  const canRead = useCan('kb.page.read', { kbCapabilities: page?.capabilities })
  const desktop = useIsDesktop()
  const [visible, setVisible] = useKbRailVisible()
  if (!page || !canRead || !desktop) return null
  const label = visible ? r.hide : r.show
  return (
    <IconButton
      label={label}
      title={label}
      aria-pressed={visible}
      icon={<PixelIcon name="panelright" size={ICON} />}
      onClick={() => setVisible(!visible)}
    />
  )
}
