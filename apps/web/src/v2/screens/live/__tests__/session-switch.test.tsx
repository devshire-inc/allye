import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/lib/query-keys'
import { renderWithProviders } from '@/test/render'
import { makeLiveEvent, makeLiveRun, makeLiveSnapshot, makeLiveSpec } from '@/test/fixtures/live'
import type { LiveEvent, LiveRun, LiveSpec, LiveSpecTask } from '@/types/live.types'

// Session switch (ALY-259 AC-11, AC-15, AC-22, BR-06, D-42, D-52; plan decision h). Marker test: every run carries
// its own marker keys, titles and step texts, and after a switch the session area must hold none of the previous
// run's rows, tabs or task lines. The strip lists every session by design, so the assertions read the session area.

const h = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getRunEvents: vi.fn(),
  devices: vi.fn(),
}))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

import LiveScreen from '../LiveScreen'

const originalMatchMedia = window.matchMedia
const setCompact = (on: boolean) =>
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({ matches: on, media: query, addEventListener() {}, removeEventListener() {} }),
  })

const task = (key: string, title: string, status: LiveSpecTask['status'] = 'todo'): LiveSpecTask => ({
  key,
  title,
  status,
  blocked: false,
  position: 0,
  dependsOn: [],
})
const spec = (key: string, title: string, tasks: LiveSpecTask[]): LiveSpec =>
  makeLiveSpec({ key, title, epic: null, tasks })

// Run A: one spec, marker "Alpha". Run B: three specs, marker "Beta". Run N: no spec at all.
const A_SPEC = spec('MKA-1', 'Alpha marker spec', [task('MKA-1.1', 'Alpha marker task one', 'in_progress'), task('MKA-1.2', 'Alpha marker task two')])
const B_SPECS = [
  spec('MKB-1', 'Beta first spec', [task('MKB-1.1', 'Beta marker task one', 'done'), task('MKB-1.2', 'Beta marker task two')]),
  spec('MKB-2', 'Beta second spec', [task('MKB-2.1', 'Beta marker task three')]),
  spec('MKB-3', 'Beta third spec', [task('MKB-3.1', 'Beta marker task four', 'in_review')]),
]
const ALL_SPECS = [A_SPEC, ...B_SPECS]

const RUN_A = makeLiveRun({
  id: 'run-a',
  shortId: 'aaaa',
  specKeys: ['MKA-1'],
  binding: { epic: null, spec: { key: 'MKA-1', title: 'Alpha marker spec' }, taskKey: 'MKA-1.1', source: 'task_start' },
  subagents: [],
})
const RUN_B = makeLiveRun({
  id: 'run-b',
  shortId: 'bbbb',
  specKeys: ['MKB-1', 'MKB-2', 'MKB-3'],
  binding: { epic: null, spec: { key: 'MKB-1', title: 'Beta first spec' }, taskKey: 'MKB-1.2', source: 'task_start' },
  subagents: [],
})
const RUN_N = makeLiveRun({ id: 'run-n', shortId: 'nnnn', role: 'session', specKeys: [], binding: null, subagents: [] })

const T = (m: number) => `2026-10-20T12:${String(m).padStart(2, '0')}:00.000Z`
const step = (runId: string, id: string, m: number, taskKey: string, desc: string): LiveEvent =>
  makeLiveEvent({ id, at: T(m), createdAt: T(m), runId, kind: 'sub_start', subId: `${id}-sub`, taskKey, desc })

const EVENTS: Record<string, LiveEvent[]> = {
  // 16 running steps: one on MKA-1.1, fifteen on MKA-1.2; both task nodes run, so both are open by default (ALY-264 AC-26).
  'run-a': [
    step('run-a', 'a-1', 30, 'MKA-1.1', 'Alpha marker step'),
    step('run-a', 'a-2', 29, 'MKA-1.2', 'Alpha second step'),
    ...Array.from({ length: 14 }, (_, i) => step('run-a', `a-f${i}`, 14 - i, 'MKA-1.2', `Alpha filler ${i}`)),
  ],
  'run-b': [step('run-b', 'b-1', 3, 'MKB-1.2', 'Beta marker step')],
  'run-n': [],
}

