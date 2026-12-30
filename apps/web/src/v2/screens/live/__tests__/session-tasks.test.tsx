import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeLiveRun, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveRun, LiveSpec, LiveSpecTask, LiveTaskStatus } from '@/types/live.types'
import { SessionTasks } from '../components/SessionTasks'
import { TASK_GLYPH_PATHS, TASK_VIEWS } from '../components/TaskGlyph'
import type { OpenKey } from '../model/peek'

// Session tasks, the compact list of the desktop right column (ALY-264 AC-30; LtTreeDesk v149 aside "session tasks":
// glyph, short key, title, status per task, hidden without a spec) and no session tasks on the phone (Q-02: tasks live
// only in the tree). The session switch and the 0/1/3 spec regressions are in session-switch.test.tsx.

afterEach(cleanup)

const task = (key: string, status: LiveTaskStatus, extra: Partial<LiveSpecTask> = {}): LiveSpecTask => ({
  key,
  title: `Title ${key}`,
  status,
  blocked: false,
  position: 0,
  dependsOn: [],
  ...extra,
})

const spec = (key: string, tasks: LiveSpecTask[], title = `Spec ${key}`): LiveSpec => ({
  key,
  title,
  epic: null,
  apps: [],
  prLinked: false,
  tasks,
})

const rowOf = (key: string) => document.querySelector<HTMLElement>(`[data-task="${key}"]`)!
const region = () => screen.getByRole('region', { name: 'Session tasks' })

const ALL = spec('ALY-21', [
  task('ALY-21.1', 'done'),
  task('ALY-21.2', 'in_progress', { dependsOn: [{ key: 'ALY-21.1', status: 'done' }] }),
  task('ALY-21.3', 'in_review'),
  task('ALY-21.4', 'todo'),
  task('ALY-21.5', 'todo', { blocked: true }),
  task('ALY-21.6', 'cancelled'),
])

const runOn = (keys: string[], over: Partial<LiveRun> = {}) =>
  makeLiveRun({ id: 'run-1', shortId: 'a1b2', specKeys: keys, binding: null, subagents: [], ...over })

const noop: OpenKey = () => {}
const mount = (specs: LiveSpec[], run: LiveRun = runOn(specs.map((s) => s.key)), onOpenKey: OpenKey = noop, compact = false) =>
  render(<SessionTasks run={run} specs={specs} compact={compact} onOpenKey={onOpenKey} />)

describe('compact rows (AC-30; LtTreeDesk session tasks)', () => {
  it.each([
    ['ALY-21.4', 'todo', 'todo', 'text-ay-m'],
    ['ALY-21.2', 'in_progress', 'in progress', 'text-ay-cyan'],
    ['ALY-21.3', 'in_review', 'in review', 'text-ay-blue'],
    ['ALY-21.1', 'done', 'done', 'text-ay-g'],
    ['ALY-21.5', 'blocked', 'blocked', 'text-ay-red'],
  ])('%s reads glyph, short key, title and the %s status in its colour', (key, view, word, color) => {
    mount([ALL])
    const row = rowOf(key)
    expect(row.dataset.view).toBe(view)
    const glyph = row.querySelector('svg[aria-hidden="true"]')!
    expect(glyph.querySelector('path')?.getAttribute('d')).toBe(TASK_GLYPH_PATHS[view as keyof typeof TASK_GLYPH_PATHS])
    expect(glyph).toHaveClass('size-ay-12', color)
    const short = within(row).getByText(key.replace('ALY-', ''))
    expect(short).toHaveClass('font-mono', 'text-ay-sm', 'font-bold', 'w-ay-40', 'shrink-0')
    expect(within(row).getByText(`Title ${key}`)).toHaveClass('truncate', 'text-ay-md', 'text-ay-t2', 'flex-1')
    const status = row.querySelector('[data-status]')
    expect(status).toHaveTextContent(word)
    expect(status).toHaveClass('font-mono', 'text-ay-xs', color, 'whitespace-nowrap')
    // Glyph, key, title, status in that order on one line.
    const line = row.querySelector('[data-task-line]')!
    expect(line).toHaveClass('flex', 'items-center', 'gap-ay-8', 'py-ay-4')
    expect([...line.children].map((el) => el.textContent)).toEqual(['', key.replace('ALY-', ''), `Title ${key}`, word])
  })

  it('draws no tile, crew line, pop, wiggle, legend or dependency line', () => {
    const run = runOn(['ALY-21'], { subagents: [makeLiveSubagent({ id: 's1', role: 'copilot', taskKey: 'ALY-21.2', state: 'running' })] })
    const { container } = mount([ALL], run)
    expect(container.textContent).not.toMatch(/▸ copilot|needs|dependencies|waits on/)
    expect(container.querySelector('[class*="live-tile"], .live-wiggle, .live-tiles, [data-who], [data-crew]')).toBeNull()
    expect(screen.queryByLabelText('Task views')).toBeNull()
  })

  it('leaves cancelled tasks out', () => {
    mount([ALL])
    expect(document.querySelector('[data-task="ALY-21.6"]')).toBeNull()
    expect(document.querySelectorAll('[data-task]')).toHaveLength(5)
  })

  it('a server-blocked task that is not todo is not blocked', () => {
    mount([spec('ALY-1', [task('ALY-1.1', 'in_progress', { blocked: true })])])
    expect(rowOf('ALY-1.1').dataset.view).toBe('in_progress')
  })

  it('shows hostile titles as neutral text', () => {
    const evil = spec('ALY-30', [task('ALY-30.1', 'todo', { title: '<img src=x onerror=alert(1)>\u{202E}evil\u{200B}' + 'a'.repeat(300) })], '<b>t</b>')
    const { container } = mount([evil])
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).not.toMatch(/[\u202E\u200B]/)
    expect(rowOf('ALY-30.1').textContent?.length).toBeLessThan(160)
  })
})

