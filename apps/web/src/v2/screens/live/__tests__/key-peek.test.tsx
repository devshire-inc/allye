import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReactElement } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/lib/query-keys'
import { renderWithProviders } from '@/test/render'
import { makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveRun, LiveSpec, LiveSpecTask } from '@/types/live.types'
import { KeyPeek, type KeyPeekProps } from '../components/KeyPeek'
import { clockTime } from '../model/format'
import type { OpenKey, PeekTarget } from '../model/peek'
import type { TimelineEntry } from '../model/timeline'

// Key peek (ALY-259 AC-12, AC-15, AC-24, BR-08, D-43, D-49; LtDesk boards.py:106-150, engine.py:219-245, LtPhone
// peek sheet). Data only from the snapshot; "Open in Projects" only with a valid project key; Escape closes only the
// top overlay, focus returns to the opener, the background is inert and scroll is locked.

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

const T = (m: number) => `2026-10-20T12:${String(m).padStart(2, '0')}:00.000Z`

const task = (key: string, title: string, extra: Partial<LiveSpecTask> = {}): LiveSpecTask => ({
  key,
  title,
  status: 'todo',
  blocked: false,
  position: 0,
  dependsOn: [],
  ...extra,
})

const SPEC: LiveSpec = makeLiveSpec({
  key: 'ALY-21',
  title: 'Peek spec title',
  apps: ['allye-app'],
  projectKey: 'ALY',
  tasks: [
    task('ALY-21.1', 'Model the peek', { status: 'done' }),
    task('ALY-21.2', 'Render the peek', {
      status: 'in_progress',
      dependsOn: [
        { key: 'ALY-21.1', status: 'done' },
        { key: 'ALY-20.3', status: 'todo' },
      ],
      refs: ['AC-12', 'BR-08', '<b>x</b>'],
    }),
    task('ALY-21.3', 'Wire the peek', { status: 'in_review' }),
    task('ALY-21.4', 'Dropped task', { status: 'cancelled' }),
  ],
})
const OTHER: LiveSpec = makeLiveSpec({ key: 'ALY-30', title: 'Other spec', apps: [], projectKey: 'ALY', tasks: [task('ALY-30.1', 'Other task')] })
const SPECS = [SPEC, OTHER]

const RUN = makeLiveRun({
  id: 'run-1',
  shortId: 'a1b2',
  agentKind: 'claude-code',
  specKeys: ['ALY-21'],
  binding: { epic: null, spec: { key: 'ALY-21', title: 'Peek spec title' }, taskKey: 'ALY-21.3', source: 'task_start' },
  subagents: [makeLiveSubagent({ id: 'sub-live', role: 'copilot', taskKey: 'ALY-21.2', state: 'running' })],
})
const RUN_B = makeLiveRun({ id: 'run-2', shortId: 'c3d4', agentKind: 'codex', specKeys: ['ALY-21'], binding: null, subagents: [] })
const RUN_C = makeLiveRun({ id: 'run-3', shortId: 'e5f6', agentKind: 'claude-code', specKeys: ['ALY-30'], binding: null, subagents: [] })

const crew = (id: string, taskKey: string | null, over: Partial<Extract<TimelineEntry, { kind: 'crew' }>> = {}): TimelineEntry => ({
  kind: 'crew',
  id,
  at: T(1),
  startKnown: true,
  endedAt: T(4),
  active: false,
  role: 'pilot',
  roleLabel: 'Pilot',
  taskKey,
  start: 'Start text',
  progress: null,
  result: `Result of ${id}`,
  template: { start: 'Engineer launched', result: 'Engineer returned · pass' },
  chips: [{ label: '✓ pass', tone: 'ok' }],
  next: null,
  ...over,
})

