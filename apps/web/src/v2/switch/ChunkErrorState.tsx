import { flushAndReload } from '@v2/switch/flush-reload'

/**
 * Shown in place of a v2 screen whose chunk failed to load (AC-12). The only recovery is a full
 * reload, which fetches the current build's chunks; it flushes pending drafts first (ALY-273.5, BR-03). Logging is done once by `lazyScreen`, not here,
 * so re-renders and remounts of this state never log again. Plain markup on purpose: `src/v2/**`
 * may not import `@/components/**` and `v2/ui` has no primitives yet.
 */
export function ChunkErrorState() {
  return (
    <div role="alert" className="flex h-full w-full flex-col items-center justify-center gap-ay-12 p-ay-24 text-center">
      <h2 className="text-ay-sm font-semibold">This screen could not be loaded.</h2>
      <p className="max-w-md text-ay-xs text-ay-m">
        A new version may have been released, or the connection dropped. Reload to try again.
      </p>
      <button
        type="button"
        onClick={() => void flushAndReload()}
        className="inline-flex h-ay-32 items-center justify-center rounded-ay-8 bg-ay-a px-ay-12 text-ay-xs font-medium text-ay-ai hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ay-a"
      >
        Reload
      </button>
    </div>
  )
}
