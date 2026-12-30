import {
  dayToDueDate,
  deriveScheduledFor,
  isCalendarDate,
  isPastScheduledDay,
  presentTodo,
  resolveDateWrite,
  storedDay,
  utcDay,
} from '../../../../modules/todo-items/todo-dates.js';

describe('todo-dates (ALY-144.4)', () => {
  describe('deriveScheduledFor (AC-08, D-04)', () => {
    it.each([
      ['2026-10-20T00:00:00Z', '2026-10-20', 'UTC midnight'],
      ['2026-10-19T22:00:00Z', '2026-10-20', 'UTC+2 midnight'],
      ['2026-10-20T03:00:00Z', '2026-10-20', 'UTC-3 midnight'],
      ['2026-10-19T12:00:00Z', '2026-10-20', 'UTC+12 midnight'],
      ['2026-10-20T12:00:00Z', '2026-10-21', 'UTC-12 midnight (documented limitation)'],
      ['2026-10-20T15:07:00Z', '2026-10-20', 'not a midnight: UTC day'],
      ['2026-10-19T18:30:00Z', '2026-10-20', 'UTC+5:30 midnight'],
      ['2026-10-19T18:15:00Z', '2026-10-20', 'UTC+5:45 midnight'],
      ['2026-10-20T11:59:00Z', '2026-10-20', 'minute 59 is not a midnight candidate: UTC day'],
      ['2026-10-20T00:00:30Z', '2026-10-20', 'seconds set: UTC day'],
      ['2026-10-20T23:59:59.999Z', '2026-10-20', 'end of the UTC day'],
      ['2026-10-20T00:00:00.500Z', '2026-10-20', 'milliseconds set: UTC day'],
      ['2026-12-31T20:00:00Z', '2027-01-01', 'year rollover through the +12h rule'],
    ])('%s -> %s (%s)', (iso, expected) => {
      expect(deriveScheduledFor(new Date(iso))).toBe(expected);
    });

    it('maps null, undefined and an invalid date to null', () => {
      expect(deriveScheduledFor(null)).toBeNull();
      expect(deriveScheduledFor(undefined)).toBeNull();
      expect(deriveScheduledFor(new Date('nope'))).toBeNull();
    });
  });

  describe('calendar dates and the UTC clock', () => {
    it('accepts real calendar dates only', () => {
      expect(isCalendarDate('2026-10-20')).toBe(true);
      expect(isCalendarDate('2028-02-29')).toBe(true);
      for (const bad of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-00-10', '2026-10-20T00:00:00Z', '20261020', '', ' 2026-10-20', null, 5, {}]) {
        expect(isCalendarDate(bad)).toBe(false);
      }
    });

    it('utcDay and dayToDueDate round trip', () => {
      expect(utcDay(new Date('2026-10-18T23:59:59Z'))).toBe('2026-10-18');
      expect(dayToDueDate('2026-10-20').toISOString()).toBe('2026-10-20T00:00:00.000Z');
    });

    it('rejects a day only when it is earlier than the UTC day minus one (AC-10)', () => {
      expect(isPastScheduledDay('2026-10-17', '2026-10-18')).toBe(false);
      expect(isPastScheduledDay('2026-10-16', '2026-10-18')).toBe(true);
      expect(isPastScheduledDay('2026-10-18', '2026-10-18')).toBe(false);
      expect(isPastScheduledDay('2026-12-31', '2027-01-01')).toBe(false);
      expect(isPastScheduledDay('2026-12-30', '2027-01-01')).toBe(true);
    });
  });

  describe('resolveDateWrite', () => {
    const TODAY = '2026-10-18';

    it('writes nothing when no date field is sent', () => {
      expect(resolveDateWrite({}, null, TODAY)).toEqual({});
      expect(resolveDateWrite({ scheduledFor: undefined, dueDate: undefined }, { due_date: new Date('2020-01-01') }, TODAY)).toEqual({});
    });

    it('scheduledFor sets scheduled_for and due_date at 00:00:00Z of that day (AC-09)', () => {
      expect(resolveDateWrite({ scheduledFor: '2026-10-20' }, null, TODAY)).toEqual({
        scheduled_for: new Date('2026-10-20T00:00:00.000Z'),
        due_date: new Date('2026-10-20T00:00:00.000Z'),
      });
    });

    it('legacy dueDate is stored verbatim and scheduled_for is derived (AC-09 round trip)', () => {
      const out = resolveDateWrite({ dueDate: '2026-10-20T03:00:00.000Z' }, null, TODAY);
      expect(out.due_date).toEqual(new Date('2026-10-20T03:00:00.000Z'));
      expect(out.scheduled_for).toEqual(new Date('2026-10-20T00:00:00.000Z'));
    });

    it('null through either field clears both', () => {
      expect(resolveDateWrite({ scheduledFor: null }, { scheduled_for: new Date('2026-10-20') }, TODAY)).toEqual({ scheduled_for: null, due_date: null });
      expect(resolveDateWrite({ dueDate: null }, { due_date: new Date('2026-10-20T00:00:00Z') }, TODAY)).toEqual({ scheduled_for: null, due_date: null });
      expect(resolveDateWrite({ scheduledFor: null, dueDate: null }, null, TODAY)).toEqual({ scheduled_for: null, due_date: null });
    });

    it('both sent and agreeing keeps dueDate verbatim', () => {
      const out = resolveDateWrite({ scheduledFor: '2026-10-20', dueDate: '2026-10-20T03:00:00.000Z' }, null, TODAY);
      expect(out.due_date).toEqual(new Date('2026-10-20T03:00:00.000Z'));
      expect(out.scheduled_for).toEqual(new Date('2026-10-20T00:00:00.000Z'));
    });

    it.each([
      [{ scheduledFor: '2026-10-21', dueDate: '2026-10-20T03:00:00.000Z' }],
      [{ scheduledFor: null, dueDate: '2026-10-20T03:00:00.000Z' }],
      [{ scheduledFor: '2026-10-20', dueDate: null }],
    ])('both sent and disagreeing is TODO_DATE_CONFLICT %j', (input) => {
      expect(() => resolveDateWrite(input, null, TODAY)).toThrow(
        expect.objectContaining({
          code: 'TODO_DATE_CONFLICT',
          message: 'scheduledFor and dueDate must be the same day; send only scheduledFor',
        }),
      );
    });

    describe('past-date rule with the clock pinned to 2026-10-18 (AC-10, BR-10, D-12)', () => {
      it('create accepts 2026-10-17 and rejects 2026-10-16', () => {
        expect(() => resolveDateWrite({ scheduledFor: '2026-10-17' }, null, TODAY)).not.toThrow();
        expect(() => resolveDateWrite({ scheduledFor: '2026-10-16' }, null, TODAY)).toThrow(
          expect.objectContaining({ code: 'TODO_DATE_IN_PAST', message: 'Pick today or a later date' }),
        );
      });

      it('an overdue todo patched without a date, or with its unchanged date, is accepted', () => {
        const stored = { scheduled_for: new Date('2026-09-01T00:00:00Z'), due_date: new Date('2026-09-01T00:00:00Z') };
        expect(resolveDateWrite({}, stored, TODAY)).toEqual({});
        expect(() => resolveDateWrite({ scheduledFor: '2026-09-01' }, stored, TODAY)).not.toThrow();
        expect(() => resolveDateWrite({ dueDate: '2026-09-01T00:00:00.000Z' }, stored, TODAY)).not.toThrow();
      });

      it('a changed date to a rejected day is rejected, to an accepted day is not', () => {
        const stored = { scheduled_for: new Date('2026-09-01T00:00:00Z'), due_date: new Date('2026-09-01T00:00:00Z') };
        expect(() => resolveDateWrite({ scheduledFor: '2026-09-02' }, stored, TODAY)).toThrow(expect.objectContaining({ code: 'TODO_DATE_IN_PAST' }));
        expect(() => resolveDateWrite({ scheduledFor: '2026-10-18' }, stored, TODAY)).not.toThrow();
      });

      it('compares against the derived day for a row that is not backfilled yet', () => {
        const legacyRow = { scheduled_for: null, due_date: new Date('2026-09-01T00:00:00Z') };
        expect(storedDay(legacyRow)).toBe('2026-09-01');
        expect(() => resolveDateWrite({ scheduledFor: '2026-09-01' }, legacyRow, TODAY)).not.toThrow();
      });

      it('the legacy dueDate path keeps its historical message', () => {
        expect(() => resolveDateWrite({ dueDate: '2026-10-01T00:00:00.000Z' }, null, TODAY)).toThrow(
          expect.objectContaining({ message: 'Due date cannot be in the past. Please select today or a future date.' }),
        );
      });

      it('clearing a date is never a past-date error', () => {
        expect(() => resolveDateWrite({ scheduledFor: null }, { scheduled_for: new Date('2020-01-01') }, TODAY)).not.toThrow();
      });
    });

    it('skips the past-date rule without a clock day', () => {
      expect(() => resolveDateWrite({ scheduledFor: '2001-01-01' }, null)).not.toThrow();
    });
  });

  describe('presentTodo', () => {
    it('serializes scheduled_for as YYYY-MM-DD and leaves every other field as it was', () => {
      const row = { id: 'a', due_date: new Date('2026-10-20T03:00:00Z'), scheduled_for: new Date('2026-10-20T00:00:00Z'), closed_at: null, position: 65536 };
      expect(presentTodo(row)).toEqual({ ...row, scheduled_for: '2026-10-20' });
    });

    it('keeps null scheduled_for and rows that do not carry the key', () => {
      expect(presentTodo({ id: 'a', scheduled_for: null })).toEqual({ id: 'a', scheduled_for: null });
      expect(presentTodo({ id: 'a' })).toEqual({ id: 'a' });
    });
  });
});
