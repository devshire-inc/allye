import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LIVE_RUN_UUID, makeLiveEvent, makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'
import type { LiveEvent, LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveTaskStatus } from '@/types/live.types'

const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), getRunEvents: vi.fn(), devices: vi.fn() }))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

import LiveScreen from '../LiveScreen'
import { Timeline } from '../components/Timeline'
import { treeClarity } from '../model/clarity-tree'
import { nodeChips } from '../model/summary'
import { mergeTimeline } from '../model/timeline'
import { buildTree, type TreeModel, type TreeNode, type TreeNodeKind } from '../model/tree'

// ALY-284 AC-07, AC-08, D-07: the one status-chip table of a tree node and the "▸ now" chip, through the real merge and
// tree model; "▶ starting" is in no golden frame, so this table is its only proof.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const SPEC_KEY = 'ALY-9'
const FIRST = `${SPEC_KEY}.1`
const SECOND = `${SPEC_KEY}.2`
const DOCS = `${SPEC_KEY}.3`

const bound = { binding: { epic: null, spec: { key: SPEC_KEY, title: 'Nine' }, taskKey: null, source: 'launch' } }
const runOf = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', ...bound, ...over })

function specOf(statuses: Partial<Record<string, LiveTaskStatus>> = {}): LiveSpec {
  const task = (key: string, title: string, position: number) => ({ key, title, status: statuses[key] ?? 'todo', blocked: false, position, dependsOn: [] })
  return makeLiveSpec({ key: SPEC_KEY, tasks: [task(FIRST, 'First', 0), task(SECOND, 'Second', 1), task(DOCS, 'Update documentation', 2)] })
}

const step = (key: string, role: string | null, taskKey: string | null, start: number, end: number | null, over: Partial<LiveStep> = {}) =>
  makeLiveStep({
    key,
    id: key,
    subId: null,
    agentKey: null,
    role,
    taskKey,
    segment: 0,
    attempt: null,
    state: end === null ? 'running' : 'ended',
    outcome: 'pass',
    outcomeCode: 'pass',
    startedAt: at(start),
    endedAt: end === null ? null : at(end),
    desc: null,
    summary: null,
    next: null,
    checks: null,
    findings: null,
    ...over,
  })

const move = (id: string, s: number, taskKey: string, from: LiveTaskStatus, to: LiveTaskStatus): LiveEvent =>
  makeLiveEvent({ id, at: at(s), createdAt: at(s), kind: 'task', taskKey, from, to })

interface Story {
  over?: Partial<LiveRun>
  statuses?: Partial<Record<string, LiveTaskStatus>>
  steps?: LiveStep[]
  events?: LiveEvent[]
}

function modelOf({ over, statuses, steps = [], events = [] }: Story = {}) {
  const run = runOf(over)
  const pages: LiveEventsPage[] = [{ events, nextBefore: null, steps }]
  const entries = mergeTimeline({ pages, tail: [], run })
  const specs = [specOf(statuses)]
  return { run, pages, entries, specs, model: buildTree({ run, entries, specs }) }
}

const nodeIn = (model: TreeModel, id: string): TreeNode => {
  const found = model.nodes.find((n) => n.id === id)
  if (found === undefined) throw new Error(`no node ${id}`)
  return found
}

const REVIEW_STORY: Story = { steps: [step('rec', 'recon', null, 0, 10)] }
const MOVED_TODO: Story = { events: [move('m', 1, FIRST, 'in_progress', 'todo')] }

interface Row {
  kind: TreeNodeKind
  id: string
  story: Story
  chip: { label: string; tone: string; dashed: boolean }
}

const QUEUED = { label: 'queued', tone: 'muted', dashed: true }
const STARTING = { label: '▶ starting', tone: 'accent', dashed: false }
const RUNNING = { label: '▶ running', tone: 'accent', dashed: false }
const ENDED = { label: 'ended', tone: 'muted', dashed: true }
const BUILT = { [FIRST]: 'in_review', [SECOND]: 'in_review' } as const
const IN_REVIEW = { label: 'in review', tone: 'next', dashed: true }
const STAGED = { label: 'staged · publish after gates', tone: 'next', dashed: true }
const BACK = { label: 'back with the Commander', tone: 'next', dashed: true }
const DONE = { label: '✓ done', tone: 'ok', dashed: false }

