// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  applyTogglesToSearch,
  compareKeys,
  DEFAULT_TOGGLES,
  filterByToggles,
  filterTasks,
  groupSpecsByEpic,
  groupSpecsByStatus,
  groupTasksByStatus,
  listFlagsFromToggles,
  percent,
  sortByPriorityThenKey,
  specColumns,
  specTaskProgress,
  taskColumns,
  togglesFromSearch,
} from '@/lib/projects/board'
import type { SpecSummary, Task } from '@/types/projects.types'

function spec(key: string, status: SpecSummary['status'], extra: Partial<SpecSummary> = {}): SpecSummary {
  return {
    id: key,
    key,
    project_id: 'p1',
    epic: null,
    title: key,
    type: 'functional',
    status,
    priority: 'medium',
    owner: { id: 'u1', name: 'U' },
    tags: [],
    apps: [],
    current_version: 1,
    approvals_on_current: 0,
    task_stats: { total: 0, done: 0, cancelled: 0 },
    updated_at: '',
    ...extra,
  }
}

function task(key: string, status: Task['status'], extra: Partial<Task> = {}): Task {
  return {
    id: key,
    key,
    project_id: 'p1',
    spec: { id: 's1', key: 'ALY-1', title: 'S', status: 'approved' },
    title: `Task ${key}`,
    status,
    priority: 'medium',
    assignee: null,
    refs: [],
    files: [],
    verify: null,
    notes: null,
    position: 0,
    branch_name: null,
    pr_url: null,
    blocked: false,
    blocked_by: [],
    started_at: null,
    completed_at: null,
    created_at: '',
    updated_at: '',
    ...extra,
  }
}

describe('toggles (D-34)', () => {
  it('defaults: done on, cancelled off', () => {
    expect(listFlagsFromToggles(DEFAULT_TOGGLES)).toEqual({ include_done: true, include_cancelled: false })
    expect(togglesFromSearch(new URLSearchParams())).toEqual(DEFAULT_TOGGLES)
  })

  it('show cancelled always includes cancelled', () => {
    expect(listFlagsFromToggles({ showDone: false, showCancelled: true })).toEqual({
      include_done: false,
      include_cancelled: true,
    })
  })

  it('round-trips through URL params, omitting defaults', () => {
    const p = applyTogglesToSearch(new URLSearchParams('view=board'), { showDone: false, showCancelled: true })
    expect(p.toString()).toBe('view=board&done=0&cancelled=1')
    expect(togglesFromSearch(p)).toEqual({ showDone: false, showCancelled: true })
    expect(applyTogglesToSearch(p, DEFAULT_TOGGLES).toString()).toBe('view=board')
  })

  it('filters on the client', () => {
    const items = [{ status: 'draft' }, { status: 'done' }, { status: 'cancelled' }]
    expect(filterByToggles(items, DEFAULT_TOGGLES).map((i) => i.status)).toEqual(['draft', 'done'])
    expect(filterByToggles(items, { showDone: false, showCancelled: true }).map((i) => i.status)).toEqual([
      'draft',
      'cancelled',
    ])
  })

  it('columns follow the toggles', () => {
    expect(specColumns(DEFAULT_TOGGLES)).toEqual(['draft', 'in_review', 'approved', 'in_progress', 'done'])
    expect(specColumns({ showDone: false, showCancelled: true })).toEqual([
      'draft',
      'in_review',
      'approved',
      'in_progress',
      'cancelled',
    ])
    expect(taskColumns(DEFAULT_TOGGLES)).toEqual(['todo', 'in_progress', 'in_review', 'done'])
    expect(taskColumns({ showDone: true, showCancelled: true })).toContain('cancelled')
  })
})

describe('ordering and grouping', () => {
  it('natural key compare', () => {
    expect(compareKeys('ALY-7.10', 'ALY-7.9')).toBeGreaterThan(0)
  })

  it('sorts by priority then key', () => {
    const sorted = sortByPriorityThenKey([
      spec('ALY-3', 'draft', { priority: 'low' }),
      spec('ALY-2', 'draft', { priority: 'critical' }),
      spec('ALY-1', 'draft', { priority: 'low' }),
    ])
    expect(sorted.map((s) => s.key)).toEqual(['ALY-2', 'ALY-1', 'ALY-3'])
  })

  it('groups specs by status', () => {
    const g = groupSpecsByStatus([spec('A-1', 'draft'), spec('A-2', 'done'), spec('A-3', 'draft')])
    expect(g.draft.map((s) => s.key)).toEqual(['A-1', 'A-3'])
    expect(g.done).toHaveLength(1)
    expect(g.cancelled).toEqual([])
  })

  it('groups specs by epic with "No epic" last', () => {
    const lanes = groupSpecsByEpic([
      spec('A-1', 'draft'),
      spec('A-2', 'draft', { epic: { id: 'e2', key: 'A-E2', title: 'Two' } }),
      spec('A-3', 'draft', { epic: { id: 'e1', key: 'A-E1', title: 'One' } }),
    ])
    expect(lanes.map((l) => l.title)).toEqual(['One', 'Two', 'No epic'])
  })

  it('groups tasks by status', () => {
    const g = groupTasksByStatus([task('A-1.1', 'todo'), task('A-1.2', 'in_review')])
    expect(g.todo).toHaveLength(1)
    expect(g.in_review).toHaveLength(1)
  })
})

describe('filterTasks', () => {
  const tasks = [
    task('A-1.1', 'todo', { assignee: { id: 'me', name: 'Me' } }),
    task('A-1.2', 'todo', { spec: { id: 's2', key: 'A-2', title: 'S2', status: 'approved' } }),
  ]

  it('by spec id or key', () => {
    expect(filterTasks(tasks, { spec: 'A-2' }).map((t) => t.key)).toEqual(['A-1.2'])
    expect(filterTasks(tasks, { spec: 's1' }).map((t) => t.key)).toEqual(['A-1.1'])
  })

  it('mine and assignee', () => {
    expect(filterTasks(tasks, { mine: true, userId: 'me' }).map((t) => t.key)).toEqual(['A-1.1'])
    expect(filterTasks(tasks, { assignee: 'me' }).map((t) => t.key)).toEqual(['A-1.1'])
  })

  it('by epic through the spec map, including none', () => {
    const map = new Map<string, string | null>([
      ['s1', 'e1'],
      ['s2', null],
    ])
    expect(filterTasks(tasks, { epic: 'e1' }, map).map((t) => t.key)).toEqual(['A-1.1'])
    expect(filterTasks(tasks, { epic: 'none' }, map).map((t) => t.key)).toEqual(['A-1.2'])
  })

  it('by text', () => {
    expect(filterTasks(tasks, { q: '1.2' }).map((t) => t.key)).toEqual(['A-1.2'])
  })
})

describe('progress', () => {
  it('percent handles empty totals', () => {
    expect(percent(0, 0)).toBe(0)
    expect(percent(1, 3)).toBe(33)
  })

  it('spec task progress excludes cancelled', () => {
    expect(specTaskProgress({ total: 5, done: 2, cancelled: 1 })).toEqual({ done: 2, total: 4, percent: 50 })
  })
})
