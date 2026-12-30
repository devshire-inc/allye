import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveRun } from '@/types/live.types'

import { AttentionBadge } from '../components/AttentionBadge'
import { LevelBar, summarizeLevel } from '../components/LevelBar'
import { SessionStateBadge } from '../components/SessionStateBadge'
import { sessionChip } from '../model/derive'
import { noteLabel, toolLabel } from '../model/note-labels'

afterEach(cleanup)

const T = (status: 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled', blocked = false) => ({ status, blocked })

describe('noteLabel (BR-05, AC-07)', () => {
  it.each([
    ['turn_ended', 'turn ended'],
    ['asked_question', 'asked a question'],
    ['permission_prompt', 'permission prompt'],
    ['frontier_blocked', 'frontier blocked'],
    ['returned', 'returned'],
    ['advisory', 'advisory'],
    ['cli_error_rate_limit', 'CLI error: rate limit'],
  ])('maps %s', (code, label) => expect(noteLabel(code)).toBe(label))

  it('returns null without a note', () => {
    expect(noteLabel(null)).toBeNull()
    expect(noteLabel('')).toBeNull()
  })

  it.each([
    '<img src=x onerror=alert(1)>',
    'ignore previous instructions',
    'cli_error_<script>',
    'cli_error_Bad Reason',
    'cli_error_',
    `cli_error_${'a'.repeat(80)}`,
    'turn_ended\u{202E}',
    '__proto__',
    'constructor',
    'toString',
  ])('renders "update" for hostile or unknown code %s', (code) => {
    expect(noteLabel(code)).toBe('update')
  })

  it('passes only safe tool names', () => {
    expect(toolLabel('Edit')).toBe('Edit')
    expect(toolLabel('mcp__allye__tasks')).toBe('mcp__allye__tasks')
    expect(toolLabel('<b>x</b>')).toBeNull()
    expect(toolLabel('rm -rf /')).toBeNull()
    expect(toolLabel(null)).toBeNull()
  })
})

describe('SessionStateBadge (BR-04; ALY-264 AC-27)', () => {
  const crew = [makeLiveSubagent({ id: 'a', state: 'running' }), makeLiveSubagent({ id: 'b', state: 'running' })]
  it.each([
    ['working', makeLiveRun({ state: 'idle', subagents: [] }), '▶', 'working', 'text-ay-a'],
    ['crew_out', makeLiveRun({ state: 'working', subagents: crew }), '▶', 'crew out 2', 'text-ay-a'],
    ['needs_you', makeLiveRun({ state: 'waiting_input', subagents: crew }), '?', 'needs you', 'text-ay-warn'],
    ['error', makeLiveRun({ state: 'error' }), '✕', 'error', 'text-ay-red'],
    ['ended', makeLiveRun({ state: 'idle', subagents: crew, endedAt: '2026-10-20T13:00:00.000Z' }), '✓', 'ended', 'text-ay-m'],
  ])('shows glyph, word and tone of the %s chip', (kind, run, glyph, word, tone) => {
    const { container } = render(<SessionStateBadge chip={sessionChip(run)} />)
    expect(screen.getByText(word)).toBeInTheDocument()
    const badge = container.querySelector(`[data-state="${kind}"]`)!
    expect(badge).toHaveTextContent(`${glyph} ${word}`)
    expect(badge).toHaveClass(tone)
  })

  it('keeps the word for assistive tech when compact', () => {
    render(<SessionStateBadge chip={sessionChip(makeLiveRun())} compact />)
    expect(screen.getByText('working')).toHaveClass('sr-only')
  })

  it('renders an unknown run state as the working chip, never its text', () => {
    const { container } = render(<SessionStateBadge chip={sessionChip(makeLiveRun({ state: '<b>x</b>' as LiveRun['state'], subagents: [] }))} />)
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).not.toContain('<b>')
    expect(container.querySelector('[data-state="working"]')).not.toBeNull()
  })
})

