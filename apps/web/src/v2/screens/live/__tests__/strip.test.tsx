import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeLiveRun, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'

const h = vi.hoisted(() => ({ renders: [] as string[] }))
vi.mock('../components/SessionStateBadge', () => ({
  SessionStateBadge: ({ chip, compact }: { chip: { kind: string; label: string }; compact?: boolean }) => {
    h.renders.push(chip.kind)
    return <span data-testid="state" data-compact={compact ? '' : undefined} data-kind={chip.kind}>{chip.label}</span>
  },
}))

import { FleetStrip } from '../components/FleetStrip'
import { LIVE_VISIBLE_MAX } from '../model/focus'

afterEach(() => {
  cleanup()
  h.renders = []
})

const bind = (specKey: string) => ({
  epic: null,
  spec: { key: specKey, title: 'T' },
  taskKey: `${specKey}.1`,
  source: 'task_start',
})

const run = (id: string, over = {}) => makeLiveRun({ id, shortId: id, role: 'session', binding: null, ...over })

const cards = () => screen.getAllByRole('button')
const ids = () => cards().map((c) => c.getAttribute('data-short-id'))

describe('FleetStrip order and card content (AC-01)', () => {

  it('orders by rank with attention first and dims ended cards', () => {
    const runs = [
      run('s111', { lastEventAt: '2026-10-20T10:00:00.000Z' }),
      run('e111', { endedAt: '2026-10-20T11:00:00.000Z', state: 'ended' }),
      run('b111', { role: 'bridge' }),
      run('a111', { attention: 'needs_you', state: 'waiting_input', lastEventAt: '2026-10-20T09:00:00.000Z' }),
    ]
    render(<FleetStrip runs={runs} specs={[]} focusedId="b111" onFocus={() => {}} />)
    expect(ids()).toEqual(['b111', 'a111', 's111', 'e111'])
    expect(cards()[3].closest('li')).toHaveAttribute('data-ended')
    expect(cards()[3].className).toContain('opacity-60')
    expect(cards()[0].className).not.toContain('opacity-60')
    expect(within(cards()[1]).getByText('needs you')).toBeInTheDocument()
    expect(within(cards()[3]).queryByText('needs you')).toBeNull()
  })

  it('lists a run without a short id last with a placeholder and focuses it by run id (ALY-209 BR-02, ALY-215 AC-20)', async () => {
    const onFocus = vi.fn()
    const nullRun = makeLiveRun({ id: 'run-null', shortId: null, role: 'session', binding: null })
    render(<FleetStrip runs={[nullRun, run('b111')]} specs={[]} focusedId="b111" onFocus={onFocus} />)
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[1]).toHaveAttribute('data-run-id', 'run-null')
    expect(within(items[1]).getByText('—')).toBeInTheDocument()
    await userEvent.setup().click(within(items[1]).getByRole('button'))
    expect(onFocus).toHaveBeenCalledWith('run-null')
  })

  it('reaches a run without a short id by keyboard and never marks it focused when nothing is (ALY-209)', async () => {
    const onFocus = vi.fn()
    const nullRun = makeLiveRun({ id: 'run-null', shortId: null, role: 'session', binding: null })
    render(<FleetStrip runs={[nullRun, run('b111')]} specs={[]} focusedId={null} onFocus={onFocus} />)
    const [first, last] = screen.getAllByRole('button')
    expect(last).not.toHaveAttribute('aria-current')
    act(() => first.focus())
    const user = userEvent.setup()
    await user.keyboard('{ArrowRight}')
    expect(last).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onFocus).toHaveBeenCalledWith('run-null')
  })

  it('does not show attention on an ended run', () => {
    const r = run('e111', { endedAt: '2026-10-20T11:00:00.000Z', state: 'ended', attention: 'error' })
    render(<FleetStrip runs={[r]} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(screen.queryByText('error')).toBeNull()
  })

  // ALY-264 AC-27, BR-01, D-11: the strip card renders the same session chip as the card.
  it('shows the AC-27 chip: crew out while crew runs, needs you over crew out, never idle, ended over an orphan', () => {
    const crew = [makeLiveSubagent({ state: 'running' })]
    const runs = [
      run('w111', { state: 'working', subagents: crew }),
      run('i111', { state: 'idle', subagents: crew }),
      run('q111', { state: 'waiting_input', subagents: crew }),
      run('x111', { state: 'error', subagents: crew }),
      run('n111', { state: 'idle', subagents: [] }),
      run('o111', { state: 'idle', subagents: crew, endedAt: '2026-10-20T11:00:00.000Z' }),
    ]
    render(<FleetStrip runs={runs} specs={[]} focusedId={null} onFocus={() => {}} />)
    const state = (id: string) => document.querySelector(`[data-short-id="${id}"] [data-testid="state"]`)?.textContent ?? null
    expect(state('w111')).toBe('▶ crew out 1')
    expect(state('i111')).toBe('▶ crew out 1')
    expect(state('q111')).toBe('? needs you')
    expect(state('x111')).toBe('✕ error')
    expect(state('n111')).toBe('▶ working')
    expect(state('o111')).toBe('✓ ended')
  })

  it('renders the line variants', () => {
    const sub = makeLiveSubagent({ state: 'running' })
    const done = makeLiveSubagent({ id: 'x2', state: 'ended' })
    const runs = [
      run('b111', { role: 'bridge', binding: bind('ALY-2'), subagents: [sub, done] }),
      run('n111', { binding: null, agentKind: 'codex' }),
      run('h111', { binding: { hidden: true } as never }),
      run('p111', { binding: bind('ALY-3') }),
    ]
    runs.push(
      run('m111', { role: 'bridge', mode: 'mission', specKeys: ['ALY-3', 'ALY-2', 'ALY-4'], binding: bind('ALY-3') }),
      run('e111', { role: 'bridge', binding: bind('ALY-2'), subagents: [sub], state: 'ended', endedAt: '2026-10-20T11:00:00.000Z' }),
    )
    render(<FleetStrip runs={runs} specs={[makeLiveSpec({ key: 'ALY-2' })]} focusedId={null} onFocus={() => {}} />)
    const line = (id: string) => document.querySelector(`[data-short-id="${id}"] [data-line]`)?.textContent
    // LtDesk engine strip: agent · KEY[ +n] | no spec · bridge <mode> | session · N out.
    expect(line('b111')).toBe('claude-code · ALY-2 · bridge · 1 out')
    expect(line('n111')).toBe('codex · no spec · session · 0 out')
    expect(line('h111')).toBe('claude-code · no spec · session · 0 out')
    expect(line('p111')).toBe('claude-code · ALY-3 · session · 0 out')
    expect(line('m111')).toBe('claude-code · ALY-3 +2 · bridge mission · 0 out')
    expect(line('e111')).toBe('claude-code · ALY-2 · bridge · 0 out')
  })

  it('draws the bar and level from the working-on spec only, as the LtTreeDesk strip lvl (ALY-264 AC-06 v4)', () => {
    const t = (key: string, status: 'done' | 'todo') => ({ key, title: key, status, blocked: false, position: 0, dependsOn: [] })
    const specs = [
      makeLiveSpec({ key: 'ALY-2', tasks: [t('ALY-2.1', 'done'), t('ALY-2.2', 'todo')] }),
      makeLiveSpec({ key: 'ALY-3', tasks: [t('ALY-3.1', 'done')] }),
      makeLiveSpec({ key: 'ALY-9', tasks: [t('ALY-9.1', 'done')] }),
    ]
    const runs = [run('m111', { specKeys: ['ALY-3', 'ALY-2', 'ALY-5'], binding: bind('ALY-3') })]
    render(<FleetStrip runs={runs} specs={specs} focusedId={null} onFocus={() => {}} />)
    expect(cards()[0].querySelector('[data-level]')).toHaveTextContent('1/1')
    expect(within(cards()[0]).getByRole('img')).toHaveAttribute('data-total', '1')
  })

  it('leads with the bound spec over a spec the session only read, line and level (ALY-264 AC-06 v4, LV-38)', () => {
    const t = (key: string, status: 'done' | 'todo') => ({ key, title: key, status, blocked: false, position: 0, dependsOn: [] })
    const specs = [
      makeLiveSpec({ key: 'ALY-263', tasks: [t('ALY-263.1', 'done')] }),
      makeLiveSpec({ key: 'ALY-264', tasks: [t('ALY-264.1', 'done'), t('ALY-264.2', 'todo'), t('ALY-264.3', 'todo')] }),
    ]
    const runs = [run('w111', { specKeys: ['ALY-263', 'ALY-264'], binding: bind('ALY-264') })]
    render(<FleetStrip runs={runs} specs={specs} focusedId={null} onFocus={() => {}} />)
    expect(cards()[0].querySelector('[data-line]')).toHaveTextContent('claude-code · ALY-264 +1 · session · 0 out')
    expect(cards()[0].querySelector('[data-level]')).toHaveTextContent('1/3')
    expect(within(cards()[0]).getByRole('img')).toHaveAttribute('data-total', '3')
  })

  it('counts a bound spec that specKeys does not carry, and says "no spec" only when both are empty (ALY-264 AC-06 v4)', () => {
    const t = (key: string) => ({ key, title: key, status: 'done' as const, blocked: false, position: 0, dependsOn: [] })
    const specs = [makeLiveSpec({ key: 'ALY-5', tasks: [t('ALY-5.1')] })]
    const runs = [
      run('a111', { specKeys: [], binding: bind('ALY-5') }),
      run('b111', { specKeys: ['ALY-7', 'ALY-8'], binding: bind('ALY-9') }),
      run('c111', { specKeys: [], binding: bind('ALY-6') }),
      run('d111', { specKeys: [], binding: null }),
    ]
    render(<FleetStrip runs={runs} specs={specs} focusedId={null} onFocus={() => {}} />)
    const card = (id: string) => document.querySelector(`[data-short-id="${id}"]`)!
    expect(card('a111').querySelector('[data-line]')).toHaveTextContent('claude-code · ALY-5 · session · 0 out')
    expect(card('a111').querySelector('[data-level]')).toHaveTextContent('1/1')
    expect(card('b111').querySelector('[data-line]')).toHaveTextContent('claude-code · ALY-9 +2 · session · 0 out')
    // A bound spec missing from the snapshot: no bar, and never "no spec".
    expect(card('c111').querySelector('[data-line]')).toHaveTextContent('claude-code · ALY-6 · session · 0 out')
    expect(card('c111').querySelector('[data-level]')).toBeNull()
    expect(card('d111').querySelector('[data-line]')).toHaveTextContent('claude-code · no spec · session · 0 out')
    expect(card('d111').querySelector('[data-level]')).toHaveTextContent('no spec')
  })

  it('shows the mini level bar from the bound spec only', () => {
    const runs = [run('b111', { binding: bind('ALY-2') }), run('n111')]
    render(<FleetStrip runs={runs} specs={new Map([['ALY-2', makeLiveSpec({ key: 'ALY-2' })]])} focusedId={null} onFocus={() => {}} />)
    expect(within(cards()[0]).getByRole('img')).toBeInTheDocument()
    expect(within(cards()[1]).queryByRole('img')).toBeNull()
  })

  it('renders markup-like values as text', () => {
    const r = run('a111', { agentKind: '<img src=x onerror=alert(1)>' })
    render(<FleetStrip runs={[r]} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(document.querySelector('img')).toBeNull()
    expect(cards()[0].textContent).toContain('<img src=x')
  })
})

