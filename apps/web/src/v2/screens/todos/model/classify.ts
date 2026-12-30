/**
 * View model helpers: bucket classification equal to the API rule, Today groups,
 * Logbook days, the Upcoming strip and calendar-safe date arithmetic.
 * Pure functions over ISO strings; no React, no HTML.
 */
import type { TodoBucket } from '@/services/todo.service'

/** The only fields the helpers read. */
export interface ClassifiableTodo {
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  scheduled_for?: string | null
  closed_at?: string | null
}

/** Zone used to read a timestamp's local day. Omit for the runtime's local zone. */
export type DayZone = { timeZone: string } | { utcOffsetMinutes: number }

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

function fmt(y: number, m: number, d: number): string {
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`
}

/** Parses a YYYY-MM-DD string to a UTC-midnight epoch day count, or null if not a real date. */
function toDayNumber(iso: string): number | null {
  const m = ISO_DATE.exec(iso)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const ms = Date.UTC(y, mo - 1, d)
  const back = new Date(ms)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null
  return Math.round(ms / 86_400_000)
}

function fromDayNumber(n: number): string {
  const dt = new Date(n * 86_400_000)
  return fmt(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
}

export function isIsoDate(value: string): boolean {
  return toDayNumber(value) !== null
}

/** Adds calendar days (never 24h blocks), so DST days of 23 or 25 hours are safe. */
export function addDays(iso: string, days: number): string {
  const n = toDayNumber(iso)
  if (n === null) throw new RangeError(`Invalid ISO date: ${iso}`)
  return fromDayNumber(n + days)
}

/** Calendar days from a to b (b minus a). */
export function diffDays(a: string, b: string): number {
  const x = toDayNumber(a)
  const y = toDayNumber(b)
  if (x === null || y === null) throw new RangeError(`Invalid ISO date: ${x === null ? a : b}`)
  return y - x
}

/** Last calendar day of the month of `iso`. */
export function endOfMonth(iso: string): string {
  const n = toDayNumber(iso)
  if (n === null) throw new RangeError(`Invalid ISO date: ${iso}`)
  const dt = new Date(n * 86_400_000)
  return fmt(dt.getUTCFullYear(), dt.getUTCMonth() + 1, new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate())
}

/** Local calendar date of an instant. With a zone it is deterministic; without, the runtime's zone. */
export function localIsoDate(date: Date, zone?: DayZone): string {
  const t = date.getTime()
  if (Number.isNaN(t)) throw new RangeError('Invalid date')
  if (!zone) return fmt(date.getFullYear(), date.getMonth() + 1, date.getDate())
  if ('utcOffsetMinutes' in zone) {
    const shifted = new Date(t + zone.utcOffsetMinutes * 60_000)
    return fmt(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate())
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  return fmt(get('year'), get('month'), get('day'))
}

/** Offset sent to the API: minutes EAST of UTC (negative of getTimezoneOffset). */
export function utcOffsetMinutes(date: Date): number {
  return -date.getTimezoneOffset() || 0
}

/**
 * The calendar day a todo is scheduled for, or null when unscheduled. A full ISO datetime is
 * normalised by its first 10 chars only when they form a valid YYYY-MM-DD; anything else
 * (garbage, empty, impossible dates) counts as unscheduled so no garbage is ever compared.
 */
export function scheduledDay(todo: Pick<ClassifiableTodo, 'scheduled_for'>): string | null {
  const v = todo.scheduled_for
  if (typeof v !== 'string') return null
  if (v.length > 10 && v[10] !== 'T' && v[10] !== ' ') return null
  const day = v.slice(0, 10)
  return isIsoDate(day) ? day : null
}

export type TodayGroup = 'now' | 'overdue' | 'later'

/** The Today group of a todo, or null when it is not in Today. Precedence now > overdue > later. */
export function todayGroupOf(todo: ClassifiableTodo, today: string): TodayGroup | null {
  if (todo.status === 'in_progress') return 'now'
  if (todo.status !== 'pending') return null
  const date = scheduledDay(todo)
  if (!date) return null
  if (date < today) return 'overdue'
  if (date === today) return 'later'
  return null
}

/** Same rule as the API: a todo is in exactly one view. */
export function classifyTodo(todo: ClassifiableTodo, today: string): TodoBucket {
  if (todo.status === 'completed' || todo.status === 'cancelled') return 'logbook'
  if (todayGroupOf(todo, today)) return 'today'
  return scheduledDay(todo) ? 'upcoming' : 'someday'
}

export interface TodayGroups<T> {
  now: T[]
  overdue: T[]
  later: T[]
}

export function groupToday<T extends ClassifiableTodo>(items: readonly T[], today: string): TodayGroups<T> {
  const out: TodayGroups<T> = { now: [], overdue: [], later: [] }
  for (const item of items) {
    const g = todayGroupOf(item, today)
    if (g) out[g].push(item)
  }
  return out
}

export interface LogbookDay<T> {
  /** Local calendar day, YYYY-MM-DD. */
  day: string
  count: number
  items: T[]
}

/** Groups closed todos by the local day of closed_at, newest day first; input order kept within a day. */
export function groupLogbook<T extends ClassifiableTodo>(items: readonly T[], zone?: DayZone): LogbookDay<T>[] {
  const days = new Map<string, T[]>()
  for (const item of items) {
    if (!item.closed_at) continue
    const when = new Date(item.closed_at)
    if (Number.isNaN(when.getTime())) continue
    const day = localIsoDate(when, zone)
    const list = days.get(day)
    if (list) list.push(item)
    else days.set(day, [item])
  }
  return [...days.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([day, list]) => ({ day, count: list.length, items: list }))
}

export interface ScheduledDay<T> {
  date: string
  count: number
  items: T[]
}

function pendingOn<T extends ClassifiableTodo>(items: readonly T[], from: string, to: string): Map<string, T[]> {
  const byDate = new Map<string, T[]>()
  for (const item of items) {
    const d = scheduledDay(item)
    if (item.status !== 'pending' || !d || d < from || d > to) continue
    const list = byDate.get(d)
    if (list) list.push(item)
    else byDate.set(d, [item])
  }
  return byDate
}

export const STRIP_DAYS = 7

/** The 7 days after today, each with its pending todos (empty days included). */
export function weekStrip<T extends ClassifiableTodo>(today: string, items: readonly T[]): ScheduledDay<T>[] {
  const first = addDays(today, 1)
  const last = addDays(today, STRIP_DAYS)
  const byDate = pendingOn(items, first, last)
  return Array.from({ length: STRIP_DAYS }, (_, i) => {
    const date = addDays(today, i + 1)
    const list = byDate.get(date) ?? []
    return { date, count: list.length, items: list }
  })
}

/**
 * Rule: the days after the strip up to the end of the month that contains the strip's last day
 * (Oct 18: Oct 26..31; Dec 28: Jan 5..31). Todos beyond that appear only in the Upcoming total.
 * Only days that hold todos are returned, ascending.
 */
export function laterThisMonth<T extends ClassifiableTodo>(today: string, items: readonly T[]): ScheduledDay<T>[] {
  const stripEnd = addDays(today, STRIP_DAYS)
  const from = addDays(stripEnd, 1)
  const to = endOfMonth(stripEnd)
  if (from > to) return []
  return [...pendingOn(items, from, to).entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, list]) => ({ date, count: list.length, items: list }))
}
