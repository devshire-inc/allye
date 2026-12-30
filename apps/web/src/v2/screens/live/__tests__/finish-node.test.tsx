import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { queryKeys } from '@/lib/query-keys'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import { FinishNode } from '../components/FinishNode'
import { Timeline, type TimelineProps } from '../components/Timeline'
import { treeClarity } from '../model/clarity-tree'
import { mergeTimeline } from '../model/timeline'
import { HOSTILE_PHRASES, expectInert } from './helpers/hostile-phrases'

// ALY-284 AC-17, AC-18, AC-42, AC-53 (tree half), AC-54: the Finish node through the real model and the real Timeline,
// and the Detailed Live toggle through the real LiveScreen.

const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), getRunEvents: vi.fn(), getSettings: vi.fn() }))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/services/settings.service', () => ({ settingsService: { get: h.getSettings, update: vi.fn() } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

import LiveScreen from '../LiveScreen'

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const SPEC_KEY = 'ALY-9'
const bound = { binding: { epic: null, spec: { key: SPEC_KEY, title: 'Nine' }, taskKey: null, source: 'launch' } }
const missionRun = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', ...bound, ...over })

function specOf(status: LiveTaskStatus = 'done'): LiveSpec {
  const task = (key: string, title: string, position: number) => ({ key, title, status, blocked: false, position, dependsOn: [] })
  return makeLiveSpec({ key: SPEC_KEY, tasks: [task(`${SPEC_KEY}.1`, 'First thing', 0), task(`${SPEC_KEY}.2`, 'Second thing', 1)] })
}

const stepOf = (key: string, end: number | null) =>
  makeLiveStep({ key, id: key, subId: null, agentKey: null, role: 'pilot', taskKey: `${SPEC_KEY}.1`, segment: 0, attempt: null, state: end === null ? 'running' : 'ended', outcome: 'pass', outcomeCode: 'pass', startedAt: at(0), endedAt: end === null ? null : at(end), desc: 'Pilot: Dispatch', summary: null, next: null, checks: null, findings: null })

const pageOf = (steps: LiveStep[], runTrail: LiveEventsPage['runTrail'] = null): LiveEventsPage => ({ events: [], nextBefore: null, steps, runTrail })

const line = (s: number, text: string): LiveTrailItem => ({ at: at(s), text })
const trailOf = (items: LiveTrailItem[], count = items.length) => ({ items, verbs: [], count })

const AFTER = [line(11, 'Commit to git'), line(14, 'Update the mission log'), line(20, 'Fetch from git'), line(34, 'Dispatch Shield ALY-9'), line(40, 'Open the PR')]
const TRAIL = trailOf([line(1, 'Dispatch Pilot'), ...AFTER])
const REPORTED = pageOf([stepOf('a', 10)])

function propsOf(run: LiveRun, page: LiveEventsPage, spec: LiveSpec | null = specOf(), over: { detailedLive?: boolean; compact?: boolean; clarityOff?: boolean } = {}): TimelineProps {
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

const show = (run: LiveRun, page: LiveEventsPage = REPORTED, spec?: LiveSpec | null, over?: Parameters<typeof propsOf>[3]) => render(<Timeline {...propsOf(run, page, spec, over)} />)

const finishLi = () => document.querySelector<HTMLElement>('li[data-kind="finish"]')
const node = () => {
  const li = finishLi()
  if (li === null) throw new Error('no Finish node')
  return li
}
const head = () => node().querySelector('[data-finish-head]')
const chip = () => head()?.querySelector('[data-chip]')
const caret = () => head()?.querySelector('[data-finish-caret]')?.textContent
const meta = () => head()?.querySelector('[data-finish-meta]')?.textContent ?? ''
const phrases = () => [...node().querySelectorAll('[data-phrase]')].map((li) => li.querySelector('[data-agent-said]')?.textContent)
const note = () => node().querySelector('[data-finish-note]')?.textContent ?? null

const ENDED = { state: 'ended', endedAt: at(50), endReason: 'stop' } as Partial<LiveRun>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0 + 60_000)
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

