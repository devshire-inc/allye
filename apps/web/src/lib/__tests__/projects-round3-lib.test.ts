// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { parseAnchors } from '@/lib/markdown-anchors'
import { markQuestionResolved, optimisticCoverage } from '@/lib/projects/anchors'
import { submitBlockedReasonFromStats } from '@/lib/projects/spec-actions'
import { BOARD_KEYBOARD_CODES } from '@/lib/projects/board-dnd'

const stats = (over: Partial<Parameters<typeof submitBlockedReasonFromStats>[0] & object> = {}) => ({
  ac_total: 0,
  ac_covered: 0,
  open_items: 0,
  comments_open: 0,
  tasks_total: 0,
  tasks_done: 0,
  ...over,
})

describe('resolved questions: "(resolved)" anywhere on the [Q-NN] line (API parity)', () => {
  it('treats a trailing or inline (resolved) as resolved, case-insensitive', () => {
    const md = [
      '- [Q-01] Which SLA? (resolved)',
      '- [Q-02] (Resolved) Who owns it?',
      '- [Q-03] Answered ( resolved ) by ops',
      '- [Q-04] Still open',
    ].join('\n')
    const parsed = parseAnchors(md)
    expect(parsed.anchors.filter((a) => a.resolved).map((a) => a.anchor)).toEqual(['Q-01', 'Q-02', 'Q-03'])
    expect(parsed.openItems.map((o) => o.anchor)).toEqual(['Q-04'])
  })

  it('"Mark resolved" is a no-op when the line already says (resolved) anywhere, else prefixes it', () => {
    const md = '- [Q-01] Which SLA? (resolved)\n- [Q-02] Who owns it?\n'
    expect(markQuestionResolved(md, 'Q-01')).toBe(md)
    expect(markQuestionResolved(md, 'Q-02')).toBe('- [Q-01] Which SLA? (resolved)\n- [Q-02] (resolved) Who owns it?\n')
    expect(markQuestionResolved(md, 'Q-09')).toBe(md)
  })
})

describe('optimisticCoverage', () => {
  const old = {
    covered: [{ anchor: 'AC-01', text: 'a', task_keys: ['ALY-1.1'] }],
    uncovered: [{ anchor: 'AC-02', text: 'b' }],
    tasks_without_refs: [{ id: 't', key: 'ALY-1.9', title: 'x' }],
    deprecated_refs: [],
  }
  it('keeps covering tasks, drops removed anchors, adds new ones as uncovered', () => {
    const next = optimisticCoverage(old, '- [AC-01] a2\n- [AC-03] c\n- [BR-01] rule\n')
    expect(next?.covered).toEqual([{ anchor: 'AC-01', text: 'a2', task_keys: ['ALY-1.1'] }])
    expect(next?.uncovered).toEqual([{ anchor: 'AC-03', text: 'c' }])
    expect(next?.tasks_without_refs).toEqual(old.tasks_without_refs)
  })
  it('does nothing without cached coverage', () => {
    expect(optimisticCoverage(undefined, '- [AC-01] a')).toBeUndefined()
  })
})

describe('submitBlockedReasonFromStats (specs board, no request)', () => {
  it('blocks empty content and open items, allows ready specs, defers when the API has no has_content', () => {
    expect(submitBlockedReasonFromStats(stats({ has_content: false }))).toBe('Write content first')
    expect(submitBlockedReasonFromStats(stats({ has_content: true, open_items: 1 }))).toMatch(/1 open item \(/)
    expect(submitBlockedReasonFromStats(stats({ open_items: 3 }))).toMatch(/3 open items/)
    expect(submitBlockedReasonFromStats(stats({ has_content: true }))).toBeNull()
    expect(submitBlockedReasonFromStats(stats())).toBeUndefined()
    expect(submitBlockedReasonFromStats(undefined)).toBeUndefined()
  })
})

describe('board keyboard codes', () => {
  it('Space picks up (Enter keeps opening cards) and Space / Enter drop', () => {
    expect(BOARD_KEYBOARD_CODES.start).toEqual(['Space'])
    expect(BOARD_KEYBOARD_CODES.end).toEqual(['Space', 'Enter'])
    expect(BOARD_KEYBOARD_CODES.cancel).toEqual(['Escape'])
  })
})