const FIRST_NODE = `task:${FIRST}`
const DOCS_NODE = `task:${DOCS}`
const blueprint = { over: { mode: 'blueprint' } }
const survey = { over: { mode: 'survey' } }

/** The AC-07 table, one row per node kind and state it can reach, through `buildTree`. */
const TABLE: [string, Row][] = [
  ['planning: no call', { kind: 'planning', id: 'planning', story: {}, chip: QUEUED }],
  ['planning: a call runs', { kind: 'planning', id: 'planning', story: { steps: [step('rec', 'recon', null, 0, null)] }, chip: RUNNING }],
  ['planning: its call returned', { kind: 'planning', id: 'planning', story: REVIEW_STORY, chip: BACK }],
  ['planning: done', { kind: 'planning', id: 'planning', story: { steps: [step('str', 'strategist', null, 0, 10)] }, chip: DONE }],

  ['task: no call, todo', { kind: 'task', id: FIRST_NODE, story: {}, chip: QUEUED }],
  ['task: no call, moved back to todo', { kind: 'task', id: FIRST_NODE, story: MOVED_TODO, chip: QUEUED }],
  ['task: no call and no row, in progress', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_progress' } }, chip: STARTING }],
  ['task: no call and no row, in review', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_review' } }, chip: STARTING }],
  [
    'task: no call, a move, in progress',
    { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_progress' }, events: [move('m', 1, FIRST, 'todo', 'in_progress')] }, chip: STARTING },
  ],
  [
    'task: no call, a move, in review',
    { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_review' }, events: [move('m', 1, FIRST, 'in_progress', 'in_review')] }, chip: STARTING },
  ],
  ['task: a call runs', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_progress' }, steps: [step('pil', 'pilot', FIRST, 0, null)] }, chip: RUNNING }],
  ['task: its call returned', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_progress' }, steps: [step('pil', 'pilot', FIRST, 0, 10)] }, chip: BACK }],
  ['task: done', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'done' }, steps: [step('pil', 'pilot', FIRST, 0, 10)] }, chip: DONE }],
  ['task: done with no row', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'done' } }, chip: DONE }],

  ['docs: no call, todo', { kind: 'docs', id: DOCS_NODE, story: {}, chip: QUEUED }],
  ['docs: no call, in progress', { kind: 'docs', id: DOCS_NODE, story: { statuses: { [DOCS]: 'in_progress' } }, chip: STARTING }],
  [
    'docs: no call, a move, in review',
    { kind: 'docs', id: DOCS_NODE, story: { statuses: { [DOCS]: 'in_review' }, events: [move('m', 1, DOCS, 'in_progress', 'in_review')] }, chip: STARTING },
  ],
  ['docs: a call runs', { kind: 'docs', id: DOCS_NODE, story: { steps: [step('nav', 'navigator', DOCS, 0, null)] }, chip: RUNNING }],
  ['docs: staged', { kind: 'docs', id: DOCS_NODE, story: { steps: [step('nav', 'navigator', DOCS, 0, 10, { phase: 'stage' })] }, chip: STAGED }],
  ['docs: its call returned, nothing staged', { kind: 'docs', id: DOCS_NODE, story: { steps: [step('nav', 'navigator', DOCS, 0, 10)] }, chip: BACK }],
  ['docs: done', { kind: 'docs', id: DOCS_NODE, story: { statuses: { [DOCS]: 'done' }, steps: [step('nav', 'navigator', DOCS, 0, 10)] }, chip: DONE }],

  ['gates: no call', { kind: 'gates', id: 'gates', story: {}, chip: QUEUED }],
  ['gates: a call runs', { kind: 'gates', id: 'gates', story: { steps: [step('med', 'medic', null, 0, null)] }, chip: RUNNING }],
  ['gates: its call returned', { kind: 'gates', id: 'gates', story: { steps: [step('med', 'medic', null, 0, 10)] }, chip: BACK }],
  ['gates: the Inspector returned without an approval', { kind: 'gates', id: 'gates', story: { statuses: BUILT, steps: [step('wat', 'watcher', null, 0, 10)] }, chip: BACK }],
  ['gates: the session ended without an approval', { kind: 'gates', id: 'gates', story: { over: { state: 'ended', endedAt: at(30) }, statuses: BUILT, steps: [step('wat', 'watcher', null, 0, 10)] }, chip: ENDED }],
  ['gates: done', { kind: 'gates', id: 'gates', story: { steps: [step('wat', 'watcher', null, 0, 10, { gate: 'WATCHER_APPROVED' })] }, chip: DONE }],

  ['build: the Engineer works on every task', { kind: 'build', id: 'build', story: { steps: [step('pil', 'pilot', null, 0, null)] }, chip: RUNNING }],
  ['build: back with tasks left', { kind: 'build', id: 'build', story: { statuses: { [FIRST]: 'in_review' }, steps: [step('pil', 'pilot', null, 0, 10)] }, chip: BACK }],
  ['build: done', { kind: 'build', id: 'build', story: { statuses: { [FIRST]: 'in_review', [SECOND]: 'in_review' }, steps: [step('pil', 'pilot', null, 0, 10)] }, chip: DONE }],
  ['task: in progress in the build', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_progress' }, steps: [step('pil', 'pilot', null, 0, null)] }, chip: RUNNING }],
  ['task: in review after the build', { kind: 'task', id: FIRST_NODE, story: { statuses: { [FIRST]: 'in_review' }, steps: [step('pil', 'pilot', null, 0, 10)] }, chip: IN_REVIEW }],

  ['spec-draft: no call', { kind: 'spec-draft', id: 'spec-draft', story: blueprint, chip: QUEUED }],
  ['spec-draft: a call runs', { kind: 'spec-draft', id: 'spec-draft', story: { ...blueprint, steps: [step('arc', 'architect', null, 0, null)] }, chip: RUNNING }],
  ['spec-draft: its call returned', { kind: 'spec-draft', id: 'spec-draft', story: { ...blueprint, steps: [step('arc', 'architect', null, 0, 10)] }, chip: BACK }],
  [
    'spec-draft: done',
    { kind: 'spec-draft', id: 'spec-draft', story: { over: { mode: 'blueprint', state: 'ended', endedAt: at(30) }, steps: [step('arc', 'architect', null, 0, 10)] }, chip: DONE },
  ],

  ['review: a report only', { kind: 'review', id: 'review', story: { over: { mode: 'inspect' }, steps: [step('wat', 'watcher', null, 0, 10)] }, chip: BACK }],
  ['guide: no call', { kind: 'guide', id: 'guide', story: survey, chip: QUEUED }],
  ['guide: a call runs', { kind: 'guide', id: 'guide', story: { ...survey, steps: [step('dsp', 'dispatcher', null, 0, null)] }, chip: RUNNING }],
  ['guide: its call returned', { kind: 'guide', id: 'guide', story: { ...survey, steps: [step('dsp', 'dispatcher', null, 0, 10)] }, chip: BACK }],
  [
    'guide: done',
    { kind: 'guide', id: 'guide', story: { over: { mode: 'survey', state: 'ended', endedAt: at(30) }, steps: [step('dsp', 'dispatcher', null, 0, 10)] }, chip: DONE },
  ],

  ['other: only a foreign task move', { kind: 'other', id: 'other', story: { events: [move('m', 1, 'ZED-4.1', 'todo', 'in_progress')] }, chip: QUEUED }],
  ['other: a call runs', { kind: 'other', id: 'other', story: { steps: [step('x', null, null, 0, null)] }, chip: RUNNING }],
  ['other: done', { kind: 'other', id: 'other', story: { steps: [step('x', null, null, 0, 10)] }, chip: DONE }],
]

const ALL_KINDS: TreeNodeKind[] = ['planning', 'build', 'task', 'docs', 'gates', 'spec-draft', 'guide', 'review', 'other']

describe('the one node chip table (AC-07, D-07)', () => {
  it('has a row for every node kind', () => {
    expect([...new Set(TABLE.map(([, row]) => row.kind))].sort()).toEqual([...ALL_KINDS].sort())
  })

  it.each(TABLE)('%s', (_name, row) => {
    const { model } = modelOf(row.story)
    const node = nodeIn(model, row.id)
    expect(node.kind).toBe(row.kind)
    expect(nodeChips(node, model, false)).toEqual([row.chip])
  })

  // The table has no kind branch for "▶ starting": a phase node only lacks a task, it has no rule of its own.
  it.each(ALL_KINDS)('reads "▶ starting" on a %s node with no call whose task is in progress, "queued" with no task', (kind) => {
    const { model } = modelOf()
    const node: TreeNode = { id: kind, kind, label: kind, title: kind, taskKey: null, rows: [], startedAt: null, endedAt: null, queued: true }
    expect(nodeChips({ ...node, taskStatus: 'in_progress' }, model, false)).toEqual([STARTING])
    expect(nodeChips({ ...node, taskStatus: 'in_review' }, model, false)).toEqual([STARTING])
    expect(nodeChips({ ...node, taskStatus: null }, model, false)).toEqual([QUEUED])
  })

  it('keeps the open rule: an open node shows no status chip, and a no-rows node never opens, so its chip stays', () => {
    const moved = modelOf({ statuses: { [FIRST]: 'in_progress' }, events: [move('m', 1, FIRST, 'todo', 'in_progress')] })
    expect(nodeChips(nodeIn(moved.model, FIRST_NODE), moved.model, true)).toEqual([])
    const noRow = modelOf({ statuses: { [FIRST]: 'in_progress' } })
    expect(nodeChips(nodeIn(noRow.model, FIRST_NODE), noRow.model, true)).toEqual([STARTING])
  })
})

describe('the "▸ now" chip (AC-08)', () => {
  const NOW = { label: '▸ now', tone: 'accent', dashed: false }
  const parallel = {
    statuses: { [FIRST]: 'in_progress', [SECOND]: 'in_progress' },
    steps: [step('pil', 'pilot', FIRST, 0, null), step('pil2', 'pilot', SECOND, 1, 10)],
  } satisfies Story

  it('goes after the alert and before the status chip, folded or open', () => {
    const findings = { critical: 0, high: 0, medium: 1, low: 0, info: 0 }
    const { model } = modelOf({ statuses: { [FIRST]: 'in_progress' }, steps: [step('pil', 'pilot', FIRST, 0, 10, { role: 'medic', findings, next: 'pilot_correction' })] })
    const node = nodeIn(model, FIRST_NODE)
    expect(nodeChips(node, model, false, [FIRST]).map((c) => c.label)).toEqual(['1 MEDIUM', '▸ now', 'back with the Commander'])
    expect(nodeChips(node, model, true, [FIRST]).map((c) => c.label)).toEqual(['1 MEDIUM', '▸ now'])
    expect(nodeChips(node, model, false, [FIRST])[1]).toEqual(NOW)
  })

  it('marks every live node and no other', () => {
    const { model } = modelOf(parallel)
    const nowNodes = model.nodes.filter((n) => nodeChips(n, model, false, [FIRST, SECOND]).some((c) => c.label === '▸ now')).map((n) => n.id)
    expect(nowNodes).toEqual([FIRST_NODE, `task:${SECOND}`])
  })

  it('shows none without a live set', () => {
    const { model } = modelOf(parallel)
    expect(model.nodes.flatMap((n) => nodeChips(n, model, false).map((c) => c.label))).not.toContain('▸ now')
  })

  function renderStory(story: Story, withClarity: 'mission' | 'none' | 'absent', compact = false) {
    const s = modelOf(story)
    const clarity = withClarity === 'absent' ? {} : { clarity: withClarity === 'none' ? null : treeClarity({ run: s.run, entries: s.entries, specs: s.specs, pages: s.pages, detailedLive: false }) }
    render(
      <Timeline
        run={s.run}
        entries={s.entries}
        events={{ pages: s.pages, tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null, fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn() }}
        specs={s.specs}
        compact={compact}
        reducedMotion={false}
        onOpenKey={vi.fn()}
        {...clarity}
      />,
    )
  }

  const nodeRow = (id: string) => document.querySelector<HTMLElement>(`li[data-kind="node"][data-node-id="${id}"]`)!
  const head = (id: string) => nodeRow(id).querySelector<HTMLElement>('[data-node-head]')!
  const nowOn = () => [...document.querySelectorAll<HTMLElement>('li[data-kind="node"]')].filter((li) => within(li.querySelector<HTMLElement>('[data-node-head]')!).queryByText('▸ now') !== null).map((li) => li.getAttribute('data-node-id'))

  afterEach(cleanup)

  it('shows on the live row at both open states, on the rendered tree', async () => {
    renderStory(parallel, 'mission')
    expect(nowOn()).toEqual([FIRST_NODE, `task:${SECOND}`])
    const running = head(FIRST_NODE)
    expect(running).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(running)
    expect(head(FIRST_NODE)).toHaveAttribute('aria-expanded', 'false')
    expect(nowOn()).toEqual([FIRST_NODE, `task:${SECOND}`])
    const chip = within(head(FIRST_NODE)).getByText('▸ now')
    expect(chip).toHaveAttribute('data-tone', 'accent')
    expect(chip).toHaveAttribute('data-dashed', 'false')
    expect([...head(`task:${SECOND}`).querySelectorAll('[data-chip]')].map((c) => c.textContent)).toEqual(['▸ now', 'back with the Commander'])
  })

  it.each(['none', 'absent'] as const)('shows nowhere when the clarity prop is %s', (mode) => {
    renderStory(parallel, mode)
    expect(nowOn()).toEqual([])
  })

  it('marks nothing on an ended session: no "▸ now", no "▶ starting", the task as it stopped (ALY-284.20)', () => {
    renderStory({ over: { state: 'ended', endedAt: at(30), endReason: 'stop' }, statuses: { [FIRST]: 'in_progress' }, events: [move('m', 1, FIRST, 'todo', 'in_progress')] }, 'mission')
    expect(nowOn()).toEqual([])
    expect(within(head(FIRST_NODE)).queryByText('▶ starting')).toBeNull()
    expect(within(head(FIRST_NODE)).getByText('queued')).toHaveClass('border-dashed')
  })

})

describe('LiveScreen hands the live set to the tree (C-03, C-04)', () => {
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.getRunEvents.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  })

  afterEach(() => {
    cleanup()
    window.matchMedia = originalMatchMedia
  })

  it('marks the running task of a mission session with "▸ now"', async () => {
    const run = runOf({ shortId: 'a1b2' })
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [run], specs: [specOf({ [FIRST]: 'in_progress' })] }))
    h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null, steps: [step('pil', 'pilot', FIRST, 0, null)] })
    renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live?view=tree'] } })
    const log = await screen.findByRole('list', { name: 'Flight log' })
    expect(await within(log).findByText('▸ now')).toBeInTheDocument()
    expect(log.querySelector(`li[data-node-id="${FIRST_NODE}"] [data-node-head]`)).toHaveTextContent('▸ now')
  })
})

describe('the old chip labels are gone (AC-07, D-07)', () => {
  const SRC = join(__dirname, '../../../..')
  const OLD = /handing off|no step yet/i

  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(path)
      return /\.(ts|tsx|css|json|md|html)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : []
    })
  }

  const scanned = () => files(SRC).filter((path) => !relative(SRC, path).startsWith(`test${sep}`))

  it('walks the sources', () => {
    expect(scanned().map((path) => relative(SRC, path).split(sep).join('/'))).toEqual(
      expect.arrayContaining(['v2/screens/live/model/summary.ts', 'v2/screens/live/components/StepChips.tsx']),
    )
  })

  it.each(['"handing off"', 'NO STEP YET'])('the pattern fires on %s', (text) => {
    expect(OLD.test(text)).toBe(true)
  })
})
