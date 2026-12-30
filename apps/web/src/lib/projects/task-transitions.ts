/**
 * Task state machine on the client (design §7.2, D-18, D-19, D-20, D-29).
 * The API is authoritative; these helpers decide what the UI offers.
 */

import type { SpecStatus, Task, TaskAction, TaskStatus, UpdateTaskDto } from '@/types/projects.types'
import type { ResolvedAction } from './spec-actions'
import { PROJECTS_LABELS } from './labels'

/** Spec statuses that accept new tasks (API: SPEC_NOT_ACCEPTING_TASKS otherwise). */
export const TASK_CREATABLE_SPEC_STATUSES: SpecStatus[] = ['draft', 'in_review', 'approved', 'in_progress']

/** Spec statuses in which a task can be started. */
export const STARTABLE_SPEC_STATUSES: SpecStatus[] = ['approved', 'in_progress']

/**
 * Drag & drop mapping. Cancel and cancelled → todo are menu-only (not DnD).
 * `in_progress → done` is invalid (D-19: must pass through In review).
 */
export function resolveTaskTransition(from: TaskStatus, to: TaskStatus): TaskAction | null {
  if (from === to) return null
  const key = `${from}>${to}`
  switch (key) {
    case 'todo>in_progress':
      return 'start'
    case 'in_progress>todo':
      return 'stop'
    case 'in_progress>in_review':
      return 'submit'
    case 'in_review>in_progress':
      return 'request-changes'
    case 'in_review>done':
      return 'complete'
    case 'done>in_progress':
      return 'reopen'
    default:
      return null
  }
}

/** Target status of an action from a given status (null when the action is not valid there). */
export function taskActionTarget(from: TaskStatus, action: TaskAction): TaskStatus | null {
  switch (action) {
    case 'start':
      return from === 'todo' ? 'in_progress' : null
    case 'stop':
      return from === 'in_progress' ? 'todo' : null
    case 'submit':
      return from === 'in_progress' ? 'in_review' : null
    case 'request-changes':
      return from === 'in_review' ? 'in_progress' : null
    case 'complete':
      return from === 'in_review' ? 'done' : null
    case 'cancel':
      return from === 'todo' || from === 'in_progress' || from === 'in_review' ? 'cancelled' : null
    case 'reopen':
      if (from === 'done') return 'in_progress'
      if (from === 'cancelled') return 'todo'
      return null
  }
}

/** Fallback for optimistic data only — the API's `blocked` is authoritative (D-18: cancelled counts as resolved). */
export function isTaskBlocked(task: Pick<Task, 'blocked' | 'blocked_by'>): boolean {
  if (typeof task.blocked === 'boolean') return task.blocked
  return (task.blocked_by ?? []).some((d) => d.status !== 'done' && d.status !== 'cancelled')
}

export function blockedReason(task: Pick<Task, 'blocked' | 'blocked_by'>): string | undefined {
  if (!isTaskBlocked(task)) return undefined
  const pending = (task.blocked_by ?? []).filter((d) => d.status !== 'done' && d.status !== 'cancelled')
  if (pending.length === 0) return 'Blocked by unfinished dependencies.'
  return `Blocked by ${pending.map((d) => `${d.key} (${d.status.replace('_', ' ')})`).join(', ')}`
}

/** Why `start` is not possible (blocked, or spec not approved / in progress). Coverage never blocks (D-29). */
export function startBlockedReason(task: Pick<Task, 'blocked' | 'blocked_by' | 'spec'>): string | undefined {
  const blocked = blockedReason(task)
  if (blocked) return blocked
  if (task.spec && !STARTABLE_SPEC_STATUSES.includes(task.spec.status)) {
    return `Spec ${task.spec.key} must be approved before tasks can start.`
  }
  return undefined
}

const ACTIONS_BY_STATUS: Record<TaskStatus, TaskAction[]> = {
  todo: ['start', 'cancel'],
  in_progress: ['submit', 'stop', 'cancel'],
  in_review: ['complete', 'request-changes', 'cancel'],
  done: ['reopen'],
  cancelled: ['reopen'],
}

/** Menu actions for a task. Only `projects:update` + state (D-14); no Delete (D-21). */
export function resolveTaskActions(
  task: Pick<Task, 'status' | 'blocked' | 'blocked_by' | 'spec'>,
  ctx: { canUpdate: boolean },
): ResolvedAction<TaskAction>[] {
  if (!ctx.canUpdate) return []
  return ACTIONS_BY_STATUS[task.status].map((id) => {
    if (id === 'start') {
      const reason = startBlockedReason(task)
      return { id, disabled: !!reason, reason }
    }
    if (id === 'reopen' && task.status === 'cancelled' && task.spec?.status === 'cancelled') {
      return { id, disabled: true, reason: `Reopen spec ${task.spec.key} first.` }
    }
    return { id }
  })
}

export type TaskEditableField = keyof UpdateTaskDto

const ALL_FIELDS: TaskEditableField[] = [
  'title',
  'refs',
  'files',
  'verify',
  'notes',
  'priority',
  'assignee_id',
  'position',
  'branch_name',
  'pr_url',
]

/** D-20: done/cancelled tasks are read-only except branch_name and pr_url. */
export function taskEditableFields(status: TaskStatus): TaskEditableField[] {
  if (status === 'done' || status === 'cancelled') return ['branch_name', 'pr_url']
  return ALL_FIELDS
}

/** Explains why a board drop is refused (toast). */
export function invalidDropMessage(task: Pick<Task, 'status'>, to: TaskStatus): string {
  if (task.status === 'in_progress' && to === 'done') return PROJECTS_LABELS.inProgressToDone
  if (to === 'cancelled' || task.status === 'cancelled') return 'Use the card menu to cancel or reopen a task.'
  return PROJECTS_LABELS.invalidTaskDrop
}

/**
 * Board drop → actions to run in order, or null when the column can't take the card.
 * Todo → In review chains Start + Submit (only when Start is allowed: not blocked, spec startable).
 */
export function resolveTaskDrop(
  task: Pick<Task, 'status' | 'blocked' | 'blocked_by' | 'spec'>,
  to: TaskStatus,
): TaskAction[] | null {
  if (task.status === 'todo' && to === 'in_review') {
    return startBlockedReason(task) ? null : ['start', 'submit']
  }
  const action = resolveTaskTransition(task.status, to)
  if (!action) return null
  if (action === 'start' && startBlockedReason(task)) return null
  return [action]
}

/** Why the dragged card can't go to `to` (shown on the dimmed column while dragging). */
export function taskDropBlockedReason(
  task: Pick<Task, 'status' | 'blocked' | 'blocked_by' | 'spec'>,
  to: TaskStatus,
): string | undefined {
  if (task.status === to || resolveTaskDrop(task, to)) return undefined
  if ((to === 'in_progress' || to === 'in_review') && task.status === 'todo') {
    const reason = startBlockedReason(task)
    if (reason) return reason
  }
  return invalidDropMessage(task, to)
}
