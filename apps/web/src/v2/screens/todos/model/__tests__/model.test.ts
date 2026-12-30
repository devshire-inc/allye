// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addDays,
  classifyTodo,
  diffDays,
  groupLogbook,
  groupToday,
  laterThisMonth,
  localIsoDate,
  scheduledDay,
  todayGroupOf,
  utcOffsetMinutes,
  weekStrip,
  type ClassifiableTodo,
} from '../classify'
import {
  categoryLabel,
  priorityRank,
  PRIORITY_LABEL,
  TODO_CATEGORIES,
  TODO_PRIORITIES,
} from '../constants'
import { checklistProgressLabel, dayLabel, formatShortDate, overdueLabel } from '../labels'
import * as classifyModule from '../classify'
import * as labelsModule from '../labels'

const TODAY = '2026-10-18'

interface T extends ClassifiableTodo {
  id: string
  title?: string
}
const t = (id: string, status: T['status'], scheduled_for?: string | null, closed_at?: string | null): T => ({
  id,
  status,
  scheduled_for,
  closed_at,
})

const MIXED: T[] = [
  t('now-old', 'in_progress', '2026-10-01'),
  t('now-future', 'in_progress', '2026-12-01'),
  t('now-null', 'in_progress', null),
  t('over-3', 'pending', '2026-10-15'),
  t('over-1', 'pending', '2026-10-17'),
  t('later-1', 'pending', '2026-10-18'),
  t('up-1', 'pending', '2026-10-19'),
  t('up-7', 'pending', '2026-10-25'),
  t('up-8', 'pending', '2026-10-26'),
  t('up-31', 'pending', '2026-10-31'),
  t('up-nov', 'pending', '2026-11-02'),
  t('some-1', 'pending', null),
  t('some-2', 'pending'),
  t('done-1', 'completed', '2026-10-10', '2026-10-18T02:30:00Z'),
  t('canc-1', 'cancelled', null, '2026-10-18T12:00:00Z'),
  t('done-2', 'completed', '2026-10-18', '2026-10-17T20:00:00Z'),
]

describe('classifyTodo', () => {
  const expected: Record<string, string> = {
    'now-old': 'today',
    'now-future': 'today',
    'now-null': 'today',
    'over-3': 'today',
    'over-1': 'today',
    'later-1': 'today',
    'up-1': 'upcoming',
    'up-7': 'upcoming',
    'up-8': 'upcoming',
    'up-31': 'upcoming',
    'up-nov': 'upcoming',
    'some-1': 'someday',
    'some-2': 'someday',
    'done-1': 'logbook',
    'canc-1': 'logbook',
    'done-2': 'logbook',
  }
  it.each(Object.entries(expected))('%s -> %s', (id, bucket) => {
    const todo = MIXED.find((x) => x.id === id)!
    expect(classifyTodo(todo, TODAY)).toBe(bucket)
  })

  it('puts every todo in exactly one bucket (partition)', () => {
    const buckets = ['today', 'upcoming', 'someday', 'logbook']
    const seen = new Map<string, number>()
    for (const b of buckets) seen.set(b, 0)
    for (const todo of MIXED) {
      const b = classifyTodo(todo, TODAY)
      seen.set(b, (seen.get(b) ?? 0) + 1)
    }
    expect([...seen.values()].reduce((a, c) => a + c, 0)).toBe(MIXED.length)
    // Today groups cover exactly the today bucket
    const g = groupToday(MIXED, TODAY)
    expect(g.now.length + g.overdue.length + g.later.length).toBe(seen.get('today'))
  })

  it('classifies an exhaustive grid of status x date against an independent table', () => {
    const dates = [undefined, null, '2026-10-17', TODAY, '2026-10-19'] as const
    const table: Record<string, string[]> = {
      pending: ['someday', 'someday', 'today', 'today', 'upcoming'],
      in_progress: ['today', 'today', 'today', 'today', 'today'],
      completed: ['logbook', 'logbook', 'logbook', 'logbook', 'logbook'],
      cancelled: ['logbook', 'logbook', 'logbook', 'logbook', 'logbook'],
    }
    for (const [status, row] of Object.entries(table))
      dates.forEach((date, i) => {
        const todo = t('x', status as T['status'], date)
        expect(classifyTodo(todo, TODAY)).toBe(row[i])
        const g = groupToday([todo], TODAY)
        expect(g.now.length + g.overdue.length + g.later.length === 1).toBe(row[i] === 'today')
      })
  })
})

