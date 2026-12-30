import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import { CaptainCard } from '../components/CaptainCard'
import { CaptainElapsed, CaptainHeadline } from '../components/CaptainElapsed'
import { TaskPips } from '../components/TaskPips'
import { Timeline, type TimelineProps } from '../components/Timeline'
import { useFollow } from '../hooks/use-follow'
import { clarityOf, type Clarity, type ClarityInput, type ClarityStep } from '../model/clarity'
import { treeClarity } from '../model/clarity-tree'
import { mergeTimeline } from '../model/timeline'
import type { TreeModel } from '../model/tree'
import { HOSTILE_CAP, HOSTILE_PHRASES, expectInert } from './helpers/hostile-phrases'

// ALY-284 AC-12..AC-16, AC-42, AC-52, AC-54, AC-05's "no backward step": the pinned Captain card through the real model
// and the real Timeline. What jsdom cannot show (the card really pinned after a scroll) is .16's browser proof; here
// the classes and the arithmetic.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const TASKS = [
  { key: 'ALY-9.1', title: 'First thing', status: 'done' },
  { key: 'ALY-9.2', title: 'Second thing', status: 'in_progress' },
  { key: 'ALY-9.3', title: 'Third thing', status: 'todo' },
] as const

const crewStep = (role: string, roleLabel: string, line: string | null): ClarityStep => ({ taskKey: 'ALY-9.2', running: true, role, roleLabel, line })

const item = (s: number, text: string, more: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(s), text, ...more })

function model(over: Partial<ClarityInput> = {}, clock?: number): Clarity {
  const items = [item(1, 'Read spec ALY-9'), item(2, 'Fetch from git'), item(3, 'Dispatch Pilot'), item(4, 'Set up the mission')]
  return clarityOf({ tasks: TASKS, steps: [], mode: 'mission', watcherPassed: false, reopenedAfterWatcher: false, pr: null, state: 'working', trail: { items, count: items.length }, texts: true, ...over }, clock)
}

const ENDED: Partial<ClarityInput> = { state: 'ended', tasks: TASKS.map((t) => ({ ...t, status: 'done' as const })) }

function Harness({ c, compact = false, motion = true }: { c: Clarity; compact?: boolean; motion?: boolean }) {
  const pinnedRef = useRef<HTMLDivElement | null>(null)
  return <CaptainCard runId={LIVE_RUN_UUID} clarity={c} compact={compact} motion={motion} pinnedRef={pinnedRef} />
}

const card = () => screen.getByRole('region', { name: 'Commander' })
const phrases = () => [...card().querySelectorAll('[data-phrase]')].map((li) => li.querySelector('[data-agent-said]')?.textContent)
const subLine = () => card().querySelector('[data-captain-sub]')?.textContent ?? null
const headline = () => card().querySelector('[data-captain-headline]')
const elapsed = () => card().querySelector('[data-captain-elapsed]')?.textContent ?? null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0 + 10_000)
  resetLiveClock()
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Moves the shared clock to `T0 + s` and ticks. */
const tickTo = (s: number) => act(() => setLiveServerOffset(T0 + s * 1000 - Date.now()))

