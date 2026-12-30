import type { ReactNode } from 'react'

import { useMediaQuery } from '@/hooks/use-media-query'
import type { LiveConnectionState } from '@/types/live.types'
import type { LiveViewId } from '../model/view'

// Live header (ALY-205 BR-01, AC-02, AC-10, D-04; ALY-259 LtDesk boards.py:155-161, LtPhone 254-256; ALY-264 AC-30,
// LtTreeDesk and LtTreePhone v149: the subtitle and the "▶ sessions N · crew out M" pill).
// Presentational: the screen passes counts and the already formatted "as of" time; no data hook and no date math
// here. The "_" blinks with `live-blink` (live-static.css, ALY-215 AC-07), static under reduced motion.

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

const LIVE_SUBTITLE =
  'Pick a session: its flight log is a tree of phases, slices and crew calls. Only metadata and short agent-written lines.'
const LIVE_FOOTER =
  'Shown: session id, agent kind, state, spec/task key, subagent type, timestamps and tool name. Detailed Live shows the agents\' and the Commander\'s short action lines. Never conversation, terminal or file content.'

// Glyph color and word per connection state: "● connected" (● green) as drawn; the other two are not drawn (D-47).
const CONNECTION: Record<LiveConnectionState, { word: string; dot: string }> = {
  connected: { word: 'connected', dot: 'text-ay-g' },
  reconnecting: { word: 'reconnecting', dot: 'text-ay-warn' },
  offline: { word: 'offline', dot: 'text-ay-red' },
}

function waitingText(n: number): string {
  return n === 1 ? `${n} session waits for you` : `${n} sessions wait for you`
}

export interface LiveHeaderProps {
  waiting: number
  /** Sessions in the strip (every snapshot session). */
  sessions: number
  /** Crew out right now over every session (running subagents of the runs that have not ended). */
  crewOut: number
  connection: LiveConnectionState
  /** Preformatted time of the last data ("14:32"); shown as "as of" while the data is kept and the stream is not connected. */
  asOf?: string | null
  /** Phone header (below 760 px): `live_` and the sessions pill only, plus the connection pill while not connected. */
  compact?: boolean
  /** The ship keeps the board's short top bar: no subtitle, no footer, and the scene takes the rest. */
  view?: LiveViewId
  /** The Tree | Ship switch, first of the actions. */
  viewToggle?: ReactNode
  /** The notifications entry (ALY-275 AC-01, D-12), last of the actions in both forms. Presentational: the screen passes the element. */
  pushSlot?: ReactNode
  className?: string
}

// Desktop (LtTreeDesk v149): crumb mono 13 `a`; title mono 38 bold -0.03em lh 1 -> 5xl, tracking-tight,
// leading-none; subtitle 13.5 -> md; at the right the "● connected" and "▶ sessions N · crew out M" pills (h 30 -> 32,
// px 11 -> 12, mono 11.5 -> sm, border b2, bg p, t2). The wait pill and the footer are kept v2 additions (ALY-215); the
// footer names the agents' short step lines since ALY-259 D-44 (shown only with Detailed Live on).
// Phone (LtTreePhone v149): `live_` mono 24 (3xl), the sessions pill h 26 -> 24, px 9 -> 8, mono 10 -> 2xs.
const PILL = 'inline-flex shrink-0 items-center gap-ay-6 whitespace-nowrap rounded-ay-pill border font-mono'
const PILL_SIZE = { desktop: 'h-ay-32 px-ay-12 text-ay-sm', compact: 'h-ay-24 px-ay-8 text-ay-2xs' } as const
const ROW_PILL = 'inline-flex h-ay-32 shrink-0 items-center gap-ay-6 whitespace-nowrap rounded-ay-pill border px-ay-12 text-ay-sm'
// The ship: crumb mono 12 -> sm, title mono 30 -> 4xl, 4 apart, the row centred. 18 + 4 + 32 = 54 tall.
const DESK_BLOCK = {
  tree: { row: 'items-end', block: 'gap-ay-6', crumb: 'text-ay-md', title: 'text-ay-5xl' },
  ship: { row: 'items-center', block: 'gap-ay-4', crumb: 'text-ay-sm', title: 'text-ay-4xl' },
} as const

