import { useMemo } from 'react'
import { PixelIcon } from '@v2/assets'
import { Button, Card, IconButton, Tabs, TabsList, TabsTrigger, isNotFoundError, toUserError } from '@v2/ui'

import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import type { LiveRun } from '@/types/live.types'

import { clockSeconds } from '../../model/format'
import type { TimelineEntry } from '../../model/timeline'
import { useShipReplay } from '../hooks/use-ship-replay'
import { REPLAY_SPEEDS } from '../model/replay'
import type { ReplaySpeed } from '../model/replay'
import type { ShipStore } from '../model/ship-store'

const NOTE = 'whitespace-nowrap font-mono text-ay-xs text-ay-m'

/**
 * The desktop's rows pan; the phone's first must show every control. At 390 the card holds 340 px: an icon Play, the speeds with no
 * padding around them and Restart take 334, and whatever does not fit, the position or a narrower phone's Restart, wraps. The phone's
 * moments stay one row that pans, since wrapped, the card would cover the ship and grow with every gate.
 */
const ROW = {
  desk: 'hide-scrollbar flex min-w-ay-0 items-center gap-ay-8 overflow-x-auto',
  phone: 'flex min-w-ay-0 flex-wrap items-center gap-ay-4',
} as const
const MOMENTS_ROW = { desk: 'hide-scrollbar flex min-w-ay-0 items-center gap-ay-6 overflow-x-auto', phone: 'hide-scrollbar flex min-w-ay-0 items-center gap-ay-4 overflow-x-auto overscroll-contain' } as const

const SPEED_LABEL = (speed: ReplaySpeed) => `${speed === 0.5 ? '½' : speed}×`

/** AC-63: what is wrong with the replay, in its own words; the first-page error of the view stays where it is. */
function offMessage(failure: unknown): { text: string; detail: string | null } {
  if (isNotFoundError(failure)) return { text: "Replay is off: this session's events are no longer kept.", detail: null }
  return { text: "Replay is off: this session's events did not load.", detail: toUserError(failure, { operation: 'live.events' })?.title ?? null }
}

export interface ShipReplayBarProps {
  store: ShipStore
  run: LiveRun
  /** The `mergeTimeline` of the store's input. */
  entries: readonly TimelineEntry[]
  source: UseLiveRunEventsResult
  phone: boolean
}

/**
 * The replay's chrome over the scene (ALY-267 AC-47, AC-63, D-12): an ended session only, and in a leaf, so the steps of the replay
 * render nothing above it. The speed is a Tabs list, whose arrow keys work like the rest of Live's segmented controls.
 */
export function ShipReplayBar({ store, run, entries, source, phone }: ShipReplayBarProps) {
  const replay = useShipReplay(store, run, entries, source)
  const { phase, failure, moments, upTo, total, time, playing, speed } = replay
  const off = useMemo(() => (phase === 'failed' ? offMessage(failure) : null), [phase, failure])
  const ready = phase === 'ready'
  const layout = phone ? 'phone' : 'desk'
  const playIcon = <PixelIcon name={playing ? 'pause' : 'play'} />

  return (
    <div
      data-part="ship-replay"
      // Over the picture on the desktop; under it on the phone, where it would cover the whole ship.
      className={phone ? 'flex shrink-0 justify-center px-ay-12 pb-ay-12' : 'pointer-events-none absolute bottom-ay-12 left-ay-12 right-ay-12 z-10 flex justify-center'}
    >
      <Card
        role="group"
        aria-label="Replay"
        aria-busy={phase === 'loading' ? true : undefined}
        padding="12"
        gap="6"
        className="pointer-events-auto min-w-ay-0 max-w-full shadow-ay-float"
      >
        <div className={ROW[layout]}>
          {layout === 'phone' ? (
            <IconButton size="sm" variant="secondary" label={playing ? 'Pause' : 'Play'} className="shrink-0" icon={playIcon} disabled={!ready} onClick={replay.toggle} />
          ) : (
            <Button variant="secondary" size="sm" className="shrink-0" disabled={!ready} leadingIcon={playIcon} onClick={replay.toggle}>
              {playing ? 'Pause' : 'Play'}
            </Button>
          )}
          <Tabs className="shrink-0" value={String(speed)} onValueChange={(value) => replay.setSpeed(Number(value) as ReplaySpeed)}>
            <TabsList aria-label="Replay speed" className={layout === 'phone' ? 'coarse:p-ay-0' : undefined}>
              {REPLAY_SPEEDS.map((value) => (
                <TabsTrigger key={value} value={String(value)} disabled={!ready} className="px-ay-8 font-mono coarse:h-ay-tree-row-touch coarse:min-w-ay-tree-row-touch">
                  {SPEED_LABEL(value)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <IconButton size="sm" variant="secondary" label="Restart" className="shrink-0" icon={<PixelIcon name="refresh" />} disabled={!ready} onClick={replay.restart} />
          {phase === 'loading' ? <span className={NOTE}>Loading the session…</span> : null}
          {ready ? (
            <span data-testid="ship-replay-position" className={`${NOTE} tabular-nums`}>
              {`${clockSeconds(time)} · ${upTo}/${total}`}
            </span>
          ) : null}
        </div>
        {ready ? (
          <div role="group" aria-label="Moments" className={MOMENTS_ROW[layout]}>
            {moments.map((moment) => (
              <Button
                key={moment.id}
                variant="secondary"
                size="sm"
                className={layout === 'phone' ? 'shrink-0 font-mono coarse:h-ay-tree-row-touch' : 'shrink-0 font-mono'}
                onClick={() => replay.jump(moment)}
              >
                {moment.label}
              </Button>
            ))}
          </div>
        ) : null}
        {off === null ? null : (
          <div className="flex min-w-ay-0 flex-wrap items-center gap-ay-8">
            <span data-testid="ship-replay-off" className="min-w-ay-0 font-mono text-ay-xs text-ay-warn">
              {off.text}
            </span>
            {off.detail === null ? null : <span className="font-mono text-ay-xs text-ay-m">{off.detail}</span>}
            {source.olderError === null ? null : (
              <Button variant="secondary" size="sm" onClick={source.retryOlder}>
                Retry
              </Button>
            )}
          </div>
        )}
      </Card>
    </div>
  )
}
