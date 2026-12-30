import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { makeLiveEvent, makeLiveRun, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveRun, LiveSubagent } from '@/types/live.types'

import { ShipView, type ShipViewProps } from '../ShipView'
import { TEAM_MARKS_KEY } from '../model/team-marks'
import type { Team } from '../model/teams'
import type { Scene, SceneFocus } from '../scene/scene'
import { fakeCanvas } from './helpers/fake-canvas'

// The host of the ship (ALY-325 AC-01, AC-02, AC-05, AC-06, AC-08, AC-11, AC-12): what it gives the scene and what the panel shows.
// The scene is the real one; the calls to it are recorded.

const h = vi.hoisted(() => ({
  runEvents: vi.fn(),
  scenes: [] as Record<string, ReturnType<typeof vi.fn>>[],
  cards: 0,
}))
vi.mock('@/hooks/use-live-run-events', async (importActual) => ({ ...(await importActual<typeof import('@/hooks/use-live-run-events')>()), useLiveRunEvents: h.runEvents }))
vi.mock('../../hooks/use-live-clarity', () => ({ useLiveClarity: () => true }))
vi.mock('../scene/scene', async (importActual) => {
  const actual = await importActual<typeof import('../scene/scene')>()
  return {
    ...actual,
    createScene: (parts: Parameters<typeof actual.createScene>[0]) => {
      const scene = actual.createScene(parts)
      if (scene === null) return null
      const spied = Object.fromEntries(Object.entries(scene).map(([name, run]) => [name, vi.fn(run as () => unknown)]))
      h.scenes.push(spied)
      return spied as unknown as Scene
    },
  }
})
vi.mock('../components/TeamCard', async (importActual) => {
  const actual = await importActual<typeof import('../components/TeamCard')>()
  return {
    ...actual,
    TeamCard: (props: Parameters<typeof actual.TeamCard>[0]) => {
      h.cards += 1
      return actual.TeamCard(props)
    },
  }
})

const T0 = Date.parse('2026-10-30T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const events = (over: Partial<UseLiveRunEventsResult> = {}): UseLiveRunEventsResult => ({
  pages: [{ events: [], nextBefore: null, steps: [] }],
  tail: [],
  status: 'success',
  error: null,
  hasOlder: false,
  isFetchingOlder: false,
  olderError: null,
  fetchOlder: vi.fn(),
  retry: vi.fn(),
  retryOlder: vi.fn(),
  ...over,
})

const crew = (id: string, role: LiveSubagent['role'], over: Partial<LiveSubagent> = {}) => makeLiveSubagent({ id, agentKey: id, role, taskKey: null, startedAt: at(-30), ...over })
const run = (id: string, over: Partial<LiveRun> = {}): LiveRun =>
  makeLiveRun({ id, shortId: id, label: `Session ${id}`, labelSource: 'explicit', binding: null, startedAt: at(-600), lastEventAt: at(-1), subagents: [crew(`${id}-1`, 'pilot')], ...over })
const ONE = run('one', { startedAt: at(-900) })
const TWO = run('two')
const ASKING = run('three', { startedAt: at(-300), state: 'waiting_input', attention: 'needs_you', noteCode: 'permission_prompt' })
const OVER = run('old', { state: 'ended', endedAt: at(-5), subagents: [] })