describe('following the Finish node (ALY-284.20, amends C-05)', () => {
  /** Finish sits `finishTop` down a `main` of 700; anything else takes no room. */
  let finishTop: number
  let moved: number[]

  beforeEach(() => {
    finishTop = 900
    moved = []
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = this.tagName === 'MAIN' ? { top: 0, height: 700 } : this.matches('li[data-kind="finish"]') ? { top: finishTop, height: 120 } : { top: 0, height: 0 }
      return { top: box.top, bottom: box.top + box.height, height: box.height, left: 0, right: 390, width: 390 } as DOMRect
    })
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, to: number) {
      if (this.tagName === 'MAIN') moved.push(to)
    })
  })

  const inMain = (props: TimelineProps) => (
    <main>
      <Timeline {...props} />
    </main>
  )

  it('keeps a live Finish in view, and again as the captain\'s lines arrive', () => {
    const { rerender } = render(inMain(propsOf(missionRun({ trail: trailOf(AFTER.slice(0, 1)) }), REPORTED)))
    expect(moved).toEqual([320])
    moved = []
    finishTop = 960
    rerender(inMain(propsOf(missionRun({ trail: trailOf(AFTER) }), REPORTED)))
    expect(moved).toEqual([380])
    expect(document.querySelector('[data-following]')).not.toBeNull()
  })

  it('marks the row only while it reads finishing', () => {
    render(inMain(propsOf(missionRun({ trail: TRAIL }), REPORTED)))
    expect(node()).toHaveAttribute('data-finish-live')
    cleanup()
    render(inMain(propsOf(missionRun({ trail: TRAIL, ...ENDED }), REPORTED)))
    expect(node()).not.toHaveAttribute('data-finish-live')
    cleanup()
    render(inMain(propsOf(missionRun({ trail: TRAIL }), REPORTED, specOf('in_review'))))
    expect(node()).not.toHaveAttribute('data-finish-live')
  })

  it('moves nothing to an ended Finish', () => {
    render(inMain(propsOf(missionRun({ trail: TRAIL, ...ENDED }), REPORTED)))
    expect(moved).toEqual([])
  })

  it('moves nothing with the layer off: there is no Finish to keep', () => {
    render(inMain(propsOf(missionRun({ trail: TRAIL }), REPORTED, specOf(), { clarityOff: true })))
    expect(finishLi()).toBeNull()
    expect(moved).toEqual([])
  })

  it('a manual fold stops following it, as any node', async () => {
    const { rerender } = render(inMain(propsOf(missionRun({ trail: trailOf(AFTER.slice(0, 1)) }), REPORTED)))
    moved = []
    act(() => screen.getAllByRole('button', { expanded: false }).find((b) => b.hasAttribute('data-node-head'))?.click())
    expect(document.querySelector('[data-following]')).toBeNull()
    finishTop = 960
    rerender(inMain(propsOf(missionRun({ trail: trailOf(AFTER) }), REPORTED)))
    expect(moved).toEqual([])
  })
})

