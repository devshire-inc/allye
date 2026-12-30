import { Fragment, type ReactNode } from 'react'
import { CrewGlyph } from '@v2/assets/crew'
import { Card } from '@v2/ui'

import { AgentText } from '../../components/AgentText'
import { CaptainElapsed, CaptainHeadline } from '../../components/CaptainElapsed'
import { TreeChip } from '../../components/StepChips'
import { TaskPips } from '../../components/TaskPips'
import { densityOf } from '../../components/tree-view'
import type { Clarity } from '../../model/clarity'
import type { NowCardState } from '../hooks/use-now-card'

// The now card (ALY-284 AC-35, AC-36, AC-52, D-05): what the selected session is doing, over the ship. It reads
// `Clarity` only, so without texts it is the structure (AC-42), and what moves with the clock sits in the leaves it shares with
// the Captain card (NFR-01). A region, not the board's `status`: `AttentionAnnouncer` stays the only live region.

const NOW_LABEL = 'What the session is doing'
const GLYPH = 14
const MAX_PIPS = 40

function crewLine(c: Clarity): ReactNode {
  if (c.crewOut === 0) return c.ended ? 'no crew out' : 'no crew out · the Commander is working'
  return (
    <>
      {`crew out ${c.crewOut}`}
      {c.crewLines.map(({ role, line }, i) => (
        <Fragment key={i}>
          {i === 0 ? ' · ' : '   '}
          {`${role}: `}
          <AgentText text={line} />
        </Fragment>
      ))}
    </>
  )
}

const Captain = () => <span className="shrink-0 font-ay-hud text-ay-xs uppercase text-ay-a">Commander</span>

export interface NowCardProps {
  /** The key of the elapsed time's high-water mark. */
  runId: string
  clarity: Clarity
  /** The data time of a replay or an ended session; absent is the live clock. */
  atMs?: number
  state: NowCardState
  /** Opens the card or makes it slim. */
  toggle: ReactNode
  /** The letter of the team, in its colour: which of the sessions this is. */
  mark?: ReactNode
  /** The phone's density. */
  compact?: boolean
}

export function NowCard({ runId, clarity: c, atMs, state, toggle, mark = null, compact = false }: NowCardProps) {
  const density = densityOf(compact)

  if (state === 'collapsed') {
    const short = c.position === null ? null : [c.position, c.leftText].filter(Boolean).join(' · ')
    return (
      <Card role="region" aria-label={NOW_LABEL} padding="0" gap="0" className="live-now-pill pointer-events-auto max-w-full flex-row items-center gap-ay-8 pl-ay-12 pr-ay-8 shadow-ay-float">
        {mark}
        <Captain />
        {short === null ? null : <span className="truncate font-mono text-ay-xs font-bold text-ay-a">{short}</span>}
        {toggle}
      </Card>
    )
  }

  const size = compact ? 'text-ay-md' : 'text-ay-base'
  return (
    <Card
      role="region"
      aria-label={NOW_LABEL}
      padding="0"
      gap="0"
      className={`live-now-card pointer-events-auto w-full gap-ay-4 shadow-ay-float ${compact ? 'mx-auto px-ay-10 py-ay-8' : 'live-now-pad px-ay-12'}`}
    >
      <span className="flex min-w-ay-0 flex-wrap items-center gap-ay-8">
        <CrewGlyph role="mothership" size={GLYPH} className="shrink-0 text-ay-a" />
        {mark}
        <Captain />
        <TreeChip label={c.word} tone={c.solo ? 'accent' : 'muted'} density={density} />
        {c.pr !== null && (c.left ?? 0) > 0 ? <TreeChip label={`PR #${c.pr}`} tone="next" density={density} /> : null}
        <span className="flex-1" />
        <CaptainElapsed runId={runId} clarity={c} atMs={atMs} className="font-mono text-ay-xs tabular-nums text-ay-m" />
        {toggle}
      </span>
      <span data-now-line="" className="flex min-w-ay-0 flex-col">
        {c.lines.length > 0 ? (
          <CaptainHeadline clarity={c} atMs={atMs} motion={false} className={`live-now-line font-semibold text-ay-t ${size}`} />
        ) : (
          <span className={`truncate font-semibold text-ay-t ${size}`}>{`▸ ${c.word}`}</span>
        )}
      </span>
      {c.position !== null ? (
        <span className="flex min-w-ay-0 items-center gap-ay-8">
          <span className="whitespace-nowrap font-mono text-ay-xs font-bold text-ay-a">{c.position}</span>
          <TaskPips pips={c.pips} max={MAX_PIPS} className="live-now-pips flex-1" />
          <span className="whitespace-nowrap font-mono text-ay-xs text-ay-t2">{c.leftText}</span>
        </span>
      ) : null}
      {!compact && c.title !== null ? <span className="truncate text-ay-sm text-ay-t2">{c.title}</span> : null}
      <span data-now-crew="" className="truncate font-mono text-ay-xs text-ay-m">
        {crewLine(c)}
      </span>
    </Card>
  )
}