describe('FleetStrip keyboard and focus (AC-02)', () => {
  const runs = ['a111', 'b111', 'c111'].map((id, i) => run(id, { lastEventAt: `2026-10-20T10:0${3 - i}:00.000Z` }))

  it('marks the focused card with aria-current and the nav current surface, no outline at rest (LV-72)', () => {
    render(<FleetStrip runs={runs} specs={[]} focusedId="b111" onFocus={() => {}} />)
    expect(cards()[1]).toHaveAttribute('aria-current', 'true')
    expect(cards()[0]).not.toHaveAttribute('aria-current')
    expect(cards()[1]).toHaveClass('border-ay-b', 'bg-ay-as')
    expect(cards()[0]).not.toHaveClass('bg-ay-as')
    for (const token of ['border-ay-a', 'outline', 'outline-2', 'outline-offset-2', 'outline-ay-a']) {
      expect(cards()[1].classList.contains(token)).toBe(false)
    }
    expect(cards()[1]).toHaveClass('focus-visible:outline')
  })

  it('moves with Right and Left (clamped) and focuses with Enter', () => {
    const onFocus = vi.fn()
    render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    act(() => cards()[0].focus())
    expect(cards().map((c) => c.tabIndex)).toEqual([0, -1, -1])
    fireEvent.keyDown(cards()[0], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(cards()[0])
    fireEvent.keyDown(cards()[0], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(cards()[1])
    expect(cards().map((c) => c.tabIndex)).toEqual([-1, 0, -1])
    fireEvent.keyDown(cards()[1], { key: 'ArrowRight' })
    fireEvent.keyDown(cards()[2], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(cards()[2])
    fireEvent.keyDown(cards()[2], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(cards()[1])
    expect(onFocus).not.toHaveBeenCalled()
    fireEvent.keyDown(cards()[1], { key: 'Enter' })
    expect(onFocus).toHaveBeenCalledTimes(1)
    expect(onFocus).toHaveBeenCalledWith('b111')
    fireEvent.keyDown(cards()[1], { key: 'Home' })
    expect(document.activeElement).toBe(cards()[0])
    fireEvent.keyDown(cards()[0], { key: 'End' })
    expect(document.activeElement).toBe(cards()[2])
  })

  it('focuses on click', () => {
    const onFocus = vi.fn()
    render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    fireEvent.click(cards()[2])
    expect(onFocus).toHaveBeenCalledWith('c111')
  })

  it.each([
    ['altKey', { altKey: true }],
    ['ctrlKey', { ctrlKey: true }],
    ['metaKey', { metaKey: true }],
    ['shiftKey', { shiftKey: true }],
  ])('ignores arrows with %s and does not prevent default', (_n, mod) => {
    render(<FleetStrip runs={runs} specs={[]} focusedId="b111" onFocus={() => {}} />)
    act(() => cards()[1].focus())
    const notPrevented = fireEvent.keyDown(cards()[1], { key: 'ArrowLeft', ...mod })
    expect(notPrevented).toBe(true)
    expect(document.activeElement).toBe(cards()[1])
  })

  it('ignores Enter with a modifier and Enter auto-repeat', () => {
    const onFocus = vi.fn()
    render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    fireEvent.keyDown(cards()[1], { key: 'Enter', metaKey: true })
    fireEvent.keyDown(cards()[1], { key: 'Enter', repeat: true })
    expect(onFocus).not.toHaveBeenCalled()
  })

  it('ignores an already handled key', () => {
    render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={() => {}} />)
    const wrap = cards()[0].closest('ul') as HTMLElement
    wrap.addEventListener('keydown', (e) => e.preventDefault(), true)
    act(() => cards()[0].focus())
    fireEvent.keyDown(cards()[0], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(cards()[0])
  })

  it('does not revive a stale roving choice after the focused session changes', () => {
    const onFocus = vi.fn()
    const { rerender } = render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    fireEvent.click(cards()[2])
    expect(cards().map((c) => c.tabIndex)).toEqual([-1, -1, 0])
    rerender(<FleetStrip runs={runs} specs={[]} focusedId="c111" onFocus={onFocus} />)
    rerender(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    expect(cards().map((c) => c.tabIndex)).toEqual([0, -1, -1])
  })

  it('handles a single card, a removed focused session, an unknown id and a non-card target', () => {
    const one = [run('a111')]
    const { rerender } = render(<FleetStrip runs={one} specs={[]} focusedId="a111" onFocus={() => {}} />)
    act(() => cards()[0].focus())
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) fireEvent.keyDown(cards()[0], { key })
    expect(document.activeElement).toBe(cards()[0])
    rerender(<FleetStrip runs={runs} specs={[]} focusedId="zzzz" onFocus={() => {}} />)
    expect(cards().map((c) => c.tabIndex)).toEqual([0, -1, -1])
    expect(cards().some((c) => c.hasAttribute('aria-current'))).toBe(false)
    rerender(<FleetStrip runs={runs} specs={[]} focusedId="b111" onFocus={() => {}} />)
    rerender(<FleetStrip runs={[runs[0], runs[2]]} specs={[]} focusedId="b111" onFocus={() => {}} />)
    expect(cards()).toHaveLength(2)
    expect(cards().map((c) => c.tabIndex)).toEqual([0, -1])
  })

  it('ignores keys on the "+N more" note', () => {
    const many = Array.from({ length: 22 }, (_, i) => run(`f${String(i).padStart(3, '0')}`))
    const onFocus = vi.fn()
    render(<FleetStrip runs={many} specs={[]} focusedId={null} onFocus={onFocus} />)
    const note = screen.getByText('+2 more')
    fireEvent.keyDown(note, { key: 'Enter' })
    fireEvent.keyDown(note, { key: 'ArrowRight' })
    expect(onFocus).not.toHaveBeenCalled()
  })

  it('does not listen on the document', () => {
    const onFocus = vi.fn()
    render(<FleetStrip runs={runs} specs={[]} focusedId="a111" onFocus={onFocus} />)
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(onFocus).not.toHaveBeenCalled()
  })
})

describe('FleetStrip performance (NFR-01)', () => {
  it('re-renders only the card whose run changed', () => {
    const base = ['a111', 'b111', 'c111'].map((id) => run(id))
    const onFocus = vi.fn()
    const { rerender } = render(<FleetStrip runs={base} specs={[]} focusedId="a111" onFocus={onFocus} />)
    h.renders = []
    const next = [base[0], { ...base[1], tool: 'Edit' }, base[2]]
    rerender(<FleetStrip runs={next} specs={[]} focusedId="a111" onFocus={onFocus} />)
    expect(h.renders).toHaveLength(1)
  })

  it('does not re-render cards for a new inline onFocus or an equal specs array', () => {
    const base = ['a111', 'b111', 'c111'].map((id) => run(id, { binding: bind('ALY-2') }))
    const spec = makeLiveSpec({ key: 'ALY-2' })
    const { rerender } = render(<FleetStrip runs={base} specs={[spec]} focusedId="a111" onFocus={() => {}} />)
    h.renders = []
    rerender(<FleetStrip runs={base} specs={[spec]} focusedId="a111" onFocus={() => {}} />)
    expect(h.renders).toHaveLength(0)
    rerender(<FleetStrip runs={base} specs={[{ ...spec, tasks: spec.tasks }]} focusedId="a111" onFocus={() => {}} />)
    expect(h.renders).toHaveLength(0)
  })

  it('re-renders exactly the old and the new focused card when the focus changes', () => {
    const base = ['a111', 'b111', 'c111'].map((id) => run(id))
    const { rerender } = render(<FleetStrip runs={base} specs={[]} focusedId="a111" onFocus={() => {}} />)
    h.renders = []
    rerender(<FleetStrip runs={base} specs={[]} focusedId="c111" onFocus={() => {}} />)
    expect(h.renders).toHaveLength(2)
  })

  it('caps at 20 cards and says how many are not shown', () => {
    const many = Array.from({ length: 25 }, (_, i) => run(`f${String(i).padStart(3, '0')}`))
    render(<FleetStrip runs={many} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(LIVE_VISIBLE_MAX).toBe(20)
    expect(cards()).toHaveLength(20)
    expect(screen.getByText('+5 more')).toBeInTheDocument()
  })
})

describe('FleetStrip design geometry (ALY-215 AC-09, D-23; Live.dc.html 197-205, 1015)', () => {
  const runs = [run('a111', { binding: bind('ALY-2') }), run('b111')]
  const specs = [makeLiveSpec({ key: 'ALY-2' })]

  it('is a nav "Sessions" holding the list of cards (ALY-259 AC-16)', () => {
    render(<FleetStrip runs={runs} specs={specs} focusedId="a111" onFocus={() => {}} />)
    const nav = screen.getByRole('navigation', { name: 'Sessions' })
    const list = within(nav).getByRole('list')
    expect(within(list).getAllByRole('button')).toHaveLength(2)
    expect(screen.queryByRole('list', { name: 'Sessions' })).toBeNull()
  })

  // ALY-215.16 (coordinator decision 2026-10-24: the design supersedes the ALY-206 card layout): row 1 is the
  // state glyph, the session label and the small short id on the left (ALY-264 AC-12), the attention chip alone on the right; row 2 the mono
  // muted line; row 3 the 6-high bar with the HUD level ("n/m", or "no spec" with no bar).
  it('lays the card out like the design: glyph and id, chip at the right, mono line, bar and HUD level', () => {
    const rows = [
      run('a111', { binding: bind('ALY-2'), attention: 'blocked', role: 'bridge' }),
      run('b111', { binding: null, agentKind: 'codex' }),
    ]
    render(<FleetStrip runs={rows} specs={specs} focusedId={null} onFocus={() => {}} />)
    const [bound, loose] = cards()
    const head = bound.querySelector<HTMLElement>('[data-head]')!
    const parts = [...head.children]
    expect(parts[0]).toHaveAttribute('data-testid', 'state')
    expect(parts[0]).toHaveAttribute('data-compact')
    // ALY-264 AC-12: the session label leads, the short id small and muted beside it.
    expect(parts[1]).toHaveAttribute('data-label')
    expect(parts[1]).toHaveTextContent('ALY-2 · Spec')
    expect(parts[1]).toHaveClass('truncate', 'font-semibold', 'text-ay-md', 'text-ay-t')
    expect(parts[2]).toHaveTextContent('a111')
    expect(parts[2]).toHaveClass('font-mono', 'text-ay-2xs', 'text-ay-m', 'shrink-0')
    expect(parts[parts.length - 1]).toHaveAttribute('data-attention', 'blocked')
    expect(loose.querySelector('[data-head] [data-attention]')).toBeNull()
    const line = bound.querySelector('[data-line]')!
    expect(line).toHaveClass('font-mono', 'text-ay-xs', 'text-ay-m', 'truncate')
    expect(head.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const level = bound.querySelector<HTMLElement>('[data-level]')!
    expect(level).toHaveTextContent('0/1')
    expect(level).toHaveClass('font-ay-hud', 'text-ay-2xs', 'text-ay-t2')
    expect(level.parentElement).toContainElement(within(bound).getByRole('img'))
    expect(loose.querySelector('[data-level]')).toHaveTextContent('no spec')
    expect(loose.querySelector('[data-level]')).toHaveClass('text-ay-m')
    expect(within(loose).queryByRole('img')).toBeNull()
    // Live.dc.html 1015: an unselected card with attention takes the attention color as its border.
    expect(bound).toHaveClass('border-ay-red')
    expect(loose).toHaveClass('border-ay-b')
  })

})

// ALY-264 AC-05, D-15: the base order is rank then start; while the pointer is over the strip or keyboard focus is
// visible inside it, rank-driven moves wait (cards keep live data and badges) and happen on leave, blur or Esc, with
// focus following the session id. Arrivals append meanwhile; an ended run keeps its slot until the release.
describe('FleetStrip stable order (AC-05, D-15)', () => {
  const at = (h: number) => `2026-10-20T${String(h).padStart(2, '0')}:00:00.000Z`
  const base = [run('a111', { startedAt: at(8) }), run('b111', { startedAt: at(9) }), run('c111', { startedAt: at(10) })]
  const needs = (r: ReturnType<typeof run>) => ({ ...r, attention: 'needs_you' as const, state: 'waiting_input' as const })
  const withC = [base[0], base[1], needs(base[2])]
  const strip = () => within(screen.getByRole('navigation', { name: 'Sessions' })).getByRole('list')
  const card = (id: string) => document.querySelector<HTMLElement>(`[data-run-key="${id}"]`)!
  const ui = (runs: readonly ReturnType<typeof run>[], focusedId: string | null = null) => (
    <FleetStrip runs={runs} specs={[]} focusedId={focusedId} onFocus={() => {}} />
  )

  it('orders by start time, never by the last event', () => {
    const { rerender } = render(ui(base))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
    rerender(ui([{ ...base[0], lastEventAt: at(7) }, base[1], { ...base[2], lastEventAt: at(13) }]))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
  })

  it('reorders by rank at once when nothing holds the strip', () => {
    const { rerender } = render(ui(base))
    rerender(ui(withC))
    expect(ids()).toEqual(['c111', 'a111', 'b111'])
  })

  it('holds the order while the pointer is over the strip, shows the new badge at once, re-sorts on leave', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerEnter(strip())
    rerender(ui(withC))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
    expect(within(card('c111')).getByText('needs you')).toBeInTheDocument()
    expect(card('c111')).toHaveClass('border-ay-warn')
    fireEvent.pointerLeave(strip())
    expect(ids()).toEqual(['c111', 'a111', 'b111'])
  })

  it('appends a session that arrives while held, and ranks it on release', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerEnter(strip())
    const early = needs(run('d111', { startedAt: at(7) }))
    rerender(ui([...base, early]))
    expect(ids()).toEqual(['a111', 'b111', 'c111', 'd111'])
    rerender(ui([...base, early, run('e111', { startedAt: at(6) })]))
    expect(ids()).toEqual(['a111', 'b111', 'c111', 'd111', 'e111'])
    fireEvent.pointerLeave(strip())
    expect(ids()).toEqual(['d111', 'e111', 'a111', 'b111', 'c111'])
  })

  it('keeps an ended session in its slot while held and moves it on release', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerEnter(strip())
    rerender(ui([{ ...base[0], state: 'ended', endedAt: at(11) }, base[1], base[2]]))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
    expect(card('a111').closest('li')).toHaveAttribute('data-ended')
    fireEvent.pointerLeave(strip())
    expect(ids()).toEqual(['b111', 'c111', 'a111'])
  })

  it('holds the order while a card has keyboard focus, and Esc re-sorts with focus following the session id', () => {
    const { rerender } = render(ui(base))
    act(() => card('a111').focus())
    fireEvent.keyDown(card('a111'), { key: 'ArrowRight' })
    expect(card('b111')).toHaveFocus()
    rerender(ui(withC))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
    expect(within(card('c111')).getByText('needs you')).toBeInTheDocument()
    fireEvent.keyDown(card('b111'), { key: 'Escape' })
    expect(ids()).toEqual(['c111', 'a111', 'b111'])
    expect(card('b111')).toHaveFocus()
    expect(cards().map((c) => c.tabIndex)).toEqual([-1, -1, 0])
  })

  it('Esc also releases a pointer hold', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerEnter(strip())
    act(() => card('b111').focus())
    rerender(ui(withC))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
    fireEvent.keyDown(card('b111'), { key: 'Escape' })
    expect(ids()).toEqual(['c111', 'a111', 'b111'])
    expect(card('b111')).toHaveFocus()
  })

  it('re-sorts when keyboard focus leaves the strip', () => {
    const { rerender } = render(
      <>
        {ui(base)}
        <button type="button">outside</button>
      </>,
    )
    act(() => card('b111').focus())
    rerender(
      <>
        {ui(withC)}
        <button type="button">outside</button>
      </>,
    )
    expect(ids().slice(0, 3)).toEqual(['a111', 'b111', 'c111'])
    act(() => screen.getByRole('button', { name: 'outside' }).focus())
    expect(ids().slice(0, 3)).toEqual(['c111', 'a111', 'b111'])
  })

  it('does not hold for focus that came from the pointer (not focus-visible)', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerDown(card('b111'))
    act(() => card('b111').focus())
    rerender(ui(withC))
    expect(ids()).toEqual(['c111', 'a111', 'b111'])
  })

  // A press that focuses nothing (Safari does not focus a clicked button; a press on the gap or the "+N more" note;
  // a touch pan) must not mark the next keyboard focus as pointer-origin.
  it('holds for keyboard focus after a press that ended without focusing anything', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerDown(card('b111'))
    fireEvent.pointerUp(card('b111'))
    act(() => card('b111').focus())
    rerender(ui(withC))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
  })

  it('holds for keyboard focus after a cancelled press', () => {
    const { rerender } = render(ui(base))
    fireEvent.pointerDown(strip())
    fireEvent.pointerCancel(strip())
    act(() => card('b111').focus())
    rerender(ui(withC))
    expect(ids()).toEqual(['a111', 'b111', 'c111'])
  })

  it('keeps one card in the tab order when the session with keyboard focus leaves the snapshot while held', () => {
    const { rerender } = render(ui(base))
    act(() => card('a111').focus())
    fireEvent.keyDown(card('a111'), { key: 'ArrowRight' })
    expect(card('b111')).toHaveFocus()
    rerender(ui([base[0], needs(base[2])]))
    // The focus left with the card: that is focus leaving the strip, so the hold is released and the strip re-sorts.
    expect(ids()).toEqual(['c111', 'a111'])
    expect(cards().filter((c) => c.tabIndex === 0)).toHaveLength(1)
    act(() => cards().find((c) => c.tabIndex === 0)!.focus())
    fireEvent.keyDown(card('c111'), { key: 'ArrowRight' })
    expect(card('a111')).toHaveFocus()
  })

  it('keeps holding while a card that has no keyboard focus leaves the snapshot', () => {
    const { rerender } = render(ui(base))
    act(() => card('a111').focus())
    rerender(ui([base[0], base[1], needs(base[2]), needs(run('d111', { startedAt: at(7) }))].filter((r) => r.id !== 'b111')))
    expect(ids()).toEqual(['a111', 'c111', 'd111'])
    expect(card('a111')).toHaveFocus()
  })
})

