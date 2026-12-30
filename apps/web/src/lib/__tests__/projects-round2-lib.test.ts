// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { nextSort, parseSortParam, sortList, sortParam } from '@/lib/projects/sort'
import { groupTasksIntoLanes } from '@/lib/projects/board'
import { layoutGroupedTaskGraph, GRAPH_NODE_HEIGHT, GRAPH_NODE_WIDTH } from '@/lib/projects/graph-layout'
import { specRowActions } from '@/lib/projects/spec-actions'
import { extractProjectsError } from '@/lib/projects/errors'
import { describeProjectsError } from '@/lib/projects/error-messages'
import { taskPagePath } from '@/lib/projects/routes'
import { TASK_STATUSES } from '@/lib/projects/constants'
import { makeTask } from '@/test/fixtures/projects'

describe('list sort', () => {
  it('parses / serializes the API sort param and rejects unknown fields', () => {
    expect(parseSortParam('-priority')).toEqual({ field: 'priority', desc: true })
    expect(parseSortParam('updated_at')).toEqual({ field: 'updated_at', desc: false })
    expect(parseSortParam('owner')).toBeNull()
    expect(parseSortParam(null)).toBeNull()
    expect(sortParam({ field: 'key', desc: true })).toBe('-key')
    expect(sortParam(null)).toBeUndefined()
  })

  it('header clicks cycle ascending → descending → default', () => {
    const asc = nextSort(null, 'title')
    expect(asc).toEqual({ field: 'title', desc: false })
    const desc = nextSort(asc, 'title')
    expect(desc).toEqual({ field: 'title', desc: true })
    expect(nextSort(desc, 'title')).toBeNull()
    expect(nextSort(desc, 'key')).toEqual({ field: 'key', desc: false })
  })

  it('sorts like the API: priority critical first, status in workflow order, key as tie-breaker', () => {
    const items = [
      makeTask({ key: 'ALY-1.10', priority: 'low', status: 'done' }),
      makeTask({ key: 'ALY-1.2', priority: 'critical', status: 'todo' }),
      makeTask({ key: 'ALY-1.9', priority: 'critical', status: 'in_review' }),
    ]
    expect(sortList(items, { field: 'priority', desc: false }, TASK_STATUSES).map((t) => t.key)).toEqual(['ALY-1.2', 'ALY-1.9', 'ALY-1.10'])
    expect(sortList(items, { field: 'status', desc: true }, TASK_STATUSES).map((t) => t.status)).toEqual(['done', 'in_review', 'todo'])
    expect(sortList(items, { field: 'key', desc: false }, TASK_STATUSES).map((t) => t.key)).toEqual(['ALY-1.2', 'ALY-1.9', 'ALY-1.10'])
    expect(sortList(items, null, TASK_STATUSES)).toEqual(items)
  })
})

describe('task lanes', () => {
  it('groups by assignee with Unassigned last, and by spec in key order', () => {
    const tasks = [
      makeTask({ id: '1', key: 'ALY-2.1', assignee: null, spec: { id: 's2', key: 'ALY-2', title: 'B', status: 'approved' } }),
      makeTask({ id: '2', key: 'ALY-1.1', assignee: { id: 'u2', name: 'Zoe' } }),
      makeTask({ id: '3', key: 'ALY-1.2', assignee: { id: 'u1', name: 'Ana' } }),
    ]
    expect(groupTasksIntoLanes(tasks, 'assignee').map((l) => l.title)).toEqual(['Ana', 'Zoe', 'Unassigned'])
    const bySpec = groupTasksIntoLanes(tasks, 'spec')
    expect(bySpec.map((l) => l.specKey)).toEqual(['ALY-1', 'ALY-2'])
    expect(bySpec[0].items.map((t) => t.key)).toEqual(['ALY-1.1', 'ALY-1.2'])
  })
})

describe('grouped graph layout', () => {
  const node = (id: string, key: string, spec: string) => ({ id, key, spec_id: spec, spec_key: spec.toUpperCase() })

  it('lays dependencies out left → right and boxes every spec without overlap', () => {
    const nodes = [node('a', 'ALY-1.1', 'aly-1'), node('b', 'ALY-1.2', 'aly-1'), node('c', 'ALY-2.1', 'aly-2'), node('d', 'ALY-2.2', 'aly-2')]
    const { positions, groups } = layoutGroupedTaskGraph(nodes, [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ])
    expect(positions.get('a')!.layer).toBe(0)
    expect(positions.get('b')!.layer).toBe(1)
    expect(positions.get('c')!.layer).toBe(2)
    expect(groups.map((g) => g.specKey)).toEqual(['ALY-1', 'ALY-2'])
    const [g1, g2] = groups
    expect(g2.y).toBeGreaterThanOrEqual(g1.y + g1.height)
    // Every node sits inside its spec box.
    nodes.forEach((n) => {
      const p = positions.get(n.id)!
      const g = groups.find((x) => x.specId === n.spec_id)!
      expect(p.x).toBeGreaterThanOrEqual(g.x)
      expect(p.x + GRAPH_NODE_WIDTH).toBeLessThanOrEqual(g.x + g.width)
      expect(p.y + GRAPH_NODE_HEIGHT).toBeLessThanOrEqual(g.y + g.height)
    })
  })

  it('wraps unrelated tasks in a grid instead of one tall column', () => {
    const nodes = Array.from({ length: 6 }, (_, i) => node(`n${i}`, `ALY-1.${i + 1}`, 'aly-1'))
    const { positions } = layoutGroupedTaskGraph(nodes, [])
    const columns = new Set([...positions.values()].map((p) => p.x))
    expect(columns.size).toBe(3)
  })
})

describe('spec list row actions', () => {
  it('follow the state; Approve stays on the spec page; read-only without permission', () => {
    expect(specRowActions('draft', true)).toEqual(['submit', 'edit', 'cancel'])
    expect(specRowActions('in_review', true)).toEqual(['back-to-draft', 'edit', 'cancel'])
    expect(specRowActions('done', true)).toEqual(['reopen'])
    expect(specRowActions('in_review', true)).not.toContain('approve')
    expect(specRowActions('draft', false)).toEqual([])
  })
})

describe('bulk per-item errors', () => {
  it('maps a bare { code, message } (bulk-update result) to the friendly copy', () => {
    const error = { code: 'TASK_READ_ONLY', message: 'raw backend text' }
    expect(extractProjectsError(error)).toMatchObject({ code: 'TASK_READ_ONLY' })
    const view = describeProjectsError(error, { entityKey: 'ALY-1.1' })
    expect(view.known).toBe(true)
    expect(view.title).not.toContain('raw backend text')
  })

  it('does not mistake an Error for an API error body', () => {
    const err = Object.assign(new Error('boom'), { code: 'ERR_X' })
    expect(extractProjectsError(err).code).toBeUndefined()
  })
})

describe('task page route', () => {
  it('builds /projects/:key/tasks/:taskKey', () => {
    expect(taskPagePath('ALY', 'ALY-7.1')).toBe('/projects/ALY/tasks/ALY-7.1')
  })
})
