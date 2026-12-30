/**
 * Quick-add date grammar (ALY-148.3, D-02).
 *
 * English only, case-insensitive, O(window) per call and free of regular
 * expressions: every word is read with character-code scans. The calendar is
 * proleptic Gregorian and computed on UTC epoch days, so local time zones and
 * DST never matter. Grammar, relative to `today` (a Sunday is 2026-10-18):
 *   today | tomorrow | someday
 *   <weekday> | <wkd>          next occurrence AFTER today, never today itself
 *   next week                  the next Monday strictly after today
 *   next <weekday>             that weekday in the next ISO week
 *   in N day(s) | week(s)      N 1..365 days, 1..52 weeks
 *   D <month> | <month> D      D with an optional st/nd/rd/th; this year, or next
 *                              year when the month/day is before today
 *   YYYY-MM-DD                 any valid date, including past ones
 * `mar`, `may` and `sep` are months only next to a day number; a weekday
 * followed by a day number ("sun 5") is not a weekday. Invalid calendar dates
 * and out-of-range counts return an `invalid` match (the text stays literal).
 */
import type { DateMatch, QuickAddWord } from './parse';

/** No word of the grammar is longer: longer words are rejected without any scan. */
const MAX_WORD_LENGTH = 12;
const MAX_YEAR = 9999;

/** Monday = 0 .. Sunday = 6. */
const WEEKDAYS: ReadonlyMap<string, number> = new Map([
  ['monday', 0], ['mon', 0],
  ['tuesday', 1], ['tue', 1],
  ['wednesday', 2], ['wed', 2],
  ['thursday', 3], ['thu', 3],
  ['friday', 4], ['fri', 4],
  ['saturday', 5], ['sat', 5],
  ['sunday', 6], ['sun', 6],
]);

const MONTHS: ReadonlyMap<string, number> = new Map([
  ['january', 1], ['jan', 1],
  ['february', 2], ['feb', 2],
  ['march', 3], ['mar', 3],
  ['april', 4], ['apr', 4],
  ['may', 5],
  ['june', 6], ['jun', 6],
  ['july', 7], ['jul', 7],
  ['august', 8], ['aug', 8],
  ['september', 9], ['sept', 9], ['sep', 9],
  ['october', 10], ['oct', 10],
  ['november', 11], ['nov', 11],
  ['december', 12], ['dec', 12],
]);

const ORDINAL_SUFFIXES: ReadonlySet<string> = new Set(['st', 'nd', 'rd', 'th']);
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

interface Civil {
  y: number;
  m: number;
  d: number;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeapYear(y) ? 29 : DAYS_IN_MONTH[m - 1];
}

