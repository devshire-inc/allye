import { lazy, Suspense, useMemo } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import { KbGroupRouter, type KbHomeProps, type KbPages, type KbSpaceProps } from './KbGroupRouter'
import { KbHome } from './KbHome'
import { KbLayout } from './KbLayout'
import { KbNotFound } from './KbNotFound'
import { KbPageContextProvider } from './kb-page-context'
import { KbPhoneTree } from './KbPhoneTree'
import { KbRailProvider } from './kb-rail-context'
import { KbRightRail } from './KbRightRail'
import { KbSearch } from './KbSearch'
import { KbSpaceHome } from './KbSpaceHome'
import { KbTrash } from './KbTrash'
import { KbDialogHost } from './dialogs/KbDialogHost'
import { parseKbLocation } from './kb-location'
import { useKbResolve } from './useKbResolve'

// The page and the history sheet are the heavy parts (Document, diff): their chunks load only when a page renders.
const LazyKbPage = lazy(() => import('./KbPage'))
const LazyKbHistory = lazy(() => import('./KbHistory').then((module) => ({ default: module.KbHistory })))

function PageLoading() {
  return (
    <div role="status" className="px-ay-16 py-ay-40 text-center text-ay-md text-ay-m">
      {kbStrings.shell.loading}
    </div>
  )
}

/** The page of the open location plus its history sheet (mounted once, here); both read the shell and page contexts. */
function KbPageRoute() {
  return (
    <Suspense fallback={<PageLoading />}>
      <LazyKbPage />
      <Suspense fallback={null}>
        <LazyKbHistory />
      </Suspense>
    </Suspense>
  )
}

/** Unknown paths under the group. A bare `/kb/trash` goes back to `/kb`, as in v1 (there `trash` was read as a space key). */
function KbUnknown({ pathname }: { pathname: string }) {
  if (/^\/kb\/trash\/?$/i.test(pathname)) return <Navigate to="/kb" replace />
  return <KbNotFound />
}

/** `/kb`: the phone tree list below md (ALY-253.6), the root overview from md up (tablets keep the desktop pane). */
function KbHomeRoute(props: KbHomeProps) {
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  return wide ? <KbHome {...props} /> : <KbPhoneTree spaceKey={null} spaceParam={props.spaceParam} />
}

/** `/kb/:spaceKey[?level=]`: below md the tree list with that space or folder revealed (D-24), the overview from md up. */
function KbSpaceRoute(props: KbSpaceProps) {
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  return wide ? <KbSpaceHome {...props} /> : <KbPhoneTree spaceKey={props.spaceKey} />
}

const PAGES: KbPages = {
  home: KbHomeRoute,
  search: KbSearch,
  trash: KbTrash,
  space: KbSpaceRoute,
  page: KbPageRoute,
  notFound: KbUnknown,
}

/**
 * The v2 screen registered under the single `kb` route id (ALY-73.11): it replaces the whole v1 KB
 * group, so it renders no `<Outlet/>` and resolves the location itself. The resolve state of the open
 * location feeds the page context (above `KbLayout`, so the rail and the history share it with the
 * page), `KbLayout` (sidebar, frame, loading/not-found/error) and the dialogs, mounted once.
 */
export default function KbScreen() {
  const { pathname, search } = useLocation()
  const location = useMemo(() => parseKbLocation(pathname, search), [pathname, search])
  const state = useKbResolve({
    spaceKey: location.kind === 'page' || location.kind === 'trash' || location.kind === 'space' ? location.spaceKey : null,
    slugAndShortId: location.kind === 'page' ? location.slugAndShortId : undefined,
    spaceParam: location.spaceParam,
  })

  return (
    <KbPageContextProvider page={state.page} canWrite={state.capabilities.write}>
      <KbRailProvider>
        <KbLayout state={state} rail={<KbRightRail />} dialogs={<KbDialogHost />}>
          <KbGroupRouter pages={PAGES} />
        </KbLayout>
      </KbRailProvider>
    </KbPageContextProvider>
  )
}

export { KbScreen }
