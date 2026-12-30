// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { makeLiveRun } from '@/test/fixtures/live'
import * as focus from '../model/focus'

const { parseSessionParam, resolveFocus } = focus

const runs = [
  makeLiveRun({ id: 'r-b', shortId: 'abcd1234', role: 'session', lastEventAt: '2026-10-20T12:00:00.000Z' }),
  makeLiveRun({ id: 'r-a', shortId: 'ffff0000', role: 'bridge', lastEventAt: '2026-10-20T11:00:00.000Z' }),
]

describe('parseSessionParam (AC-03)', () => {
  it.each(['abcd', 'abcd1234', '0123456f'])('accepts %s', (v) => {
    expect(parseSessionParam(v)).toBe(v)
  })
  it.each(['ABCD', 'abc', 'abcdef012', '', '<script>', '../x', 'abcd\n', ' abcd', 'abcg', null, undefined, ['abcd'], 12345])(
    'rejects %j',
    (v) => {
      expect(parseSessionParam(v)).toBeNull()
    },
  )
})

describe('resolveFocus with a run that has no short id (ALY-209 BR-02)', () => {
  const nullRun = makeLiveRun({ id: 'r-n', shortId: null, role: 'bridge', lastEventAt: '2026-10-20T13:00:00.000Z' })
  it('cannot be targeted by ?session= and ranks after runs with an id', () => {
    expect(resolveFocus([nullRun, ...runs], 'null')?.id).not.toBe('r-n')
    expect(resolveFocus([nullRun, ...runs], 'abcd1234')?.id).toBe('r-b')
  })
  it('is the fallback focus when it is the only run', () => {
    expect(resolveFocus([nullRun], 'abcd1234')?.id).toBe('r-n')
  })
})

describe('resolveFocus (AC-03, AC-10)', () => {
  it('focuses the exact short id', () => {
    expect(resolveFocus(runs, 'abcd1234')?.id).toBe('r-b')
  })
  it('falls back to the first run in rank order for unknown, malformed or prefix values without a sticky run', () => {
    for (const raw of ['deadbeef', 'ABCD', 'abc', 'abcdef012', '<script>', '../x', 'abcd', 'abcd123', null]) {
      expect(resolveFocus(runs, raw)?.id).toBe('r-a')
    }
  })
  it('is null without sessions', () => {
    expect(resolveFocus([], 'abcd1234')).toBeNull()
    expect(resolveFocus([], null)).toBeNull()
  })
  it('falls back when the focused session disappears (AC-10)', () => {
    expect(resolveFocus(runs.slice(1), 'abcd1234')?.id).toBe('r-a')
  })
})

describe('resolveFocus with a sticky run id (ALY-215 AC-20, BR-12, D-22)', () => {
  const attention = makeLiveRun({
    id: 'r-n',
    shortId: '0000beef',
    role: 'bridge',
    attention: 'needs_you',
    state: 'waiting_input',
    lastEventAt: '2026-10-20T13:00:00.000Z',
  })
  it('keeps the sticky run when the order changes and no param is set', () => {
    expect(resolveFocus(runs, null, 'r-b')?.id).toBe('r-b')
    expect(resolveFocus([...runs].reverse(), null, 'r-b')?.id).toBe('r-b')
  })
  it('keeps the sticky run when a needs-you run ranks first', () => {
    expect(resolveFocus([attention, ...runs], null, 'r-b')?.id).toBe('r-b')
  })
  it('keeps the sticky run for unknown, malformed or hostile params', () => {
    for (const raw of ['deadbeef', 'ABCD', '<script>', '../x', 'abcd', '\u{202e}abcd1234', 'abcd1234\u{200b}', null]) {
      expect(resolveFocus(runs, raw, 'r-b')?.id).toBe('r-b')
    }
  })
  it('lets a matching param win over the sticky run', () => {
    expect(resolveFocus(runs, 'ffff0000', 'r-b')?.id).toBe('r-a')
  })
  it('keeps an ended sticky run focusable', () => {
    const ended = makeLiveRun({ id: 'r-e', shortId: 'eeee0000', state: 'ended', endedAt: '2026-10-20T12:30:00.000Z' })
    expect(resolveFocus([...runs, ended], null, 'r-e')?.id).toBe('r-e')
  })
  it('keeps a sticky run without a short id', () => {
    const nullRun = makeLiveRun({ id: 'r-x', shortId: null, role: 'session' })
    expect(resolveFocus([...runs, nullRun], null, 'r-x')?.id).toBe('r-x')
  })
  it('falls back to the first run in rank order when the sticky run left the snapshot', () => {
    expect(resolveFocus(runs, null, 'gone')?.id).toBe('r-a')
    expect(resolveFocus([], null, 'r-b')).toBeNull()
  })
})

describe('no view registry (ALY-259 AC-01, D-40)', () => {
  it('exports only the focus helpers: no LIVE_VIEWS or stored-view parsers', () => {
    expect(Object.keys(focus).sort()).toEqual(['LIVE_VISIBLE_MAX', 'SESSION_PARAM', 'parseSessionParam', 'resolveFocus'])
  })
})
