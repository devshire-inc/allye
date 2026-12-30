import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

/**
 * Test helper (AC-14, BR-10): reads the REAL route table from source with the TypeScript compiler
 * API. Tests only, never imported by app code; the file is read with fs because src/v2 must not
 * import app modules.
 *
 * Every form it cannot model throws, so the route-ids test fails loudly instead of skipping a route:
 * - `<Route path="…">` and `<Route index>` are routes; full paths are joined like react-router (`*` → `/*`).
 * - A path-bearing route with child routes is an Outlet group (BR-10).
 * - A pathless route must render one of the plain layouts (not groups); any other one throws.
 * - Route children are an allow-list: `<Route>` elements, fragments and comments. Calls, identifiers,
 *   arrays, property access and conditional routes (`{flag && <Route …/>}`, ternaries) throw: declare
 *   routes inline and unconditionally in App.tsx.
 * - A non-literal `path={…}`, a non-literal `index` and `caseSensitive` throw.
 * - `<UiRoute id={ROUTE_IDS.x}>` (anywhere in a route's `element`) renders that route and its child
 *   routes (element-less `<Route path>` declarations under it); a pathless route whose element holds a
 *   UiRoute is a route group by id. Any other id form, two UiRoutes in one element or a UiRoute below
 *   another one throws. Guards stay around the UiRoute (it has no other version to leave unguarded).
 */

export interface DeclaredRoute {
  /** Full router path, joined like react-router does (`/projects/:projectKey/overview`, `/*`). */
  path: string
  /** Full path of the outermost path-bearing parent with child routes (an `Outlet` group), if any. */
  group: string | null
  /** ROUTE_IDS key of the `<UiRoute>` rendering this route: its own, or a parent route's. */
  uiRoute?: string
}

export interface RouteTableOptions {
  /** Element names of pathless layout routes that are plain layouts, not route groups. */
  plainLayouts?: readonly string[]
}

/**
 * Pathless layout routes of App.tsx that are not route groups. The shell is rendered only through
 * `<VersionedLayout />`, so any other pathless layout fails here.
 */
export const PLAIN_LAYOUTS = ['ProtectedRoute', 'VersionedLayout'] as const

type RouteElement = ts.JsxElement | ts.JsxSelfClosingElement

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function tagOf(node: ts.Node): string | undefined {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText()
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText()
  return undefined
}

const isRoute = (node: ts.Node): node is RouteElement => tagOf(node) === 'Route'

function attribute(node: RouteElement, name: string): ts.JsxAttribute | undefined {
  const attrs = ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes
  return attrs.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name)
}

function elementName(route: RouteElement): string {
  const init = attribute(route, 'element')?.initializer
  const expr = init && ts.isJsxExpression(init) ? init.expression : undefined
  return (expr && tagOf(expr)) ?? ''
}

/** JSX elements of `node` and its descendants whose tag matches. */
function elementsIn(node: ts.Node, matches: (tag: string) => boolean): RouteElement[] {
  const found: RouteElement[] = []
  const walk = (child: ts.Node): void => {
    const tag = tagOf(child)
    if (tag !== undefined && matches(tag)) found.push(child as RouteElement)
    ts.forEachChild(child, walk)
  }
  walk(node)
  return found
}

/** ROUTE_IDS key of the one `<UiRoute id={ROUTE_IDS.x}>` inside a route's `element`, if any. */
function uiRouteOf(route: RouteElement): string | undefined {
  const init = attribute(route, 'element')?.initializer
  const found = init ? elementsIn(init, (tag) => tag === 'UiRoute') : []
  if (found.length === 0) return undefined
  if (found.length > 1) throw new Error(`one UiRoute per route element: ${snippet(route)}`)
  const id = attribute(found[0], 'id')?.initializer
  const expr = id && ts.isJsxExpression(id) ? id.expression : undefined
  if (!expr || !ts.isPropertyAccessExpression(expr) || expr.expression.getText() !== 'ROUTE_IDS') {
    throw new Error(`UiRoute id must be ROUTE_IDS.<id>: ${snippet(found[0])}`)
  }
  return expr.name.text
}

function join(parent: string, child: string): string {
  return child.startsWith('/') ? child : `${parent}/${child}`.replace(/\/\/+/g, '/')
}

const snippet = (node: ts.Node): string => node.getText().replace(/\s+/g, ' ').slice(0, 120)

