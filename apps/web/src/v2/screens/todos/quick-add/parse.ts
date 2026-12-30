/**
 * Quick-add parser core (ALY-148.2).
 *
 * Pure, English-only and linear-time: the input is split once into
 * whitespace-separated words and scanned left to right. Every word costs O(1)
 * work plus a look-ahead window of at most `QUICK_ADD_MAX_WINDOW` words (used
 * by the date grammar of ALY-148.3). There are no backtracking regular
 * expressions: the only regexes are single-character class tests.
 *
 * Contract (BR-03): every character of the input ends up in the title, in a
 * recognised token (reported with its span) or stays literal in the title
 * (limits, repeated first-only tokens, dismissed tokens, invalid dates; the
 * literal ones that deserve an explanation are listed in `notes`). When
 * consuming tokens would leave a title with no letter or digit, nothing is
 * consumed. Returned strings are inert text: nothing is escaped or built into
 * HTML (AC-07).
 *
 * Dates (ALY-148.3, D-02) come from `matchDate` in `dates.ts`, whose contract is
 * the `DateMatch` type below.
 */

import { matchDate } from './dates';

/** The caller limits the input to this many characters (input maxLength + counter, no truncation). */
export const QUICK_ADD_MAX_INPUT = 500;
/** The API's title limit: the caller blocks a longer title. */
export const QUICK_ADD_MAX_TITLE = 200;
/** Client limits, stricter than the API's 20 tags and 50 characters on purpose. */
export const QUICK_ADD_MAX_TAGS = 10;
export const QUICK_ADD_MAX_TAG_LENGTH = 30;
/** Widest multi-word token (a date such as "next fri" or "in 3 days"). */
export const QUICK_ADD_MAX_WINDOW = 4;

export type QuickAddPriority = 'urgent' | 'high' | 'medium' | 'low';
export type QuickAddTokenKind = 'date' | 'priority' | 'tag' | 'spec' | 'someday';

export interface QuickAddToken {
  /** Stable dismissal key: `kind:lowercased raw:nth occurrence` (nth is 1-based). */
  key: string;
  kind: QuickAddTokenKind;
  /** Span in the input, trailing punctuation excluded: `text.slice(start, end) === raw`. */
  start: number;
  end: number;
  raw: string;
  /** Normalised value: ISO date, priority name, tag as typed, upper-case spec key, or `someday`. */
  value: string;
}

export type QuickAddNoteReason = 'tag-too-long' | 'too-many-tags' | 'invalid-date' | 'out-of-range-date';

/** A span that was recognised but stays literal in the title. */
export interface QuickAddNote {
  start: number;
  end: number;
  raw: string;
  reason: QuickAddNoteReason;
}

export interface QuickAddResult {
  title: string;
  scheduledFor?: string;
  priority?: QuickAddPriority;
  tags: string[];
  specKey?: string;
  /** True when a `someday` token was consumed (scheduledFor stays undefined). */
  someday: boolean;
  tokens: QuickAddToken[];
  notes: QuickAddNote[];
}

export interface QuickAddOptions {
  /** Local calendar date, `YYYY-MM-DD`; used by the date grammar. */
  today: string;
  /** Token keys the user dismissed: their words stay in the title. */
  dismissed?: ReadonlySet<string> | readonly string[];
}

/** A whitespace-separated word. `text.slice(0, coreLength)` is the word without trailing punctuation. */
export interface QuickAddWord {
  start: number;
  end: number;
  text: string;
  coreLength: number;
}

/**
 * Result of the date grammar at word `i` (`matchDate` in `dates.ts`). `wordCount`
 * is 1..4 and covers the words from `i`; the last word counts without its
 * trailing punctuation. Contract: O(window), no backtracking regexes; no word of
 * a match starts with `!`, `#` or `@`; non-last words have no trailing
 * punctuation (`coreLength === text.length`); the matcher lowercases itself;
 * `wordCount` must fit the remaining words (a violation throws in dev and test,
 * and is clamped in production).
 */
export type DateMatch =
  | { type: 'date'; wordCount: number; scheduledFor: string }
  | { type: 'someday'; wordCount: number }
  | { type: 'invalid'; wordCount: number; reason: 'invalid-date' | 'out-of-range-date' };

