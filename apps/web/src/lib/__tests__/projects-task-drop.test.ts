// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { resolveTaskDrop, taskDropBlockedReason } from '@/lib/projects/task-transitions'
import { makeTask } from '@/test/fixtures/projects'

describe('resolveTaskDrop', () => {
  it('chains start + submit for Todo → In review when start is allowed', () => {
    expect(resolveTaskDrop(makeTask({ status: 'todo' }), 'in_review')).toEqual(['start', 'submit'])
  })
  it('refuses the chain when the task is blocked or the spec is not startable', () => {
    expect(resolveTaskDrop(makeTask({ status: 'todo', blocked: true, blocked_by: [{ key: 'ALY-1.0', status: 'todo' }] }), 'in_review')).toBeNull()
    const notApproved = makeTask({ status: 'todo', spec: { id: 's', key: 'ALY-9', title: 'S', status: 'draft' } })
    expect(resolveTaskDrop(notApproved, 'in_review')).toBeNull()
    expect(taskDropBlockedReason(notApproved, 'in_review')).toBe('Spec ALY-9 must be approved before tasks can start.')
  })
  it('single-step moves and invalid ones', () => {
    expect(resolveTaskDrop(makeTask({ status: 'in_progress' }), 'in_review')).toEqual(['submit'])
    expect(resolveTaskDrop(makeTask({ status: 'in_progress' }), 'done')).toBeNull()
    expect(taskDropBlockedReason(makeTask({ status: 'in_progress' }), 'done')).toBe('A task must go through In review before Done.')
    expect(taskDropBlockedReason(makeTask({ status: 'in_progress' }), 'in_progress')).toBeUndefined()
  })
})