describe('groupToday', () => {
  it('groups with precedence now > overdue > later', () => {
    const g = groupToday(MIXED, TODAY)
    expect(g.now.map((x) => x.id)).toEqual(['now-old', 'now-future', 'now-null'])
    expect(g.overdue.map((x) => x.id)).toEqual(['over-3', 'over-1'])
    expect(g.later.map((x) => x.id)).toEqual(['later-1'])
  })
  it('an in_progress todo dated in the past is only in now', () => {
    const g = groupToday([t('a', 'in_progress', '2020-01-01')], TODAY)
    expect(g.now).toHaveLength(1)
    expect(g.overdue).toHaveLength(0)
  })
})

describe('dates', () => {
  it('adds calendar days across month and year', () => {
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04')
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(diffDays('2026-10-15', '2026-10-18')).toBe(3)
    expect(diffDays('2026-12-31', '2027-01-01')).toBe(1)
  })
  it('rejects invalid dates', () => {
    expect(() => addDays('2026-02-30', 1)).toThrow(RangeError)
    expect(() => addDays('nope', 1)).toThrow(RangeError)
  })
  it('localIsoDate honours an explicit zone', () => {
    const d = new Date('2026-10-18T02:30:00Z')
    expect(localIsoDate(d, { timeZone: 'America/Sao_Paulo' })).toBe('2026-10-17')
    expect(localIsoDate(d, { timeZone: 'Europe/Lisbon' })).toBe('2026-10-18')
    expect(localIsoDate(d, { utcOffsetMinutes: -180 })).toBe('2026-10-17')
    expect(localIsoDate(d, { utcOffsetMinutes: 330 })).toBe('2026-10-18')
  })
  it('localIsoDate on DST-change days stays on the calendar day', () => {
    // Lisbon spring forward 2026-03-29 (23h day) and fall back 2026-10-25 (25h day)
    const z = { timeZone: 'Europe/Lisbon' }
    expect(localIsoDate(new Date('2026-03-29T00:30:00Z'), z)).toBe('2026-03-29')
    expect(localIsoDate(new Date('2026-03-29T23:30:00Z'), z)).toBe('2026-03-30')
    expect(localIsoDate(new Date('2026-10-25T00:30:00Z'), z)).toBe('2026-10-25')
    expect(localIsoDate(new Date('2026-10-25T23:30:00Z'), z)).toBe('2026-10-25')
    expect(localIsoDate(new Date('2026-10-26T00:00:00Z'), z)).toBe('2026-10-26')
    // Sao Paulo had DST until 2019; check a historical 25h day (2018-02-18 fall back)
    const sp = { timeZone: 'America/Sao_Paulo' }
    expect(localIsoDate(new Date('2018-02-18T01:59:00Z'), sp)).toBe('2018-02-17')
    expect(localIsoDate(new Date('2018-02-18T02:00:00Z'), sp)).toBe('2018-02-17')
    expect(localIsoDate(new Date('2018-02-19T01:59:00Z'), sp)).toBe('2018-02-18')
    expect(localIsoDate(new Date('2018-02-19T02:00:00Z'), sp)).toBe('2018-02-18')
    expect(localIsoDate(new Date('2018-02-19T03:00:00Z'), sp)).toBe('2018-02-19')
  })
  it('utcOffsetMinutes is the negative of getTimezoneOffset', () => {
    const d = new Date('2026-10-18T12:00:00Z')
    const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset')
    try {
      spy.mockReturnValue(180)
      expect(utcOffsetMinutes(d)).toBe(-180)
      spy.mockReturnValue(-330)
      expect(utcOffsetMinutes(d)).toBe(330)
      spy.mockReturnValue(0)
      expect(Object.is(utcOffsetMinutes(d), 0)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('groupLogbook', () => {
  const closed = MIXED.filter((x) => x.closed_at)
  it('groups by local day, newest first, with counts (Sao Paulo)', () => {
    const days = groupLogbook(closed, { timeZone: 'America/Sao_Paulo' })
    expect(days.map((d) => [d.day, d.count])).toEqual([
      ['2026-10-18', 1],
      ['2026-10-17', 2],
    ])
    expect(days[1].items.map((x) => x.id)).toEqual(['done-1', 'done-2'])
  })
  it('groups differently in another zone (Lisbon)', () => {
    const days = groupLogbook(closed, { timeZone: 'Europe/Lisbon' })
    expect(days.map((d) => [d.day, d.count])).toEqual([
      ['2026-10-18', 2],
      ['2026-10-17', 1],
    ])
  })
  it('accepts a fixed offset and skips todos without closed_at', () => {
    const days = groupLogbook([...closed, t('none', 'completed')], { utcOffsetMinutes: -180 })
    expect(days.reduce((a, d) => a + d.count, 0)).toBe(3)
  })
})

describe('groupLogbook edges', () => {
  const sp = { timeZone: 'America/Sao_Paulo' }
  const lis = { timeZone: 'Europe/Lisbon' }
  const at = (iso: string) => t(iso, 'completed', null, iso)
  const shape = (days: ReturnType<typeof groupLogbook<T>>) => days.map((d) => [d.day, d.count])

  it('splits at exact local midnight and 23:59:59', () => {
    const days = groupLogbook(
      [at('2026-10-18T02:59:59Z'), at('2026-10-18T03:00:00Z'), at('2026-10-19T02:59:59Z'), at('2026-10-19T03:00:00Z')],
      sp,
    )
    expect(shape(days)).toEqual([['2026-10-19', 1], ['2026-10-18', 2], ['2026-10-17', 1]])
  })
  it('handles the Lisbon 23h day (2026-03-29)', () => {
    const days = groupLogbook(
      [at('2026-03-28T23:59:59Z'), at('2026-03-29T00:00:00Z'), at('2026-03-29T22:59:59Z'), at('2026-03-29T23:00:00Z')],
      lis,
    )
    expect(shape(days)).toEqual([['2026-03-30', 1], ['2026-03-29', 2], ['2026-03-28', 1]])
  })
  it('handles the Sao Paulo 25h day (2018-02-17)', () => {
    const days = groupLogbook(
      [at('2018-02-17T01:59:59Z'), at('2018-02-17T02:00:00Z'), at('2018-02-18T02:59:59Z'), at('2018-02-18T03:00:00Z')],
      sp,
    )
    expect(shape(days)).toEqual([['2018-02-18', 1], ['2018-02-17', 2], ['2018-02-16', 1]])
  })
  it('skips closed todos without a valid closed_at', () => {
    const days = groupLogbook(
      [t('a', 'completed'), t('b', 'completed', null, null), t('c', 'cancelled', null, 'garbage'), t('d', 'completed', null, '')],
      sp,
    )
    expect(days).toEqual([])
  })
})

describe('non-ISO inputs are total (F-3)', () => {
  const probes = ['garbage', '', '2026-10-18T00:00:00Z', '2026-02-30']
  it('labels return the raw string or null and never throw', () => {
    for (const p of probes) {
      expect(dayLabel(p, TODAY)).toBe(p)
      expect(formatShortDate(p, TODAY)).toBe(p)
      expect(formatShortDate(p)).toBe(p)
      expect(overdueLabel(p, TODAY)).toBeNull()
    }
    expect(dayLabel(TODAY, 'garbage')).toBe('Oct 18')
    expect(overdueLabel(TODAY, 'garbage')).toBeNull()
  })
  it('normalises a datetime by its first 10 chars only when valid', () => {
    expect(scheduledDay(t('a', 'pending', '2026-10-18T00:00:00Z'))).toBe('2026-10-18')
    expect(scheduledDay(t('a', 'pending', '2026-10-18'))).toBe('2026-10-18')
    for (const bad of ['garbage', '', '2026-02-30', '2026-02-30T00:00:00Z', '2026-10-18garbage', null, undefined])
      expect(scheduledDay(t('a', 'pending', bad))).toBeNull()
  })
  it('classifies deterministically', () => {
    expect(classifyTodo(t('a', 'pending', 'garbage'), TODAY)).toBe('someday')
    expect(classifyTodo(t('a', 'pending', ''), TODAY)).toBe('someday')
    expect(classifyTodo(t('a', 'pending', '2026-02-30'), TODAY)).toBe('someday')
    expect(classifyTodo(t('a', 'pending', '2026-10-18T00:00:00Z'), TODAY)).toBe('today')
    expect(todayGroupOf(t('a', 'pending', '2026-10-18T00:00:00Z'), TODAY)).toBe('later')
    expect(todayGroupOf(t('a', 'pending', '2026-10-17T10:00:00Z'), TODAY)).toBe('overdue')
    expect(classifyTodo(t('a', 'pending', '2026-10-19T00:00:00Z'), TODAY)).toBe('upcoming')
    expect(groupToday([t('g', 'pending', 'zzzz')], TODAY)).toEqual({ now: [], overdue: [], later: [] })
  })
  it('strip and later-this-month ignore garbage and include valid datetimes', () => {
    const items = [
      t('g', 'pending', 'zzzz'),
      t('e', 'pending', '2099'),
      t('dt', 'pending', '2026-10-19T09:00:00Z'),
      t('lm', 'pending', '2026-10-28T09:00:00Z'),
    ]
    const strip = weekStrip(TODAY, items)
    expect(strip.flatMap((d) => d.items.map((x) => x.id))).toEqual(['dt'])
    expect(laterThisMonth(TODAY, items).flatMap((d) => d.items.map((x) => x.id))).toEqual(['lm'])
  })
})

describe('weekStrip and laterThisMonth', () => {
  it('builds 7 days after today with their pending todos', () => {
    const strip = weekStrip(TODAY, MIXED)
    expect(strip.map((d) => d.date)).toEqual([
      '2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25',
    ])
    expect(strip[0].items.map((x) => x.id)).toEqual(['up-1'])
    expect(strip[6].count).toBe(1)
    expect(strip[3].count).toBe(0)
  })
  it('later this month covers the days after the strip', () => {
    const later = laterThisMonth(TODAY, MIXED)
    expect(later.map((d) => d.date)).toEqual(['2026-10-26', '2026-10-31'])
    expect(later.flatMap((d) => d.items.map((x) => x.id))).toEqual(['up-8', 'up-31'])
  })
  it('is empty when the strip ends on the last day of the month', () => {
    expect(laterThisMonth('2026-10-24', [t('a', 'pending', '2026-11-01')])).toEqual([])
  })
  it('crosses a year boundary', () => {
    const today = '2026-12-28'
    const items = [
      t('a', 'pending', '2026-12-30'),
      t('b', 'pending', '2027-01-04'),
      t('c', 'pending', '2027-01-05'),
      t('d', 'pending', '2027-01-31'),
      t('e', 'pending', '2027-02-01'),
    ]
    const strip = weekStrip(today, items)
    expect(strip[0].date).toBe('2026-12-29')
    expect(strip[6].date).toBe('2027-01-04')
    expect(strip[6].items.map((x) => x.id)).toEqual(['b'])
    expect(laterThisMonth(today, items).flatMap((d) => d.items.map((x) => x.id))).toEqual(['c', 'd'])
  })
  it('ignores non-pending todos', () => {
    expect(weekStrip(TODAY, [t('a', 'in_progress', '2026-10-20')]).every((d) => d.count === 0)).toBe(true)
  })
})

describe('labels', () => {
  it('formats day labels', () => {
    expect(dayLabel(TODAY, TODAY)).toBe('Today')
    expect(dayLabel('2026-10-19', TODAY)).toBe('Tomorrow')
    expect(dayLabel('2026-10-16', TODAY)).toBe('Oct 16')
    expect(dayLabel('2026-12-31', '2026-12-31')).toBe('Today')
    expect(dayLabel('2027-01-01', '2026-12-31')).toBe('Tomorrow')
    expect(dayLabel('2027-01-05', '2026-12-31')).toBe('Jan 5, 2027')
  })
  it('formats short dates', () => {
    expect(formatShortDate('2026-10-16')).toBe('Oct 16')
    expect(formatShortDate('2026-10-16', '2026-01-01')).toBe('Oct 16')
    expect(formatShortDate('2025-03-04', '2026-01-01')).toBe('Mar 4, 2025')
  })
  it('formats overdue in calendar days', () => {
    expect(overdueLabel('2026-10-15', TODAY)).toBe('Overdue 3d')
    expect(overdueLabel('2026-10-17', TODAY)).toBe('Overdue 1d')
    expect(overdueLabel('2025-12-31', '2026-01-02')).toBe('Overdue 2d')
    expect(overdueLabel(TODAY, TODAY)).toBeNull()
    expect(overdueLabel('2026-10-19', TODAY)).toBeNull()
  })
  it('formats checklist progress', () => {
    expect(checklistProgressLabel(1, 3)).toBe('1/3')
    expect(checklistProgressLabel(0, 0)).toBeNull()
  })
})

describe('constants', () => {
  it('has the 8 categories and shows unknown values verbatim', () => {
    expect(TODO_CATEGORIES).toHaveLength(8)
    expect(categoryLabel('work')).toBe('Work')
    expect(categoryLabel('docs')).toBe('docs')
    expect(categoryLabel('constructor')).toBe('constructor')
    expect(categoryLabel('<img onerror=1>')).toBe('<img onerror=1>')
  })
  it('ranks priorities', () => {
    expect(priorityRank('urgent')).toBeGreaterThan(priorityRank('high'))
    expect(priorityRank('low')).toBeGreaterThan(priorityRank('weird'))
    expect(TODO_PRIORITIES.map((p) => PRIORITY_LABEL[p])).toEqual(['Low', 'Medium', 'High', 'Urgent'])
  })
})

describe('inert strings (AC-07)', () => {
  const evil = '<img onerror=1>'
  const js = 'javascript:alert(1)'
  it('passes markup through helpers untouched and returns only strings/data', () => {
    const todo = { ...t('x', 'pending', TODAY), title: evil, tags: [js], spec: { key: js } }
    const g = groupToday([todo], TODAY)
    expect(g.later[0].title).toBe(evil)
    expect(g.later[0].tags[0]).toBe(js)
    expect(categoryLabel(js)).toBe(js)
  })
  it('exposes no HTML or element producing helper', () => {
    for (const mod of [classifyModule, labelsModule]) {
      for (const value of Object.values(mod)) {
        expect(typeof value === 'function' || typeof value === 'number').toBe(true)
      }
    }
  })
  it('returns every string output verbatim for markup inputs', () => {
    for (const s of [evil, js]) {
      expect(dayLabel(s, TODAY)).toBe(s)
      expect(formatShortDate(s, TODAY)).toBe(s)
      expect(categoryLabel(s)).toBe(s)
      expect(overdueLabel(s, TODAY)).toBeNull()
      const todo = { ...t(s, 'pending', '2026-10-19'), title: s, tags: [s] }
      const closed = { ...t(s, 'completed', null, '2026-10-18T12:00:00Z'), title: s }
      const outs = [
        ...weekStrip(TODAY, [todo]).flatMap((d) => [d.date, ...d.items.map((x) => x.id), ...d.items.map((x) => x.title)]),
        ...laterThisMonth(TODAY, [{ ...todo, scheduled_for: '2026-10-28' }]).flatMap((d) => [d.date, ...d.items.map((x) => x.title)]),
        ...groupLogbook([closed], { timeZone: 'UTC' }).flatMap((d) => [d.day, ...d.items.map((x) => x.title)]),
      ]
      for (const o of outs) expect(typeof o).toBe('string')
      expect(weekStrip(TODAY, [todo])[0].items[0].title).toBe(s)
      expect(laterThisMonth(TODAY, [{ ...todo, scheduled_for: '2026-10-28' }])[0].items[0].title).toBe(s)
      expect(groupLogbook([closed], { timeZone: 'UTC' })[0].items[0].title).toBe(s)
    }
    for (const out of [dayLabel(TODAY, TODAY), overdueLabel('2026-10-15', TODAY), checklistProgressLabel(1, 2)]) {
      expect(out).not.toMatch(/[<>]/)
    }
  })
})