describe('Captain card fields (AC-12, AC-13, AC-03)', () => {
  it('shows the glyph, title, stage chip, elapsed, headline with a cursor, position, left and the task title', () => {
    render(<Harness c={model()} />)
    const region = card()
    expect(region.querySelector('[data-glyph], svg')).not.toBeNull()
    expect(within(region).getByText('Commander')).toHaveClass('font-ay-hud', 'uppercase', 'text-ay-a')
    expect(within(region).getByText('between steps')).toHaveAttribute('data-tone', 'accent')
    expect(elapsed()).toBe('7s')
    expect(headline()?.textContent).toBe('▸ Dispatch Pilot▍')
    expect(headline()?.querySelector('.live-blink')).not.toBeNull()
    expect(within(region).getByText('ALY-9.2 · 2 of 3')).toBeInTheDocument()
    expect(within(region).getByText('2 left')).toBeInTheDocument()
    expect(within(region).getByText('Second thing')).toBeInTheDocument()
  })

  it('reads "none left" at 0 and "All tasks done" when finished', () => {
    render(<Harness c={model({ tasks: ENDED.tasks })} />)
    expect(within(card()).getByText('none left')).toBeInTheDocument()
    expect(within(card()).getByText('All tasks done')).toBeInTheDocument()
    expect(within(card()).getByText('all 3 done')).toBeInTheDocument()
  })

  it('shows the PR as a chip while tasks remain, and only then', () => {
    const { unmount } = render(<Harness c={model({ pr: 38 })} />)
    expect(within(card()).getByText('PR #38')).toBeInTheDocument()
    unmount()
    render(<Harness c={model({ pr: 38, tasks: ENDED.tasks })} />)
    expect(within(card()).getByText('PR #38 open · wrapping up')).toBeInTheDocument()
    expect(within(card()).queryByText('PR #38')).toBeNull()
  })

  it('shows the last three phrases with the newest marked', () => {
    render(<Harness c={model()} />)
    expect(phrases()).toEqual(['Fetch from git', 'Dispatch Pilot', 'Set up the mission'])
    const rows = [...card().querySelectorAll('[data-phrase]')]
    expect(rows.map((r) => r.querySelector('[data-mark]')?.textContent)).toEqual(['·', '·', '▸'])
    expect(rows[2]).toHaveClass('text-ay-t2')
    expect(rows[0]).toHaveClass('text-ay-m')
  })

  it('sub line: "N actions so far" with no step running, the trail count', () => {
    render(<Harness c={model({ trail: { items: [item(1, 'Read spec ALY-9')], count: 30 } })} />)
    expect(subLine()).toBe('30 actions so far')
  })

  it('sub line: "crew out N:" with the last two running steps as Role · line', () => {
    const steps = [crewStep('pilot', 'Pilot', 'Old line'), crewStep('copilot', 'Copilot', 'Run the hook tests'), crewStep('shield', 'Shield', null)]
    render(<Harness c={model({ steps })} />)
    expect(subLine()).toBe('crew out 3:  Copilot · Run the hook tests   Shield · starting…')
  })

  it('ended: no headline, elapsed, phrases or actions line; a dashed fold expands the whole list, oldest first (AC-13, AC-52)', async () => {
    const user = userEvent.setup()
    render(<Harness c={model(ENDED)} />)
    expect(headline()).toBeNull()
    expect(elapsed()).toBeNull()
    expect(phrases()).toEqual([])
    expect(subLine()).toBeNull()
    expect(within(card()).getByText('ended')).toHaveAttribute('data-tone', 'muted')
    expect(card().querySelector('[data-captain-card]')).toHaveClass('border-ay-b', 'bg-ay-p')
    const fold = within(card()).getByRole('button', { name: '▸ 4 Commander actions' })
    expect(fold).toHaveClass('border-dashed', 'border-ay-b2')
    expect(fold.className).toContain('focus-visible:outline')
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    await user.click(fold)
    expect(within(card()).getByRole('button', { name: '▾ 4 Commander actions' })).toHaveAttribute('aria-expanded', 'true')
    expect(phrases()).toEqual(['Read spec ALY-9', 'Fetch from git', 'Dispatch Pilot', 'Set up the mission'])
    expect([...card().querySelectorAll('[data-mark]')].map((m) => m.textContent)).toEqual(['·', '·', '·', '·'])
  })

})

describe('Captain card density (AC-14)', () => {
  it('the phone draws no time column, two phrases and the smaller sizes', () => {
    render(<Harness c={model()} compact />)
    expect(card().querySelector('[data-time]')).toBeNull()
    expect(phrases()).toEqual(['Dispatch Pilot', 'Set up the mission'])
    expect(card().querySelector('[data-captain-card]')).toHaveClass('p-ay-8', 'gap-ay-8')
    expect(card().querySelector('[data-captain-glyph]')).toHaveClass('size-ay-24')
    expect(headline()).toHaveClass('text-ay-md')
  })

  it('the desktop draws the time of the first line, the 28 glyph and the board padding', () => {
    render(<Harness c={model()} />)
    expect(card().querySelector('[data-time]')?.textContent).toMatch(/^\d\d:\d\d:01$/)
    expect(card().querySelector('[data-captain-card]')).toHaveClass('px-ay-12', 'py-ay-10', 'gap-ay-10')
    expect(card().querySelector('[data-captain-glyph]')).toHaveClass('size-ay-28')
    expect(headline()).toHaveClass('text-ay-base')
  })

  it('reduced motion: no animation class, the cursor stays', () => {
    render(<Harness c={model()} motion={false} />)
    expect(card().querySelector('.live-blink, .live-bob')).toBeNull()
    expect(headline()?.textContent).toContain('▍')
  })

})

