// @vitest-environment node
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROUTE_IDS, ROUTE_PATTERNS, isRouteId, routeIdForPathname, type RouteId } from '@v2/switch/route-ids'
import { readAppRouteTable } from '@v2/switch/testing/route-table'

/** AC-14 / BR-10: the REAL route table (App.tsx, inline child routes) vs ROUTE_PATTERNS. */
const SRC = resolve(__dirname, '../../..')
const DECLARED = readAppRouteTable(SRC)
const DECLARED_PATHS = [...new Set(DECLARED.map((r) => r.path))]

const owners = (path: string): RouteId[] =>
  Object.values(ROUTE_IDS).filter((id) => ROUTE_PATTERNS[id].includes(path))

/** A concrete URL for a route pattern: params become `p1`, a splat becomes two segments. */
const sample = (pattern: string): string => pattern.replace(/:[A-Za-z]+/g, 'p1').replace(/\*$/, 'any/thing')

describe('ROUTE_IDS vs the App.tsx route table (AC-14)', () => {
  it('reads nested, index and element-less child routes from source', () => {
    expect(DECLARED_PATHS).toEqual(
      expect.arrayContaining([
        '/',
        '/projects/:projectKey/overview',
        '/memories/graph-v2',
        '/kb/:spaceKey/:slugAndShortId',
        '/kb/search',
        '/kb/trash/:spaceKey',
        '/login',
        '/work-items/:key/*',
        '/*',
      ]),
    )
  })

  it('maps every declared route to exactly one route id', () => {
    const wrong = DECLARED_PATHS.map((path) => ({ path, owners: owners(path) })).filter((r) => r.owners.length !== 1)
    expect(wrong).toEqual([])
  })

  it('has no route id without routes and no pattern that is not a declared route', () => {
    const empty = Object.values(ROUTE_IDS).filter((id) => ROUTE_PATTERNS[id].length === 0)
    expect(empty).toEqual([])
    const unknown = Object.values(ROUTE_IDS).flatMap((id) =>
      ROUTE_PATTERNS[id].filter((p) => !DECLARED_PATHS.includes(p)).map((p) => `${id}: ${p}`),
    )
    expect(unknown).toEqual([])
  })

  it('maps every route of an Outlet group to the group id, so the group switches all-or-nothing (BR-10)', () => {
    const grouped = DECLARED.filter((r) => r.group !== null)
    expect(new Set(grouped.map((r) => r.group))).toEqual(new Set(['/projects/:projectKey', '/kb', '/memories']))
    const split = grouped
      .filter((r) => owners(r.path)[0] !== owners(r.group as string)[0])
      .map((r) => `${r.path} is not in the ${r.group} group`)
    expect(split).toEqual([])
  })

  it('renders every declared route through one <UiRoute id> that owns its path, so layout and leaf agree (D-12, BR-10)', () => {
    // VersionedLayout resolves the group with routeIdForPathname (pinned to the owners below); the
    // leaf decides with its static UiRoute id: both must name the same group for every route.
    const wrong = DECLARED.filter((r) => r.uiRoute !== owners(r.path)[0]).map(
      (r) => `${r.path}: <UiRoute id={ROUTE_IDS.${r.uiRoute ?? '(missing)'}}>, owner ${owners(r.path).join('|')}`,
    )
    expect(wrong).toEqual([])
  })

  it('keeps every id value equal to its key (values are persisted as override keys: never rename)', () => {
    for (const [key, value] of Object.entries(ROUTE_IDS)) expect(value).toBe(key)
  })

  it('accepts exactly the ROUTE_IDS values as route ids', () => {
    for (const id of Object.values(ROUTE_IDS)) expect(isRouteId(id)).toBe(true)
    const negatives = ['nope', '', '__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf', null, undefined, 1, {}]
    for (const value of negatives) expect(isRouteId(value)).toBe(false)
  })
})

describe('routeIdForPathname', () => {
  it('resolves a concrete URL of every declared route to that route id', () => {
    const wrong = DECLARED.map((r) => ({ url: sample(r.path), expected: owners(r.path)[0] }))
      .map((r) => ({ ...r, got: routeIdForPathname(r.url) }))
      .filter((r) => r.got !== r.expected)
    expect(wrong).toEqual([])
  })

  it('ranks like react-router: static beats dynamic, tabs stay in their group, the rest is notFound', () => {
    expect(routeIdForPathname('/')).toBe(ROUTE_IDS.dashboard)
    expect(routeIdForPathname('/projects/ALY')).toBe(ROUTE_IDS.project)
    expect(routeIdForPathname('/projects/ALY/specs')).toBe(ROUTE_IDS.project)
    expect(routeIdForPathname('/projects/ALY/specs/ALY-7')).toBe(ROUTE_IDS.spec)
    expect(routeIdForPathname('/kb/search')).toBe(ROUTE_IDS.kb)
    expect(routeIdForPathname('/api-catalog/manage')).toBe(ROUTE_IDS.apiCatalogManage)
    expect(routeIdForPathname('/api-catalog/stripe')).toBe(ROUTE_IDS.apiCatalogView)
    expect(routeIdForPathname('/boards/1/2')).toBe(ROUTE_IDS.legacyRedirects)
    expect(routeIdForPathname('/projects/ALY/unknown')).toBe(ROUTE_IDS.notFound)
    expect(routeIdForPathname('/kb/a/b/c')).toBe(ROUTE_IDS.notFound)
    expect(routeIdForPathname('/zzz')).toBe(ROUTE_IDS.notFound)
  })

  it('takes the router-relative pathname: trailing slash, case and encoded segments match, the /hq basename does not', () => {
    expect(routeIdForPathname('/todos/')).toBe(ROUTE_IDS.todos)
    expect(routeIdForPathname('/memories/graph/')).toBe(ROUTE_IDS.memories)
    expect(routeIdForPathname('/TODOS')).toBe(ROUTE_IDS.todos)
    expect(routeIdForPathname('/Projects/ALY/Specs')).toBe(ROUTE_IDS.project)
    expect(routeIdForPathname('/kb/ALY/p%C3%A1gina-abc')).toBe(ROUTE_IDS.kb)
    expect(routeIdForPathname('/projects/AL%20Y/tasks/AL%20Y-1')).toBe(ROUTE_IDS.task)
    expect(routeIdForPathname('/hq/projects')).toBe(ROUTE_IDS.notFound)
  })

  it('treats the argument as a pathname, like useRoutes: a query or fragment is not stripped', () => {
    expect(routeIdForPathname('/todos?tab=done')).toBe(ROUTE_IDS.notFound)
    expect(routeIdForPathname('/todos#top')).toBe(ROUTE_IDS.notFound)
    expect(routeIdForPathname('/projects/A%3FB')).toBe(ROUTE_IDS.project)
  })
})
