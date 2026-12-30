import { describe, expect, it } from 'vitest'
import { makeLiveRun } from '@/test/fixtures/live'
import { parseSessionParam, resolveFocus } from '../model/focus'

// ALY-275 AC-11: the push tap opens `/live?session=<shortId>` or plain `/live`. Live needs no change: the existing
// focus rules already resolve the id, and a plain url takes the normal choice.
const runs = [
  makeLiveRun({ id: 'r-b', shortId: 'abcd1234', role: 'session' }),
  makeLiveRun({ id: 'r-a', shortId: 'ffff0000', role: 'bridge' }),
]

/** The `session` value of a url the app navigates to, read the way the Live screen reads it. */
const sessionOf = (path: string) => new URL(path, 'https://app.test').searchParams.get('session')

describe('AC-11: the push deep link focuses the session', () => {
  it('focuses the run whose short id is in /live?session=<shortId>', () => {
    expect(resolveFocus(runs, sessionOf('/live?session=abcd1234'))?.id).toBe('r-b')
  })

  it('takes the normal choice (first in rank order) for a plain /live', () => {
    const plain = resolveFocus(runs, sessionOf('/live'))
    expect(plain).toBe(resolveFocus(runs, null))
    expect(plain?.id).toBe('r-a')
  })

  it('keeps the sticky run for a plain /live, and a known id beats it', () => {
    expect(resolveFocus(runs, sessionOf('/live'), 'r-b')?.id).toBe('r-b')
    expect(resolveFocus(runs, sessionOf('/live?session=ffff0000'), 'r-b')?.id).toBe('r-a')
  })

  it('falls back to the normal choice when the id is not in the snapshot', () => {
    expect(resolveFocus(runs, sessionOf('/live?session=0123abcd'))?.id).toBe('r-a')
  })

  it('reads the id only as a short id and never renders it: the parsed value is the id or null', () => {
    expect(parseSessionParam(sessionOf('/live?session=abcd'))).toBe('abcd')
    expect(parseSessionParam(sessionOf('/live'))).toBeNull()
    expect(parseSessionParam(sessionOf('/live?session=ABCD'))).toBeNull()
  })
})