/** Declared routes of a TSX source holding `<Routes>` (App.tsx), with route groups. */
export function parseRouteTable(appSource: string, options: RouteTableOptions = {}): DeclaredRoute[] {
  const { plainLayouts = [] } = options

  function ownPaths(route: RouteElement, uiRoute: string | undefined): readonly string[] | 'index' | 'layout' {
    if (attribute(route, 'caseSensitive')) {
      throw new Error(`caseSensitive routes are not modelled by ROUTE_PATTERNS / routeIdForPathname: ${snippet(route)}`)
    }
    const index = attribute(route, 'index')
    if (index) {
      const init = index.initializer
      const literalTrue = !init || (ts.isJsxExpression(init) && init.expression?.kind === ts.SyntaxKind.TrueKeyword)
      if (!literalTrue) throw new Error(`index must be a literal true: ${snippet(route)}`)
      return 'index'
    }
    const path = attribute(route, 'path')
    if (!path) {
      const layout = elementName(route)
      // A pathless UiRoute groups its child routes by its id; they are checked against that id.
      if (uiRoute === undefined && !plainLayouts.includes(layout)) {
        throw new Error(
          `pathless layout <${layout}> is not in PLAIN_LAYOUTS: add it if it is a plain layout, or give the route group a path (BR-10): ${snippet(route)}`,
        )
      }
      return 'layout'
    }
    const init = path.initializer
    if (init && ts.isStringLiteral(init)) return [init.text]
    const expr = init && ts.isJsxExpression(init) ? init.expression : undefined
    if (expr && ts.isStringLiteralLike(expr)) return [expr.text]
    throw new Error(`route path is not statically readable: ${snippet(route)}`)
  }

  /** `ui`: ROUTE_IDS key of the UiRoute of an ancestor route, if any. */
  function visitRoute(route: RouteElement, parent: string, group: string | null, ui: string | undefined, out: DeclaredRoute[]): void {
    const ownUi = uiRouteOf(route)
    if (ownUi !== undefined && ui !== undefined) {
      throw new Error(`nested UiRoute "${ownUi}" inside "${ui}": a route group switches as one (BR-10): ${snippet(route)}`)
    }
    const routeUi = ownUi ?? ui
    const own = ownPaths(route, ownUi)
    const fullPaths = own === 'index' || own === 'layout' ? [parent] : own.map((p) => join(parent, p))
    for (const full of fullPaths) {
      // A path-bearing route with child routes is an Outlet group (BR-10); plain layouts are not.
      const childGroup = own === 'layout' ? group : (group ?? full)
      const children: DeclaredRoute[] = []
      if (ts.isJsxElement(route)) route.children.forEach((child) => visitChild(child, full, childGroup, routeUi, children))
      if (own !== 'layout') out.push({ path: full, group: children.length > 0 ? childGroup : group, uiRoute: routeUi })
      out.push(...children)
    }
  }

  /**
   * A child of `<Routes>`, `<Route>` or a fragment among them. Allow-list: `<Route>` elements,
   * fragments, comments and `{<Route …/>}`.
   */
  function visitChild(child: ts.JsxChild, parent: string, group: string | null, ui: string | undefined, out: DeclaredRoute[]): void {
    if (ts.isJsxText(child)) {
      if (child.containsOnlyTriviaWhiteSpaces) return
      throw new Error(`unsupported route child text: ${snippet(child)}`)
    }
    if (ts.isJsxFragment(child)) {
      child.children.forEach((c) => visitChild(c, parent, group, ui, out))
      return
    }
    if (isRoute(child)) return visitRoute(child, parent, group, ui, out)
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
      throw new Error(`unsupported route child <${tagOf(child)}>: only <Route> elements`)
    }
    const expr = ts.isJsxExpression(child) ? child.expression : undefined
    if (!expr) return // comment or empty expression
    if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr) || ts.isJsxFragment(expr)) {
      return visitChild(expr, parent, group, ui, out)
    }
    throw new Error(`unsupported route child {${snippet(expr)}}: write <Route> elements inline`)
  }

  const out: DeclaredRoute[] = []
  const findRoutes = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && tagOf(node) === 'Routes') {
      node.children.forEach((child) => visitChild(child, '', null, undefined, out))
      return
    }
    ts.forEachChild(node, findRoutes)
  }
  findRoutes(parse(appSource))
  return out
}

/** The App.tsx route table of `srcDir` (apps/web/src). */
export function readAppRouteTable(srcDir: string): DeclaredRoute[] {
  return parseRouteTable(readFileSync(resolve(srcDir, 'App.tsx'), 'utf8'), { plainLayouts: PLAIN_LAYOUTS })
}
