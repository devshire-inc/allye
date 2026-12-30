import { memo } from 'react'
import { cva } from 'class-variance-authority'
import { CURRENT_SURFACE } from '@v2/ui/current-item'
import { FOCUS_RING } from '@v2/ui/focus'

import { useLiveNow } from '@/hooks/use-live-clock'
import type { LiveRun } from '@/types/live.types'
import { captainHeadline, type Clarity } from '../model/clarity'
import { isEnded, sessionChip, sessionSpecKeys } from '../model/derive'
import { SHORT_ID_PLACEHOLDER } from '../model/format'
import { crewOut } from '../model/timeline'
import { AgentText } from './AgentText'
import { AttentionBadge, attentionWord } from './AttentionBadge'
import { LevelBar, summarizeLevel, type LevelBarTask } from './LevelBar'
import { SessionStateBadge } from './SessionStateBadge'
import { safeText } from '../model/safe-text'
import type { SessionLabelSource } from '../model/session-label'

// Strip card (LtDesk boards.py:30-42, engine strip; ALY-259 D-40): flex 0 0 246, 196 on the phone (LtTreeDesk and
// LtTreePhone v149, ALY-264 AC-30; `live-strip-card` on the item),
// padding 9/11 -> 8/10, radius 12, gap 6, 6-high level segments. Rows: glyph, id and attention chip; the mono line;
// the 12-high row with the bar and the HUD level, or "no spec". A mission adds the captain chip beside the mono line, as
// LcTreeDesk and LcTreePhone v163 draw it, and the now-line under the level row (ALY-284 AC-19, AC-20).
const card = cva(
  `flex w-full min-w-ay-0 snap-start flex-col gap-ay-6 rounded-ay-12 border px-ay-10 py-ay-8 text-left live-card hover:border-ay-a ${FOCUS_RING}`,
  {
    variants: {
      ended: { true: 'opacity-60', false: '' },
      // Border (Live.dc.html 1015): the attention color, else b. Selected is the shared nav current surface (LV-72),
      // not the design's accent border and outline, so the focused card never adds a second bright box.
      tone: {
        focused: CURRENT_SURFACE,
        warn: 'border-ay-warn bg-ay-p',
        red: 'border-ay-red bg-ay-p',
        idle: 'border-ay-b bg-ay-p',
      },
    },
    defaultVariants: { ended: false, tone: 'idle' },
  },
)

/**
 * `agent · KEY[ +n] | no spec · bridge <mode> | session · N out` (LtDesk engine strip line; LV-38): the working-on
 * spec key (ALY-264 AC-06 v4: the strong binding, else `specKeys[0]`) plus how many other session specs, the bridge
 * mode (or "session" for a plain one) and the crew out right now; "no spec" only when the binding and `specKeys` are
 * both empty.
 */
export function fleetCardLine(run: LiveRun): string {
  const keys = sessionSpecKeys(run)
  const spec = keys.length === 0 ? 'no spec' : keys.length > 1 ? `${keys[0]} +${keys.length - 1}` : keys[0]
  const role = run.role === 'bridge' ? (run.mode ? `bridge ${safeText(run.mode)}` : 'bridge') : 'session'
  return [safeText(run.agentKind), spec, role, `${crewOut(run)} out`].join(' · ')
}

/**
 * " · <headline>": a clock leaf, because a line held back takes over 20 s after it arrived (AC-04) and the card is
 * memoised on snapshot data. Nothing without a line (AC-42).
 */
const NowHeadline = memo(function NowHeadline({ clarity }: { clarity: Clarity }) {
  const headline = captainHeadline(clarity, useLiveNow())
  return headline === null ? null : (
    <>
      {' · '}
      <AgentText text={headline} />
    </>
  )
})