describe('the column (AC-30; LtTreeDesk aside 330, section padding 14/16, gap 8, radius 16)', () => {
  it('is the "Session tasks" region with the HUD heading and the KEY d/t summary', () => {
    mount([ALL])
    const section = region()
    expect(section).toHaveClass('live-tasks-col', 'flex', 'flex-col', 'gap-ay-8', 'rounded-ay-16', 'border-ay-b', 'bg-ay-p', 'px-ay-16', 'py-ay-14')
    expect(section).toHaveAttribute('data-density', 'desk')
    const h2 = within(section).getByRole('heading', { level: 2 })
    expect(h2).toHaveTextContent('session tasks')
    expect(h2).toHaveClass('font-ay-hud', 'text-ay-sm', 'font-normal')
    expect(within(section).getByText('ALY-21 1/5')).toBeTruthy()
  })

  it('is hidden without a spec: no working-on key, or no readable spec', () => {
    const { unmount } = mount([ALL], runOn([]))
    expect(screen.queryByRole('region', { name: 'Session tasks' })).toBeNull()
    unmount()
    mount([ALL], runOn(['ZZZ-9']))
    expect(screen.queryByRole('region', { name: 'Session tasks' })).toBeNull()
  })

  it('renders nothing on the phone: no section, no sheet trigger (Q-02, tasks live only in the tree)', () => {
    const { container } = mount([ALL], runOn(['ALY-21']), noop, true)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('button', { name: /session tasks/ })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

})

describe('specs of the session (D-42: tabs for 2+, keys only in the column)', () => {
  const A = spec('ALY-10', [task('ALY-10.1', 'done'), task('ALY-10.2', 'todo')], 'First')
  const B = spec('ALY-20', [task('ALY-20.1', 'todo')], 'Second')

  it('one spec: one group, no tabs and no layout group', () => {
    mount([A])
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull()
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-10'])
  })

  it('two specs: key and d/t tabs without titles, the active group only, then stacked with a key link per group', async () => {
    const onOpenKey = vi.fn<OpenKey>()
    mount([A, B], runOn(['ALY-10', 'ALY-20']), onOpenKey)
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['ALY-101/2', 'ALY-200/1'])
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-10'])
    await userEvent.click(screen.getByRole('tab', { name: /ALY-20/ }))
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-20'])
    await userEvent.click(screen.getByRole('button', { name: 'stacked' }))
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-10', 'ALY-20'])
    await userEvent.click(within(region()).getByRole('button', { name: 'ALY-20' }))
    expect(onOpenKey).toHaveBeenCalledWith({ kind: 'spec', specKey: 'ALY-20' }, expect.any(HTMLElement))
  })
})

// ALY-264 AC-06 (v4): "working on" is the strong binding; a spec the session only read never takes over the column.
describe('the working-on spec first (AC-06, AC-30; LtTreeDesk aside lists X.spec.tasks)', () => {
  const READ = spec('ALY-262', [task('ALY-262.1', 'todo')], 'Read only')
  const WORK = spec('ALY-264', [task('ALY-264.1', 'in_progress'), task('ALY-264.2', 'todo')], 'Working on')
  const bound = (keys: string[]) =>
    runOn(keys, { binding: { epic: null, spec: { key: 'ALY-264', title: 'Working on' }, taskKey: 'ALY-264.1', source: 'task_start' } })

  it('opens on the bound spec when specKeys lists a read-only spec first, the bound tab first and active', () => {
    mount([READ, WORK], bound(['ALY-262', 'ALY-264']))
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-264'])
    expect([...region().querySelectorAll('[data-task]')].map((el) => el.getAttribute('data-task'))).toEqual(['ALY-264.1', 'ALY-264.2'])
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent?.slice(0, 7))).toEqual(['ALY-264', 'ALY-262'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(within(region()).getByText('ALY-264 0/2 · ALY-262 0/1')).toBeTruthy()
  })

  it('lists the readable bound spec even when specKeys does not carry it', () => {
    mount([READ, WORK], bound(['ALY-262']))
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-264'])
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.slice(0, 7))).toEqual(['ALY-264', 'ALY-262'])
  })

  it('falls back to the working-on spec when the chosen tab leaves the session', async () => {
    const OTHER = spec('ALY-263', [task('ALY-263.1', 'todo')], 'Other')
    const all = [READ, WORK, OTHER]
    const { rerender } = mount(all, bound(['ALY-262', 'ALY-263', 'ALY-264']))
    await userEvent.click(screen.getByRole('tab', { name: /ALY-263/ }))
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-263'])
    rerender(<SessionTasks run={bound(['ALY-262', 'ALY-264'])} specs={all} compact={false} onOpenKey={noop} />)
    expect([...region().querySelectorAll('[data-spec]')].map((el) => el.getAttribute('data-spec'))).toEqual(['ALY-264'])
    expect(screen.getByRole('tab', { name: /ALY-264/ })).toHaveAttribute('aria-selected', 'true')
  })
})