describe('the node (AC-17)', () => {
  it('sits after the Final gates node and before the root state rows, with the star and the label', () => {
    show(missionRun({ trail: TRAIL, ...ENDED }))
    const rows = [...screen.getByRole('list', { name: 'Phases and tasks' }).children].map((li) => (li as HTMLElement).dataset)
    const finish = rows.findIndex((d) => d.kind === 'finish')
    expect(rows[finish - 1].nodeId).toBe('gates')
    expect(rows[finish + 1].kind).toBe('state')
    expect(head()?.querySelector('[data-glyph="star"]')).not.toBeNull()
    expect(within(node()).getAllByText('Finish')).toHaveLength(1)
  })

  it('is one row: a mission has neither a session row nor a second Finish', () => {
    show(missionRun({ trail: TRAIL }))
    expect(document.querySelectorAll('li[data-kind="finish"]')).toHaveLength(1)
    expect(document.querySelector('[data-entry-id="session"]')).toBeNull()
  })

  it('never joins the model nodes the tabs read', () => {
    show(missionRun({ trail: TRAIL }))
    expect(node()).not.toHaveAttribute('data-node-id')
    expect(screen.queryByRole('tab', { name: /finish/i })).toBeNull()
  })

  it.each([
    ['the layer is on, no mission', missionRun({ binding: null, specKeys: [], trail: TRAIL }), null, false],
    ['the layer is off', missionRun({ trail: TRAIL }), specOf(), true],
  ])('%s: no Finish', (_name, run, spec, clarityOff) => {
    show(run, REPORTED, spec, { clarityOff })
    expect(finishLi()).toBeNull()
  })

  it('finishing: the lit row, the accent chip, the text, no PR yet', () => {
    show(missionRun({ trail: TRAIL }))
    expect(chip()?.textContent).toBe('▶ finishing')
    expect(chip()).toHaveAttribute('data-tone', 'accent')
    expect(head()).toHaveClass('border-solid', 'border-ay-a', 'bg-ay-as')
    expect(head()?.querySelector('[data-glyph="star"]')).toHaveClass('text-ay-a')
    expect(within(node()).getByText('Finish')).toHaveClass('text-ay-a')
    expect(within(node()).getByText('Final tests · push · PR')).toBeInTheDocument()
  })

  it('finishing with no line yet: lit, and no caret (frame 139)', () => {
    show(missionRun({ trail: trailOf([line(1, 'Dispatch Pilot')]) }))
    expect(chip()?.textContent).toBe('▶ finishing')
    expect(head()).toHaveClass('border-ay-a')
    expect(caret()).toBe('·')
    expect(meta()).toBe('')
  })

  it('stays finishing through the PR, and reads the PR (frames 170 to 175, F-1)', () => {
    show(missionRun({ trail: TRAIL, pr: 38 }))
    expect(chip()?.textContent).toBe('▶ finishing')
    expect(within(node()).getByText('Final tests ✓ · PR #38 opened')).toBeInTheDocument()
  })

  it('done: the ok chip on a plain row (frame 176)', () => {
    show(missionRun({ trail: TRAIL, pr: 38, ...ENDED }))
    expect(chip()?.textContent).toBe('✓ done')
    expect(chip()).toHaveAttribute('data-tone', 'ok')
    expect(head()).toHaveClass('border-solid', 'border-ay-b', 'bg-ay-p')
    expect(head()).not.toHaveClass('opacity-60')
    expect(head()?.querySelector('[data-glyph="star"]')).toHaveClass('text-ay-g')
    expect(within(node()).getByText('Final tests ✓ · PR #38 opened')).toBeInTheDocument()
  })

  it('queued: a dashed chip on a dashed row at 0.6 (frame 1)', () => {
    show(missionRun({ trail: TRAIL }), pageOf([]), specOf('in_progress'))
    expect(chip()?.textContent).toBe('queued')
    expect(chip()).toHaveAttribute('data-dashed', 'true')
    expect(chip()).toHaveAttribute('data-tone', 'muted')
    expect(head()).toHaveClass('border-dashed', 'border-ay-b', 'bg-transparent', 'opacity-60')
    expect(head()?.querySelector('[data-glyph="star"]')).toHaveClass('text-ay-m')
  })

  it('is no button: the head folds nothing, as on the board', () => {
    show(missionRun({ trail: TRAIL }))
    expect(head()?.tagName).toBe('DIV')
    expect(head()?.closest('button')).toBeNull()
  })
})

