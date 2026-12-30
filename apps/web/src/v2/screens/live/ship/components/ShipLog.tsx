import { isHousekeeping } from '../../model/clarity'
import { CREW } from '../../model/crew-names'
import { clockSeconds, shortKey } from '../../model/format'
import { taskStatusWord } from '../../model/summary'
import type { ShipEvent } from '../model/ship-events'
import type { ShipModel } from '../model/ship-model'
import type { ShipRoleId } from '../model/ship-roles'

const LINES_DESKTOP = 7
const LINES_PHONE = 4

/** The crew's name of today, or a helper of a plain session. */
const nameOf = (role: ShipRoleId | undefined) => (role === undefined || role === 'session' ? 'Helper' : CREW[role].name)

type LogTone = 'accent' | 'captain' | 'ok' | 'warn' | 'muted'

const TONE: Readonly<Record<LogTone, string>> = {
  accent: 'text-ay-a',
  captain: 'text-ay-a',
  ok: 'text-ay-g',
  warn: 'text-ay-warn',
  muted: 'text-ay-m',
}

interface LogLine {
  text: string
  tone: LogTone
}

/**
 * A line of the log, null for what it leaves out. Only fixed words, keys and `callShort`, and the one agent text the board has
 * here: a captain line of a mission (ALY-284 AC-24), already through `agentText` and rendered as plain text.
 */
function lineOf(event: ShipEvent, calls: ShipModel['calls'], captain: boolean): LogLine | null {
  switch (event.kind) {
    case 'start':
      return { text: `GO ${nameOf(event.role)}${event.taskKey === null ? '' : ` ${shortKey(event.taskKey)}`}${event.segment > 0 ? ' (resumed)' : ''}`, tone: 'accent' }
    case 'stop':
      return { text: `${nameOf(calls.get(event.agent)?.role)} hands back ${event.short}`, tone: event.short.startsWith('✓') ? 'ok' : 'warn' }
    case 'task':
      return { text: `${shortKey(event.taskKey)} → ${taskStatusWord(event.to)}`, tone: 'muted' }
    case 'pr':
      return { text: `PR #${event.pr} opened`, tone: 'accent' }
    case 'ask':
      return { text: '? needs you', tone: 'warn' }
    case 'phrase':
      return captain && event.agent === null && !isHousekeeping(event.text) ? { text: `Commander · ${event.text}`, tone: 'captain' } : null
    default:
      return null
  }
}

/** The newest lines, newest first. `events` stops at the replay cursor, and a `start` is read only for what it knew then. */
function lastLines(events: readonly ShipEvent[], { calls, clarity }: ShipModel, max: number) {
  const captain = clarity?.texts === true
  const lines: (LogLine & { id: string; time: string | null })[] = []
  for (let i = events.length - 1; i >= 0 && lines.length < max; i -= 1) {
    const event = events[i]
    const line = lineOf(event, calls, captain)
    if (line !== null) lines.push({ ...line, id: event.id, time: clockSeconds(event.t) })
  }
  return lines
}

export interface ShipLogProps {
  model: ShipModel
  /** The events of `model`, the replay's prefix included. */
  events: readonly ShipEvent[]
  phone: boolean
}

/** The mission log (ALY-267 AC-44, ALY-284 AC-24): the last 7 entries, 4 on a phone. */
export function ShipLog({ model, events, phone }: ShipLogProps) {
  return (
    <ol aria-label="Mission log" className="m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0">
      {lastLines(events, model, phone ? LINES_PHONE : LINES_DESKTOP).map(({ id, time, text, tone }) => (
        <li key={id} data-tone={tone} className="flex items-baseline gap-ay-8">
          <span className="shrink-0 font-mono text-ay-2xs text-ay-m" style={{ width: 'var(--ay-live-ship-log-time)' }}>
            {time}
          </span>
          <span data-text="" className={`min-w-ay-0 truncate font-mono text-ay-xs ${TONE[tone]}`}>
            {text}
          </span>
        </li>
      ))}
    </ol>
  )
}