export function LiveHeader({ waiting, sessions, crewOut, connection, asOf, compact = false, view = 'tree', viewToggle, pushSlot, className }: LiveHeaderProps) {
  const reduced = useMediaQuery(REDUCED_MOTION_QUERY)
  const conn = Object.prototype.hasOwnProperty.call(CONNECTION, connection) ? CONNECTION[connection] : CONNECTION.offline
  const connected = conn === CONNECTION.connected
  const connLabel = !connected && asOf ? `${conn.word} · as of ${asOf}` : conn.word
  const counts = `sessions ${sessions} · crew out ${crewOut}`
  const size = compact ? PILL_SIZE.compact : PILL_SIZE.desktop
  const pill = `${PILL} ${size} border-ay-b2 bg-ay-p text-ay-t2`

  const cursor = (
    <span aria-hidden="true" data-cursor={reduced ? 'static' : 'blink'} className={reduced ? 'text-ay-a' : 'live-blink text-ay-a'}>
      _
    </span>
  )
  const connectionPill = (
    <span data-testid="live-connection-pill" data-connection={connection} className={pill}>
      <span aria-hidden="true" className={conn.dot}>
        ●
      </span>
      <span>{connLabel}</span>
    </span>
  )
  const countPill = (
    <span role="note" aria-label={counts} data-testid="live-count-pill" className={pill}>
      <span aria-hidden="true" className="text-ay-a">
        ▶
      </span>
      <span>{counts}</span>
    </span>
  )

  if (compact) {
    return (
      <header className={['flex flex-col', className].filter(Boolean).join(' ')}>
        <div data-testid="live-header-row" className="flex flex-wrap items-center gap-ay-10">
          <h1 className="m-ay-0 font-mono text-ay-3xl font-bold tracking-tight text-ay-t">
            live
            {cursor}
          </h1>
          <span className="flex-1" />
          <div data-testid="live-header-actions" className="flex flex-wrap items-center gap-ay-6">
            {viewToggle}
            {connected ? null : connectionPill}
            {countPill}
            {pushSlot}
          </div>
        </div>
      </header>
    )
  }

  const desk = DESK_BLOCK[view]
  return (
    <header className={['flex flex-col gap-ay-12', className].filter(Boolean).join(' ')}>
      <div data-testid="live-header-row" className={`flex flex-wrap ${desk.row} gap-x-ay-16 gap-y-ay-14`}>
        <div className={`flex min-w-ay-0 flex-1 flex-col ${desk.block}`}>
          <span className={`font-mono ${desk.crumb} text-ay-a`}>$ development / live</span>
          <h1 className={`m-ay-0 font-mono ${desk.title} font-bold leading-none tracking-tight text-ay-t`}>
            live
            {cursor}
          </h1>
          {view === 'tree' ? <p className="m-ay-0 text-ay-md text-ay-m">{LIVE_SUBTITLE}</p> : null}
        </div>
        <div data-testid="live-header-actions" className="flex flex-wrap items-center gap-ay-8">
          {viewToggle}
          {connectionPill}
          {waiting > 0 ? (
            <span
              data-testid="live-waiting-pill"
              className={`live-fresh ${ROW_PILL} border-ay-warn bg-ay-ws font-semibold text-ay-warn`}
            >
              <span aria-hidden="true" className="live-blink">
                ?
              </span>
              <span>{waitingText(waiting)}</span>
            </span>
          ) : null}
          {countPill}
          {pushSlot}
        </div>
      </div>
      {view === 'tree' ? <p className="m-ay-0 text-ay-xs text-ay-m">{LIVE_FOOTER}</p> : null}
    </header>
  )
}
