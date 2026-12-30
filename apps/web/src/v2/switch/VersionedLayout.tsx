import { lazy, Suspense } from 'react'
import { ChunkErrorState } from '@v2/switch/ChunkErrorState'
import { useV2Root } from '@v2/switch/v2-root'

/**
 * The shell is its own chunk (bundle budget). The fallback is an empty token-only frame, so a route
 * never flashes chrome while the chunk loads. A chunk that fails to load (stale build, dropped connection)
 * resolves to the chunk error state with Reload instead of a blank page (ALY-273.5, AC-18); React caches the
 * result, so Reload is the retry.
 */
const AppShell = lazy(() =>
  import('@v2/shell/AppShell').then(
    (m) => ({ default: m.AppShell }),
    (error: unknown) => {
      console.error('[v2 switch] the app shell failed to load its chunk', error)
      return { default: ChunkErrorState }
    },
  ),
)

/**
 * The layout route of every protected screen: the v2 shell. While it is mounted, <html> carries
 * `ay-v2` (16px root, ALY-70.10).
 */
export function VersionedLayout() {
  useV2Root(true)
  return (
    <Suspense fallback={<div className="fixed inset-0 bg-ay-bg" />}>
      <AppShell />
    </Suspense>
  )
}
