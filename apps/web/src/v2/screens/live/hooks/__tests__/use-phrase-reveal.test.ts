import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LiveTrailItem } from '@/types/live.types'
import { PHRASE_REVEAL_MS, usePhraseReveal } from '../use-phrase-reveal'

// ALY-264.15 (AC-21): a push that brings several phrases of one call reveals them one by one, 250 ms apart; more than
// 4 queued are applied at once; the queue flushes when the call ends or under reduced motion and is dropped on a call
// (run) switch or unmount; the received count follows the push at once. Fake timers only, no wall-clock bound.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const phrase = (s: number): LiveTrailItem => ({ at: new Date(T0 + s * 1000).toISOString(), text: `phrase ${s}` })
const phrases = (from: number, n: number) => Array.from({ length: n }, (_, i) => phrase(from + i))

interface Props {
  callKey: string
  items: readonly LiveTrailItem[]
  running: boolean
  reducedMotion: boolean
}

function setup(initial: Partial<Props> = {}) {
  const first: Props = { callKey: 'call-a', items: phrases(1, 2), running: true, reducedMotion: false, ...initial }
  const view = renderHook((p: Props) => usePhraseReveal(p.callKey, p.items, { running: p.running, reducedMotion: p.reducedMotion }), {
    initialProps: first,
  })
  const texts = () => view.result.current.shown.map((i) => i.text)
  const update = (over: Partial<Props>) => {
    const next = { ...first, ...over }
    Object.assign(first, next)
    view.rerender(next)
  }
  return { ...view, texts, update }
}

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
})

describe('usePhraseReveal (AC-21)', () => {
  it('shows the phrases held at mount at once, with no timer', () => {
    const { texts, result } = setup()
    expect(texts()).toEqual(['phrase 1', 'phrase 2'])
    expect(result.current.received).toBe(2)
    expect(result.current.newestKey).toContain('phrase 2')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reveals 3 pushed phrases at 0, 250 and 500 ms, the newest key following each reveal', () => {
    const { texts, update, result } = setup()
    update({ items: phrases(1, 5) })
    expect(texts()).toEqual(['phrase 1', 'phrase 2', 'phrase 3'])
    expect(result.current.newestKey).toContain('phrase 3')
    advance(PHRASE_REVEAL_MS - 1)
    expect(texts()).toHaveLength(3)
    advance(1)
    expect(texts()).toEqual(['phrase 1', 'phrase 2', 'phrase 3', 'phrase 4'])
    expect(result.current.newestKey).toContain('phrase 4')
    advance(PHRASE_REVEAL_MS)
    expect(texts()).toEqual(['phrase 1', 'phrase 2', 'phrase 3', 'phrase 4', 'phrase 5'])
    expect(result.current.newestKey).toContain('phrase 5')
    advance(PHRASE_REVEAL_MS * 4)
    expect(texts()).toHaveLength(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('updates the received count at once, before the queue is revealed', () => {
    const { update, result } = setup()
    update({ items: phrases(1, 5) })
    expect(result.current.received).toBe(5)
    expect(result.current.shown).toHaveLength(3)
  })

  it('keeps the 250 ms pace for a push that lands while the queue drains', () => {
    const { texts, update } = setup()
    update({ items: phrases(1, 4) })
    expect(texts()).toHaveLength(3)
    advance(100)
    update({ items: phrases(1, 5) })
    expect(texts()).toHaveLength(3)
    advance(PHRASE_REVEAL_MS - 100)
    expect(texts()).toHaveLength(4)
    advance(PHRASE_REVEAL_MS)
    expect(texts()).toHaveLength(5)
  })

  it('applies more than 4 queued phrases at once', () => {
    const { texts, update, result } = setup()
    update({ items: phrases(1, 7) })
    expect(texts()).toEqual(phrases(1, 7).map((i) => i.text))
    expect(result.current.newestKey).toContain('phrase 7')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reveals exactly 4 queued phrases one by one', () => {
    const { texts, update } = setup()
    update({ items: phrases(1, 6) })
    for (const n of [4, 5, 6]) {
      advance(PHRASE_REVEAL_MS)
      expect(texts()).toHaveLength(n)
    }
  })

  it('flushes the queue at once when the call ends', () => {
    const { texts, update } = setup()
    update({ items: phrases(1, 5) })
    expect(texts()).toHaveLength(3)
    update({ running: false })
    expect(texts()).toHaveLength(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows every pushed phrase at once under reduced motion', () => {
    const { texts, update } = setup({ reducedMotion: true })
    update({ items: phrases(1, 5) })
    expect(texts()).toHaveLength(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('flushes a draining queue when reduced motion turns on', () => {
    const { texts, update } = setup()
    update({ items: phrases(1, 5) })
    update({ reducedMotion: true })
    expect(texts()).toHaveLength(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drops the queue on a call switch: the new call shows its phrases at once', () => {
    const { texts, update } = setup()
    update({ items: phrases(1, 5) })
    expect(texts()).toHaveLength(3)
    update({ callKey: 'call-b', items: phrases(20, 3) })
    expect(texts()).toEqual(['phrase 20', 'phrase 21', 'phrase 22'])
    expect(vi.getTimerCount()).toBe(0)
    advance(PHRASE_REVEAL_MS * 4)
    expect(texts()).toEqual(['phrase 20', 'phrase 21', 'phrase 22'])
  })

  it('reveals a first push into an empty running trail one by one', () => {
    const { texts, update } = setup({ items: [] })
    expect(texts()).toEqual([])
    update({ items: phrases(1, 2) })
    expect(texts()).toEqual(['phrase 1'])
    advance(PHRASE_REVEAL_MS)
    expect(texts()).toEqual(['phrase 1', 'phrase 2'])
  })

  it('clears its timer on unmount (no state update afterwards)', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { update, unmount } = setup()
    update({ items: phrases(1, 5) })
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    advance(PHRASE_REVEAL_MS * 4)
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('never holds more than the trail cap of 50 phrases', () => {
    const { result } = setup({ items: phrases(1, 60) })
    expect(result.current.shown).toHaveLength(50)
    expect(result.current.shown[0].text).toBe('phrase 11')
  })
})