const ENTRIES: TimelineEntry[] = [
  crew('sub-live', 'ALY-21.2', { active: true, endedAt: null, result: null, chips: [], at: T(9) }),
  { kind: 'task', id: 'task-row', at: T(8), taskKey: 'ALY-21.2', from: 'todo', to: 'in_progress', text: 'ALY-21.2 todo → in progress' },
  crew('sub-other', 'ALY-21.3', { at: T(6), endedAt: T(7), result: 'Other task result' }),
  crew('sub-done', 'ALY-21.2', { at: T(2), endedAt: T(5) }),
  { kind: 'bind', id: 'bind-row', roleLabel: 'Commander', at: T(0), taskKey: null, text: 'Session bound to ALY-21', chip: null },
]

const TASK_TARGET: PeekTarget = { kind: 'task', specKey: 'ALY-21', taskKey: 'ALY-21.2' }
const SPEC_TARGET: PeekTarget = { kind: 'spec', specKey: 'ALY-21' }

function Where() {
  const loc = useLocation()
  return <output data-testid="where">{loc.pathname}</output>
}

const peek = (over: Partial<KeyPeekProps> = {}) => {
  const props: KeyPeekProps = {
    target: TASK_TARGET,
    run: RUN,
    runs: [RUN, RUN_B, RUN_C],
    specs: SPECS,
    entries: ENTRIES,
    compact: false,
    onOpenKey: vi.fn<OpenKey>(),
    onClose: vi.fn(),
    ...over,
  }
  const ui: ReactElement = (
    <MemoryRouter initialEntries={['/live']}>
      <Routes>
        <Route path="*" element={<><KeyPeek {...props} /><Where /></>} />
      </Routes>
    </MemoryRouter>
  )
  return { ...render(ui), props }
}

const dialog = () => screen.getByRole('dialog', { name: 'Details' })

// Phone: the Live compact query matches, the md query (Sheet drawer) does not, so the Sheet is the bottom sheet.
const originalMatchMedia = window.matchMedia
const setViewport = (phone: boolean) =>
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: phone ? !query.includes('min-width') : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
  })

beforeEach(() => {
  h.getSnapshot.mockReset()
  h.getRunEvents.mockReset()
  h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null })
  h.devices.mockReset()
  h.devices.mockResolvedValue([{ id: 'd1' }])
  window.localStorage.clear()
  setViewport(false)
})
afterEach(() => {
  cleanup()
  if (originalMatchMedia) window.matchMedia = originalMatchMedia
  else Reflect.deleteProperty(window, 'matchMedia')
})

