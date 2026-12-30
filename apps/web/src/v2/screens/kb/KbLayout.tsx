import { useMemo, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import { KbDialogProvider } from './dialog-store'
import { KbPageFrame } from './KbPageFrame'
import { KbPane } from './KbPane'
import { KbShellContext, type KbShellValue } from './kb-shell-context'
import { parseKbLocation } from './kb-location'
import { useRecordKbRecent } from './kb-queries'
import type { KbResolveState } from './useKbResolve'

export interface KbLayoutProps {
  /** Result of `useKbResolve` for the open location. */
  state: KbResolveState
  /** The page content; rendered by `KbPageFrame` once the location is `ready`. */
  children: ReactNode
  /** Right rail (ALY-73.5), beside the main region at every width; the rail owns its own responsiveness. */
  rail?: ReactNode
  /** Dialog host (ALY-73.6): rendered inside the dialog store's provider, so it reads `useKbDialogs()`. */
  dialogs?: ReactNode
}

/**
 * Two-pane frame of every v2 KB screen inside the AppShell (AC-01): pane and main region at `md` and
 * above; below it only the main region (ALY-161.8: the hamburger drawer is gone; ALY-253.6: the phone tree list
 * `KbPhoneTree` is the navigation, and the page's own header has its back control, ALY-161.9). Search and
 * trash routes below md keep a plain link back to `/kb`. The main region is wrapped by
 * `KbPageFrame`, so the pane stays visible for loading, not-found and error states, as in v1. Provides the
 * shell value (pane and children read the open location) and the dialog store.
 */
export function KbLayout({ state, children, rail, dialogs }: KbLayoutProps) {
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  const { pathname, search } = useLocation()
  const kind = useMemo(() => parseKbLocation(pathname, search).kind, [pathname, search])

  const { spaceKey, page, capabilities, canonicalPath } = state
  const shell = useMemo<KbShellValue>(
    () => ({ spaceKey, page, capabilities, canonicalPath }),
    [spaceKey, page, capabilities, canonicalPath],
  )

  // Recents are recorded here, not in the pane: the pane is not mounted below `md`.
  useRecordKbRecent(page?.short_id)

  const needsBack = !wide && (kind === 'search' || kind === 'trash')
  return (
    <KbShellContext.Provider value={shell}>
      <KbDialogProvider>
        <div className="flex h-full min-h-0 bg-ay-bg text-ay-t">
          {wide ? <KbPane /> : null}
          <div className="flex min-w-0 flex-1 flex-col">
            {needsBack ? (
              <div className="border-b border-ay-b px-ay-12 py-ay-6">
                <Link
                  to="/kb"
                  data-testid="kb-back-link"
                  className={cn(
                    FOCUS_RING,
                    'flex min-h-ay-52 items-center gap-ay-8 rounded-ay-8 px-ay-8 text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t',
                  )}
                >
                  <span aria-hidden="true">&lsaquo;</span>
                  {kbStrings.shell.menuLabel}
                </Link>
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1">
              <section aria-label={kbStrings.shell.mainLabel} className="min-w-0 flex-1 overflow-auto">
                <KbPageFrame state={state}>{children}</KbPageFrame>
              </section>
              {rail}
            </div>
          </div>
        </div>
        {dialogs}
      </KbDialogProvider>
    </KbShellContext.Provider>
  )
}