function isValidCivil(y: number, m: number, d: number): boolean {
  return y >= 1 && y <= MAX_YEAR && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

/** Days since 1970-01-01 of a valid civil date (Hinnant's algorithm, UTC). */
function toEpochDay(y: number, m: number, d: number): number {
  const year = m <= 2 ? y - 1 : y;
  const era = Math.floor(year / 400);
  const yoe = year - era * 400;
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function fromEpochDay(days: number): Civil {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

/** Monday = 0 .. Sunday = 6 (1970-01-01 was a Thursday). */
function weekdayOf(epochDay: number): number {
  return (((epochDay + 3) % 7) + 7) % 7;
}

function pad(value: number, width: number): string {
  const text = String(value);
  return text.length >= width ? text : '0'.repeat(width - text.length) + text;
}

function formatIso(y: number, m: number, d: number): string {
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
}

/** Epoch day to ISO text, or null when the year leaves 1..9999. */
function isoFromEpochDay(days: number): string | null {
  const { y, m, d } = fromEpochDay(days);
  return y < 1 || y > MAX_YEAR ? null : formatIso(y, m, d);
}

/** `YYYY-MM-DD` shape only (no calendar validation); null otherwise. */
function parseIsoShape(text: string): Civil | null {
  if (text.length !== 10 || text.charCodeAt(4) !== 45 || text.charCodeAt(7) !== 45) return null;
  for (let i = 0; i < 10; i++) {
    if (i !== 4 && i !== 7 && !isDigit(text.charCodeAt(i))) return null;
  }
  return { y: Number(text.slice(0, 4)), m: Number(text.slice(5, 7)), d: Number(text.slice(8, 10)) };
}

/** Lower-cased word `offset` after `i`, or null when it is missing, too long or starts with `!`, `#`, `@`. */
function part(words: readonly QuickAddWord[], i: number, offset: number, last: boolean): string | null {
  const word = words[i + offset];
  if (word === undefined) return null;
  const first = word.text.charCodeAt(0);
  if (first === 33 || first === 35 || first === 64) return null;
  if (!last && word.coreLength !== word.text.length) return null;
  const length = last ? word.coreLength : word.text.length;
  if (length === 0 || length > MAX_WORD_LENGTH) return null;
  return (last ? word.text.slice(0, length) : word.text).toLowerCase();
}

/** `5`, `15`, `3rd`, `22nd`: one or two digits and an optional ordinal suffix. Range is checked later. */
function parseDayNumber(text: string | null): number | null {
  if (text === null || text.length === 0 || text.length > 4) return null;
  let digits = 0;
  while (digits < text.length && isDigit(text.charCodeAt(digits))) digits++;
  if (digits < 1 || digits > 2) return null;
  if (digits < text.length && !ORDINAL_SUFFIXES.has(text.slice(digits))) return null;
  return Number(text.slice(0, digits));
}

/** Plain digit run (no sign, no suffix) as a number; 7+ digits saturate to a large out-of-range value. */
function parseCount(text: string | null): number | null {
  if (text === null || text.length === 0) return null;
  for (let i = 0; i < text.length; i++) {
    if (!isDigit(text.charCodeAt(i))) return null;
  }
  return text.length > 6 ? Number.MAX_SAFE_INTEGER : Number(text);
}

function dateResult(wordCount: number, iso: string | null): DateMatch {
  return iso === null
    ? { type: 'invalid', wordCount, reason: 'out-of-range-date' }
    : { type: 'date', wordCount, scheduledFor: iso };
}

function monthDay(today: Civil, month: number, day: number, wordCount: number): DateMatch {
  // Year: this year, or the next one when the month/day is before today (equal stays).
  const before = month < today.m || (month === today.m && day < today.d);
  const year = before ? today.y + 1 : today.y;
  if (!isValidCivil(year, month, day)) return { type: 'invalid', wordCount, reason: 'invalid-date' };
  return { type: 'date', wordCount, scheduledFor: formatIso(year, month, day) };
}

function relative(todayDay: number, offsetDays: number, wordCount: number): DateMatch {
  return dateResult(wordCount, isoFromEpochDay(todayDay + offsetDays));
}

/**
 * Date grammar at word `i` (ALY-148.3). Returns null when no date starts there.
 * Obeys the `DateMatch` contract documented in `parse.ts`.
 */
export function matchDate(words: readonly QuickAddWord[], i: number, todayIso: string): DateMatch | null {
  const first = part(words, i, 0, true);
  if (first === null) return null;
  const today = parseIsoShape(todayIso);
  if (today === null || !isValidCivil(today.y, today.m, today.d)) return null;
  const todayDay = toEpochDay(today.y, today.m, today.d);
  const todayWeekday = weekdayOf(todayDay);

  if (first === 'today') return relative(todayDay, 0, 1);
  if (first === 'tomorrow') return relative(todayDay, 1, 1);
  if (first === 'someday') return { type: 'someday', wordCount: 1 };

  const weekday = WEEKDAYS.get(first);
  if (weekday !== undefined) {
    // "sun 5" is not a weekday: the day number belongs to a date.
    if (parseDayNumber(part(words, i, 1, true)) !== null) return null;
    return relative(todayDay, ((weekday - todayWeekday + 6) % 7) + 1, 1);
  }

  const iso = parseIsoShape(first);
  if (iso !== null) {
    if (!isValidCivil(iso.y, iso.m, iso.d)) return { type: 'invalid', wordCount: 1, reason: 'invalid-date' };
    return { type: 'date', wordCount: 1, scheduledFor: formatIso(iso.y, iso.m, iso.d) };
  }

  // Multi-word forms: the first word must be clean (no trailing punctuation).
  const head = part(words, i, 0, false);
  if (head === null) return null;

  if (head === 'next') {
    const second = part(words, i, 1, true);
    if (second === 'week') return relative(todayDay, 7 - todayWeekday, 2);
    const target = second === null ? undefined : WEEKDAYS.get(second);
    return target === undefined ? null : relative(todayDay, 7 - todayWeekday + target, 2);
  }

  if (head === 'in') {
    const count = parseCount(part(words, i, 1, false));
    const unit = part(words, i, 2, true);
    if (count === null || unit === null) return null;
    const perUnit = unit === 'day' || unit === 'days' ? 1 : unit === 'week' || unit === 'weeks' ? 7 : 0;
    if (perUnit === 0) return null;
    const max = perUnit === 1 ? 365 : 52;
    if (count < 1 || count > max) return { type: 'invalid', wordCount: 3, reason: 'out-of-range-date' };
    return relative(todayDay, count * perUnit, 3);
  }

  const month = MONTHS.get(head);
  if (month !== undefined) {
    const day = parseDayNumber(part(words, i, 1, true));
    return day === null ? null : monthDay(today, month, day, 2);
  }

  const dayFirst = parseDayNumber(head);
  if (dayFirst !== null) {
    const second = part(words, i, 1, true);
    const monthSecond = second === null ? undefined : MONTHS.get(second);
    return monthSecond === undefined ? null : monthDay(today, monthSecond, dayFirst, 2);
  }
  return null;
}
