import { cva } from 'class-variance-authority'

import type { LiveRun, LiveSpec } from '@/types/live.types'
import { useAnswer } from '../answer/answer-context'
import { AuditEntry } from '../answer/AuditEntry'
import type { Clarity } from '../model/clarity'
import { flipsHidden, isEnded, isHiddenBinding, runSpecKey, sessionChip, workingOnKey, type CardStats } from '../model/derive'
import { rowDeviceName } from '../model/devices'
import { GATE_WORDS, runGates } from '../model/gates'
import type { OpenKey } from '../model/peek'
import { safeText } from '../model/safe-text'
import { sessionLabel } from '../model/session-label'
import { DurationCell } from './DurationCell'
import { KeyLink } from './KeyLink'
import { SessionStateBadge } from './SessionStateBadge'

// Session card of the selected session (ALY-259 AC-03, BR-02, D-40, D-53; LtDesk boards.py:162-173, LtPhone
// 214-220). Presentational: the screen passes the run and the snapshot specs. Desktop is one card with three
// columns (identity, "working on", gates); the phone is the same facts as a block without card chrome (AC-03 holds
// at every width, so the phone keeps the "working on" titles and the chips). Gate state comes only from
// `run.gates` and `spec.prLinked`, shown as glyph + word. ALY-264: the identity is the session label (D-04, D-18,
// `sessionLabel`) with the short id small beside it (AC-12, LtTreeDesk/LtTreePhone card), and "working on" is the one
// spec of `workingOnKey` (AC-06 amended: the bound spec, else `specKeys[0]`). ALY-264.14: the chip is the one
// `sessionChip` (AC-27); the sub line reads
// "<agent> · bridge <mode> · <device> · <KEY> · label from <source>" (AC-28, LtTreeDesk/LtTreePhone `card.sub`); the
// stats line "<calls> crew calls · <actions> actions · <duration>" and "<n> idle/working flips hidden" sit in the right
// column on desktop and under the label row on the phone (the stats come from the screen's merged entries). ALY-270
// AC-06, BR-04: the way into the session's request audit closes each layout, for the owner only. ALY-284 AC-19, AC-21
// (LcTreeDesk v163 `card.now*`): a mission with a position has the captain chip and "working on now" in that column, and
// its spec key, which that column no longer holds, stays a link in the sub line (ALY-259 AC-12).

// Gate chip (LtDesk engine sessHead.gates; ALY-215 AC-08): mono 10 -> 2xs, uppercase, .05em tracking, h 24, px 8,
// radius 6 -> 8; met is green on a solid green border over ay-as, pending is muted on a dashed ay-b2 border.
const gateChip = cva(
  'inline-flex h-ay-24 shrink-0 items-center gap-ay-4 rounded-ay-8 border px-ay-8 font-mono text-ay-2xs uppercase tracking-wider',
  {
    variants: {
      met: {
        true: 'border-solid border-ay-g bg-ay-as text-ay-g',
        false: 'border-dashed border-ay-b2 text-ay-m',
      },
    },
    defaultVariants: { met: false },
  },
)

function GateChip({ name, label, met, word = true }: { name: string; label: string; met: boolean; word?: boolean }) {
  return (
    <span data-testid={`gate-${name}`} data-met={met ? 'true' : 'false'} className={gateChip({ met })}>
      <span aria-hidden="true">{met ? '✓' : '○'}</span>
      <span>{label}</span>
      {word ? <span className="sr-only">{met ? 'met' : 'pending'}</span> : null}
    </span>
  )
}

// Desktop card (LtDesk 162): padding 14/18 -> 14/16, gap 14/26 -> 14/24, radius 16, bg p, border b, wrapping.
// Phone block (LtPhone 214): no chrome, gap 5 -> 4.
const shell = cva('flex min-w-ay-0', {
  variants: {
    compact: {
      false: 'flex-wrap items-center gap-x-ay-24 gap-y-ay-14 rounded-ay-16 border border-ay-b bg-ay-p px-ay-16 py-ay-14',
      true: 'flex-col gap-ay-4',
    },
  },
  defaultVariants: { compact: false },
})

export interface SessionCardProps {
  run: LiveRun
  /** The snapshot specs; only the working-on key and the bound spec's title are read. */
  specs: readonly LiveSpec[]
  /** `cardStats` of the run's merged entries (ALY-264 AC-28). */
  stats: CardStats
  compact: boolean
  onOpenKey: OpenKey
  /** The selected session's clarity (ALY-284 C-03): absent or null without a mission or with the layer off. */
  clarity?: Clarity | null
}

