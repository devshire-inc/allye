import { useMemo, type ComponentType } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { parseKbLocation } from './kb-location'

interface KbSearchParams {
  /** `?space=<project key>` of ProjectHeader links, or null. */
  spaceParam: string | null
}

export type KbHomeProps = KbSearchParams
export type KbSearchProps = KbSearchParams
export interface KbTrashProps extends KbSearchParams {
  spaceKey: string
}
export interface KbSpaceProps extends KbSearchParams {
  spaceKey: string
  /** Validated `?level=<short id>` (folder overview, ALY-253 AC-09); absent for the space overview or an invalid value. */
  level?: string
}
export interface KbPageProps extends KbSearchParams {
  spaceKey: string
  slugAndShortId: string
}
export interface KbNotFoundProps {
  pathname: string
}

/** The screens of the group, supplied by the composition (lazy, ALY-73.11); this router imports none. */
export interface KbPages {
  home: ComponentType<KbHomeProps>
  search: ComponentType<KbSearchProps>
  trash: ComponentType<KbTrashProps>
  /** `/kb/:spaceKey`: v1 redirects to `/kb`; without this page so does v2 (keeping `?space=`). */
  space?: ComponentType<KbSpaceProps>
  page: ComponentType<KbPageProps>
  /** Unknown paths under the group (a reserved segment alone, extra segments); nothing renders without it. */
  notFound?: ComponentType<KbNotFoundProps>
}

interface KbGroupRouterProps {
  pages: KbPages
}

/**
 * v2 screen of the single `kb` route id (ALY-73.20). `UiRoute` replaces the WHOLE v1 group with the
 * registered screen, so this never renders an `<Outlet/>` and resolves the location itself: it is the
 * element of a pathless layout route, where `useParams()` only mirrors the v1 child's params (a v1 artifact), so the pathname is parsed from
 * `useLocation()` (basename-relative under BrowserRouter `/hq`, hash-relative under HashRouter).
 */
export function KbGroupRouter({ pages }: KbGroupRouterProps) {
  const { pathname, search } = useLocation()
  const location = useMemo(() => parseKbLocation(pathname, search), [pathname, search])
  const { spaceParam } = location

  switch (location.kind) {
    case 'home':
      return <pages.home spaceParam={spaceParam} />
    case 'search':
      return <pages.search spaceParam={spaceParam} />
    case 'trash':
      return <pages.trash spaceKey={location.spaceKey} spaceParam={spaceParam} />
    case 'space':
      return pages.space ? (
        <pages.space spaceKey={location.spaceKey} spaceParam={spaceParam} level={location.level} />
      ) : (
        <Navigate to={{ pathname: '/kb', search: spaceParam ? `?space=${encodeURIComponent(spaceParam)}` : '' }} replace />
      )
    case 'page':
      return <pages.page spaceKey={location.spaceKey} slugAndShortId={location.slugAndShortId} spaceParam={spaceParam} />
    default:
      return pages.notFound ? <pages.notFound pathname={pathname} /> : null
  }
}