export function isQuickAddTitleTooLong(title: string): boolean {
  return title.length > QUICK_ADD_MAX_TITLE;
}

export function isQuickAddInputTooLong(text: string): boolean {
  return text.length > QUICK_ADD_MAX_INPUT;
}

const PRIORITIES: Readonly<Record<string, QuickAddPriority>> = {
  urgent: 'urgent',
  high: 'high',
  medium: 'medium',
  low: 'low',
  '1': 'urgent',
  '2': 'high',
  '3': 'medium',
  '4': 'low',
};

const TRAILING_PUNCTUATION = '.,;:!?)]}>"\'…。、！？，；：”’»';
const TAG_CHAR = /[\p{L}\p{N}\p{M}_-]/u;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function isSpaceCode(c: number): boolean {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function isPunctuation(ch: string): boolean {
  return ch !== '' && TRAILING_PUNCTUATION.includes(ch);
}

function splitWords(text: string): QuickAddWord[] {
  const words: QuickAddWord[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && isSpaceCode(text.charCodeAt(i))) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isSpaceCode(text.charCodeAt(i))) i++;
    let core = i;
    while (core > start && isPunctuation(text[core - 1])) core--;
    words.push({ start, end: i, text: text.slice(start, i), coreLength: core - start });
  }
  return words;
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** `[A-Z][A-Z0-9]{1,9}-\d{1,6}` (any case) as a manual scan; returns the upper-cased key or null. */
function parseSpecKey(body: string): string | null {
  const n = body.length;
  if (n < 4 || n > 17 || !isAsciiLetter(body.charCodeAt(0))) return null;
  let i = 1;
  while (i < n) {
    const c = body.charCodeAt(i);
    if (isAsciiLetter(c) || isAsciiDigit(c)) i++;
    else break;
  }
  const prefixLength = i;
  if (prefixLength < 2 || prefixLength > 10 || body[i] !== '-') return null;
  const digits = n - (i + 1);
  if (digits < 1 || digits > 6) return null;
  for (let j = i + 1; j < n; j++) {
    if (!isAsciiDigit(body.charCodeAt(j))) return null;
  }
  return body.toUpperCase();
}

type TagCheck = { ok: true; name: string } | { ok: false; tooLong: boolean } | null;

function checkTag(body: string): TagCheck {
  if (body.length === 0) return null;
  let length = 0;
  for (const ch of body) {
    if (!TAG_CHAR.test(ch)) return null;
    length++;
  }
  if (length > QUICK_ADD_MAX_TAG_LENGTH) return { ok: false, tooLong: true };
  return { ok: true, name: body };
}

function collapseWhitespace(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    if (isSpaceCode(text.charCodeAt(i))) {
      pendingSpace = out.length > 0;
    } else {
      if (pendingSpace) out += ' ';
      pendingSpace = false;
      out += text[i];
    }
  }
  return out;
}

function trimTrailingSpace(piece: string): string {
  let cut = piece.length;
  while (cut > 0 && isSpaceCode(piece.charCodeAt(cut - 1))) cut--;
  return cut === piece.length ? piece : piece.slice(0, cut);
}

/** Builds the title from pieces joined once; never reads back from a growing string (keeps it linear). */
function buildTitle(text: string, tokens: readonly QuickAddToken[]): string {
  const pieces: string[] = [];
  let pos = 0;
  for (const token of tokens) {
    if (token.start > pos) pieces.push(text.slice(pos, token.start));
    pos = token.end;
    // Punctuation right after a removed token stays, glued to the text before it.
    if (isPunctuation(text[pos] ?? '')) {
      while (pieces.length > 0) {
        const trimmed = trimTrailingSpace(pieces[pieces.length - 1]);
        if (trimmed === '') pieces.pop();
        else {
          pieces[pieces.length - 1] = trimmed;
          break;
        }
      }
    }
  }
  pieces.push(text.slice(pos));
  return collapseWhitespace(pieces.join(''));
}

