// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  isTaskBlocked,
  resolveTaskActions,
  resolveTaskTransition,
  startBlockedReason,
  taskActionTarget,
  taskEditableFields,
} from '@/lib/projects/task-transitions'
import type { SpecStatus, TaskStatus } from '@/types/projects.types'

const STATUSES: TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done', 'cancelled']

const VALID: Record<string, string> = {
  'todo>in_progress': 'start',
  'in_progress>todo': 'stop',
  'in_progress>in_review': 'submit',
  'in_review>in_progress': 'request-changes',
  'in_review>done': 'complete',
  'done>in_progress': 'reopen',
}

function task(status: TaskStatus, specStatus: SpecStatus = 'approved', blocked = false) {
  return {
    status,
    blocked,
    blocked_by: blocked ? [{ key: 'ALY-7.1', status: 'in_progress' as TaskStatus }] : [],
    spec: { id: 's1', key: 'ALY-7', title: 'Spec', status: specStatus },
  }
}

describe('resolveTaskTransition (drag & drop matrix)', () => {
  it('matches the full from × to matrix', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        expect(resolveTaskTransition(from, to)).toBe(VALID[`${from}>${to}`] ?? null)
      }
    }
  })

  it('rejects in_progress → done (D-19)', () => {
    expect(resolveTaskTransition('in_progress', 'done')).toBeNull()
  })

  it('cancel and cancelled → todo are menu-only', () => {
    expect(resolveTaskTransition('todo', 'cancelled')).toBeNull()
    expect(resolveTaskTransition('cancelled', 'todo')).toBeNull()
  })
})

describe('taskActionTarget', () => {
  it('reopen goes to in_progress from done and todo from cancelled (D-18)', () => {
    expect(taskActionTarget('done', 'reopen')).toBe('in_progress')
    expect(taskActionTarget('cancelled', 'reopen')).toBe('todo')
    expect(taskActionTarget('todo', 'reopen')).toBeNull()
  })

  it('cancel only from open statuses', () => {
    expect(taskActionTarget('in_review', 'cancel')).toBe('cancelled')
    expect(taskActionTarget('done', 'cancel')).toBeNull()
  })

  it('complete only from in_review', () => {
    expect(taskActionTarget('in_review', 'complete')).toBe('done')
    expect(taskActionTarget('in_progress', 'complete')).toBeNull()
  })
})

describe('resolveTaskActions', () => {
  const ids = (t: ReturnType<typeof task>, canUpdate = true) => resolveTaskActions(t, { canUpdate }).map((a) => a.id)

  it('lists actions per status, without delete', () => {
    expect(ids(task('todo'))).toEqual(['start', 'cancel'])
    expect(ids(task('in_progress'))).toEqual(['submit', 'stop', 'cancel'])
    expect(ids(task('in_review'))).toEqual(['complete', 'request-changes', 'cancel'])
    expect(ids(task('done'))).toEqual(['reopen'])
    expect(ids(task('cancelled'))).toEqual(['reopen'])
  })

  it('no actions without update', () => {
    expect(ids(task('todo'), false)).toEqual([])
  })

  it('start disabled when blocked', () => {
    const [start] = resolveTaskActions(task('todo', 'approved', true), { canUpdate: true })
    expect(start.disabled).toBe(true)
    expect(start.reason).toContain('ALY-7.1')
  })

  it('start disabled when the spec is not approved / in progress', () => {
    const [start] = resolveTaskActions(task('todo', 'draft'), { canUpdate: true })
    expect(start.disabled).toBe(true)
    expect(startBlockedReason(task('todo', 'in_progress'))).toBeUndefined()
  })

  it('reopen of a cancelled task needs the spec reopened first', () => {
    const [reopen] = resolveTaskActions(task('cancelled', 'cancelled'), { canUpdate: true })
    expect(reopen.disabled).toBe(true)
  })
})

describe('isTaskBlocked', () => {
  it('uses the API flag', () => {
    expect(isTaskBlocked({ blocked: true, blocked_by: [] })).toBe(true)
    expect(isTaskBlocked({ blocked: false, blocked_by: [{ key: 'x', status: 'todo' }] })).toBe(false)
  })

  it('falls back to blocked_by, cancelled counts as resolved', () => {
    expect(isTaskBlocked({ blocked: undefined, blocked_by: [{ key: 'x', status: 'cancelled' }] })).toBe(false)
    expect(isTaskBlocked({ blocked: undefined, blocked_by: [{ key: 'x', status: 'todo' }] })).toBe(true)
  })
})

describe('taskEditableFields (D-20)', () => {
  it('done / cancelled only edit branch and PR', () => {
    expect(taskEditableFields('done')).toEqual(['branch_name', 'pr_url'])
    expect(taskEditableFields('cancelled')).toEqual(['branch_name', 'pr_url'])
  })

  it('open tasks edit everything', () => {
    expect(taskEditableFields('todo')).toContain('title')
    expect(taskEditableFields('in_review')).toContain('assignee_id')
  })
})