interface WorkingOnItem {
  key: string
  title: string | null
}

/**
 * `agent · bridge <mode>` (or `plain session`) and the normalized device name (BR-11, at most 32); the working-on key
 * (or `no spec`) and `label from <source>` follow (ALY-264 AC-28; LtTreeDesk/LtTreePhone `card.sub` and `card.src`).
 */
function subHead(run: LiveRun): string {
  const role = run.role === 'bridge' ? (run.mode ? `bridge ${safeText(run.mode)}` : 'bridge') : 'plain session'
  return [safeText(run.agentKind), role, rowDeviceName(run.deviceName)].join(' · ')
}

/** "<calls> crew calls · <actions> actions · <duration>"; without a known count the actions part is left out (D-17). */
function StatsLine({ run, stats, compact }: { run: LiveRun; stats: CardStats; compact: boolean }) {
  const end = run.endedAt ?? (isEnded(run) ? run.lastEventAt : null)
  const counts = [`${stats.calls} crew calls`, stats.actions === null ? null : `${stats.actions} actions`].filter(Boolean).join(' · ')
  return (
    <span data-card-stats="" className={`whitespace-nowrap font-mono text-ay-t2 ${compact ? 'text-ay-2xs' : 'text-ay-xs'}`}>
      {`${counts} · `}
      <DurationCell startIso={run.startedAt} endIso={end} label="session time" />
    </span>
  )
}

function FlipsLine({ run, compact }: { run: LiveRun; compact: boolean }) {
  const n = flipsHidden(run)
  return n === null ? null : (
    <span data-card-flips="" className={`font-mono text-ay-m ${compact ? 'text-ay-2xs' : 'text-ay-xs'}`}>
      {`${n} idle/working flips hidden`}
    </span>
  )
}

/** The `workingOnKey` spec with its snapshot title, else the binding's own title when it is the bound key; null for "no spec". */
function workingOn(run: LiveRun, specs: readonly LiveSpec[]): WorkingOnItem | null {
  const key = workingOnKey(run)
  if (key === null) return null
  const binding = run.binding && !('hidden' in run.binding) ? run.binding : null
  const spec = specs.find((s) => s.key === key)
  const title = spec ? spec.title : key === runSpecKey(run) && binding ? binding.spec.title : null
  return { key, title: title === null ? null : safeText(title, 120) }
}

/** The column of a mission (AC-21): its position in bold, what is left and the task title. Only fixed words and task titles. */
function WorkingNow({ clarity: c, compact }: { clarity: Clarity; compact: boolean }) {
  return (
    <div data-working-now="" className={`flex min-w-ay-0 flex-col gap-ay-2 ${compact ? '' : 'live-card-working flex-1'}`}>
      <span className="font-ay-hud text-ay-xs text-ay-a">working on now</span>
      <span data-working-now-position="" className="font-mono text-ay-md font-bold text-ay-t">
        {c.position} <span className="font-normal text-ay-m">{`· ${c.leftText}`}</span>
      </span>
      {c.title !== null ? <span className="truncate text-ay-sm text-ay-t2">{c.title}</span> : null}
    </div>
  )
}

/** A leaf on the answer context: a request change renders the entry, not the card. Nothing without an available list. */
function SessionAudit() {
  const { requests, available } = useAnswer()
  return <AuditEntry requests={requests} available={available} />
}

