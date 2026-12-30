import { ROUTE_PATTERNS } from '@v2/switch/route-ids'
import { EmptyState, ErrorState, Skeleton } from '@v2/ui'
import type { UserError } from '@v2/ui'
import { Link } from 'react-router-dom'

// Live state views (ALY-205 BR-06, AC-04, AC-05). Presentational: the screen decides which one shows
// and passes the already built UserError. Reconnecting/offline are NOT views: the connection pill
// overlays the kept data.

const SETTINGS_PATH = ROUTE_PATTERNS.settings[0]
const SKELETON_KEYS = [0, 1, 2, 3]

export function LiveLoadingState() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading Live" className="flex flex-col gap-ay-8">
      {SKELETON_KEYS.map((k) => (
        <Skeleton key={k} shape="block" />
      ))}
    </div>
  )
}

export function LiveUnpairedState() {
  return (
    <EmptyState
      data-testid="live-unpaired"
      title="Pair a device to see your agents"
      description={
        <>
          Run <code className="font-mono text-ay-t">/allye:hooks pair</code> in Claude Code to link it to Allye. For other
          tools, the guided setup offers pairing where the tool supports it. Paired devices are managed in Settings.
        </>
      }
      action={
        <Link
          to={{ pathname: SETTINGS_PATH, search: '?tab=devices' }}
          className="font-mono text-ay-md font-semibold text-ay-t underline"
        >
          Open Settings → Devices
        </Link>
      }
    />
  )
}

export function LiveEmptyState() {
  return <EmptyState data-testid="live-empty" title="No agent sessions right now" description="Sessions appear here as soon as an agent starts working." />
}

export interface LiveErrorStateProps {
  error: UserError
  onRetry: () => void
}

export function LiveErrorState({ error, onRetry }: LiveErrorStateProps) {
  return <ErrorState variant="section" error={error} onRetry={onRetry} />
}