// ALY-264 AC-12 (strip part), D-04, D-18: the card leads with the session label (sessionLabel precedence) as plain
// text, the short id small beside it and the source tag "label · <source>".
describe('FleetStrip session label (AC-12)', () => {
  const label = (id: string) => document.querySelector(`[data-short-id="${id}"] [data-label]`)
  const tag = (id: string) => document.querySelector(`[data-short-id="${id}"] [data-label-source]`)

  it.each<[string, Partial<ReturnType<typeof run>>, string, string]>([
    ['name', { label: 'Refactor auth', labelSource: 'explicit', binding: bind('ALY-2') }, 'Refactor auth', 'name'],
    ['spec', { label: 'Fix the parser', labelSource: 'ai', binding: bind('ALY-2') }, 'ALY-2 · Strip spec', 'spec'],
    ['auto title', { label: 'Fix the parser', labelSource: 'ai' }, 'Fix the parser', 'auto title'],
    ['fallback', { agentKind: 'codex', cwdBase: 'allye-app' }, 'codex · allye-app · ', 'fallback'],
  ])('shows the %s source', (_n, over, text, source) => {
    render(<FleetStrip runs={[run('a111', over)]} specs={[makeLiveSpec({ key: 'ALY-2', title: 'Strip spec' })]} focusedId={null} onFocus={() => {}} />)
    expect(label('a111')?.textContent).toContain(text)
    expect(label('a111')).not.toHaveAttribute('title')
    expect(tag('a111')).toHaveTextContent(`label · ${source}`)
    expect(tag('a111')).toHaveAttribute('data-label-source', source)
    expect(tag('a111')).toHaveClass('font-mono', 'text-ay-2xs', 'text-ay-m')
    const id = label('a111')?.nextElementSibling
    expect(id).toHaveTextContent('a111')
  })

  it('updates the label when a better source appears', () => {
    const r = run('a111', { label: 'Fix the parser', labelSource: 'ai' })
    const { rerender } = render(<FleetStrip runs={[r]} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(tag('a111')).toHaveTextContent('label · auto title')
    rerender(<FleetStrip runs={[{ ...r, label: 'Ship it', labelSource: 'explicit' }]} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(label('a111')).toHaveTextContent('Ship it')
    expect(tag('a111')).toHaveTextContent('label · name')
  })

  it('renders a hostile label as plain text', () => {
    const r = run('a111', { label: '<img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>', labelSource: 'explicit' })
    render(<FleetStrip runs={[r]} specs={[]} focusedId={null} onFocus={() => {}} />)
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelector('a')).toBeNull()
    expect(label('a111')?.textContent).toContain('<img src=x')
  })
})