const area = () => screen.getByTestId('live-session-body')
const tasks = () => screen.queryByRole('region', { name: 'Session tasks' })
/** The disclosure button of a task node of the flight-log tree (ALY-264.7). */
const nodeHead = (taskKey: string) => area().querySelector<HTMLElement>(`li[data-node-id="task:${taskKey}"] [data-node-head]`)!
const pick = async (runId: string) => {
  const strip = screen.getByRole('navigation', { name: 'Sessions' })
  await userEvent.click(strip.querySelector<HTMLElement>(`[data-run-id="${runId}"] button`)!)
}
const mount = (runs: LiveRun[] = [RUN_A, RUN_B], entry = '/live') => {
  h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs, specs: ALL_SPECS, events: [] }))
  return renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: [entry] } })
}

/** Nothing of run A (marker "Alpha", keys MKA-*) is in the session area. */
const expectNoAlpha = () => {
  expect(area().textContent).not.toMatch(/Alpha|MKA-/)
  expect(area().querySelector('[data-task^="MKA-"], [data-spec^="MKA-"]')).toBeNull()
}
/** Nothing of run B (marker "Beta", keys MKB-*) is in the session area. */
const expectNoBeta = () => {
  expect(area().textContent).not.toMatch(/Beta|MKB-/)
  expect(area().querySelector('[data-task^="MKB-"], [data-spec^="MKB-"]')).toBeNull()
}

beforeEach(() => {
  h.getSnapshot.mockReset()
  h.getRunEvents.mockReset()
  h.getRunEvents.mockImplementation(async (runId: string) => ({ events: EVENTS[runId] ?? [], nextBefore: null }))
  h.devices.mockReset()
  h.devices.mockResolvedValue([{ id: 'd1' }])
  window.localStorage.clear()
  setCompact(false)
})
afterEach(() => {
  cleanup()
  if (originalMatchMedia) window.matchMedia = originalMatchMedia
  else Reflect.deleteProperty(window, 'matchMedia')
})

