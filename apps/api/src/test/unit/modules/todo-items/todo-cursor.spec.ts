import { CursorKeySpec, decodeCursor, encodeCursor } from '../../../../modules/todo-items/todo-cursor.js';
import { TodoDomainError } from '../../../../modules/todo-items/todo-errors.js';

/** Keyset cursor codec (ALY-145 D-09, AC-03): round trip, tampering, injection shapes, wrong bucket/sort. */
const ID = '123e4567-e89b-42d3-a456-426614174000';
const KEYS: CursorKeySpec[] = [
  { type: 'int', nullable: true },
  { type: 'uuid', nullable: false },
];
const b64 = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64url');
const cursorOf = (k: unknown[], b = 'today', s = 'manual') => b64({ b, s, k });
const decode = (raw: unknown, keys = KEYS, bucket = 'today', sort = 'manual') => decodeCursor(raw, bucket, sort, keys);

function expectInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TodoDomainError);
    expect((e as TodoDomainError).code).toBe('INVALID_CURSOR');
    expect((e as TodoDomainError).getStatus()).toBe(400);
    return;
  }
  throw new Error('expected INVALID_CURSOR');
}

describe('todo cursor codec', () => {
  it('round-trips every key type, including NULL', () => {
    const keys: CursorKeySpec[] = [
      { type: 'timestamp', nullable: true },
      { type: 'date', nullable: true },
      { type: 'text', nullable: false },
      { type: 'int', nullable: false },
      { type: 'uuid', nullable: false },
    ];
    for (const values of [
      ['2026-10-18T03:30:00.123Z', '2026-10-18', "O'Brien; --", 65536, ID],
      [null, null, '', -5, ID],
    ]) {
      expect(decode(encodeCursor('logbook', 'closed_at', values), keys, 'logbook', 'closed_at')).toEqual(values);
    }
  });

  it('is base64url and carries no user id', () => {
    const raw = encodeCursor('today', 'manual', [65536, ID]);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(raw, 'base64url').toString()).not.toMatch(/user/i);
  });

  it('rejects a cursor minted for another bucket or sort', () => {
    const raw = encodeCursor('today', 'manual', [1, ID]);
    expectInvalid(() => decode(raw, KEYS, 'upcoming', 'manual'));
    expectInvalid(() => decode(raw, KEYS, 'today', 'title'));
  });

  it.each([
    ['not a string', 42],
    ['undefined', undefined],
    ['empty', ''],
    ['padding and symbols', 'abc=+/'],
    ['too long', 'A'.repeat(1001)],
    ['plain text', b64('hello')],
    ['JSON array', b64([1, 2])],
    ['JSON null', b64('null')],
    ['wrong shape (no k)', b64({ b: 'today', s: 'manual' })],
    ['extra property', b64({ b: 'today', s: 'manual', k: [1, ID], user: 'user-a' })],
    ['k is not an array', b64({ b: 'today', s: 'manual', k: { 0: 1 } })],
    ['too few values', cursorOf([1])],
    ['too many values', cursorOf([1, ID, 3])],
    ['int as string', cursorOf(['1', ID])],
    ['float', cursorOf([1.5, ID])],
    ['int out of range', cursorOf([2 ** 40, ID])],
    ['array as value', cursorOf([[1], ID])],
    ['object as value', cursorOf([{ $gt: 1 }, ID])],
    ['uuid null', cursorOf([1, null])],
    ['uuid injection', cursorOf([1, `${ID}' OR '1'='1`])],
    ['uuid not a uuid', cursorOf([1, 'user-a'])],
    ['SQL in an int slot', cursorOf(["1; DROP TABLE todo_items;--", ID])],
  ])('rejects %s with INVALID_CURSOR', (_name, raw) => {
    expectInvalid(() => decode(raw));
  });

  it('rejects tampered base64 (every single-character change is valid or INVALID_CURSOR, never another error)', () => {
    const raw = encodeCursor('today', 'manual', [1, ID]);
    for (let i = 0; i < raw.length; i += 1) {
      const tampered = raw.slice(0, i) + (raw[i] === 'A' ? 'B' : 'A') + raw.slice(i + 1);
      try {
        decode(tampered);
      } catch (e) {
        expect((e as TodoDomainError).code).toBe('INVALID_CURSOR');
      }
    }
  });

  it('validates timestamps and dates as real values', () => {
    const ts: CursorKeySpec[] = [{ type: 'timestamp', nullable: false }];
    const date: CursorKeySpec[] = [{ type: 'date', nullable: false }];
    const at = (k: unknown[], keys: CursorKeySpec[]) => () => decode(b64({ b: 'today', s: 'manual', k }), keys);
    for (const bad of ['2026-02-30T00:00:00.000Z', '2026-10-18 03:30:00', '2026-10-18T25:00:00Z', '2026-10-18T03:30:00+02:00', "2026-10-18T03:30:00Z'; --", 1700000000]) {
      expectInvalid(at([bad], ts));
    }
    for (const bad of ['2026-02-30', '2026-10-18T00:00:00Z', '18/10/2026']) expectInvalid(at([bad], date));
    expect(at(['2026-10-18T03:30:00Z'], ts)).not.toThrow();
    expect(at(['2026-10-18'], date)).not.toThrow();
  });

  it('accepts injection-shaped TEXT only as an inert value (it is bound, never interpolated)', () => {
    const keys: CursorKeySpec[] = [{ type: 'text', nullable: false }];
    expect(decode(b64({ b: 'today', s: 'title', k: ["x'; DROP TABLE todo_items;--"] }), keys, 'today', 'title')).toEqual(["x'; DROP TABLE todo_items;--"]);
    expectInvalid(() => decode(b64({ b: 'today', s: 'title', k: ['a\u0000b'] }), keys, 'today', 'title'));
    expectInvalid(() => decode(b64({ b: 'today', s: 'title', k: ['x'.repeat(601)] }), keys, 'today', 'title'));
  });
});
