import { lazy, Suspense, useEffect, type ComponentType } from 'react'
import { Button, ErrorState } from '@v2/ui'
import type { UserError } from '@v2/ui'

import type { ShipUnavailableReason, ShipViewProps } from '../ship/ShipView'
import { LiveLoadingState } from './LiveStates'

/** A failed chunk renders this instead: the screen falls back to the tree, and `lazy` keeps the result, so it logs once. */
function ShipChunkFailed({ onUnavailable }: ShipViewProps) {
  useEffect(() => {
    onUnavailable('chunk')
  }, [onUnavailable])
  return null
}

// The only way into the ship chunk (NFR-02). `LiveScreen` may not import dynamically, and only the load path is caught here.
const LazyShipView = lazy(async (): Promise<{ default: ComponentType<ShipViewProps> }> => {
  try {
    const { ShipView } = await import('../ship/ShipView')
    return { default: ShipView }
  } catch (error) {
    console.error('[live] the ship chunk failed to load', error)
    return { default: ShipChunkFailed }
  }
})

export function ShipLoader(props: ShipViewProps) {
  return (
    <Suspense fallback={<LiveLoadingState />}>
      <LazyShipView {...props} />
    </Suspense>
  )
}

const FAILURES: Record<ShipUnavailableReason, UserError> = {
  chunk: {
    title: 'The ship could not be loaded',
    message: 'A new version may have been released, or the connection dropped. The tree shows the same sessions.',
    isUnexpected: false,
  },
  canvas: {
    title: 'The ship is unavailable',
    message: 'This browser gave the ship no canvas to draw on. The tree shows the same sessions.',
    isUnexpected: false,
  },
}

export interface ShipUnavailableNoticeProps {
  reason: ShipUnavailableReason
  onStayOnTree(): void
}

/**
 * Above the tree when the ship cannot run (ALY-267 AC-43, AC-63). Retry is a full reload, as in ChunkErrorState: the browser and
 * `lazy` keep a failed import, so a new attempt in this page would only hit the cached rejection.
 */
export function ShipUnavailableNotice({ reason, onStayOnTree }: ShipUnavailableNoticeProps) {
  return (
    <div data-testid="live-ship-notice" className="flex flex-col gap-ay-8">
      <ErrorState variant="inline" error={FAILURES[reason]} onRetry={() => window.location.reload()} />
      <Button variant="ghost" size="sm" className="self-start" onClick={onStayOnTree}>
        Stay on the tree
      </Button>
    </div>
  )
}