describe('the captain list (AC-18)', () => {
  it('before the tasks are done: no lines, no caret, no time, no card', () => {
    show(missionRun({ trail: TRAIL }), pageOf([stepOf('a', null)]), specOf('in_progress'))
    expect(caret()).toBe('·')
    expect(phrases()).toEqual([])
    expect(node().querySelector('[data-finish-card]')).toBeNull()
    expect(within(node()).queryByRole('button')).toBeNull()
    expect(node().querySelector('[data-time]')?.textContent).toBe('')
  })

  it('all done but a step running: still no lines', () => {
    show(missionRun({ trail: TRAIL }), pageOf([stepOf('a', 10), stepOf('b', null)]))
    expect(caret()).toBe('·')
    expect(phrases()).toEqual([])
  })

  it('finishing: the caret, the time of the first line, the last three lines with the newest marked (frames 142 to 175)', () => {
    show(missionRun({ trail: TRAIL }))
    expect(caret()).toBe('▾')
    expect(node().querySelector('[data-time]')?.textContent).toMatch(/^\d\d:\d\d:11$/)
    expect(phrases()).toEqual(['Fetch from git', 'Dispatch Shield ALY-9', 'Open the PR'])
    const rows = [...node().querySelectorAll('[data-phrase]')]
    expect(rows.map((r) => r.querySelector('[data-mark]')?.textContent)).toEqual(['·', '·', '▸'])
    expect(rows[2]).toHaveClass('text-ay-t2')
    expect(node().querySelector('[data-finish-card]')).toHaveClass('border-ay-a', 'bg-ay-as')
  })

  it('finishing has no fold: the board draws the tail (fold null on every live capf row)', () => {
    show(missionRun({ trail: TRAIL }))
    expect(within(node()).queryByRole('button')).toBeNull()
  })

  it('counts housekeeping: a list of housekeeping alone shows', () => {
    show(missionRun({ trail: trailOf([line(11, 'Update task ALY-9.1'), line(12, 'Update the mission log')]) }))
    expect(phrases()).toEqual(['Update task ALY-9.1', 'Update the mission log'])
  })

  it('the duration runs to now in a leaf: a tick moves it and never renders the node', () => {
    const { clarity } = propsOf(missionRun({ trail: TRAIL }), REPORTED)
    const finish = clarity?.finish
    if (finish == null) throw new Error('no model')
    let reads = 0
    const counted = new Proxy(finish, {
      get(target, key, receiver) {
        reads += 1
        return Reflect.get(target, key, receiver)
      },
    })
    render(
      <ul>
        <FinishNode finish={counted} compact={false} motion />
      </ul>,
    )
    tickTo(71)
    expect(meta()).toBe('1m 00s')
    const before = reads
    tickTo(101)
    expect(meta()).toBe('1m 30s')
    expect(reads).toBe(before)
  })

  it('the duration stops at the last line once the PR is reported (frames 170 to 175)', () => {
    show(missionRun({ trail: TRAIL, pr: 38 }))
    expect(meta()).toBe('29s')
    tickTo(200)
    expect(meta()).toBe('29s')
  })

  it('ended: folded under a dashed fold of the list, which opens every line, oldest first, none marked (frame 176)', async () => {
    const user = userEvent.setup()
    show(missionRun({ trail: TRAIL, ...ENDED }))
    expect(caret()).toBe('▾')
    expect(meta()).toBe('29s')
    expect(phrases()).toEqual([])
    expect(node().querySelector('[data-finish-card]')).toHaveClass('border-ay-b', 'bg-ay-p')
    const fold = within(node()).getByRole('button', { name: '▸ 5 Commander actions' })
    expect(fold).toHaveClass('border-dashed', 'border-ay-b2')
    expect(fold.className).toContain('focus-visible:outline')
    // Its look stays; a coarse pointer gets a 44 px hit area (F-9, NFR-03).
    expect(fold).toHaveClass('py-ay-2', 'relative', 'coarse:after:absolute', 'coarse:after:inset-x-ay-0', 'coarse:after:-inset-y-ay-14')
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(fold).not.toHaveAttribute('aria-controls')
    await user.click(fold)
    const open = within(node()).getByRole('button', { name: '▾ 5 Commander actions' })
    expect(open).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(open.getAttribute('aria-controls') ?? '')?.querySelectorAll('[data-phrase]')).toHaveLength(5)
    expect(phrases()).toEqual(AFTER.map((l) => l.text))
    expect([...node().querySelectorAll('[data-mark]')].map((m) => m.textContent)).toEqual(['·', '·', '·', '·', '·'])
    await user.click(open)
    expect(phrases()).toEqual([])
  })

  it('ended with no line after the report: a done chip on a quiet row, no caret (board)', () => {
    show(missionRun({ trail: trailOf([line(1, 'Dispatch Pilot')]), ...ENDED }))
    expect(chip()?.textContent).toBe('✓ done')
    expect(head()).toHaveClass('border-dashed', 'opacity-60')
    expect(caret()).toBe('·')
  })

  it('the fold keeps the scroll margin of the list: it is no card fold (AC-15)', () => {
    show(missionRun({ trail: TRAIL, ...ENDED }))
    expect(within(node()).getByRole('button')).not.toHaveAttribute('data-captain-fold')
  })

  it('a count above the kept items: "showing the newest N of COUNT" and "at least", to now and to the last line', () => {
    const run = (over: Partial<LiveRun>) => missionRun({ trail: trailOf(TRAIL.items, 120), ...over })
    const { unmount } = show(run({}))
    expect(note()).toBe('showing the newest 3 of 120')
    tickTo(71)
    expect(meta()).toBe('at least 1m 00s')
    unmount()
    show(run(ENDED))
    expect(note()).toBe('showing the newest 5 of 120')
    expect(meta()).toBe('at least 29s')
  })

  it('the live note counts the rows on screen: two on the phone, under the same duration', () => {
    show(missionRun({ trail: trailOf(TRAIL.items, 120) }), REPORTED, specOf(), { compact: true })
    expect(phrases()).toHaveLength(2)
    expect(note()).toBe('showing the newest 2 of 120')
    tickTo(71)
    expect(meta()).toBe('at least 1m 00s')
  })

  it('a count that fits says nothing', () => {
    show(missionRun({ trail: TRAIL, pr: 38 }))
    expect(note()).toBeNull()
    expect(meta()).not.toContain('at least')
  })
})

