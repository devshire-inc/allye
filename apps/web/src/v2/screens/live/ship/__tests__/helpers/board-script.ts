import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { LiveRun, LiveTaskStatus, LiveTrail } from '@/types/live.types'
import { makeLiveRun } from '@/test/fixtures/live'
import { callReport, type CallReportFields } from '../../../model/summary'
import { safeTaskKey, type TimelineCrewEntry, type TimelineEntry } from '../../../model/timeline'
import type { ShipInput } from '../../model/ship-events'
import type { ShipRoleId } from '../../model/ship-roles'

// The sim golden's board sessions as the app's own input (ALY-267 AC-03). Pure: `boardInput` turns the first `n` board events
// into what the API would have served at that moment, and `boardTicks` drives it tick by tick. Nothing
// here reads the model or the sim, so nothing they answer can leak into what they are compared with.

export type BoardEventKind = 's' | 'a' | 'e' | 't' | 'k' | 'q' | 'p' | 'st'
export type BoardEvent = readonly [seconds: number, kind: BoardEventKind, a: number, b: number]

export interface BoardCall {
  readonly role: ShipRoleId
  readonly key: string | null
  readonly seg: number
  readonly ts: number
  readonly te: number
  readonly acts: readonly (readonly [number, string])[]
  readonly chips: readonly (readonly [string, string])[]
  readonly short: string
  readonly next: string | null
  readonly agent: string
}

export interface BoardEntity {
  readonly agent: string
  readonly i: number
  readonly role: ShipRoleId
  readonly mode: string
  readonly frame: string
  readonly carry: boolean
  readonly dir: number
  readonly x: number
  readonly y: number
  readonly bubble: string | null
}

export interface BoardCheckpoint {
  readonly tick: number
  readonly tMs: number
  readonly n: number
  readonly clock: number
  readonly gates: { readonly shield: boolean; readonly watcher: boolean }
  readonly pr: boolean
  readonly ended: boolean
  readonly ask: boolean
  readonly mothership: { readonly role: ShipRoleId; readonly frame: string; readonly bubble: string }
  readonly entities: readonly BoardEntity[]
}

export interface BoardSession {
  readonly id: string
  readonly role: 'bridge' | 'session'
  readonly mode: string | null
  readonly pr: number | null
  readonly calls: readonly BoardCall[]
  readonly moves: readonly (readonly [number, string, LiveTaskStatus])[]
  readonly ev: readonly BoardEvent[]
  readonly checkpoints: readonly BoardCheckpoint[]
}

export interface BoardGolden {
  readonly step: { readonly dtMs: number; readonly eventMs: number; readonly askHoldTicks: number }
  readonly sampling: { readonly everyTicks: number }
  readonly roles: Readonly<Record<ShipRoleId, string>>
  readonly sessions: readonly BoardSession[]
}

const GOLDEN = join(import.meta.dirname, '../../../model/__tests__/goldens/ship-sim-golden.json')

export const readBoardGolden = () => JSON.parse(readFileSync(GOLDEN, 'utf8')) as BoardGolden

// ── time ────────────────────────────────────────────────────────────────────

const DAY = Date.UTC(2026, 9, 20)
/** At most three board events share one second, so ranks 0..2 stay below this. */
const RANK_SPAN = 3

/** The board's clock is in whole seconds and its order is the list's. A real clock is finer, so an event's rank in its second is its millisecond. */
const instant = (seconds: number, rank: number) => DAY + seconds * 1000 + rank
const iso = (seconds: number, rank: number) => new Date(instant(seconds, rank)).toISOString()

/** The board's second of a model clock. */
export const boardSeconds = (clock: number) => Math.floor((clock - DAY) / 1000)

/** The wait clock of a model clock: past every rank of its second, so a silence counts the board's whole seconds. */
export const boardNow = (clock: number) => instant(boardSeconds(clock), RANK_SPAN)

// ── the report ──────────────────────────────────────────────────────────────

const NO_FINDINGS = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }

const CHIP_FIELDS: Readonly<Record<string, CallReportFields>> = {
  '✓ passed': { outcomeCode: 'pass' },
  '✓ ready': { outcomeCode: 'ready' },
  '✓ advisory': { outcomeCode: 'advisory' },
  '✓ approved': { outcomeCode: 'approved' },
  '↩ returned': { outcomeCode: 'returned' },
  '! blocked': { outcomeCode: 'blocked' },
  '✓ clear': { findings: NO_FINDINGS },
  '✓ round 2': { attempt: 1 },
  '✓ staged': { phase: 'stage' },
  '✓ published': { phase: 'publish' },
  '★ SHIELD_CLEAR': { gate: 'SHIELD_CLEAR' },
  '★ WATCHER_APPROVED': { gate: 'WATCHER_APPROVED' },
}

function chipFields(chip: string): CallReportFields {
  const known = CHIP_FIELDS[chip]
  if (known !== undefined) return known
  const findings = /^(?:! )?(\d+) (HIGH|MEDIUM)/.exec(chip)
  if (findings === null) throw new Error(`no report field for the chip ${chip}`)
  return { findings: { ...NO_FINDINGS, [findings[2]!.toLowerCase()]: Number(findings[1]) } }
}