export interface FleetCardProps {
  run: LiveRun
  /** The session label text from `sessionLabel` (ALY-264 AC-12), rendered as a text node only. */
  label: string
  /** Where the label came from, shown as the tag "label · <source>". */
  labelSource: SessionLabelSource
  /** Tasks of the session's working-on spec (keep the reference stable); null when it is not readable or absent. */
  tasks: readonly LevelBarTask[] | null
  /** The clarity of a mission (ALY-284 C-02, keep the reference stable); absent or null otherwise. */
  clarity?: Clarity | null
  /** This card is the focused session (aria-current and the current-item surface). */
  focused: boolean
  /** Roving tabindex: the one card in the tab order. */
  active: boolean
  /** Stable callback; receives the run. */
  onSelect: (run: LiveRun) => void
}

export const FleetCard = memo(function FleetCard({ run, label, labelSource, tasks, clarity = null, focused, active, onSelect }: FleetCardProps) {
  const ended = isEnded(run)
  const hasKeys = sessionSpecKeys(run).length > 0
  const level = tasks ? summarizeLevel(tasks) : null
  const attention = attentionWord(run.attention) ? run.attention : null
  // The same chip as the session card (ALY-264 AC-27): never idle, crew out while crew runs, needs you over crew out.
  const chip = sessionChip(run, clarity?.stageShort)
  const captain = chip.kind === 'captain'
  return (
    <li data-run-id={run.id} data-ended={ended ? '' : undefined} className="live-strip-card flex min-w-ay-0">
      <button
        type="button"
        data-short-id={run.shortId ?? undefined}
        data-run-key={run.id}
        aria-current={focused ? 'true' : undefined}
        tabIndex={active ? 0 : -1}
        onClick={() => onSelect(run)}
        className={card({ ended, tone: focused ? 'focused' : ended || !attention ? 'idle' : attention === 'needs_you' ? 'warn' : 'red' })}
      >
        {/* LtDesk strip: glyph, the session label (ALY-264 AC-12, LtTreeDesk strip) with the short id small and
            muted beside it, the attention chip alone at the right (none without attention); the mono line; the
            6-high bar with the HUD level ("n/m" in t2, or "no spec" muted with no bar) and the tag "label · <source>". */}
        <span data-head="" className="flex min-w-0 items-center gap-ay-6">
          {captain ? null : <SessionStateBadge chip={chip} compact className="live-strip-state" />}
          <span data-label="" className="min-w-ay-0 truncate text-ay-md font-semibold text-ay-t">
            {label}
          </span>
          <span className="shrink-0 font-mono text-ay-2xs text-ay-m">{safeText(run.shortId, 32, SHORT_ID_PLACEHOLDER)}</span>
          <span className="flex-1" />
          {!ended ? <AttentionBadge attention={run.attention} /> : null}
        </span>
        {/* A mission keeps the chip's height with or without it: the chip comes and goes with each step. */}
        <span className={`flex min-w-ay-0 items-center gap-ay-6 ${clarity !== null ? 'min-h-ay-24' : ''}`}>
          <span data-line="" className="min-w-ay-0 flex-1 truncate font-mono text-ay-xs text-ay-m">
            {fleetCardLine(run)}
          </span>
          {captain ? <SessionStateBadge chip={chip} look="chip" className="live-strip-chip" /> : null}
        </span>
        <span data-level-row="" className="flex h-ay-12 items-center gap-ay-6">
          {tasks ? (
            <>
              <LevelBar tasks={tasks} className="h-ay-6" />
              <span data-level="" className="whitespace-nowrap font-ay-hud text-ay-2xs text-ay-t2">
                {`${level?.done ?? 0}/${level?.total ?? 0}`}
              </span>
            </>
          ) : !hasKeys ? (
            <span data-level="" className="whitespace-nowrap font-ay-hud text-ay-2xs text-ay-m">
              no spec
            </span>
          ) : null}
          <span data-label-source={labelSource} className="ml-auto shrink-0 whitespace-nowrap font-mono text-ay-2xs text-ay-m">
            {`label · ${labelSource}`}
          </span>
        </span>
        {clarity?.position != null ? (
          <span data-now="" className="truncate font-mono text-ay-xs text-ay-a">
            {`▸ ${clarity.position}`}
            {clarity.crewOut === 0 ? <NowHeadline clarity={clarity} /> : null}
          </span>
        ) : null}
      </button>
    </li>
  )
})