describe('structure only (AC-42, D-12)', () => {
  const secret = 'Run the secret suite'
  const carried = { items: [item(1, secret, { tu: 'tu-1' })], count: 4 }
  const off = (over: Partial<ClarityInput> = {}) => model({ trail: carried, texts: false, ...over })

  const expectNoPhrase = () => {
    const region = card()
    expect(region.textContent).not.toContain(secret)
    expect(region.textContent).not.toContain('crew out')
    for (const el of [region, ...region.querySelectorAll('*')]) {
      expect(el.getAttribute('aria-label') ?? '').not.toContain(secret)
      expect(el.getAttribute('title') ?? '').not.toContain(secret)
    }
  }

  it('texts false with a fixture that still carries items: no line, no headline, no elapsed, no crew line; "N actions"', () => {
    render(<Harness c={off({ steps: [crewStep('pilot', 'Pilot', secret)] })} />)
    expectNoPhrase()
    expect(headline()).toBeNull()
    expect(elapsed()).toBeNull()
    expect(phrases()).toEqual([])
    expect(subLine()).toBe('4 actions')
    expect(within(card()).getByText('ALY-9.2 · 2 of 3')).toBeInTheDocument()
    expect(within(card()).getByText('2 left')).toBeInTheDocument()
    expect(within(card()).getByText('Second thing')).toBeInTheDocument()
    expect(card().querySelectorAll('[data-pip]')).toHaveLength(3)
  })

  it('a withheld shape (no items, a count) shows "N actions"', () => {
    render(<Harness c={model({ trail: { items: [], count: 7 }, texts: false })} />)
    expect(subLine()).toBe('7 actions')
  })

  it('a null trail shows no sub line, and the structure stays: no empty shell', () => {
    render(<Harness c={model({ trail: null, texts: false })} />)
    expect(subLine()).toBeNull()
    expect(within(card()).getByText('between steps')).toBeInTheDocument()
    expect(within(card()).getByText('ALY-9.2 · 2 of 3')).toBeInTheDocument()
  })

  it('ended with texts off: no fold (there is nothing to expand), the withheld count stays', () => {
    render(<Harness c={off(ENDED)} />)
    expectNoPhrase()
    expect(within(card()).queryByRole('button')).toBeNull()
    expect(subLine()).toBe('4 actions')
  })
})

describe('hostile phrases (AC-54)', () => {
  it.each(HOSTILE_PHRASES)('$name is inert, stripped and capped in every line of the card', ({ raw, clean }) => {
    const trail = { items: [item(1, raw)], count: 1 }
    render(<Harness c={model({ trail, steps: [crewStep('pilot', 'Pilot', raw)] })} />)
    expect(phrases()).toEqual([clean])
    expect(headline()?.querySelector('[data-agent-said]')?.textContent).toBe(clean)
    expect(card().querySelector('[data-captain-sub] [data-agent-said]')?.textContent).toBe(clean)
    expect(raw.length > HOSTILE_CAP ? clean.length : HOSTILE_CAP).toBe(HOSTILE_CAP)
    expectInert(card())
  })
})

describe('accessibility (AC-52)', () => {
  it('is a labelled region and no live region announces a phrase', () => {
    render(<Harness c={model()} />)
    expect(card().tagName).toBe('DIV')
    const region = card()
    for (const el of [region, ...region.querySelectorAll('*')]) {
      expect(el.hasAttribute('aria-live')).toBe(false)
      expect(['status', 'alert', 'log']).not.toContain(el.getAttribute('role'))
    }
  })
})