describe('session switch marker test (ALY-259 AC-11, AC-22, BR-06, D-42)', () => {
  it('shows only the selected session\'s specs, and after a switch no row, tab or tile of the previous run', async () => {
    mount()
    const section = await screen.findByRole('region', { name: 'Session tasks' })
    expect(await within(area()).findByText('· Alpha marker task one')).toBeInTheDocument()
    expect(within(section).getByText('Alpha marker task one')).toBeInTheDocument()
    expect(within(section).queryByRole('tablist')).toBeNull()
    expectNoBeta()

    await pick('run-b')
    expect(await within(area()).findByText('· Beta marker task two')).toBeInTheDocument()
    expectNoAlpha()
    const tabs = within(tasks()!).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual([
      expect.stringContaining('MKB-1'),
      expect.stringContaining('MKB-2'),
      expect.stringContaining('MKB-3'),
    ])

    await pick('run-a')
    expect(await within(area()).findByText('· Alpha marker task one')).toBeInTheDocument()
    expectNoBeta()
  })

  it('never builds tasks from another visible session (the old waves bug): two sessions, disjoint specs', async () => {
    mount([RUN_A, RUN_B, RUN_N])
    const section = await screen.findByRole('region', { name: 'Session tasks' })
    expect([...section.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKA-1'])
    expect([...section.querySelectorAll('[data-task]')].map((el) => el.getAttribute('data-task'))).toEqual(['MKA-1.1', 'MKA-1.2'])
  })

  it('resets the tab, the layout, the task filter and the manual open states on a switch (AC-22)', async () => {
    mount()
    await screen.findByRole('region', { name: 'Session tasks' })
    await within(area()).findByText('· Alpha marker task one')
    // Run A: the MKA-1.2 node folded by hand and a task filter (ALY-264 AC-02: no order toggle; D-16: no collapse).
    expect(within(area()).queryByRole('button', { name: /earlier/ })).toBeNull()
    await userEvent.click(nodeHead('MKA-1.2'))
    expect(nodeHead('MKA-1.2')).toHaveAttribute('aria-expanded', 'false')
    expect(within(area()).queryByText('● following live')).toBeNull()
    expect(within(area()).getByRole('button', { name: /jump to active/ })).toBeInTheDocument()
    expect(within(area()).queryByText('· Alpha marker task two')).toBeNull()
    await userEvent.click(within(area()).getByRole('tab', { name: 'MKA-1.2' }))
    expect(within(area()).getByRole('tab', { name: 'MKA-1.2' })).toHaveAttribute('aria-selected', 'true')

    await pick('run-b')
    await within(area()).findByText('· Beta marker task two')
    expect(within(area()).getByRole('tab', { name: 'all' })).toHaveAttribute('aria-selected', 'true')
    // Run B: third spec tab, then the stacked layout.
    const section = tasks()!
    expect(within(section).getByRole('tab', { name: /MKB-1/ })).toHaveAttribute('aria-selected', 'true')
    await userEvent.click(within(section).getByRole('tab', { name: /MKB-3/ }))
    expect(within(section).getByRole('tab', { name: /MKB-3/ })).toHaveAttribute('aria-selected', 'true')
    expect([...section.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKB-3'])
    await userEvent.click(within(section).getByRole('button', { name: 'stacked' }))
    expect([...section.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKB-1', 'MKB-2', 'MKB-3'])

    await pick('run-a')
    await within(area()).findByText('· Alpha marker task one')
    expect(within(area()).getByRole('tab', { name: 'all' })).toHaveAttribute('aria-selected', 'true')
    expect(nodeHead('MKA-1.2')).toHaveAttribute('aria-expanded', 'true')
    // Picking a session follows again (ALY-264 AC-22): "● following live", no jump pill.
    expect(within(area()).getByText('● following live')).toBeInTheDocument()
    expect(within(area()).queryByRole('button', { name: /jump to active/ })).toBeNull()
    expect(within(area()).getAllByText('· Alpha marker task two')).toHaveLength(15)

    await pick('run-b')
    await within(area()).findByText('· Beta marker task two')
    const again = tasks()!
    expect(within(again).getByRole('tab', { name: /MKB-1/ })).toHaveAttribute('aria-selected', 'true')
    expect(within(again).getByRole('button', { name: 'tabs' })).toHaveAttribute('aria-pressed', 'true')
    expect([...again.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKB-1'])
  })

  // ALY-264 AC-22: picking a session follows again, the selected one too (click, tap or Enter on its card), without
  // remounting the session view.
  it('picking the already-selected session follows again: clears the manual opens and puts the tabs on "all"', async () => {
    mount()
    await screen.findByRole('region', { name: 'Session tasks' })
    await within(area()).findByText('· Alpha marker task one')
    const following = () => within(area()).queryByText('● following live')
    const pill = () => within(area()).queryByRole('button', { name: /jump to active/ })
    await userEvent.click(nodeHead('MKA-1.2'))
    expect(nodeHead('MKA-1.2')).toHaveAttribute('aria-expanded', 'false')
    expect(following()).toBeNull()
    expect(pill()).not.toBeNull()
    const section = area().querySelector('section[data-flight-log]')
    await pick('run-a')
    expect(following()).not.toBeNull()
    expect(pill()).toBeNull()
    expect(nodeHead('MKA-1.2')).toHaveAttribute('aria-expanded', 'true')
    // Same session view: no remount.
    expect(area().querySelector('section[data-flight-log]')).toBe(section)
    // Keyboard pick (Enter on the selected card) after a task pick.
    await userEvent.click(within(area()).getByRole('tab', { name: 'MKA-1.1' }))
    expect(within(area()).getByRole('tab', { name: 'MKA-1.1' })).toHaveAttribute('aria-selected', 'true')
    expect(following()).toBeNull()
    const card = screen.getByRole('navigation', { name: 'Sessions' }).querySelector<HTMLElement>('[data-run-id="run-a"] button')!
    card.focus()
    await userEvent.keyboard('{Enter}')
    expect(following()).not.toBeNull()
    expect(within(area()).getByRole('tab', { name: 'all' })).toHaveAttribute('aria-selected', 'true')
  })

  // ALY-264 AC-06 v4: the fallback is the working-on spec (RUN_B is bound to MKB-1), first in the column.
  it('falls back to the working-on spec when the active spec disappears (AC-22)', async () => {
    const { queryClient } = mount([RUN_B])
    const section = await screen.findByRole('region', { name: 'Session tasks' })
    await userEvent.click(within(section).getByRole('tab', { name: /MKB-2/ }))
    expect(within(section).getByRole('tab', { name: /MKB-2/ })).toHaveAttribute('aria-selected', 'true')
    act(() => {
      queryClient.setQueryData(
        queryKeys.live.snapshot(),
        makeLiveSnapshot({ runs: [{ ...RUN_B, specKeys: ['MKB-3', 'MKB-1'] }], specs: ALL_SPECS, events: [] }),
      )
    })
    await waitFor(() => expect(within(tasks()!).queryByRole('tab', { name: /MKB-2/ })).toBeNull())
    expect(within(tasks()!).getByRole('tab', { name: /MKB-1/ })).toHaveAttribute('aria-selected', 'true')
    expect([...tasks()!.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKB-1'])
  })
})

describe('0, 1 and 3 spec regressions (ALY-259 AC-22, BR-06)', () => {
  it('0 specs: no session tasks area and the card says no spec', async () => {
    mount([RUN_N])
    const card = await screen.findByRole('region', { name: 'Selected session' })
    expect(card).toHaveTextContent('no spec')
    await screen.findByRole('region', { name: 'Session timeline' })
    expect(tasks()).toBeNull()
    expect(screen.queryByRole('button', { name: /session tasks/ })).toBeNull()
  })

  it('a session whose spec keys are all missing from the snapshot hides the area too', async () => {
    mount([{ ...RUN_A, specKeys: ['ZZZ-9'], binding: null }])
    await screen.findByRole('region', { name: 'Session timeline' })
    expect(tasks()).toBeNull()
  })

  it('1 spec: one group, no tabs and no layout group', async () => {
    mount([RUN_A])
    const section = await screen.findByRole('region', { name: 'Session tasks' })
    expect(within(section).queryByRole('tablist')).toBeNull()
    expect(within(section).queryByRole('group', { name: 'Layout' })).toBeNull()
    expect([...section.querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['MKA-1'])
    expect(within(section).getByText('MKA-1 0/2')).toBeInTheDocument()
  })

  // ALY-264 AC-06 v4: the working-on spec (the binding, MKB-1) leads and is active, then runSpecKeys order.
  it('3 specs: three tabs, the working-on spec first and active, then runSpecKeys order, and the layout group', async () => {
    mount([{ ...RUN_B, specKeys: ['MKB-3', 'MKB-1', 'MKB-2'] }])
    const section = await screen.findByRole('region', { name: 'Session tasks' })
    const tabs = within(section).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent?.slice(0, 5))).toEqual(['MKB-1', 'MKB-3', 'MKB-2'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(within(section).getByRole('group', { name: 'Layout' })).toBeInTheDocument()
    expect(within(section).getByText('MKB-1 1/2 · MKB-3 0/1 · MKB-2 0/1')).toBeInTheDocument()
  })
})

describe('phone (ALY-264 AC-30, Q-02; LtTreePhone v149)', () => {
  it('marks the screen compact (196 strip cards, phone density) with no session tasks and no sheet', async () => {
    setCompact(true)
    mount([RUN_B])
    await screen.findByRole('region', { name: 'Selected session' })
    await within(area()).findByText('· Beta marker task two')
    expect(screen.getByTestId('live-screen')).toHaveAttribute('data-compact')
    expect(screen.getByTestId('live-screen')).toHaveAttribute('data-density', 'phone')
    expect(tasks()).toBeNull()
    expect(screen.queryByRole('button', { name: /^session tasks/ })).toBeNull()
  })

  it('shows nothing of the previous run after a switch', async () => {
    setCompact(true)
    mount([RUN_A, RUN_B])
    await screen.findByRole('region', { name: 'Selected session' })
    await within(area()).findByText('· Alpha marker task one')
    await pick('run-b')
    await within(area()).findByText('· Beta marker task two')
    expectNoAlpha()
  })
})