describe('KeyPeek task content (AC-12, BR-08)', () => {
  it('shows the crumb, title, status, dependencies, refs and who is on it now', () => {
    peek()
    const d = dialog()
    expect(d).toHaveAttribute('aria-label', 'Details')
    expect(d).not.toHaveAttribute('aria-labelledby')
    // Crumb: spec key link, spec title, ›, task key.
    expect(within(d).getByRole('button', { name: 'ALY-21' })).toHaveAttribute('data-key-link', 'spec')
    expect(within(d).getByText('Peek spec title')).toBeTruthy()
    expect(within(d).getByText('›')).toBeTruthy()
    expect(within(d).getByText('ALY-21.2')).toBeTruthy()
    expect(within(d).getByRole('heading', { level: 2, name: 'Render the peek' })).toBeTruthy()
    expect(within(d).getByText('in progress')).toHaveAttribute('data-status-chip', 'in_progress')
    expect(within(d).getByText('depends on 21.1, 20.3')).toBeTruthy()
    // Refs: only anchor ids, joined with " · "; markup is dropped.
    expect(within(d).getByText('refs AC-12 · BR-08')).toBeTruthy()
    expect(d.querySelector('b')).toBeNull()
    expect(within(d).getByText('▸ inspector · a1b2 right now')).toBeTruthy()
  })

  it('lists this session\'s finished steps and moves on the task, newest first, and no other task or running step', () => {
    peek()
    const section = within(dialog()).getByRole('list', { name: 'in this session' })
    const rows = within(section).getAllByRole('listitem')
    expect(rows.map((r) => r.dataset.entryId)).toEqual(['task-row', 'sub-done'])
    expect(within(rows[0]).getByText(clockTime(T(8))!)).toBeTruthy()
    expect(within(rows[0]).getByText('task')).toBeTruthy()
    expect(within(rows[0]).getByText('todo → in progress')).toBeTruthy()
    expect(within(rows[1]).getByText(clockTime(T(5))!)).toBeTruthy()
    expect(within(rows[1]).getByText('Pilot')).toBeTruthy()
    expect(within(rows[1]).getByText('Result of sub-done')).toBeTruthy()
    expect(within(rows[1]).getByText('✓ pass')).toHaveAttribute('data-tone', 'ok')
    expect(dialog().textContent).not.toContain('Other task result')
  })

  it('says so when no step touched the task, "no dependencies" and no refs line', () => {
    peek({ target: { kind: 'task', specKey: 'ALY-21', taskKey: 'ALY-21.1' } })
    const d = dialog()
    expect(within(d).getByText('No step of this session touched this task yet.')).toBeTruthy()
    expect(within(d).getByText('no dependencies')).toBeTruthy()
    expect(d.textContent).not.toMatch(/refs /)
    expect(d.textContent).not.toMatch(/right now/)
  })

  it('renders hostile titles as inert text', () => {
    const hostile = makeLiveSpec({ ...SPEC, title: '<img src=x onerror=1>', tasks: [task('ALY-21.2', '<script>alert(1)</script>')] })
    peek({ specs: [hostile] })
    const d = dialog()
    expect(d.querySelector('img, script')).toBeNull()
    expect(within(d).getByRole('heading', { level: 2 }).textContent).toBe('<script>alert(1)</script>')
  })

  it('the spec link in the crumb asks to replace the content with the spec peek', async () => {
    const { props } = peek()
    const link = within(dialog()).getByRole('button', { name: 'ALY-21' })
    await userEvent.click(link)
    expect(props.onOpenKey).toHaveBeenCalledWith(SPEC_TARGET, link)
  })
})

describe('KeyPeek spec content (AC-12, BR-08)', () => {
  it('shows key and apps, title, level, the task buttons and the sessions on the spec', () => {
    peek({ target: SPEC_TARGET })
    const d = dialog()
    expect(within(d).getByText('ALY-21')).toBeTruthy()
    expect(within(d).getByText('· allye-app')).toBeTruthy()
    expect(within(d).getByRole('heading', { level: 2, name: 'Peek spec title' })).toBeTruthy()
    expect(within(d).getByRole('img', { name: /1 of 3 tasks done/ })).toBeTruthy()
    expect(within(d).getByText('1/3 tasks done')).toBeTruthy()
    const list = within(d).getByRole('list', { name: 'tasks' })
    const buttons = within(list).getAllByRole('button')
    // Cancelled tasks are left out, as on the tiles.
    expect(buttons.map((b) => b.textContent)).toEqual([
      '21.1Model the peekdone',
      '21.2Render the peekin progress',
      '21.3Wire the peekin review',
    ])
    expect(within(d).getByText('sessions on this spec: a1b2 · claude-code, c3d4 · codex')).toBeTruthy()
  })

  it('a task button asks to replace the content with that task', async () => {
    const { props } = peek({ target: SPEC_TARGET })
    const button = within(dialog()).getByRole('button', { name: /21\.3/ })
    await userEvent.click(button)
    expect(props.onOpenKey).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-21', taskKey: 'ALY-21.3' }, button)
  })

  it('lists a session bound to the spec even when its specKeys do not carry it (ALY-264 AC-06 v4)', () => {
    const bound = makeLiveRun({
      id: 'run-4',
      shortId: 'g7h8',
      agentKind: 'codex',
      specKeys: [],
      binding: { epic: null, spec: { key: 'ALY-21', title: 'Peek spec title' }, taskKey: 'ALY-21.1', source: 'launch' },
      subagents: [],
    })
    const boundElsewhere = makeLiveRun({
      id: 'run-5',
      shortId: 'i9j0',
      agentKind: 'claude-code',
      specKeys: ['ALY-30'],
      binding: { epic: null, spec: { key: 'ALY-21', title: 'Peek spec title' }, taskKey: null, source: 'task_start' },
      subagents: [],
    })
    peek({ target: SPEC_TARGET, runs: [bound, boundElsewhere, RUN_C] })
    expect(within(dialog()).getByText('sessions on this spec: g7h8 · codex, i9j0 · claude-code')).toBeTruthy()
  })

  it('omits the sessions line when no session of the snapshot is on the spec', () => {
    peek({ target: SPEC_TARGET, runs: [RUN_C] })
    expect(dialog().textContent).not.toMatch(/sessions on this spec/)
  })
})