describe('sticky (AC-12, C-06)', () => {

  it('the stylesheet gives everything focus can reach in the list the scroll margin, the card itself aside (AC-15)', () => {
    const css = readFileSync(join(__dirname, '../live-static.css'), 'utf8')
    expect(css).toMatch(/\.live-tl-list li\[data-node-id\] \{\s*scroll-margin-top: var\(--ay-live-captain-h\);/)
    // jsdom's engine cannot take this `:is()` whole: its arguments are matched one by one, on real elements.
    const list = /^\.live-tl-list :is\((.*)\) \{\s*scroll-margin-top: var\(--ay-live-captain-h\);/m.exec(css)?.[1] ?? ''
    const reached = list.split(', ')
    const { container } = render(
      <div className="live-tl-list">
        <button type="button" />
        <input aria-label="Type an answer" />
        <textarea aria-label="Message" />
        <a href="#x">link</a>
        <section tabIndex={-1} />
        <button type="button" data-captain-fold="" />
      </div>,
    )
    const matched = (query: string) => reached.some((selector) => container.querySelector(query)?.matches(selector))
    expect(matched('button:not([data-captain-fold])')).toBe(true)
    expect(matched('input')).toBe(true)
    expect(matched('textarea')).toBe(true)
    expect(matched('a')).toBe(true)
    expect(matched('[tabindex]')).toBe(true)
    expect(matched('[data-captain-fold]')).toBe(false)
  })
})

describe('follow mode below the card (AC-15)', () => {
  type Box = { top: number; height: number }

  const nodeOf = (id: string): TreeModel['nodes'][number] => ({ id, kind: 'task', label: id, title: id, taskKey: null, rows: [], startedAt: null, endedAt: null, queued: false, defaultOpen: true, taskStatus: null })
  const MODEL: TreeModel = { nodes: [nodeOf('active')], rootRows: [], running: 1, ended: false }

  function Tree({ pinned }: { pinned: number | null }) {
    const pinnedRef = useRef<HTMLDivElement | null>(null)
    const follow = useFollow({ runId: 'r', model: MODEL, pinnedRef })
    return (
      <main data-testid="page">
        <div ref={follow.listRef} data-testid="list">
          {pinned === null ? null : <div ref={pinnedRef} data-testid="pinned" />}
          <ul>
            <li data-node-id="active" data-testid="active" />
          </ul>
        </div>
      </main>
    )
  }

  /** The scroll a render asks for, on the phone's page or the desktop list. */
  function landing({ pinned, node, listScrolls = false }: { pinned: number | null; node: Box; listScrolls?: boolean }): { el: string; to: number }[] {
    const boxes: Record<string, Box> = { page: { top: 100, height: 700 }, list: { top: 100, height: 620 }, active: node }
    const moved: { el: string; to: number }[] = []
    if (pinned !== null) boxes.pinned = { top: 100, height: pinned }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = boxes[this.getAttribute('data-testid') ?? ''] ?? { top: 0, height: 0 }
      return { top: box.top, bottom: box.top + box.height, height: box.height, left: 0, right: 390, width: 390 } as DOMRect
    })
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, to: number) {
      moved.push({ el: this.getAttribute('data-testid') ?? '', to })
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('data-testid') === 'list' && listScrolls ? 2000 : 620
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(620)
    render(<Tree pinned={pinned} />)
    return moved
  }

  it('a node above the box lands right below the card', () => {
    // The box starts at 100 and the card takes 180, so the node's top goes to 280: the scroll moves by 50 - 280.
    expect(landing({ pinned: 180, node: { top: 50, height: 44 } })).toEqual([{ el: 'page', to: -230 }])
  })

  it('a node hidden under the card moves out, though it sits inside the box', () => {
    expect(landing({ pinned: 180, node: { top: 200, height: 44 } })).toEqual([{ el: 'page', to: -80 }])
  })

  it('the margin clears a fractional card: the height rounds up, on the page and on the list (F-3)', () => {
    // 100 + 169.375 is a bottom of 269.375: a node at 269.5 is 0.5 short of the 170 of room.
    expect(landing({ pinned: 169.375, node: { top: 269.5, height: 44 } })).toEqual([{ el: 'page', to: -0.5 }])
  })

  it('a node just below the card stays where it is', () => {
    expect(landing({ pinned: 180, node: { top: 280, height: 44 } })).toEqual([])
  })

  it('the list that scrolls itself gets the same room', () => {
    expect(landing({ pinned: 180, node: { top: 200, height: 44 }, listScrolls: true })).toEqual([{ el: 'list', to: -80 }])
  })

  it('a node taller than the room left under the card, filling it, never moves', () => {
    expect(landing({ pinned: 180, node: { top: 150, height: 700 } })).toEqual([])
  })

  it('no card: the arithmetic of a session without one', () => {
    expect(landing({ pinned: null, node: { top: 200, height: 44 } })).toEqual([])
  })
})

