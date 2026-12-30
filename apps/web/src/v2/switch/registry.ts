import type { ComponentType } from 'react'
import { isRouteId, type RouteId } from '@v2/switch/route-ids'
import { screenRouteIdTag } from '@v2/switch/screen-tag'

/**
 * Per-area registry of v2 screens (AC-14, BR-10, D-12).
 *
 * Contract of `src/v2/screens/<area>/routes.ts`: its top level holds only imports (values only from
 * the `@v2/switch` modules, `import type` from anywhere), types and function declarations, and it
 * exports a synchronous `function v2Registrations()`, which calls
 * `registerV2Screen(ROUTE_IDS.x, lazyScreen(() => import(…), { routeId: ROUTE_IDS.x }))`. Register
 * synchronously: the screens are already lazy through `lazyScreen(() => import(…), { routeId: ROUTE_IDS.x })`,
 * reachable only through that dynamic `import()`,
 * so they stay out of the initial chunk. The files are discovered with an eager `import.meta.glob`
 * and their `v2Registrations()` run once, on the first read (like the KB registry).
 * Module-level code in routes.ts is forbidden by the contract test in registry.test.ts: the eager glob
 * evaluates routes.ts before this module is initialized, so such code crashes the boot.
 *
 * Failures of `v2Registrations()` (a throw, or a returned promise: async registration is rejected):
 * in DEV a broken area throws on every read; in production it is logged once, every registration is
 * cleared, later registrations are ignored and every route shows the reload state.
 * `registerV2Screen` is legal only during that discovery pass: a late call (e.g. from an unawaited
 * promise inside a sync `v2Registrations()`) throws in DEV and is logged once and ignored in
 * production, without turning off the screens registered on time. Tests register through
 * `v2RegistryInternals.setAreaModules()`.
 * HMR: editing a routes.ts re-evaluates this module as well (it imports routes.ts), so registrations
 * start from an empty registry; registering the identical screen again is a no-op.
 */

/** The v2 screen of one route id or route group (built with the lazy-screen helper). */
export type V2Screen = ComponentType

/** Shape of a `screens/<area>/routes.ts` module. */
export interface V2RoutesModule {
  v2Registrations?: () => void
}

type AreaModules = Record<string, V2RoutesModule>

const screens = new Map<RouteId, V2Screen>()
let discover = (): AreaModules => import.meta.glob<V2RoutesModule>('../screens/*/routes.ts', { eager: true })
let loaded = false
let loading = false
/** Set by the production fallback: v2 is off until reload, so late registrations are ignored. */
let disabled = false
/** Production logs the first registration made outside a discovery pass, then ignores them silently. */
let lateLogged = false

/** Function and class components, or React element types (`lazy`, `memo`, `forwardRef` objects carry `$$typeof`). */
const isComponent = (value: unknown): boolean =>
  typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function'

const strict = (): boolean => import.meta.env.DEV

/**
 * Registers the v2 screen of a route id. Legal only during a discovery pass, i.e. synchronously inside
 * `v2Registrations()`: a later call (an unawaited promise, a timer, app code) throws in DEV and is
 * logged once and ignored in production. Throws for an id that is not in ROUTE_IDS, a value that is
 * not a component, or a second, different screen for the same id. A `lazyScreen` built for another
 * route id throws in DEV and is logged and ignored in production (only that registration);
 * untagged components are accepted.
 */
export function registerV2Screen(id: RouteId, screen: V2Screen): void {
  if (disabled) return
  if (!loading) {
    const message = `registerV2Screen must be called synchronously inside v2Registrations() (late call for "${String(id)}")`
    if (strict()) throw new Error(message)
    if (!lateLogged) console.error(`[v2 switch] ${message}; ignored.`)
    lateLogged = true
    return
  }
  if (!isRouteId(id)) throw new Error(`registerV2Screen: unknown route id "${String(id)}"; use ROUTE_IDS`)
  if (!isComponent(screen)) throw new Error(`registerV2Screen: the screen of "${id}" is not a component`)
  const builtFor = screenRouteIdTag(screen)
  if (builtFor !== undefined && builtFor !== id) {
    const message = `registerV2Screen: "${id}" got a lazyScreen built for "${String(builtFor)}"; use { routeId: ROUTE_IDS.${id} }`
    if (strict()) throw new Error(message)
    console.error(`[v2 switch] ${message}; ignored.`)
    return
  }
  const current = screens.get(id)
  if (current !== undefined && current !== screen) {
    throw new Error(`registerV2Screen: "${id}" is already registered with another screen`)
  }
  screens.set(id, screen)
}

/** Runs every area once; `loaded` is set only after a completed attempt, re-entrant reads return early. */
function ensureLoaded(): void {
  if (loaded || loading) return
  loading = true
  let area = 'screens/*/routes.ts'
  try {
    const modules = discover()
    for (const path of Object.keys(modules).sort()) {
      area = path
      const register = modules[path]?.v2Registrations
      if (typeof register !== 'function') throw new Error(`${path} must export v2Registrations()`)
      const result: unknown = register()
      if (isThenable(result)) {
        // Reported below as the failure; its own rejection must not surface as an unhandled one.
        Promise.resolve(result).catch(() => undefined)
        throw new Error(`${path}: v2Registrations() must be synchronous; screens are lazy through lazyScreen(() => import(…), { routeId: ROUTE_IDS.x })`)
      }
    }
    loaded = true
  } catch (error) {
    screens.clear()
    if (strict()) throw error
    disabled = true
    console.error(`[v2 switch] ${area} failed to register; v2 screens are off and every route shows the reload state.`, error)
    loaded = true
  } finally {
    loading = false
  }
}

/** True when the route id (or route group) has a registered v2 screen. */
export function isV2Ready(id: RouteId): boolean {
  ensureLoaded()
  return screens.has(id)
}

/** The registered v2 screen of the route id, if any. */
export function getV2Screen(id: RouteId): V2Screen | undefined {
  ensureLoaded()
  return screens.get(id)
}

/**
 * @internal Test seam: `reset()` empties the registry and turns discovery off; `setAreaModules()`
 * replaces discovery with the given modules (run on the next read). Tests only; never re-export it
 * from the `@v2/switch` barrel.
 */
export const v2RegistryInternals = {
  reset(): void {
    screens.clear()
    discover = () => ({})
    loaded = true
    disabled = false
    lateLogged = false
  },
  setAreaModules(modules: AreaModules): void {
    screens.clear()
    discover = () => modules
    loaded = false
    disabled = false
    lateLogged = false
  },
}