describe('Open in Projects (BR-08, D-49)', () => {
  it('opens the task page and closes the peek', async () => {
    const { props } = peek()
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Open in Projects ↗' }))
    expect(screen.getByTestId('where').textContent).toBe('/projects/ALY/tasks/ALY-21.2')
    expect(props.onClose).toHaveBeenCalled()
  })

  it('opens the spec page', async () => {
    peek({ target: SPEC_TARGET })
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Open in Projects ↗' }))
    expect(screen.getByTestId('where').textContent).toBe('/projects/ALY/specs/ALY-21')
  })

  it.each([null, undefined, '', 'aly', 'A', 'ALY/../x', 'ALY%2F', 'ABCDEFGHIJK', 'ALY 1'])(
    'shows no Open button for project key %s',
    (projectKey) => {
      peek({ specs: [{ ...SPEC, projectKey }] })
      expect(within(dialog()).queryByRole('button', { name: /Open in Projects/ })).toBeNull()
      expect(within(dialog()).getByRole('button', { name: 'Close' })).toBeTruthy()
    },
  )

  it('never builds a link or opens a window', () => {
    const source = readFileSync(join(__dirname, '..', 'components', 'KeyPeek.tsx'), 'utf8')
    expect(source).not.toMatch(/window\.open|\.open\(|href=|<a\b/)
    expect(source).toMatch(/from '@\/lib\/projects\/routes'/)
  })

  it('closes on Close', async () => {
    const { props } = peek()
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }))
    expect(props.onClose).toHaveBeenCalled()
  })

  it('closes itself when its target left the snapshot', () => {
    const { props } = peek({ target: { kind: 'task', specKey: 'ALY-21', taskKey: 'ALY-21.9' } })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.onClose).toHaveBeenCalled()
  })
})

describe('KeyPeek overlay (AC-15, AC-24, NFR-03)', () => {
  it('is the bottom sheet on phones with the same content', () => {
    setViewport(true)
    peek({ compact: true })
    const d = dialog()
    expect(d).toHaveClass('bottom-ay-0')
    // 24 px as max(24 px, bottom inset), replacing the sheet's 32 px (ALY-272.6, AC-13): never a bare pb-ay-24.
    expect(d).toHaveClass('pb-ay-inset-24-bottom')
    expect(d).not.toHaveClass('pb-ay-24', 'pb-ay-sheet-pad-bottom')
    expect(within(d).getByRole('heading', { level: 2, name: 'Render the peek' })).toBeTruthy()
    expect(within(d).getByRole('list', { name: 'in this session' })).toHaveClass('gap-ay-8')
  })

  it('marks the phone peek head as a touch scope so its key link reaches 44 px outside the compact root (ALY-286.10)', () => {
    setViewport(true)
    peek({ compact: true })
    const link = within(dialog()).getByRole('button', { name: 'ALY-21' })
    expect(link.closest('[data-compact]')).toBeNull()
    expect(link.closest('[data-touch]')).not.toBeNull()
  })

  it('leaves the desktop peek key link without the touch scope', () => {
    peek()
    expect(within(dialog()).getByRole('button', { name: 'ALY-21' }).closest('[data-touch]')).toBeNull()
  })

})