describe('TaskPips', () => {
  it('renders every pip it is given, and at most `max`', () => {
    const { container, rerender } = render(<TaskPips pips={['done', 'live', 'todo', 'todo']} />)
    expect(container.querySelectorAll('[data-pip]')).toHaveLength(4)
    rerender(<TaskPips pips={['done', 'live', 'todo', 'todo']} max={2} />)
    expect([...container.querySelectorAll('[data-pip]')].map((p) => p.getAttribute('data-pip'))).toEqual(['done', 'live'])
  })
})

describe('the clock leaves (AC-04, AC-05, NFR-01)', () => {
  const pushed = { items: [item(0, 'Run the tests', { tu: 'tu-1' })], count: 1 }

  it('a pushed command ticks; the stored copy with `end` arriving late never steps the display back', () => {
    const { rerender } = render(<CaptainElapsed runId="r1" clarity={model({ trail: pushed })} />)
    tickTo(30)
    expect(screen.getByText('30s')).toBeInTheDocument()
    const stored = { items: [item(0, 'Run the tests', { tu: 'tu-1', end: at(25), ok: true })], count: 1 }
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: stored })} />)
    expect(screen.getByText('30s')).toBeInTheDocument()
    tickTo(40)
    expect(screen.getByText('30s')).toBeInTheDocument()
  })

  it('an `end` later than the display moves it forward, once, and it stays final', () => {
    const { rerender } = render(<CaptainElapsed runId="r1" clarity={model({ trail: pushed })} />)
    tickTo(20)
    const stored = { items: [item(0, 'Run the tests', { tu: 'tu-1', end: at(25), ok: true })], count: 1 }
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: stored })} />)
    expect(screen.getByText('25s')).toBeInTheDocument()
    tickTo(60)
    expect(screen.getByText('25s')).toBeInTheDocument()
  })

  it('a release of the hold to a new line may legitimately drop', () => {
    const items = [item(0, 'Check the diff'), item(5, 'Run a command')]
    const c = model({ trail: { items, count: 2 } })
    render(<CaptainElapsed runId="r1" clarity={c} />)
    tickTo(19)
    expect(screen.getByText('19s')).toBeInTheDocument()
    tickTo(20)
    // "Run a command" (at 5 s) takes over at the informative line's +20 s.
    expect(screen.getByText('15s')).toBeInTheDocument()
  })

  it('a new line with the same words is a new line: the mark of the old one does not hold it', () => {
    const first = { items: [item(0, 'Check the heavy lock')], count: 1 }
    const { rerender } = render(<CaptainElapsed runId="r1" clarity={model({ trail: first })} />)
    tickTo(30)
    expect(screen.getByText('30s')).toBeInTheDocument()
    const second = { items: [item(0, 'Check the heavy lock'), item(29, 'Check the heavy lock')], count: 2 }
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: second })} />)
    expect(screen.getByText('1s')).toBeInTheDocument()
  })

  it('a headline gone (Detailed Live off) drops the mark: the line that comes back carries nothing', () => {
    const { rerender, container } = render(<CaptainElapsed runId="r1" clarity={model({ trail: pushed })} />)
    tickTo(30)
    expect(screen.getByText('30s')).toBeInTheDocument()
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: { items: [], count: 1 }, texts: false })} />)
    expect(container).toBeEmptyDOMElement()
    const stored = { items: [item(0, 'Run the tests', { tu: 'tu-1', end: at(25), ok: true })], count: 1 }
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: stored })} />)
    expect(screen.getByText('25s')).toBeInTheDocument()
  })

  it('another run never inherits the mark', () => {
    const { rerender } = render(<CaptainElapsed runId="r1" clarity={model({ trail: pushed })} />)
    tickTo(30)
    const ended = { items: [item(0, 'Run the tests', { tu: 'tu-1', end: at(10) })], count: 1 }
    rerender(<CaptainElapsed runId="r2" clarity={model({ trail: ended })} />)
    expect(screen.getByText('10s')).toBeInTheDocument()
  })

  it('a command of an ended run with no end reported has no time to show, and leaves no mark', () => {
    const { rerender, container } = render(<CaptainElapsed runId="r1" clarity={model({ trail: pushed })} />)
    tickTo(30)
    expect(screen.getByText('30s')).toBeInTheDocument()
    rerender(<CaptainElapsed runId="r1" clarity={model({ trail: pushed, state: 'ended' })} />)
    expect(container).toBeEmptyDOMElement()
    tickTo(60)
    expect(container).toBeEmptyDOMElement()
  })

  it('leaves the Captain card as it was: ticking while live, no time and no headline once ended', () => {
    const { unmount } = render(<Harness c={model({ trail: pushed })} />)
    tickTo(30)
    expect(elapsed()).toBe('30s')
    unmount()
    render(<Harness c={model({ trail: pushed, state: 'ended' })} />)
    expect(elapsed()).toBeNull()
    expect(headline()).toBeNull()
  })

  it('a replay shows exactly its fixed time: no mark, forward or on a backward seek', () => {
    const c = model({ trail: pushed })
    const { rerender } = render(<CaptainElapsed runId="r1" clarity={c} atMs={T0 + 40_000} />)
    expect(screen.getByText('40s')).toBeInTheDocument()
    rerender(<CaptainElapsed runId="r1" clarity={c} atMs={T0 + 12_000} />)
    expect(screen.getByText('12s')).toBeInTheDocument()
    tickTo(90)
    expect(screen.getByText('12s')).toBeInTheDocument()
  })

  it('shows nothing without a headline', () => {
    const { container } = render(<CaptainElapsed runId="r1" clarity={model({ trail: null, texts: false })} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('the headline swaps at the release in the leaf, with no new model', () => {
    const c = model({ trail: { items: [item(0, 'Check the diff'), item(5, 'Run a command')], count: 2 } })
    render(<CaptainHeadline clarity={c} motion={false} />)
    tickTo(19)
    expect(screen.getByText('Check the diff')).toBeInTheDocument()
    tickTo(20)
    expect(screen.getByText('Run a command')).toBeInTheDocument()
  })

  it('the headline of a replay reads its fixed time', () => {
    const c = model({ trail: { items: [item(0, 'Check the diff'), item(5, 'Run a command')], count: 2 } })
    const { rerender } = render(<CaptainHeadline clarity={c} motion={false} atMs={T0 + 21_000} />)
    expect(screen.getByText('Run a command')).toBeInTheDocument()
    rerender(<CaptainHeadline clarity={c} motion={false} atMs={T0 + 6000} />)
    expect(screen.getByText('Check the diff')).toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// Through the real Timeline

const SPEC_KEY = 'ALY-9'
const bound = { binding: { epic: null, spec: { key: SPEC_KEY, title: 'Nine' }, taskKey: null, source: 'launch' } }
const missionRun = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', ...bound, ...over })

function specOf(status: LiveTaskStatus = 'in_progress'): LiveSpec {
  const task = (key: string, title: string, position: number) => ({ key, title, status, blocked: false, position, dependsOn: [] })
  return makeLiveSpec({ key: SPEC_KEY, tasks: [task(`${SPEC_KEY}.1`, 'First thing', 0), task(`${SPEC_KEY}.2`, 'Second thing', 1)] })
}

const stepOf = (key: string, taskKey: string, end: number | null) =>
  makeLiveStep({ key, id: key, subId: null, agentKey: null, role: 'pilot', taskKey, segment: 0, attempt: null, state: end === null ? 'running' : 'ended', outcome: 'pass', outcomeCode: 'pass', startedAt: at(0), endedAt: end === null ? null : at(end), desc: 'Pilot: Dispatch', summary: null, next: null, checks: null, findings: null })

const pageOf = (steps: LiveStep[], runTrail: LiveEventsPage['runTrail'] = null): LiveEventsPage => ({ events: [], nextBefore: null, steps, runTrail })

function propsOf(run: LiveRun, spec: LiveSpec | null, page: LiveEventsPage, over: { detailedLive?: boolean; compact?: boolean; clarityOff?: boolean } = {}): TimelineProps {
  const specs = spec === null ? [] : [spec]
  const entries = mergeTimeline({ pages: [page], tail: [], run })
  const events: UseLiveRunEventsResult = { pages: [page], tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null, fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn() }
  return {
    run,
    entries,
    events,
    specs,
    compact: over.compact ?? false,
    reducedMotion: false,
    onOpenKey: vi.fn(),
    ...(over.clarityOff === true ? {} : { clarity: treeClarity({ run, entries, specs, pages: [page], detailedLive: over.detailedLive ?? true }) }),
  }
}

const RUN_TRAIL = { items: [item(1, 'Read spec ALY-9'), item(2, 'Fetch from git')], verbs: [], count: 2 }

describe('the card in the flight log (AC-12, AC-16)', () => {
  it('is the first row after the root, outside the phases list and inside the scrolling list', () => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL }), specOf(), pageOf([stepOf('a', 'ALY-9.1', null)]))} />)
    const region = card()
    const root = document.querySelector('li[data-kind="root"]')
    expect(root?.contains(region)).toBe(true)
    expect(region.closest('.live-tl-list')).not.toBeNull()
    expect(region.closest('li[data-node-id]')).toBeNull()
    const phases = screen.getByRole('list', { name: 'Phases and tasks' })
    expect(phases.contains(region)).toBe(false)
    expect(region.compareDocumentPosition(phases) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(phases.querySelector('li')?.dataset.kind).toBe('node')
  })

  it('a mission without crew shows the run trail in the card and not at the root', () => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL }), specOf(), pageOf([]))} />)
    expect(phrases()).toEqual(['Read spec ALY-9', 'Fetch from git'])
    expect(document.querySelector('[data-entry-id="session"]')).toBeNull()
  })

  it('a mission with no story yet shows the card, never the empty state', () => {
    render(<Timeline {...propsOf(missionRun({ trail: null }), specOf('todo'), pageOf([]))} />)
    expect(within(card()).getByText('planning')).toBeInTheDocument()
    expect(screen.queryByText(/no steps|nothing/i)).toBeNull()
  })

  it.each([
    ['the layer is on, no mission', { spec: null, clarityOff: false }],
    ['the layer is off', { spec: specOf(), clarityOff: true }],
  ])('%s: the root trail stays exactly as today, and no card', (_name, { spec, clarityOff }) => {
    const props = propsOf(missionRun({ trail: RUN_TRAIL, ...(spec === null ? { binding: null, specKeys: [] } : {}) }), spec, pageOf([]), { clarityOff })
    render(<Timeline {...props} />)
    expect(document.querySelector('[data-entry-id="session"]')).not.toBeNull()
    expect(screen.queryByRole('region', { name: 'Commander' })).toBeNull()
  })

  it('a session that only read a spec keeps the Session row: no card and no Finish (ALY-284.20, D-09)', () => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL, binding: null, specKeys: ['ALY-9'] }), specOf('todo'), pageOf([]))} />)
    expect(document.querySelector('[data-entry-id="session"]')).not.toBeNull()
    expect(screen.queryByRole('region', { name: 'Commander' })).toBeNull()
    expect(document.querySelector('li[data-kind="finish"]')).toBeNull()
  })

  it('a lost bind with an ended crew step stays a mission (ALY-284.20, LV-152)', () => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL, binding: null, specKeys: ['ALY-9'] }), specOf('todo'), pageOf([stepOf('a', 'ALY-9.1', 10)]))} />)
    expect(card()).toBeInTheDocument()
    expect(document.querySelector('[data-entry-id="session"]')).toBeNull()
  })

  it('Detailed Live off: the same session shows the structure and no phrase', () => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL }), specOf(), pageOf([stepOf('a', 'ALY-9.1', null)]), { detailedLive: false })} />)
    expect(card().textContent).not.toContain('Read spec')
    expect(card().textContent).not.toContain('Fetch from git')
    expect(subLine()).toBe('2 actions')
    expect(within(card()).getByText('building')).toBeInTheDocument()
  })

  it.each([
    [false, 'pt-ay-10'],
    [true, 'pt-ay-8'],
  ])('compact %s: the scroller has no top padding, or the card would stick that far below its top (F-2)', (compact, padding) => {
    render(<Timeline {...propsOf(missionRun({ trail: RUN_TRAIL }), specOf(), pageOf([]), { compact })} />)
    const list = card().closest<HTMLElement>('.live-tl-list')
    expect(list?.className).not.toMatch(/\bpt-ay-/)
    expect(list?.firstElementChild).toHaveClass(padding)
    expect(list?.firstElementChild?.contains(card())).toBe(true)
  })

})