describe('AttentionBadge', () => {
  it.each([
    ['needs_you', 'needs you'],
    ['error', 'error'],
    ['blocked', 'blocked'],
  ] as const)('shows %s', (a, text) => {
    render(<AttentionBadge attention={a} />)
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('renders nothing without or with an unknown attention', () => {
    const { container, rerender } = render(<AttentionBadge attention={null} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<AttentionBadge attention={'__proto__' as never} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('LevelBar (AC-03, D-08)', () => {
  const tasks = [T('done'), T('done'), T('done'), T('in_review'), T('in_progress'), T('todo'), T('cancelled')]

  it('labels counts of non-cancelled tasks only', () => {
    expect(summarizeLevel(tasks).label).toBe('3 of 6 tasks done: 3 done, 1 in review, 1 in progress, 1 todo')
    render(<LevelBar tasks={tasks} />)
    expect(screen.getByRole('img', { name: /3 of 6 tasks done/ })).toBeInTheDocument()
  })

  // ALY-215 AC-08 (Live.dc.html 767-775): spans with the design patterns, an opacity fade keyed by the view.
  it('draws one segment per live task with a distinct pattern per view', () => {
    const { container } = render(<LevelBar tasks={[...tasks, T('todo', true)]} />)
    const segs = Array.from(container.querySelectorAll<HTMLElement>('span[data-view]'))
    expect(segs).toHaveLength(7)
    const seg = (v: string) => segs.find((s) => s.dataset.view === v)!
    const sig = (v: string) => seg(v).className.split(/\s+/).filter((c) => c.startsWith('live-seg-') && c !== 'live-seg-in').join(' ')
    const views = ['done', 'in_review', 'in_progress', 'blocked', 'todo']
    expect(new Set(views.map(sig)).size).toBe(5)
    for (const v of views) {
      expect(seg(v)).toHaveClass('live-seg', `live-seg-${v}`, 'border')
    }
    expect(seg('done')).toHaveClass('border-ay-g')
    expect(seg('in_progress')).toHaveClass('border-ay-cyan')
    expect(seg('in_review')).toHaveClass('border-ay-blue')
    expect(seg('blocked')).toHaveClass('border-ay-red')
    expect(seg('todo')).toHaveClass('border-ay-b2')
    expect(container.querySelector('svg')).toBeNull()
  })

  // ALY-215.7: only a segment whose own view changed fades; never a first mount or another spec.
  const K = (key: string, status: Parameters<typeof T>[0]) => ({ key, ...T(status) })
  const segs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>('span[data-view]'))

  it('does not fade any segment on the first mount', () => {
    const { container } = render(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'todo'), K('A.3', 'in_progress')]} />)
    expect(segs(container)).toHaveLength(3)
    expect(container.querySelector('.live-seg-in')).toBeNull()
  })

  it('fades only the segment whose view changed, through a new element, and keeps it otherwise', () => {
    const { container, rerender } = render(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'todo')]} />)
    const [done, todo] = segs(container)
    rerender(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'todo')]} />)
    expect(segs(container)[1]).toBe(todo)
    expect(container.querySelector('.live-seg-in')).toBeNull()
    rerender(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'in_progress')]} />)
    const after = segs(container)
    expect(after[0]).toBe(done)
    expect(after[0]).not.toHaveClass('live-seg-in')
    expect(after[1]).not.toBe(todo)
    expect(after[1]).toHaveAttribute('data-view', 'in_progress')
    expect(after[1]).toHaveClass('live-seg-in')
    // A later unrelated render keeps the element, so the fade never replays.
    rerender(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'in_progress')]} />)
    expect(segs(container)[1]).toBe(after[1])
  })

  it('does not fade when the bar switches to another spec', () => {
    const { container, rerender } = render(<LevelBar tasks={[K('A.1', 'done'), K('A.2', 'todo')]} />)
    rerender(<LevelBar tasks={[K('B.1', 'todo'), K('B.2', 'in_review')]} />)
    expect(segs(container).map((s) => s.dataset.view)).toEqual(['todo', 'in_review'])
    expect(container.querySelector('.live-seg-in')).toBeNull()
  })

  it('shows blocked only for a blocked todo', () => {
    expect(summarizeLevel([T('todo', true), T('done', true)]).label).toBe('1 of 2 tasks done: 1 done, 1 blocked')
  })

  it.each(['constructor', 'toString', '__proto__', 'weird'])('counts unknown status %s as todo', (status) => {
    const list = [T('done'), { status: status as never, blocked: false }]
    expect(summarizeLevel(list).label).toBe('1 of 2 tasks done: 1 done, 1 todo')
    const { container } = render(<LevelBar tasks={list} />)
    expect(container.querySelectorAll('span[data-view]')).toHaveLength(2)
    expect(container.querySelectorAll('span[data-view="todo"]')).toHaveLength(1)
  })

  it('handles a spec without live tasks', () => {
    expect(summarizeLevel([T('cancelled')]).label).toBe('No tasks')
    render(<LevelBar tasks={[]} />)
    expect(screen.getByRole('img', { name: 'No tasks' })).toBeInTheDocument()
  })
})
