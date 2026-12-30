import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makeLiveRun, makeLiveSubagent } from '@/test/fixtures/live'
import { ANNOUNCE_QUEUE_MAX, AttentionAnnouncer } from '../components/AttentionAnnouncer'

const region = () => screen.getByRole('status')

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('AttentionAnnouncer (BR-09, AC-02)', () => {
  it('is a polite, visually hidden live region', () => {
    render(<AttentionAnnouncer runs={[]} />)
    expect(region()).toHaveAttribute('aria-live', 'polite')
    expect(region()).toHaveClass('sr-only')
  })

  it('announces a session already in attention at first sight, once (kept decision)', () => {
    const runs = [makeLiveRun({ state: 'waiting_input', attention: 'needs_you' })]
    const { rerender } = render(<AttentionAnnouncer runs={runs} />)
    expect(region()).toHaveTextContent('Session a1b2 needs you')
    rerender(<AttentionAnnouncer runs={[{ ...runs[0], tool: 'Edit' }]} />)
    expect(region()).toHaveTextContent('Session a1b2 needs you')
    act(() => void vi.advanceTimersByTime(20000))
    expect(region()).toHaveTextContent('Session a1b2 needs you')
  })

  it('announces a transition into needs you, error and blocked, not repeats or clears', () => {
    const base = makeLiveRun()
    const { rerender } = render(<AttentionAnnouncer runs={[base]} />)
    expect(region()).toBeEmptyDOMElement()
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: 'needs_you' }]} />)
    expect(region()).toHaveTextContent('Session a1b2 needs you')
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: null }]} />)
    act(() => void vi.advanceTimersByTime(5000))
    expect(region()).toHaveTextContent('Session a1b2 needs you')
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: 'error' }]} />)
    expect(region()).toHaveTextContent('Session a1b2 has an error')
    act(() => void vi.advanceTimersByTime(5000))
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: 'blocked' }]} />)
    expect(region()).toHaveTextContent('Session a1b2 is blocked')
  })

  it('never announces tool or subagent updates', () => {
    const base = makeLiveRun()
    const { rerender } = render(<AttentionAnnouncer runs={[base]} />)
    rerender(<AttentionAnnouncer runs={[{ ...base, tool: 'Bash', state: 'working' }]} />)
    rerender(<AttentionAnnouncer runs={[{ ...base, tool: 'Edit', returnedCount: 3 }]} />)
    act(() => void vi.advanceTimersByTime(10000))
    expect(region()).toBeEmptyDOMElement()
  })

  it('spaces announcements by 5 seconds, queueing the rest in order', () => {
    const a = makeLiveRun({ id: 'r1', shortId: 'aaaa' })
    const b = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    const { rerender } = render(<AttentionAnnouncer runs={[a, b]} />)
    rerender(<AttentionAnnouncer runs={[{ ...a, attention: 'needs_you' }, { ...b, attention: 'error' }]} />)
    expect(region()).toHaveTextContent('Session aaaa needs you')
    act(() => void vi.advanceTimersByTime(4900))
    expect(region()).toHaveTextContent('Session aaaa needs you')
    act(() => void vi.advanceTimersByTime(100))
    expect(region()).toHaveTextContent('Session bbbb has an error')
  })

  it('uses only fixed copy and the cleaned short id', () => {
    render(<AttentionAnnouncer runs={[makeLiveRun({ shortId: 'ab\u{202E}cd', attention: 'blocked' })]} />)
    expect(region().textContent).not.toMatch(/\u{202E}/u)
    expect(region()).toHaveTextContent(/^Session ab cd is blocked$/)
  })

  it('omits a missing or unsafe short id instead of a bare dash, phrases unchanged (ALY-215 BR-13)', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[makeLiveRun({ shortId: null, attention: 'needs_you' })]} />)
    expect(region()).toHaveTextContent(/^Session needs you$/)
    act(() => void vi.advanceTimersByTime(6000))
    rerender(<AttentionAnnouncer runs={[makeLiveRun({ shortId: '\u{200b}\u{202e}', attention: 'error' })]} />)
    act(() => void vi.advanceTimersByTime(6000))
    expect(region()).toHaveTextContent(/^Session has an error$/)
    expect(region().textContent).not.toContain('—')
  })

  it('re-announces identical text after a clear and more than 5 s', () => {
    const base = makeLiveRun()
    const { rerender } = render(<AttentionAnnouncer runs={[base]} />)
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: 'needs_you' }]} />)
    const first = region().firstChild
    rerender(<AttentionAnnouncer runs={[base]} />)
    act(() => void vi.advanceTimersByTime(6000))
    rerender(<AttentionAnnouncer runs={[{ ...base, attention: 'needs_you' }]} />)
    expect(region()).toHaveTextContent('Session a1b2 needs you')
    expect(region().firstChild).not.toBe(first)
  })

  it('spaces three queued messages at 0, 5 and 10 s', () => {
    const mk = (id: string, attention: 'error' | null = null) => makeLiveRun({ id, shortId: id, attention })
    const { rerender } = render(<AttentionAnnouncer runs={[mk('aa'), mk('bb'), mk('cc')]} />)
    rerender(<AttentionAnnouncer runs={[mk('aa', 'error'), mk('bb', 'error'), mk('cc', 'error')]} />)
    expect(region()).toHaveTextContent('Session aa has an error')
    act(() => void vi.advanceTimersByTime(5000))
    expect(region()).toHaveTextContent('Session bb has an error')
    act(() => void vi.advanceTimersByTime(4999))
    expect(region()).toHaveTextContent('Session bb has an error')
    act(() => void vi.advanceTimersByTime(1))
    expect(region()).toHaveTextContent('Session cc has an error')
  })

  it('does not grow the queue for a flapping run', () => {
    const a = makeLiveRun({ id: 'r1', shortId: 'aaaa' })
    const b = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    const { rerender } = render(<AttentionAnnouncer runs={[a, b]} />)
    rerender(<AttentionAnnouncer runs={[{ ...a, attention: 'needs_you' }, b]} />)
    rerender(<AttentionAnnouncer runs={[a, { ...b, attention: 'needs_you' }]} />)
    for (let i = 0; i < 10; i++) {
      rerender(<AttentionAnnouncer runs={[{ ...a, attention: 'error' }, { ...b, attention: 'needs_you' }]} />)
      rerender(<AttentionAnnouncer runs={[a, { ...b, attention: 'needs_you' }]} />)
    }
    const seen: string[] = [region().textContent ?? '']
    for (let i = 0; i < 6; i++) {
      act(() => void vi.advanceTimersByTime(5000))
      seen.push(region().textContent ?? '')
    }
    expect(new Set(seen).size).toBeLessThanOrEqual(3)
  })

  it('drops a stale queued item whose attention is gone', () => {
    const a = makeLiveRun({ id: 'r1', shortId: 'aaaa' })
    const b = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    const { rerender } = render(<AttentionAnnouncer runs={[a, b]} />)
    rerender(<AttentionAnnouncer runs={[{ ...a, attention: 'needs_you' }, { ...b, attention: 'needs_you' }]} />)
    rerender(<AttentionAnnouncer runs={[{ ...a, attention: 'needs_you' }, b]} />)
    act(() => void vi.advanceTimersByTime(20000))
    expect(region()).toHaveTextContent('Session aaaa needs you')
  })

  it('bounds a flood of 20 sessions to a short sequence ending in a summary', () => {
    const idle = Array.from({ length: 20 }, (_, i) => makeLiveRun({ id: `r${i}`, shortId: `s${i}` }))
    const { rerender } = render(<AttentionAnnouncer runs={idle} />)
    rerender(<AttentionAnnouncer runs={idle.map((r) => ({ ...r, attention: 'needs_you' as const }))} />)
    const seen = [region().textContent]
    for (let i = 0; i < 30; i++) {
      act(() => void vi.advanceTimersByTime(5000))
      if (region().textContent !== seen[seen.length - 1]) seen.push(region().textContent)
    }
    expect(seen.length).toBeLessThanOrEqual(ANNOUNCE_QUEUE_MAX + 1)
    expect(seen[seen.length - 1]).toBe('20 sessions need attention')
  })

  it('skips ended runs', () => {
    render(
      <AttentionAnnouncer
        runs={[makeLiveRun({ attention: 'error', endedAt: '2026-01-01T00:00:00Z', state: 'ended' })]}
      />,
    )
    expect(region()).toBeEmptyDOMElement()
  })

  it('still drains queued messages under StrictMode', () => {
    const mk = (att: 'error' | null) => [
      makeLiveRun({ id: 'r1', shortId: 'aaaa', attention: att }),
      makeLiveRun({ id: 'r2', shortId: 'bbbb', attention: att }),
    ]
    const { rerender } = render(
      <StrictMode>
        <AttentionAnnouncer runs={mk(null)} />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <AttentionAnnouncer runs={mk('error')} />
      </StrictMode>,
    )
    expect(region()).toHaveTextContent('Session aaaa has an error')
    act(() => void vi.advanceTimersByTime(5000))
    expect(region()).toHaveTextContent('Session bbbb has an error')
  })

  it('clears the pending timer on unmount', () => {
    const mk = (att: 'error' | null) => [
      makeLiveRun({ id: 'r1', shortId: 'aaaa', attention: att }),
      makeLiveRun({ id: 'r2', shortId: 'bbbb', attention: att }),
    ]
    const { rerender, unmount } = render(<AttentionAnnouncer runs={mk(null)} />)
    rerender(<AttentionAnnouncer runs={mk('error')} />)
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ALY-259.5 (AC-16): re-proved for the timeline screen. The timeline's story (crew steps, PROGRESS phrases, task
// moves, state changes) never reaches the region; only entries into needs you, error or blocked do, politely and
// at most one per 5 seconds (fake timers).
describe('AttentionAnnouncer with the session timeline (ALY-259 AC-16)', () => {
  it('stays silent while the timeline changes: new crew steps, phrases, returns and states', () => {
    const base = makeLiveRun()
    const { rerender } = render(<AttentionAnnouncer runs={[base]} />)
    const steps = [
      { ...base, subagents: [makeLiveSubagent({ id: 's1', trail: { items: [{ at: '2026-10-20T12:00:10.000Z', text: 'Reading the spec' }], verbs: [], count: 1 } })] },
      { ...base, subagents: [makeLiveSubagent({ id: 's1', trail: { items: [{ at: '2026-10-20T12:00:20.000Z', text: 'Running the suite' }], verbs: [], count: 1 }, tool: 'Bash' })] },
      { ...base, subagents: [makeLiveSubagent({ id: 's1', state: 'ended', endedAt: '2026-10-20T12:01:00.000Z', summary: 'Done', outcome: 'pass' })], returnedCount: 1 },
      { ...base, state: 'idle' },
      { ...base, state: 'working' },
    ]
    for (const run of steps) {
      rerender(<AttentionAnnouncer runs={[run]} />)
      act(() => void vi.advanceTimersByTime(6000))
    }
    expect(region()).toBeEmptyDOMElement()
    expect(region()).toHaveAttribute('aria-live', 'polite')
  })

  it('speaks only entries into attention, never more than one per 5 seconds', () => {
    const runs = ['aa', 'bb', 'cc'].map((id) => makeLiveRun({ id, shortId: id }))
    const { rerender } = render(<AttentionAnnouncer runs={runs} />)
    const spoken: { at: number; text: string }[] = []
    const record = (t: number) => {
      const text = region().textContent ?? ''
      if (text && spoken[spoken.length - 1]?.text !== text) spoken.push({ at: t, text })
    }
    rerender(<AttentionAnnouncer runs={[{ ...runs[0], attention: 'needs_you' }, { ...runs[1], attention: 'error' }, { ...runs[2], attention: 'blocked' }]} />)
    record(0)
    for (let t = 500; t <= 12000; t += 500) {
      act(() => void vi.advanceTimersByTime(500))
      record(t)
    }
    expect(spoken.map((s) => s.text)).toEqual(['Session aa needs you', 'Session bb has an error', 'Session cc is blocked'])
    for (let i = 1; i < spoken.length; i += 1) expect(spoken[i].at - spoken[i - 1].at).toBeGreaterThanOrEqual(5000)
  })
})

// ALY-270 AC-15: a new answerable request is one more entry of the same queue: same region, same spacing, re-checked when
// its turn comes. The alert carries ids only, so the sentence is fixed copy plus the cleaned short id of the run.
describe('AttentionAnnouncer with a request alert (ALY-270 AC-15)', () => {
  const SENTENCE = 'has a request: answer here or in the terminal'
  const open = () => true
  const alertOf = (runId: string, id = 'q1') => ({ id, runId })
  const run = makeLiveRun({ id: 'r1', shortId: 'aaaa' })

  it('speaks the fixed sentence with the short id, naming the terminal (BR-01)', () => {
    render(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    expect(region()).toHaveTextContent(`Session aaaa ${SENTENCE}`)
  })

  it('cleans the short id, and omits one it does not have', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[makeLiveRun({ id: 'r1', shortId: 'ab\u{202E}cd' })]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    expect(region()).toHaveTextContent(`Session ab cd ${SENTENCE}`)
    act(() => void vi.advanceTimersByTime(5000))
    rerender(<AttentionAnnouncer runs={[]} requestAlert={alertOf('unseen', 'q2')} isRequestPending={open} />)
    expect(region()).toHaveTextContent(new RegExp(`^Session ${SENTENCE}$`))
  })

  it('announces each id once, also when the prop comes back', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    const spoken = region().firstChild
    rerender(<AttentionAnnouncer runs={[{ ...run, tool: 'Edit' }]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    rerender(<AttentionAnnouncer runs={[run]} requestAlert={null} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(6000))
    rerender(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(6000))
    expect(region().firstChild).toBe(spoken)
  })

  it('keeps the 5 s spacing against an attention entry', () => {
    const other = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    const { rerender } = render(<AttentionAnnouncer runs={[run, other]} isRequestPending={open} />)
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'error' }, other]} isRequestPending={open} />)
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'error' }, other]} requestAlert={alertOf('r2')} isRequestPending={open} />)
    expect(region()).toHaveTextContent('Session aaaa has an error')
    act(() => void vi.advanceTimersByTime(4999))
    expect(region()).toHaveTextContent('Session aaaa has an error')
    act(() => void vi.advanceTimersByTime(1))
    expect(region()).toHaveTextContent(`Session bbbb ${SENTENCE}`)
  })

  it('drops a queued alert at its turn once the request is no longer pending', () => {
    const other = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    let pending = true
    const isRequestPending = () => pending
    const { rerender } = render(<AttentionAnnouncer runs={[run, other]} isRequestPending={isRequestPending} />)
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'error' }, other]} isRequestPending={isRequestPending} />)
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'error' }, other]} requestAlert={alertOf('r2')} isRequestPending={isRequestPending} />)
    pending = false
    act(() => void vi.advanceTimersByTime(20000))
    expect(region()).toHaveTextContent('Session aaaa has an error')
  })

  it('announces a request arriving in one update with its needs-you entry once', () => {
    render(<AttentionAnnouncer runs={[{ ...run, attention: 'needs_you' }]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    expect(region()).toHaveTextContent(`Session aaaa ${SENTENCE}`)
    const spoken = region().firstChild
    act(() => void vi.advanceTimersByTime(20000))
    expect(region().firstChild).toBe(spoken)
  })

  it('announces once when the needs-you entry was spoken just before the alert', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[{ ...run, attention: 'needs_you' }]} isRequestPending={open} />)
    const spoken = region().firstChild
    act(() => void vi.advanceTimersByTime(1000))
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'needs_you' }]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(20000))
    expect(region().firstChild).toBe(spoken)
  })

  it('announces once when the alert was spoken just before the needs-you entry', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    const spoken = region().firstChild
    act(() => void vi.advanceTimersByTime(1000))
    rerender(<AttentionAnnouncer runs={[{ ...run, attention: 'needs_you' }]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(20000))
    expect(region().firstChild).toBe(spoken)
  })

  it('announces once when the alert meets a needs-you entry still queued', () => {
    const other = makeLiveRun({ id: 'r2', shortId: 'bbbb' })
    const { rerender } = render(<AttentionAnnouncer runs={[run, other]} isRequestPending={open} />)
    const both = [{ ...run, attention: 'error' as const }, { ...other, attention: 'needs_you' as const }]
    rerender(<AttentionAnnouncer runs={both} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(4000))
    rerender(<AttentionAnnouncer runs={both} requestAlert={alertOf('r2')} isRequestPending={open} />)
    const seen = new Set<string>()
    for (let i = 0; i < 6; i += 1) {
      act(() => void vi.advanceTimersByTime(5000))
      seen.add(region().textContent ?? '')
    }
    expect([...seen]).toEqual(['Session bbbb needs you'])
  })

  it('still speaks a later request of a session already in needs you', () => {
    const waiting = { ...run, attention: 'needs_you' as const }
    const { rerender } = render(<AttentionAnnouncer runs={[waiting]} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(60000))
    rerender(<AttentionAnnouncer runs={[waiting]} requestAlert={alertOf('r1', 'q2')} isRequestPending={open} />)
    expect(region()).toHaveTextContent(`Session aaaa ${SENTENCE}`)
  })

  it('speaks two requests of one session apart, however close they arrive', () => {
    const { rerender } = render(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1', 'q1')} isRequestPending={open} />)
    const spoken = region().firstChild
    act(() => void vi.advanceTimersByTime(1000))
    rerender(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1', 'q2')} isRequestPending={open} />)
    act(() => void vi.advanceTimersByTime(4000))
    expect(region().firstChild).not.toBe(spoken)
  })

  it('stays the only live region, polite and visually hidden', () => {
    render(<AttentionAnnouncer runs={[run]} requestAlert={alertOf('r1')} isRequestPending={open} />)
    expect(region()).toHaveAttribute('aria-live', 'polite')
    expect(region()).toHaveClass('sr-only')
    expect(document.querySelectorAll('[aria-live], [role="alert"], [role="status"]')).toHaveLength(1)
  })

  it('bounds a flood of alerts', () => {
    const runs = Array.from({ length: 20 }, (_, i) => makeLiveRun({ id: `r${i}`, shortId: `s${i}`, attention: 'needs_you' }))
    const { rerender } = render(<AttentionAnnouncer runs={runs} isRequestPending={open} />)
    for (const r of runs) rerender(<AttentionAnnouncer runs={runs} requestAlert={alertOf(r.id, `q-${r.id}`)} isRequestPending={open} />)
    const seen = [region().textContent]
    for (let i = 0; i < 30; i += 1) {
      act(() => void vi.advanceTimersByTime(5000))
      if (region().textContent !== seen[seen.length - 1]) seen.push(region().textContent)
    }
    expect(seen.length).toBeLessThanOrEqual(ANNOUNCE_QUEUE_MAX + 1)
  })
})