/** jsdom has no pointer events. */
class FakePointer extends MouseEvent {
  pointerId: number
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

let width = 1440
function mount(over: Partial<ShipViewProps> = {}) {
  const props: ShipViewProps = {
    runs: [ONE, TWO, ASKING],
    specs: [],
    focused: ONE,
    onSelect: vi.fn(),
    compact: false,
    mobile: false,
    reducedMotion: false,
    connection: 'connected',
    sectionRef: null,
    onOpenInTree: vi.fn(),
    onUnavailable: vi.fn(),
    ...over,
  }
  const view = render(<ShipView {...props} />)
  let now = props
  return { props, view, update: (next: Partial<ShipViewProps>) => act(() => view.rerender(<ShipView {...(now = { ...now, ...next })} />)) }
}
const scene = () => h.scenes.at(-1)!
const lastTeams = () => scene().setTeams!.mock.calls.at(-1) as [readonly Team[], { place: boolean; nowMs: number | null }]
const lastFocus = () => scene().setFocus!.mock.calls.at(-1)![0] as SceneFocus
const cards = () => [...document.querySelectorAll<HTMLElement>('section[data-run-id]')]
const card = (id: string) => document.querySelector<HTMLElement>(`section[data-run-id="${id}"]`)!
const top = (id: string) => within(card(id)).getAllByRole('button')[0]!
const stage = () => document.querySelector<HTMLElement>('[data-part="ship-stage"]')!
const click = (x: number, y: number) => {
  fireEvent.pointerDown(stage(), { pointerId: 1, button: 0, clientX: x, clientY: y })
  fireEvent.pointerUp(stage(), { pointerId: 1, button: 0, clientX: x, clientY: y })
}
function hide(hidden: boolean) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  resetLiveClock()
  localStorage.clear()
  h.scenes.length = 0
  h.cards = 0
  h.runEvents.mockReset().mockReturnValue(events())
  width = 1440
  vi.stubGlobal('PointerEvent', FakePointer)
  fakeCanvas()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function size(this: HTMLElement) {
    return this.dataset.part === 'ship-now' ? new DOMRect(0, 0, 560, 0) : new DOMRect(0, 0, width, 800)
  })
})
afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('every session is on one ship (AC-01)', () => {
  it('puts all live teams on it, whoever is selected, and asks only for the events of the selected one', () => {
    mount({ runs: [ONE, TWO, ASKING, OVER] })
    expect(lastTeams()[0].map((team) => team.runId).sort()).toEqual(['one', 'three', 'two'])
    expect(new Set(h.runEvents.mock.calls.map(([id]) => id))).toEqual(new Set(['one']))
  })

  it('says in words what the picture shows', () => {
    mount()
    expect(screen.getByRole('img', { name: 'The ship: 3 sessions, 3 crew at work. Needs you: Session three.' })).toBeInTheDocument()
  })

  it('is an empty ship when nothing runs', () => {
    mount({ runs: [], focused: null })
    expect(screen.getByRole('img', { name: 'The ship is empty.' })).toBeInTheDocument()
    expect(screen.getByText('No session is running.')).toBeInTheDocument()
  })

  it('gives every session its own colour and letter, the same after a reload and with another one gone', () => {
    const first = mount()
    const before = new Map(lastTeams()[0].map((team) => [team.runId, `${team.colour}${team.letter}`]))
    expect(new Set(before.values()).size).toBe(3)
    first.view.unmount()
    mount({ runs: [TWO, ASKING], focused: TWO })
    for (const team of lastTeams()[0]) expect(`${team.colour}${team.letter}`).toBe(before.get(team.runId))
    expect(Object.keys(JSON.parse(localStorage.getItem(TEAM_MARKS_KEY)!)).sort()).toEqual(['three', 'two'])
  })
})

