import { BadRequestException } from '@nestjs/common';
import { TodoDomainError } from './todo-errors.js';

/**
 * Date module of the todos (ALY-144 BR-03, BR-10, D-03, D-04, D-11, D-12).
 * `scheduled_for` is the single planning date: a calendar day `YYYY-MM-DD`, no time, no timezone. `due_date` is
 * the legacy timestamp: a `scheduledFor` write sets it to that day at 00:00:00Z; a legacy `dueDate` write is
 * stored VERBATIM (the v1 date never shifts) and `scheduled_for` is derived from it. Pure functions only; the
 * clock is passed in as a UTC day string.
 */

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const PAST_DATE_MESSAGE = 'Pick today or a later date';
/** The message the legacy `dueDate` path has always used; kept so v1 clients see no change. */
export const LEGACY_PAST_DUE_DATE_MESSAGE = 'Due date cannot be in the past. Please select today or a future date.';
export const DATE_CONFLICT_MESSAGE = 'scheduledFor and dueDate must be the same day; send only scheduledFor';

/** A real calendar date in `YYYY-MM-DD` form (2026-02-30 is not one). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = CALENDAR_DATE.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** UTC calendar day of an instant, `YYYY-MM-DD`. */
export function utcDay(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

function addDays(day: string, delta: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * DAY_MS));
}

/** `scheduledFor` written to the legacy column: that day at 00:00:00Z. */
export function dayToDueDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/**
 * Derives `scheduled_for` from a legacy `due_date` (D-04). The web app wrote local midnight and the MCP naive
 * UTC, so an instant that can be a local midnight (zero seconds, minutes 0, 15, 30 or 45: :15 is the midnight of
 * the +05:45 and +12:45 zones, which the literal D-04 list "0, 30, 45" missed) is moved 12 hours forward
 * and read as a UTC day: exact for offsets UTC-11:59 .. UTC+12:00 (UTC-12 maps one day late, documented). Any
 * other instant uses its UTC day. Mirrors the backfill SQL (20_backfill.post.sql).
 */
export function deriveScheduledFor(dueDate: Date | null | undefined): string | null {
  if (!dueDate || Number.isNaN(dueDate.getTime())) return null;
  const minutes = dueDate.getUTCMinutes();
  const canBeLocalMidnight =
    dueDate.getUTCSeconds() === 0 && dueDate.getUTCMilliseconds() === 0 && (minutes === 0 || minutes === 15 || minutes === 30 || minutes === 45);
  return utcDay(new Date(dueDate.getTime() + (canBeLocalMidnight ? 12 * HOUR_MS : 0)));
}

/** `scheduled_for` as stored: a DATE column comes back from Prisma as a Date at 00:00:00Z. */
export function dateColumnToDay(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? utcDay(value) : value.slice(0, 10);
}

/** Past-date rule: `day` is earlier than the UTC day minus one (the day of margin covers every timezone). */
export function isPastScheduledDay(day: string, todayUtc: string): boolean {
  return day < addDays(todayUtc, -1);
}

export interface TodoDateInput {
  scheduledFor?: string | null;
  dueDate?: string | null;
}

export interface StoredTodoDates {
  scheduled_for?: Date | string | null;
  due_date?: Date | string | null;
}

/** Column values to write; a key that is absent is left untouched. */
export interface TodoDateColumns {
  scheduled_for?: Date | null;
  due_date?: Date | null;
}

/** The day a stored row is planned for: `scheduled_for`, or derived from `due_date` for a row not backfilled yet. */
export function storedDay(stored: StoredTodoDates | null | undefined): string | null {
  if (!stored) return null;
  return (
    dateColumnToDay(stored.scheduled_for) ??
    deriveScheduledFor(stored.due_date === null || stored.due_date === undefined ? null : new Date(stored.due_date))
  );
}

/**
 * Resolves a create/update date write into column values (BR-03, AC-09, AC-10).
 * - nothing sent: no change (returns {});
 * - `null` through either field clears both columns; a conflicting pair is TODO_DATE_CONFLICT;
 * - `scheduledFor`: sets both columns (due_date at 00:00:00Z); `dueDate` only: stored verbatim, day derived;
 * - past-date rule (BR-10, D-12) only on create (`stored` is null) or when the day differs from the stored one;
 *   skipped when `todayUtc` is undefined.
 */
export function resolveDateWrite(
  input: TodoDateInput,
  stored: StoredTodoDates | null,
  todayUtc?: string,
): TodoDateColumns {
  const hasScheduled = input.scheduledFor !== undefined;
  const hasDue = input.dueDate !== undefined;
  if (!hasScheduled && !hasDue) return {};

  const dueInstant =
    typeof input.dueDate === 'string' ? new Date(input.dueDate) : input.dueDate === null ? null : undefined;
  if (dueInstant instanceof Date && Number.isNaN(dueInstant.getTime())) {
    throw new BadRequestException('dueDate is not a valid date');
  }
  const dueDay = dueInstant instanceof Date ? deriveScheduledFor(dueInstant) : null;

  if (hasScheduled && hasDue) {
    const sameDay = input.scheduledFor === null ? dueInstant === null : dueDay === input.scheduledFor;
    if (!sameDay) throw new TodoDomainError('TODO_DATE_CONFLICT', DATE_CONFLICT_MESSAGE);
  }

  // clear
  if ((hasScheduled && input.scheduledFor === null) || (!hasScheduled && dueInstant === null)) {
    return { scheduled_for: null, due_date: null };
  }

  const day = hasScheduled ? (input.scheduledFor as string) : (dueDay as string);
  const before = storedDay(stored);
  if (todayUtc !== undefined && day !== before && isPastScheduledDay(day, todayUtc)) {
    // a pure legacy dueDate write keeps the message v1 clients have always seen
    throw hasScheduled
      ? new TodoDomainError('TODO_DATE_IN_PAST', PAST_DATE_MESSAGE)
      : new BadRequestException(LEGACY_PAST_DUE_DATE_MESSAGE);
  }

  return {
    scheduled_for: dayToDueDate(day),
    due_date: hasDue ? (dueInstant as Date) : dayToDueDate(day),
  };
}

/**
 * v1-compatible read shape: every existing field keeps its name and type, `scheduled_for` is serialized as
 * `YYYY-MM-DD` (D-03) and `closed_at` / `position` come along as stored. A key the row does not carry is left alone.
 */
export function presentTodo<T extends Record<string, any>>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  if (row.scheduled_for instanceof Date) {
    return { ...row, scheduled_for: utcDay(row.scheduled_for) };
  }
  return row;
}