const reportOf = ({ chips, next }: BoardCall) => Object.assign({}, ...chips.map(([chip]) => chipFields(chip)), { next }) as CallReportFields

// ── the input ───────────────────────────────────────────────────────────────

const trailOf = (items: LiveTrail['items']): LiveTrail => ({ items, verbs: [], count: items.length })

/** What a `k` or the time of a `p` becomes: a phrase of the session itself, the one kind of event with no crew member behind it. */
const SESSION_PHRASE = 'Work on the task'

export interface CrewRow {
  id: string
  agent: string
  role: ShipRoleId
  at: string
  endedAt?: string | null
  segment?: number
  taskKey?: string | null
  report?: CallReportFields
  trail?: LiveTrail['items']
}

/** One merged step segment as `mergeTimeline` gives it: a key that is not a task's has no place in `taskKey`, and neither has a plain session a role. */
export function crewRow({ id, agent, role, at, endedAt = null, segment = 0, taskKey = null, report = {}, trail = [] }: CrewRow): TimelineCrewEntry {
  return {
    kind: 'crew',
    id,
    stepKey: id,
    segment,
    trail: trailOf(trail),
    at,
    startKnown: true,
    endedAt,
    active: endedAt === null,
    role: role === 'session' ? null : role,
    roleLabel: role === 'session' ? 'Session' : role,
    taskKey: safeTaskKey(taskKey),
    start: null,
    progress: null,
    result: null,
    template: { start: '', result: null },
    chips: [],
    next: null,
    report: callReport(report),
    agent,
  }
}

function crewEntry(X: BoardSession, i: number, at: string): TimelineCrewEntry {
  const call = X.calls[i]!
  return crewRow({ id: `${X.id}:${i}`, agent: call.agent, role: call.role, at, segment: call.seg, taskKey: call.key, report: reportOf(call) })
}

/** What the API would have served once the first `n` board events had happened and the asks in `answered` had been answered. */
export function boardInput(X: BoardSession, n: number, answered: ReadonlySet<number> = new Set()): ShipInput {
  const crew = new Map<number, TimelineCrewEntry>()
  const marks: TimelineEntry[] = []
  const phrases: LiveTrail['items'] = []
  const status = new Map<string, LiveTaskStatus>()
  let pr: number | null = null
  let endedAt: string | null = null
  let needsYou = false
  let rank = 0

  X.ev.slice(0, n).forEach(([seconds, kind, a], j) => {
    rank = j > 0 && X.ev[j - 1]![0] === seconds ? rank + 1 : 0
    const at = iso(seconds, rank)
    switch (kind) {
      case 's':
        crew.set(a, crewEntry(X, a, at))
        break
      case 'a':
        crew.get(a)!.trail = trailOf([...crew.get(a)!.trail!.items, { at, text: X.calls[a]!.acts[crew.get(a)!.trail!.items.length]![1] }])
        break
      case 'e':
        Object.assign(crew.get(a)!, { endedAt: at, active: false })
        break
      case 't': {
        const [, taskKey, to] = X.moves[a]!
        marks.push({ kind: 'task', id: `${X.id}:move:${a}`, at, taskKey, from: status.get(taskKey) ?? 'todo', to, text: '' })
        status.set(taskKey, to)
        break
      }
      case 'q':
        marks.push({ kind: 'state', id: `${X.id}:ask:${a}`, roleLabel: 'Commander', at, taskKey: null, text: '', chip: null, state: 'waiting_input' })
        needsYou ||= !answered.has(a)
        break
      case 'k':
        phrases.push({ at, text: SESSION_PHRASE })
        break
      case 'p':
        pr = X.pr
        phrases.push({ at, text: SESSION_PHRASE })
        break
      case 'st':
        endedAt = at
        break
    }
  })

  const run: LiveRun = makeLiveRun({
    id: X.id,
    shortId: X.id,
    role: X.role,
    mode: X.mode,
    state: endedAt === null ? 'working' : 'ended',
    startedAt: iso(X.ev[0]![0], 0),
    endedAt,
    attention: needsYou ? 'needs_you' : null,
    binding: null,
    pr,
    trail: trailOf(phrases),
  })
  return { run, entries: [...crew.values(), ...marks], specs: [] }
}

// ── the driver ──────────────────────────────────────────────────────────────

export interface BoardTick {
  readonly tick: number
  /** The `n` this tick's sim and draw see: the one from before the tick's own advance. */
  readonly n: number
  readonly answered: ReadonlySet<number>
}