describe('the panel (AC-05, AC-06, AC-07)', () => {
  it('has a card per session: who needs you first, the ended ones below', () => {
    mount({ runs: [ONE, TWO, OVER, ASKING] })
    expect(cards().map((el) => el.dataset.runId)).toEqual(['three', 'one', 'two', 'old'])
    expect(card('three')).toHaveTextContent('needs you')
    expect(card('old')).toHaveAttribute('data-ended')
  })

  it('opens only the card of the selected session', () => {
    mount()
    expect(cards().filter((el) => el.dataset.open !== undefined).map((el) => el.dataset.runId)).toEqual(['one'])
    expect(within(card('one')).getByRole('list', { name: 'Crew of Session one' })).toBeInTheDocument()
    expect(within(card('two')).queryByRole('list')).toBeNull()
  })

  it('selects a session from its card and brings its team to the front', () => {
    const { props, update } = mount()
    fireEvent.click(top('two'))
    expect(props.onSelect).toHaveBeenCalledWith('two')
    update({ focused: TWO })
    expect(lastFocus().highlight).toBe('two')
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(lastFocus()).toEqual({ highlight: null, selected: 'two', picked: null })
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull()
  })

  it('finds a person from the row, opens the row, and Escape closes it', () => {
    mount()
    const row = within(card('one')).getByRole('button', { name: /^Engineer/ })
    fireEvent.click(row)
    expect(row).toHaveAttribute('aria-expanded', 'true')
    expect(lastFocus()).toEqual({ highlight: 'one', selected: 'one', picked: 'one/one-1' })
    expect(scene().show).toHaveBeenCalledWith('one/one-1')
    fireEvent.keyDown(row, { key: 'Escape' })
    expect(row).toHaveAttribute('aria-expanded', 'false')
    expect(lastFocus().picked).toBeNull()
  })

  it('names on the ship whose row the mouse or the keyboard is on', () => {
    const { update } = mount()
    const row = within(card('one')).getByRole('button', { name: /^Engineer/ })
    act(() => row.focus())
    expect(scene().peek).toHaveBeenLastCalledWith('one/one-1', 'keyboard')
    act(() => row.blur())
    expect(scene().peek).toHaveBeenLastCalledWith(null, 'keyboard')
    fireEvent.pointerEnter(within(card('one')).getByRole('button', { name: /^Commander/ }))
    expect(scene().peek).toHaveBeenLastCalledWith('one/', 'mouse')
    // The row goes away under the mouse.
    fireEvent.click(top('two'))
    update({ focused: TWO })
    expect(scene().peek).toHaveBeenLastCalledWith(null, 'mouse')
  })

  it('finds the row of who is pressed on the picture', () => {
    mount()
    scene().hit!.mockReturnValue({ id: 'one/one-1', runId: 'one', agent: 'one-1' })
    click(100, 100)
    expect(within(card('one')).getByRole('button', { name: /^Engineer/ })).toHaveAttribute('aria-expanded', 'true')
    scene().hit!.mockReturnValue(null)
    click(5, 5)
    expect(lastFocus().picked).toBeNull()
  })

  it('hides and comes back, and says meanwhile who needs you', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Hide the sessions' }))
    expect(screen.queryByRole('complementary', { name: 'Sessions' })).toBeNull()
    const show = screen.getByRole('button', { name: 'sessions 3 1 needs you' })
    expect(show).toHaveFocus()
    fireEvent.click(show)
    expect(screen.getByRole('complementary', { name: 'Sessions' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide the sessions' })).toHaveFocus()
  })

  it('shows a hostile name as text only', () => {
    const bad = '<img src=x onerror=alert(1)>'
    mount({ runs: [run('one', { label: bad })], focused: run('one', { label: bad }) })
    expect(within(card('one')).getByText(bad)).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('says when the events of the session cannot be loaded, and offers another try', () => {
    const retry = vi.fn()
    h.runEvents.mockReturnValue(events({ status: 'error', error: new Error('down'), retry }))
    mount()
    fireEvent.click(within(card('one')).getByRole('button', { name: /retry|try again/i }))
    expect(retry).toHaveBeenCalledOnce()
    expect(cards()).toHaveLength(3)
  })
})

describe('what the first ship had and this one keeps (AC-15)', () => {
  const MISSION = run('one', {
    role: 'bridge',
    binding: { epic: null, spec: { key: 'ALY-1', title: 'The spec' }, taskKey: null, source: 'launch' },
    specKeys: ['ALY-1'],
    trail: { items: [{ at: at(-20), text: 'Read the plan' }], verbs: [], count: 9 },
  })
  const SPEC = makeLiveSpec({ key: 'ALY-1' })
  const mission = (over: Partial<ShipViewProps> = {}) => mount({ runs: [MISSION, TWO], specs: [SPEC], focused: MISSION, ...over })
  const now = () => screen.queryByRole('region', { name: 'What the session is doing' })

  it('says over the ship what the selected mission does, and keeps the card slim when the owner wants', () => {
    const { view, update } = mission()
    expect(now()).toHaveTextContent('Read the plan')
    expect(document.querySelector('[data-part="ship-now"]')).toContainElement(now())
    fireEvent.click(screen.getByRole('button', { name: 'Collapse now card' }))
    expect(now()).not.toHaveTextContent('Read the plan')
    expect(screen.getByRole('button', { name: 'Expand now card' })).toHaveFocus()
    update({ focused: TWO })
    top('two').focus()
    update({ focused: MISSION })
    expect(top('two')).toHaveFocus()
    view.unmount()
    mission()
    expect(screen.getByRole('button', { name: 'Expand now card' })).toBeInTheDocument()
    expect(localStorage.getItem('allye_v2_live_ship_now')).toBe('collapsed')
  })

  it('has no such card for a plain session', () => {
    mount()
    expect(now()).toBeNull()
  })

  it('has the mission log and the numbers of the session in its open card', () => {
    mission()
    const log = within(card('one')).getByRole('list', { name: 'Mission log' })
    expect(log).toHaveTextContent('Commander · Read the plan')
    expect(log).toHaveTextContent('GO Engineer')
    expect(within(card('one')).getByTestId('ship-leader-stats')).toHaveTextContent(/^1 crew calls · 9 actions · /)
    expect(within(card('two')).queryByRole('list', { name: 'Mission log' })).toBeNull()
  })

  it('has a button per room and every theme on the phone', () => {
    mission({ mobile: true, compact: true })
    const rooms = within(screen.getByRole('group', { name: 'Rooms' })).getAllByRole('button')
    expect(rooms).toHaveLength(8)
    fireEvent.click(rooms[1])
    expect(scene().showRoom).toHaveBeenCalledWith('engineer')
    expect(within(screen.getByRole('group', { name: 'Themes' })).getAllByRole('button').length).toBeGreaterThan(20)
    expect(now()).toHaveTextContent('Commander')
  })

  it('says how long a command of the crew runs, in the row and over its member', () => {
    const busy = run('one', { subagents: [crew('one-1', 'pilot', { trail: { items: [{ at: at(-65), text: 'Run the tests', tu: 'tu-1' }], verbs: [], count: 1 } })] })
    mount({ runs: [busy], focused: busy })
    expect(card('one').querySelector('[data-command="running"]')).toHaveTextContent('1m 05s')
    const words = () => [...document.querySelectorAll('.live-ship-tag-words')].map((el) => el.textContent)
    act(() => setLiveServerOffset(2000))
    expect(words()).toContain('wait 1m 07s')
  })

  it('sends the shuttle off when a session opens a pull request, once and only when seen live', async () => {
    const sign = () => [...document.querySelectorAll('.live-ship-tag[data-shown="true"] .live-ship-tag-name')].map((el) => el.textContent).filter((text) => text?.includes('PR #'))
    const { update } = mount({ runs: [ONE, { ...TWO, pr: 7 }] })
    expect(sign()).toEqual([])
    await act(() => vi.advanceTimersByTimeAsync(3500))
    const opened = { ...ONE, pr: 42 }
    update({ runs: [opened, { ...TWO, pr: 7 }], focused: opened })
    expect(sign()).toEqual(['A PR #42 opened'])
    await act(() => vi.advanceTimersByTimeAsync(11_000))
    act(() => setLiveServerOffset(11_000))
    expect(sign()).toEqual([])
    fireEvent.click(top('one'))
    expect(sign()).toEqual(['A PR #42 opened'])
  })
})

describe('pull requests that come together', () => {
  it('fly one after the other, also when a session ends with its own', async () => {
    const sign = () => [...document.querySelectorAll('.live-ship-tag[data-shown="true"] .live-ship-tag-name')].map((el) => el.textContent).filter((text) => text?.includes('PR #'))
    const { update } = mount()
    await act(() => vi.advanceTimersByTimeAsync(3500))
    const done = { ...TWO, pr: 8, state: 'ended', endedAt: at(0) } as LiveRun
    const opened = { ...ONE, pr: 7 }
    update({ runs: [opened, done, ASKING], focused: opened })
    expect(sign()).toEqual(['A PR #7 opened'])
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(sign()).toEqual(['B PR #8 opened'])
  })
})

describe('a replay (AC-09)', () => {
  const ENDED = [makeLiveEvent({ id: 'e1', kind: 'session_start', at: at(-600) }), makeLiveEvent({ id: 'e2', kind: 'session_end', at: at(-5) })]

  it('has the ship for the ended session alone, and the live ones come back after it', () => {
    h.runEvents.mockReturnValue(events({ pages: [{ events: ENDED, nextBefore: null, steps: [] }] }))
    const { update } = mount({ runs: [ONE, TWO, OVER], focused: OVER })
    expect(lastTeams()[0].map((team) => team.runId)).toEqual(['old'])
    expect(screen.getByRole('group', { name: 'Replay' })).toBeInTheDocument()
    expect(cards()).toHaveLength(3)
    update({ focused: ONE })
    expect(lastTeams()[0].map((team) => team.runId)).toEqual(['one', 'two'])
    expect(lastTeams()[1].place).toBe(true)
    expect(screen.queryByRole('group', { name: 'Replay' })).toBeNull()
  })
})

describe('a session that ends in the owner\'s hands (AC-09)', () => {
  it('leaves the other teams on the ship, and has its replay once it is opened', () => {
    const { update } = mount()
    const done = { ...ONE, state: 'ended', endedAt: at(0) } as LiveRun
    update({ runs: [done, TWO, ASKING], focused: done })
    expect(lastTeams()[0].map((team) => team.runId).sort()).toEqual(['three', 'two'])
    expect(screen.queryByRole('group', { name: 'Replay' })).toBeNull()
    fireEvent.click(top('one'))
    expect(lastTeams()[0].map((team) => team.runId)).toEqual(['one'])
    expect(screen.getByRole('group', { name: 'Replay' })).toBeInTheDocument()
  })
})

describe('what is played and what is only put in place (AC-03, AC-04)', () => {
  const MORE = run('one', { startedAt: at(-900), subagents: [crew('one-1', 'pilot'), crew('one-2', 'recon', { startedAt: at(0) })] })
  const settled = () => act(() => vi.advanceTimersByTimeAsync(3500))

  it('puts the first picture in place and plays a change after it', async () => {
    const { update } = mount()
    expect(lastTeams()[1].place).toBe(true)
    await settled()
    update({ runs: [MORE, TWO, ASKING], focused: MORE })
    expect(lastTeams()[1].place).toBe(false)
  })

  it('plays nothing of what came while the connection was away', async () => {
    const { update } = mount()
    await settled()
    update({ connection: 'reconnecting' })
    update({ connection: 'connected' })
    update({ runs: [MORE, TWO, ASKING], focused: MORE })
    expect(lastTeams()[1].place).toBe(true)
    await settled()
    update({ runs: [ONE, TWO, ASKING], focused: ONE })
    expect(lastTeams()[1].place).toBe(false)
  })

  it('stops in a hidden tab, and puts everybody in place on the way back', async () => {
    const { update } = mount()
    await settled()
    hide(true)
    expect(scene().stop).toHaveBeenCalled()
    const starts = scene().start!.mock.calls.length
    hide(false)
    expect(scene().settle).toHaveBeenCalled()
    expect(scene().start!.mock.calls.length).toBe(starts + 1)
    update({ runs: [MORE, TWO, ASKING], focused: MORE })
    expect(lastTeams()[1].place).toBe(true)
  })

  it('stands still with reduced motion: the scene schedules no frame', () => {
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    mount({ reducedMotion: true })
    expect(scene().setReduced).toHaveBeenCalledWith(true)
    expect(frames).not.toHaveBeenCalled()
  })

  it('renders no card on a tick of the clock', () => {
    mount()
    const before = h.cards
    for (let tick = 1; tick <= 20; tick += 1) act(() => setLiveServerOffset(tick * 1000))
    expect(h.cards).toBe(before)
  })
})

describe('the view (AC-08, AC-10)', () => {
  it('has buttons for closer, farther and the whole ship', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show the whole ship' }))
    expect(scene().zoomBy!.mock.calls).toEqual([[1], [-1]])
    expect(scene().fit).toHaveBeenCalledOnce()
  })

  it('zooms with two fingers, and they pick nobody', () => {
    mount()
    const finger = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', pointerId: number, clientX: number) => fireEvent[type](stage(), { pointerId, button: 0, clientX, clientY: 100 })
    finger('pointerDown', 1, 100)
    finger('pointerDown', 2, 200)
    finger('pointerMove', 2, 210)
    expect(scene().zoomBy).not.toHaveBeenCalled()
    finger('pointerMove', 2, 240)
    expect(scene().zoomBy!.mock.calls).toEqual([[1]])
    finger('pointerMove', 2, 160)
    expect(scene().zoomBy!.mock.calls).toEqual([[1], [-1]])
    finger('pointerUp', 2, 160)
    finger('pointerUp', 1, 100)
    expect(scene().hit).not.toHaveBeenCalled()
    expect(scene().panBy).not.toHaveBeenCalled()
  })

  it('zooms with Ctrl and the wheel, and leaves the wheel alone to the page', () => {
    mount()
    expect(fireEvent.wheel(stage(), { deltaY: -100 })).toBe(true)
    expect(scene().zoomBy).not.toHaveBeenCalled()
    expect(fireEvent.wheel(stage(), { deltaY: -40, ctrlKey: true })).toBe(false)
    fireEvent.wheel(stage(), { deltaY: -40, ctrlKey: true })
    expect(scene().zoomBy!.mock.calls).toEqual([[1]])
  })

  it('moves the picture with a drag, which picks nobody', () => {
    mount()
    fireEvent.pointerDown(stage(), { pointerId: 1, button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(stage(), { pointerId: 1, clientX: 130, clientY: 110 })
    fireEvent.pointerUp(stage(), { pointerId: 1, clientX: 130, clientY: 110 })
    expect(scene().panBy).toHaveBeenCalledWith(30, 10)
    expect(scene().hit).not.toHaveBeenCalled()
  })

  it('has the ship over the panel on the phone, and the panel first on the desktop', () => {
    const order = () => [...screen.getByTestId('live-ship').children].map((el) => (el.matches('aside') ? 'panel' : 'ship'))
    const { update } = mount()
    expect(order()).toEqual(['panel', 'ship'])
    update({ mobile: true, compact: true })
    expect(order()).toEqual(['ship', 'panel'])
    expect(screen.queryByRole('button', { name: 'Hide the sessions' })).toBeNull()
  })

  it('gives the page back to the host when the browser has no canvas', () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockRestore()
    fakeCanvas({ none: true })
    const { props } = mount()
    expect(props.onUnavailable).toHaveBeenCalledWith('canvas')
  })
})
