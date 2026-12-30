import { TodoDomainError } from './todo-errors.js';
import { isCalendarDate } from './todo-dates.js';

/**
 * Keyset cursor of the todo views (ALY-145 D-09). A cursor is base64url JSON `{ b, s, k }`: the bucket, the sort
 * and the last row's sort tuple. It carries no user id (it only means something with the token), every value is
 * type-validated against the key list of that bucket and sort, and the values are only ever bound as parameters.
 * A cursor minted for another bucket or sort is rejected like any malformed one.
 */
export type CursorKeyType = 'uuid' | 'int' | 'timestamp' | 'date' | 'text';

export interface CursorKeySpec {
  type: CursorKeyType;
  nullable: boolean;
}

export type CursorValue = string | number | null;

export const INVALID_CURSOR_MESSAGE = 'The cursor is not valid. Request the first page again without a cursor.';

const MAX_CURSOR_LENGTH = 2048;
const MAX_TEXT_LENGTH = 600;
const INT_MAX = 2_147_483_647;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const invalid = (): TodoDomainError => new TodoDomainError('INVALID_CURSOR', INVALID_CURSOR_MESSAGE);

function validValue(spec: CursorKeySpec, value: unknown): value is CursorValue {
  if (value === null) return spec.nullable;
  switch (spec.type) {
    case 'uuid':
      return typeof value === 'string' && UUID.test(value);
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= INT_MAX;
    case 'date':
      return isCalendarDate(value);
    case 'timestamp': {
      if (typeof value !== 'string') return false;
      const m = TIMESTAMP.exec(value);
      return !!m && isCalendarDate(m[1]) && +m[2] < 24 && +m[3] < 60 && +m[4] < 60;
    }
    case 'text':
      return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH && !value.includes('\u0000');
  }
}

export function encodeCursor(bucket: string, sort: string, values: CursorValue[]): string {
  return Buffer.from(JSON.stringify({ b: bucket, s: sort, k: values }), 'utf8').toString('base64url');
}

/** Decodes and validates; any problem is INVALID_CURSOR (400). Returns the tuple, one value per key. */
export function decodeCursor(raw: unknown, bucket: string, sort: string, keys: readonly CursorKeySpec[]): CursorValue[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !BASE64URL.test(raw)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
  const { b, s, k, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || b !== bucket || s !== sort) throw invalid();
  if (!Array.isArray(k) || k.length !== keys.length) throw invalid();
  k.forEach((value, i) => {
    if (!validValue(keys[i], value)) throw invalid();
  });
  return k as CursorValue[];
}