describe('the density (AC-30 of ALY-264)', () => {
  it('the phone has no time column, two lines and the phone row', () => {
    show(missionRun({ trail: TRAIL }), REPORTED, specOf(), { compact: true })
    expect(node().querySelector('[data-time]')).toBeNull()
    expect(phrases()).toEqual(['Dispatch Shield ALY-9', 'Open the PR'])
    expect(head()).toHaveClass('live-tree-node-phone', 'gap-ay-6')
    expect(within(node()).getByText('Finish')).toHaveClass('text-ay-sm')
    expect(chip()).toHaveClass('h-ay-20')
    expect(node().querySelector('[data-finish-card]')).toHaveClass('p-ay-8', 'gap-ay-8')
    expect(node().querySelector('[data-rail]')).toHaveClass('pl-ay-8')
  })

  it('reduced motion: nothing bobs', () => {
    const { unmount } = show(missionRun({ trail: TRAIL }))
    expect(node().querySelector('.live-bob')).not.toBeNull()
    unmount()
    render(<Timeline {...propsOf(missionRun({ trail: TRAIL }), REPORTED)} reducedMotion />)
    expect(node().querySelector('.live-bob')).toBeNull()
  })
})

describe('structure only (AC-42)', () => {
  const secret = 'Run the secret suite'
  const items = [line(11, secret), line(12, `Stored ${secret}`)]

  const expectNoPhrase = (root: Element) => {
    expect(root.textContent).not.toContain('secret')
    for (const el of [root, ...root.querySelectorAll('*')]) {
      expect(el.getAttribute('aria-label') ?? '').not.toContain('secret')
      expect(el.getAttribute('title') ?? '').not.toContain('secret')
    }
  }

  it.each([
    ['finishing', {}],
    ['ended', ENDED],
  ])('%s, a fixture carrying items and texts false: the chip and the text, no line, no fold, no note, no duration', (_name, over) => {
    show(missionRun({ trail: trailOf(items, 120), ...over }), pageOf([stepOf('a', 10)], trailOf(items, 120)), specOf(), { detailedLive: false })
    expectNoPhrase(node())
    expect(phrases()).toEqual([])
    expect(caret()).toBe('·')
    expect(within(node()).queryByRole('button')).toBeNull()
    expect(note()).toBeNull()
    expect(meta()).toBe('')
    expect(node().querySelector('[data-time]')?.textContent).toBe('')
  })

  it('a null trail: the same node', () => {
    show(missionRun({ trail: null }))
    expect(chip()?.textContent).toBe('▶ finishing')
    expect(caret()).toBe('·')
  })
})

