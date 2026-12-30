import { lazy, Suspense, type ComponentType } from 'react'
import { ChunkErrorState } from '@v2/switch/ChunkErrorState'
import type { V2Screen } from '@v2/switch/registry'
import type { RouteId } from '@v2/switch/route-ids'
import { tagScreenRouteId } from '@v2/switch/screen-tag'

type ScreenModule = { default: ComponentType }

/** Plain accessible markup on purpose: `src/v2/**` may not import `@/components/**`, `v2/ui` has no primitives yet. */
const SCREEN_SKELETON = (
  <div role="status" className="flex h-full w-full flex-col gap-ay-12 p-ay-24">
    <span className="sr-only">Loading…</span>
    <div aria-hidden="true" className="h-ay-24 w-1/3 animate-pulse motion-reduce:animate-none rounded-ay-4 bg-ay-r" />
    <div aria-hidden="true" className="h-ay-16 w-2/3 animate-pulse motion-reduce:animate-none rounded-ay-4 bg-ay-r" />
    <div aria-hidden="true" className="h-ay-16 w-1/2 animate-pulse motion-reduce:animate-none rounded-ay-4 bg-ay-r" />
  </div>
)

/**
 * Builds the route-level lazy v2 screen registered with `registerV2Screen` (AC-12, NFR-01):
 *
 *   registerV2Screen(ROUTE_IDS.todos, lazyScreen(() => import('./TodosScreen'), { routeId: ROUTE_IDS.todos }))
 *
 * `options.routeId` is the id the screen is registered under: it is used in the failure log, and the
 * returned component is tagged with it, so `registerV2Screen` rejects it under any other id.
 * - The loader runs on the first render only (never at registration), so the screen is a separate
 *   chunk reachable only through its dynamic `import()`, absent from the initial JS.
 * - While the chunk is pending (or the loaded screen suspends without its own boundary) a skeleton
 *   with `role="status"` is shown.
 * - When the load fails (the loader rejects: chunk fetch failure or a throw while the module
 *   evaluates; or the module has no default export) the screen resolves to `ChunkErrorState`
 *   (Reload only) and the failure is logged once with the route id and the error (whose message
 *   carries the chunk URL where the browser provides it). React caches the lazy result, so
 *   re-renders, StrictMode and remounts neither retry nor log again; Reload is the retry.
 * - There is no error boundary here: only the load path is caught. A render error of the loaded
 *   screen is rethrown untouched to the app's existing error boundaries (it never becomes the
 *   chunk-error state and is not logged by this helper).
 */
export function lazyScreen(loader: () => Promise<ScreenModule>, options: { routeId: RouteId }): V2Screen {
  const { routeId } = options
  const Screen = lazy(async (): Promise<ScreenModule> => {
    try {
      const module = await loader()
      if (!module?.default) throw new Error('lazyScreen: the loaded module has no default export')
      return module
    } catch (error) {
      console.error('[v2 switch] screen "%s" failed to load its chunk', routeId, error)
      return { default: ChunkErrorState }
    }
  })

  function V2LazyScreen() {
    return (
      <Suspense fallback={SCREEN_SKELETON}>
        <Screen />
      </Suspense>
    )
  }
  V2LazyScreen.displayName = `V2LazyScreen(${routeId})`
  return tagScreenRouteId(V2LazyScreen, routeId)
}