export function SessionCard({ run, specs, stats, compact, onOpenKey, clarity }: SessionCardProps) {
  const label = sessionLabel(run, specs)
  const item = workingOn(run, specs)
  const primary = item !== null ? specs.find((s) => s.key === item.key) : undefined
  // The AC-27 chip table: never idle, "▶ crew out N" while crew runs, "? needs you" over crew out (ALY-264 BR-01).
  const state = <SessionStateBadge chip={sessionChip(run, clarity?.stageShort)} look="chip" />
  const workingNow = clarity?.position != null ? <WorkingNow clarity={clarity} compact={compact} /> : null
  const sub = (
    <span data-sub="" className="font-mono text-ay-xs text-ay-m">
      {`${subHead(run)} · `}
      {workingNow !== null && item !== null ? <KeyLink value={item.key} specs={specs} onOpen={onOpenKey} className="text-ay-xs" /> : (item?.key ?? 'no spec')}
      {` · label from ${label.source}`}
    </span>
  )
  const statsLine = <StatsLine run={run} stats={stats} compact={compact} />
  const flips = <FlipsLine run={run} compact={compact} />
  const empty = isHiddenBinding(run) ? 'bound to a spec you cannot see' : run.role === 'session' ? 'no spec · plain session' : 'no spec'
  const gates = run.role === 'bridge' ? runGates(run.gates) : null
  // "working on": the key link plus title of the `workingOnKey` spec (ALY-264 AC-06).
  const workingOnList = (
    <>
      <span className="font-ay-hud text-ay-2xs text-ay-m">working on</span>
      <span className={compact ? 'flex min-w-ay-0 flex-col gap-ay-4' : 'flex flex-wrap gap-x-ay-16 gap-y-ay-6'}>
        {item !== null ? (
          <span
            data-working-on=""
            className={`inline-flex min-w-ay-0 items-center gap-ay-6 text-ay-t2 ${compact ? 'text-ay-sm' : 'text-ay-md'}`}
          >
            <KeyLink value={item.key} specs={specs} onOpen={onOpenKey} className={compact ? 'shrink-0 text-ay-xs' : 'shrink-0 text-ay-sm'} />
            {item.title !== null ? <span className="min-w-ay-0 truncate">{item.title}</span> : null}
          </span>
        ) : (
          <span className="font-mono text-ay-sm text-ay-m">{empty}</span>
        )}
      </span>
    </>
  )
  // Gate chips for bridge sessions only, the PR chip for any session with a readable spec (AC-03, D-53).
  const chips =
    gates !== null || primary !== undefined ? (
      <div role="group" aria-label="Gates, reported by session" className="flex flex-wrap items-center gap-ay-6">
        {gates ? (
          <>
            <GateChip name="shield" label="shield" met={gates.has('shield')} />
            <GateChip name="watcher" label={GATE_WORDS.watcher} met={gates.has('watcher')} />
            <GateChip name="mission" label="mission" met={gates.has('mission')} />
            {gates.has('ci') ? <GateChip name="ci" label="ci pending" met={false} word={false} /> : null}
          </>
        ) : null}
        {primary ? <GateChip name="pr" label="pr" met={primary.prLinked === true} /> : null}
      </div>
    ) : null

  if (compact) {
    // The compact card (ALY-264 AC-30, LtTreePhone v149: label and chip, then the stats and the hidden flips) plus what
    // ALY-259 AC-03 and ALY-264 AC-28 require on every width: the short id, "working on", the sub line and the chips.
    return (
      <section aria-label="Selected session" data-density="phone" className={shell({ compact: true })}>
        <span className="flex min-w-ay-0 items-center gap-ay-8">
          {/* LtTreePhone card: label 15 semibold (text-ay-lg), the short id mono 10 muted (text-ay-2xs). */}
          <span data-label-source={label.source} className="min-w-ay-0 truncate text-ay-lg font-semibold text-ay-t">
            {label.text}
          </span>
          <span className="shrink-0 font-mono text-ay-2xs text-ay-m">{label.shortId}</span>
          <span className="flex-1" />
          {state}
        </span>
        {statsLine}
        {flips}
        {workingNow ?? workingOnList}
        {sub}
        {chips}
        <SessionAudit />
      </section>
    )
  }

  return (
    <section aria-label="Selected session" data-density="desk" className={shell({ compact: false })}>
      <div className="flex min-w-ay-0 flex-col gap-ay-6">
        <span className="flex min-w-ay-0 items-center gap-ay-10">
          <span className="shrink-0 font-ay-hud text-ay-xs text-ay-a">session</span>
          {/* LtTreeDesk card: label 21 semibold (text-ay-2xl), the short id mono 11 muted beside it. */}
          <span data-label-source={label.source} className="min-w-ay-0 truncate text-ay-2xl font-semibold text-ay-t">
            {label.text}
          </span>
          <span className="shrink-0 font-mono text-ay-xs text-ay-m">{label.shortId}</span>
          {state}
        </span>
        {sub}
      </div>
      {workingNow ?? <div className="live-card-working flex flex-1 flex-col gap-ay-6">{workingOnList}</div>}
      {/* LtTreeDesk card right column: gates, stats, hidden flips, right-aligned. */}
      <div className="ml-auto flex min-w-ay-0 flex-col items-end gap-ay-6">
        {chips}
        {statsLine}
        {flips}
        <SessionAudit />
      </div>
    </section>
  )
}