describe('hostile phrases (AC-54)', () => {
  it.each(HOSTILE_PHRASES)('$name is inert, stripped and capped, live and in the expanded list', async ({ raw, clean }) => {
    const user = userEvent.setup()
    const trail = trailOf([line(11, raw)])
    const { unmount } = show(missionRun({ trail }))
    expect(phrases()).toEqual([clean])
    expectInert(node())
    unmount()
    show(missionRun({ trail, ...ENDED }))
    await user.click(within(node()).getByRole('button', { name: '▸ 1 Commander actions' }))
    expect(phrases()).toEqual([clean])
    expectInert(node())
  })
})

describe('Detailed Live switched off with a stored session (AC-53, tree half)', () => {
  const stored = trailOf([line(1, 'Dispatch Pilot'), line(11, 'Commit to git'), line(14, 'Open the PR')])

  const props = (detailedLive: boolean) => propsOf(missionRun({ trail: null, ...ENDED }), pageOf([stepOf('a', 10)], stored), specOf(), { detailedLive })

  it('the model of the tree holds no phrase, the Finish list included', () => {
    expect(props(true).clarity?.finish.lines.map((l) => l.text)).toEqual(['Commit to git', 'Open the PR'])
    const off = JSON.stringify(props(false).clarity)
    for (const phrase of ['Dispatch Pilot', 'Commit to git', 'Open the PR']) expect(off).not.toContain(phrase)
  })

  describe('through the real LiveScreen', () => {
    beforeEach(() => {
      vi.useRealTimers()
      resetLiveClock()
      h.getSnapshot.mockReset()
      h.getRunEvents.mockReset()
      h.getSettings.mockReset()
      h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [missionRun({ trail: null })], specs: [specOf()] }))
      h.getRunEvents.mockResolvedValue(pageOf([stepOf('a', 10)], stored))
      h.getSettings.mockResolvedValue({ detailedLive: true })
    })

    it('clears the Captain card and the Finish list in the same tick', async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      renderWithProviders(<LiveScreen />, { queryClient, routerProps: { initialEntries: ['/live?view=tree'] } })
      const card = await screen.findByRole('region', { name: 'Commander' })
      await waitFor(() => expect(phrases()).toEqual(['Commit to git', 'Open the PR']))
      expect(card.textContent).toContain('Open the PR')

      act(() => {
        queryClient.setQueryData(queryKeys.userSettings.detail(), { detailedLive: false })
      })
      let atClear: ReturnType<typeof phrases> | null = null
      await waitFor(() => {
        expect(card.textContent).not.toContain('Open the PR')
        atClear = phrases()
      })

      expect(atClear).toEqual([])
      const shown = screen.getByRole('region', { name: 'Session timeline' })
      for (const phrase of ['Dispatch Pilot', 'Commit to git', 'Open the PR']) expect(shown.textContent).not.toContain(phrase)
      expect(chip()?.textContent).toBe('▶ finishing')
      expect(caret()).toBe('·')
      expect(screen.getByRole('region', { name: 'Commander' }).textContent).toContain('3 actions')
    })
  })
})