export function parseQuickAdd(text: string, options: QuickAddOptions): QuickAddResult {
  const dismissed = options.dismissed instanceof Set ? options.dismissed : new Set(options.dismissed ?? []);
  const words = splitWords(text);
  const tokens: QuickAddToken[] = [];
  const notes: QuickAddNote[] = [];
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const occurrences = new Map<string, number>();
  let scheduledFor: string | undefined;
  let priority: QuickAddPriority | undefined;
  let specKey: string | undefined;
  let dateTaken = false;

  const keyFor = (kind: QuickAddTokenKind, raw: string): string => {
    const base = `${kind}:${raw.toLowerCase()}`;
    const nth = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, nth);
    return `${base}:${nth}`;
  };

  let i = 0;
  while (i < words.length) {
    const word = words[i];
    const first = word.text[0];
    const core = word.text.slice(0, word.coreLength);

    if (first === '!' || first === '#' || first === '@') {
      i++;
      const body = core.slice(1);
      if (first === '!') {
        const name = body.toLowerCase();
        const value = Object.hasOwn(PRIORITIES, name) ? PRIORITIES[name] : undefined;
        if (value === undefined) continue;
        const key = keyFor('priority', core);
        if (dismissed.has(key) || priority !== undefined) continue;
        priority = value;
        tokens.push({ key, kind: 'priority', start: word.start, end: word.start + core.length, raw: core, value });
      } else if (first === '@') {
        const value = parseSpecKey(body);
        if (value === null) continue;
        const key = keyFor('spec', core);
        if (dismissed.has(key) || specKey !== undefined) continue;
        specKey = value;
        tokens.push({ key, kind: 'spec', start: word.start, end: word.start + core.length, raw: core, value });
      } else {
        const check = checkTag(body);
        if (check === null) continue;
        const end = word.start + core.length;
        if (!check.ok) {
          notes.push({ start: word.start, end, raw: core, reason: 'tag-too-long' });
          continue;
        }
        const key = keyFor('tag', core);
        if (dismissed.has(key)) continue;
        const folded = check.name.toLowerCase();
        if (!seenTags.has(folded)) {
          if (tags.length >= QUICK_ADD_MAX_TAGS) {
            notes.push({ start: word.start, end, raw: core, reason: 'too-many-tags' });
            continue;
          }
          seenTags.add(folded);
          tags.push(check.name);
        }
        tokens.push({ key, kind: 'tag', start: word.start, end, raw: core, value: check.name });
      }
      continue;
    }

    const match = matchDate(words, i, options.today);
    if (match === null) {
      i++;
      continue;
    }
    if (import.meta.env.DEV && (match.wordCount < 1 || match.wordCount > QUICK_ADD_MAX_WINDOW || match.wordCount > words.length - i)) {
      throw new Error(`matchDate returned an invalid wordCount (${match.wordCount})`);
    }
    const count = Math.min(Math.max(match.wordCount, 1), QUICK_ADD_MAX_WINDOW, words.length - i);
    const last = words[i + count - 1];
    const start = word.start;
    const end = last.start + last.coreLength;
    const raw = text.slice(start, end);
    i += count;
    if (match.type === 'invalid') {
      notes.push({ start, end, raw, reason: match.reason });
      continue;
    }
    const kind: QuickAddTokenKind = match.type;
    const key = keyFor(kind, raw);
    if (dismissed.has(key) || dateTaken) continue;
    dateTaken = true;
    if (match.type === 'date') scheduledFor = match.scheduledFor;
    tokens.push({ key, kind, start, end, raw, value: match.type === 'date' ? match.scheduledFor : 'someday' });
  }

  const title = buildTitle(text, tokens);
  if (tokens.length > 0 && !HAS_LETTER_OR_DIGIT.test(title)) {
    // BR-03: consuming tokens would leave nothing to title; consume nothing.
    return { title: text, tags: [], someday: false, tokens: [], notes };
  }

  const result: QuickAddResult = { title, tags, someday: tokens.some((t) => t.kind === 'someday'), tokens, notes };
  if (scheduledFor !== undefined) result.scheduledFor = scheduledFor;
  if (priority !== undefined) result.priority = priority;
  if (specKey !== undefined) result.specKey = specKey;
  return result;
}