describe('opening keys (BR-08; the peek is ALY-259.7)', () => {
  it('a row is a button that calls onOpenKey with its task target and the row as opener', async () => {
    const onOpenKey = vi.fn<OpenKey>()
    mount([ALL], runOn(['ALY-21']), onOpenKey)
    const button = within(rowOf('ALY-21.3')).getByRole('button')
    expect(button).toHaveAccessibleName(/21\.3/)
    await userEvent.click(button)
    expect(onOpenKey).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-21', taskKey: 'ALY-21.3' }, button)
  })

  it('a task key that is not a key of this spec is a plain row, never a button', () => {
    mount([spec('ALY-3', [task('ALY-9.1', 'todo'), task('<b>x</b>', 'todo')])], runOn(['ALY-3']))
    expect(within(rowOf('ALY-9.1')).queryByRole('button')).toBeNull()
    expect(rowOf('<b>x</b>').querySelector('button')).toBeNull()
  })
})

describe('NFR-01 (non-gating)', () => {
  const many = spec('ALY-50', Array.from({ length: 60 }, (_, i) => task(`ALY-50.${i + 1}`, 'todo')))

  it('renders 60 tasks', () => {
    mount([many])
    expect(document.querySelectorAll('[data-task]')).toHaveLength(60)
  })

  it('does not re-render an unchanged row when one task changes', () => {
    const renders = vi.fn()
    // Count renders through the title getter, read once per row render.
    const counted = (t: LiveSpecTask): LiveSpecTask => ({
      ...t,
      get title() {
        renders(t.key)
        return `Title ${t.key}`
      },
    })
    const run = runOn(['ALY-50'])
    const first = many.tasks.map(counted)
    const { rerender } = render(<SessionTasks run={run} specs={[{ ...many, tasks: first }]} compact={false} onOpenKey={noop} />)
    const next = first.map((t, i) => (i === 3 ? counted({ ...t, status: 'done' }) : t))
    renders.mockClear()
    rerender(<SessionTasks run={run} specs={[{ ...many, tasks: next }]} compact={false} onOpenKey={noop} />)
    expect(renders.mock.calls.map((c) => c[0])).toEqual(['ALY-50.4'])
    expect(rowOf('ALY-50.4').dataset.view).toBe('done')
  })
})

describe('task glyphs and the view vocabulary (ALY-207 BR-03, BR-04)', () => {
  it('has five distinct glyph shapes', () => {
    expect(new Set(Object.values(TASK_GLYPH_PATHS)).size).toBe(5)
  })

  it('names every view with its word and token colour', () => {
    expect(Object.entries(TASK_VIEWS).map(([view, v]) => [view, v.word, v.text])).toEqual([
      ['todo', 'todo', 'text-ay-m'],
      ['in_progress', 'in progress', 'text-ay-cyan'],
      ['in_review', 'in review', 'text-ay-blue'],
      ['done', 'done', 'text-ay-g'],
      ['blocked', 'blocked', 'text-ay-red'],
    ])
  })
})