// ---------------------------------------------------------------------------
// Wiring in the Live screen.

const mountScreen = (specs: LiveSpec[] = SPECS, runs: LiveRun[] = [RUN]) => {
  h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs, specs, events: [] }))
  return renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live'] } })
}
const card = () => screen.getByRole('region', { name: 'Selected session' })

describe('Live screen peek (AC-12, AC-24)', () => {
  it('opens from a card key, makes the background inert, locks scroll, closes on Escape and restores focus', async () => {
    mountScreen()
    const opener = await within(await screen.findByRole('region', { name: 'Selected session' })).findByRole('button', { name: 'ALY-21' })
    await userEvent.click(opener)
    const d = await screen.findByRole('dialog', { name: 'Details' })
    expect(within(d).getByRole('heading', { level: 2, name: 'Peek spec title' })).toBeTruthy()
    // Inert background and scroll lock: the primitive hides everything but the dialog (and the polite announcer,
    // which aria-hidden keeps) from assistive tech, blocks outside pointer events and locks the body.
    expect(screen.getByTestId('live-session-body').closest('[aria-hidden="true"]')).not.toBeNull()
    expect(document.querySelector('nav[aria-label="Sessions"]')!.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(document.body.style.pointerEvents).toBe('none')
    expect(document.body).toHaveAttribute('data-scroll-locked')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(screen.getByTestId('live-session-body').closest('[aria-hidden="true"]')).toBeNull()
    expect(document.body).not.toHaveAttribute('data-scroll-locked')
  })

  it('replaces the content inside the peek (no stacking) and gives the focus back to the first opener', async () => {
    mountScreen()
    const opener = await within(await screen.findByRole('region', { name: 'Selected session' })).findByRole('button', { name: 'ALY-21' })
    await userEvent.click(opener)
    const d = await screen.findByRole('dialog', { name: 'Details' })
    await userEvent.click(within(d).getByRole('button', { name: /21\.2/ }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Render the peek' })).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'ALY-21' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Peek spec title' })).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it('opens from a session task row of the desktop column', async () => {
    mountScreen()
    const tiles = await screen.findByRole('region', { name: 'Session tasks' })
    const tile = within(tiles).getByRole('button', { name: /21\.3/ })
    await userEvent.click(tile)
    const d = await screen.findByRole('dialog', { name: 'Details' })
    expect(within(d).getByRole('heading', { level: 2, name: 'Wire the peek' })).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(document.activeElement).toBe(tile))
  })

  // ALY-264.7 regression watch: the key of a call row nested in the flight-log tree (a round's row at depth 3) opens
  // the peek and gets the focus back, also after its node was folded and opened again; the fold never eats the click.
  it('opens from a nested call row of the flight-log tree and from a row of a node folded and opened again', async () => {
    // ALY-21.2, not the docs node ALY-21.3 (the last task): docs nodes never open a round (AC-17).
    const steps = [
      makeLiveStep({ key: 's0', id: 's0', agentKey: 'agent-p', role: 'pilot', taskKey: 'ALY-21.2', startedAt: T(1), endedAt: T(3) }),
      makeLiveStep({
        key: 's1', id: 's1', agentKey: 'agent-p', role: 'pilot', taskKey: 'ALY-21.2', segment: 1, state: 'running',
        startedAt: T(5), endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null,
      }),
    ]
    h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null, steps })
    mountScreen()
    const timeline = await screen.findByRole('region', { name: 'Session timeline' })
    const nested = await waitFor(() => {
      const li = timeline.querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="s1"]')
      expect(li).toHaveAttribute('data-depth', '3')
      return li!
    })
    const opener = within(nested).getByRole('button', { name: 'ALY-21.2' })
    await userEvent.click(opener)
    const d = await screen.findByRole('dialog', { name: 'Details' })
    expect(within(d).getByRole('heading', { level: 2, name: 'Render the peek' })).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))

    const head = () => timeline.querySelector<HTMLElement>('li[data-node-id="task:ALY-21.2"] [data-node-head]')!
    await userEvent.click(head())
    expect(head()).toHaveAttribute('aria-expanded', 'false')
    expect(timeline.querySelector('li[data-entry-id="s0"]')).toBeNull()
    await userEvent.click(head())
    const again = within(timeline.querySelector<HTMLElement>('li[data-entry-id="s0"]')!).getByRole('button', { name: 'ALY-21.2' })
    await userEvent.click(again)
    expect(await screen.findByRole('dialog', { name: 'Details' })).toBeTruthy()
    expect(head()).toHaveAttribute('aria-expanded', 'true')
  })

  // ALY-264.16: the opener is a call row's key; its node folds by default while the peek is
  // open (the call ended and another node runs), so the opener leaves the DOM. Closing the peek gives the focus to
  // the opener's node head, never to the body.
  it('returns the focus to the node head when the opener call row folded away while the peek was open', async () => {
    const running = (key: string, taskKey: string, startedAt: string) =>
      makeLiveStep({ key, id: key, agentKey: `agent-${key}`, role: 'pilot', taskKey, state: 'running', startedAt, endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null })
    h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null, steps: [running('s0', 'ALY-21.2', T(1))] })
    const { queryClient } = mountScreen(SPECS, [{ ...RUN, subagents: [] }])
    const timeline = await screen.findByRole('region', { name: 'Session timeline' })
    const row = await waitFor(() => {
      const li = timeline.querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="s0"]')
      expect(li).not.toBeNull()
      return li!
    })
    const opener = within(row).getByRole('button', { name: 'ALY-21.2' })
    await userEvent.click(opener)
    await screen.findByRole('dialog', { name: 'Details' })
    // The call ends and a call of ALY-21.3 runs: ALY-21.2 folds by default (follow mode) and the opener unmounts.
    const ended = makeLiveStep({ key: 's0', id: 's0', agentKey: 'agent-s0', role: 'pilot', taskKey: 'ALY-21.2', startedAt: T(1), endedAt: T(3) })
    act(() => {
      queryClient.setQueryData(queryKeys.live.runEvents('run-1'), {
        pages: [{ events: [], nextBefore: null, steps: [ended, running('s1', 'ALY-21.3', T(4))] }],
        pageParams: [null],
      })
    })
    const head = () => timeline.querySelector<HTMLElement>('li[data-node-id="task:ALY-21.2"] [data-node-head]')!
    await waitFor(() => expect(head()).toHaveAttribute('aria-expanded', 'false'))
    expect(opener.isConnected).toBe(false)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(head()))
    expect(document.activeElement).not.toBe(document.body)
  })

  it('a key missing from the snapshot stays plain text in the card', async () => {
    mountScreen([OTHER], [makeLiveRun({ ...RUN, specKeys: ['ALY-21'] })])
    await screen.findByRole('region', { name: 'Selected session' })
    expect(within(card()).queryByRole('button', { name: 'ALY-21' })).toBeNull()
  })

  // ALY-264 AC-30, Q-02: the phone has no session-tasks sheet (tasks live only in the tree); the peek opens from the
  // compact card's key as the bottom sheet and gives the focus back on Escape.
  it('phone: no tasks sheet; the peek opens from the card key as the bottom sheet and Escape closes it', async () => {
    setViewport(true)
    mountScreen()
    const opener = await within(await screen.findByRole('region', { name: 'Selected session' })).findByRole('button', { name: 'ALY-21' })
    expect(screen.queryByRole('button', { name: /^session tasks/ })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Session tasks' })).toBeNull()
    await userEvent.click(opener)
    const d = await screen.findByRole('dialog', { name: 'Details' })
    expect(d).toHaveClass('bottom-ay-0')
    expect(within(d).getByRole('heading', { level: 2, name: 'Peek spec title' })).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})
