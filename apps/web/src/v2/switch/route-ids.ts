import { matchRoutes, type RouteObject } from 'react-router-dom'

/**
 * The closed set of route ids (AC-14, BR-10). Every App.tsx route maps to exactly one id. A parent
 * route with `Outlet` tabs (project page, knowledge base, memories) is ONE id for all its child
 * routes, so the group switches v1/v2 all-or-nothing. Screen specs reference these ids, never invent
 * them. Values are persisted (route-group overrides), so never rename one.
 */
export const ROUTE_IDS = {
  dashboard: 'dashboard',
  myWork: 'myWork',
  projects: 'projects',
  project: 'project',
  epic: 'epic',
  spec: 'spec',
  task: 'task',
  kb: 'kb',
  todos: 'todos',
  live: 'live',
  memories: 'memories',
  skills: 'skills',
  team: 'team',
  settings: 'settings',
  organization: 'organization',
  apiCatalog: 'apiCatalog',
  apiCatalogManage: 'apiCatalogManage',
  apiCatalogView: 'apiCatalogView',
  apiCatalogEdit: 'apiCatalogEdit',
  legacyRedirects: 'legacyRedirects',
  notFound: 'notFound',
  login: 'login',
  authCallback: 'authCallback',
  forgotPassword: 'forgotPassword',
  resetPassword: 'resetPassword',
  acceptInvite: 'acceptInvite',
  verifyEmail: 'verifyEmail',
  mfaSetup: 'mfaSetup',
  mfaVerify: 'mfaVerify',
  oauthConsent: 'oauthConsent',
  acceptTerms: 'acceptTerms',
  createAccount: 'createAccount',
  redeemInvite: 'redeemInvite',
} as const

export type RouteId = (typeof ROUTE_IDS)[keyof typeof ROUTE_IDS]

const KNOWN_IDS: ReadonlySet<string> = new Set(Object.values(ROUTE_IDS))

/** True for a value of ROUTE_IDS (use it to validate ids read from storage or untyped code). */
export function isRouteId(value: unknown): value is RouteId {
  return typeof value === 'string' && KNOWN_IDS.has(value)
}

/**
 * Full router path of every App.tsx route, per id (index routes use their parent's path; `{kbRoutes()}`
 * and its registry routes included). route-ids.test.ts reads the real route table and fails when a
 * route has no id, two ids or a stale pattern.
 */
export const ROUTE_PATTERNS: Readonly<Record<RouteId, readonly string[]>> = {
  dashboard: ['/'],
  myWork: ['/my-work'],
  projects: ['/projects'],
  project: [
    '/projects/:projectKey',
    '/projects/:projectKey/overview',
    '/projects/:projectKey/specs',
    '/projects/:projectKey/tasks',
    '/projects/:projectKey/settings',
  ],
  epic: ['/projects/:projectKey/epics/:epicKey'],
  spec: ['/projects/:projectKey/specs/:specKey'],
  task: ['/projects/:projectKey/tasks/:taskKey'],
  kb: ['/kb', '/kb/search', '/kb/trash/:spaceKey', '/kb/:spaceKey', '/kb/:spaceKey/:slugAndShortId'],
  todos: ['/todos'],
  live: ['/live'],
  memories: ['/memories', '/memories/dashboard', '/memories/browse', '/memories/graph', '/memories/graph-v2'],
  skills: ['/skills', '/skills/:id'],
  team: ['/team'],
  settings: ['/settings'],
  organization: ['/organization'],
  apiCatalog: ['/api-catalog'],
  apiCatalogManage: ['/api-catalog/manage'],
  apiCatalogView: ['/api-catalog/:slug'],
  apiCatalogEdit: ['/api-catalog/:slug/edit'],
  legacyRedirects: ['/work-items', '/work-items/:key/*', '/boards/*', '/sprints/*', '/analytics/*'],
  notFound: ['/*'],
  login: ['/login'],
  authCallback: ['/auth/callback'],
  forgotPassword: ['/forgot-password'],
  resetPassword: ['/reset-password'],
  acceptInvite: ['/accept-invite'],
  verifyEmail: ['/verify-email'],
  mfaSetup: ['/mfa/setup'],
  mfaVerify: ['/mfa/verify'],
  oauthConsent: ['/oauth/consent'],
  acceptTerms: ['/accept-terms'],
  createAccount: ['/create-account'],
  redeemInvite: ['/redeem-invite'],
}

const MATCH_TABLE = new Map<RouteObject, RouteId>(
  Object.values(ROUTE_IDS).flatMap((id) => ROUTE_PATTERNS[id].map((path): [RouteObject, RouteId] => [{ path }, id])),
)
const MATCH_ROUTES = [...MATCH_TABLE.keys()]

/**
 * Route id of a pathname, ranked by react-router itself with the same call as `useRoutes`
 * (`matchRoutes(routes, { pathname })`); anything unmatched is `notFound`, like the `*` route.
 * Contract: the argument is a router-relative pathname, i.e. `useLocation().pathname` without the
 * `/hq` basename, the desktop hash, a query or a fragment, so `/hq/projects` is `notFound`. Matching
 * is react-router's: case-insensitive, trailing slash ignored, percent-encoded segments decoded.
 */
export function routeIdForPathname(pathname: string): RouteId {
  const matches = matchRoutes(MATCH_ROUTES, { pathname })
  const leaf = matches?.[matches.length - 1]?.route
  return (leaf ? MATCH_TABLE.get(leaf) : undefined) ?? ROUTE_IDS.notFound
}
