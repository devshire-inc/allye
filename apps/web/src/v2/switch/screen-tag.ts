import type { RouteId } from '@v2/switch/route-ids'

/**
 * Route id tag of a v2 screen: `lazyScreen` tags the component it returns with the route id
 * it was built for, and `registerV2Screen` rejects a tagged screen registered under another id.
 * A leaf module on purpose: registry.ts and lazyScreen.tsx both import it, so neither has to
 * value-import the other (registry.ts eagerly imports the areas' routes.ts, which import lazyScreen).
 * `Symbol.for` keeps the key stable across HMR re-evaluations of this module.
 */
const ROUTE_ID_TAG = Symbol.for('allye.v2.screenRouteId')

/** Tags `screen` with `routeId` (Symbol-keyed, non-enumerable, read-only) and returns it. */
export function tagScreenRouteId<T extends object>(screen: T, routeId: RouteId): T {
  Object.defineProperty(screen, ROUTE_ID_TAG, { value: routeId })
  return screen
}

/** The route id a screen was tagged with by `lazyScreen`; undefined for an untagged component. */
export function screenRouteIdTag(screen: object): unknown {
  return Reflect.get(screen, ROUTE_ID_TAG)
}