/** Every tick up to the session's last checkpoint, as the exporter ran them. */
export function* boardTicks(X: BoardSession, { step: { dtMs, eventMs, askHoldTicks } }: Pick<BoardGolden, 'step'>): Generator<BoardTick> {
  const waiting = (k: number) => X.ev[k - 1]?.[1] === 'q' && !answered.has(X.ev[k - 1]![2])
  let answered: ReadonlySet<number> = new Set<number>()
  let n = 1
  let acc = 0
  let hold = 0
  const last = X.checkpoints.at(-1)!.tick
  for (let tick = 1; tick <= last; tick += 1) {
    const seen = { tick, n, answered }
    if (n < X.ev.length && !waiting(n)) {
      acc += dtMs
      if (acc >= eventMs) {
        acc = 0
        n += 1
      }
    }
    yield seen
    if (waiting(n)) {
      hold += 1
      if (hold >= askHoldTicks) {
        hold = 0
        answered = new Set(answered).add(X.ev[n - 1]![2])
      }
    }
  }
}

// ── the classes ─────────────────────────────────────────────────────────────

/**
 * What the board shows and the app cannot or must not. A class is keyed by the board's own script,
 * never by what the model answered, and it rewrites a value only when that value is the exact line the board's rule gives.
 */
export type BoardClass = 'report-holds' | 'short-vocabulary' | 'spec-key'

/** The `callShort` word of the board's own shorthand (D-20). */
const SHOWN_SHORT: Readonly<Record<string, string>> = { '↩': '↩ returned', blocked: '! blocked', '✓ approved': '✓' }

function shownShort({ short, chips }: BoardCall): string {
  const gated = chips.some(([chip]) => chip.startsWith('★'))
  const findings = gated ? null : chips.map(([chip]) => /^(\d+ [A-Z]+) · disposition$/.exec(chip)?.[1]).find((text) => text !== undefined)
  return findings ?? SHOWN_SHORT[short] ?? short
}

const BUBBLE_UNITS = 26
const cut = (text: string) => text.slice(0, BUBBLE_UNITS)
const FILLERS: ReadonlySet<BoardEventKind> = new Set(['k', 'p'])

const lastCall = (X: BoardSession, events: readonly BoardEvent[], kind: BoardEventKind) => {
  const event = events.findLast((e) => e[1] === kind)
  return event === undefined ? undefined : X.calls[event[2]]
}

/** The call whose report the board's `k` or `p` pushed off the bubble. */
function heldReport(X: BoardSession, events: readonly BoardEvent[]) {
  let j = events.length - 1
  while (j >= 0 && FILLERS.has(events[j]![1])) j -= 1
  return j < events.length - 1 && events[j]?.[1] === 'e' ? X.calls[events[j]![2]] : undefined
}

function wantedStatus(X: BoardSession, roles: BoardGolden['roles'], { n, mothership: { bubble } }: BoardCheckpoint, count: (name: BoardClass) => void): string {
  const events = X.ev.slice(0, n)
  const word = ({ role }: BoardCall) => roles[role].toUpperCase()
  const reportLine = (call: BoardCall, short: string) => cut(`REPORT: ${word(call)} ${short}`)
  const dispatch = lastCall(X, events, 's')
  const report = lastCall(X, events, 'e')
  if (dispatch !== undefined && bubble === cut(`GO ${word(dispatch)}${dispatch.key === null ? '' : ` ${dispatch.key.replace(/^[A-Z]+-/, '')}`}`)) {
    const held = heldReport(X, events)
    if (held !== undefined) {
      count('report-holds')
      return reportLine(held, shownShort(held))
    }
    if (dispatch.key === null || safeTaskKey(dispatch.key) !== null) return bubble
    count('spec-key')
    return cut(`GO ${word(dispatch)}`)
  }
  if (report === undefined || bubble !== reportLine(report, report.short) || shownShort(report) === report.short) return bubble
  count('short-vocabulary')
  return reportLine(report, shownShort(report))
}

function wantedBubble(X: BoardSession, { i, mode, bubble }: BoardEntity, count: (name: BoardClass) => void): string | null {
  const call = X.calls[i]!
  const glyph = mode === 'give' ? '↩' : mode === 'cheer' ? '★' : null
  if (glyph === null || bubble !== cut(`${glyph} ${call.short}`) || shownShort(call) === call.short) return bubble
  count('short-vocabulary')
  return cut(`${glyph} ${shownShort(call)}`)
}

/** The checkpoint as the app must draw it; `count` hears every value a class changed. */
export function shipWant(X: BoardSession, roles: BoardGolden['roles'], cp: BoardCheckpoint, count: (name: BoardClass) => void): BoardCheckpoint {
  return {
    ...cp,
    mothership: { ...cp.mothership, bubble: wantedStatus(X, roles, cp, count) },
    entities: cp.entities.map((e) => ({ ...e, bubble: wantedBubble(X, e, count) })),
  }
}

/** How often `boardInput` had to stand in for something a server has no row for (LS-04). */
export function boardMapping({ ev }: Pick<BoardSession, 'ev'>) {
  const of = (kind: BoardEventKind) => ev.filter((e) => e[1] === kind).length
  return { pacing: of('k'), prTime: of('p'), sampleAsks: of('q'), sameSecond: ev.filter((e, j) => j > 0 && ev[j - 1]![0] === e[0]).length }
}
