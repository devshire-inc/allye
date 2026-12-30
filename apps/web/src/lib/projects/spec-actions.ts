/**
 * Spec / epic action resolution (§2.2 of the web plan, design §7.1/§7.3, D-14, D-18, D-21, D-26).
 * Pure functions: the UI shows exactly what these return. No Delete anywhere (D-21).
 */

import type { Epic, EpicStatus, OpenItem, SpecAction, SpecDetail, SpecListStats, SpecStatus } from '@/types/projects.types'

export type SpecUiAction = SpecAction | 'edit' | 'copy-link'

export interface ResolvedAction<T extends string> {
  id: T
  disabled?: boolean
  /** Tooltip shown when disabled, or a warning for enabled actions (e.g. edit invalidates approvals). */
  reason?: string
}

export interface SpecActionContext {
  canUpdate: boolean
  userId?: string | null
}

type SpecForActions = Pick<SpecDetail, 'status' | 'content' | 'current_version' | 'approvals' | 'open_items'>

/** Open items come from the API (`SpecDetail.open_items`). */
export function hasOpenQuestions(spec: Pick<SpecDetail, 'open_items'>): boolean {
  return (spec.open_items ?? []).length > 0
}

export function describeOpenItems(items: OpenItem[]): string {
  return items
    .map((i) => (i.type === 'question' ? `${i.anchor ?? 'Q'} (line ${i.line})` : `[NEEDS CLARIFICATION] (line ${i.line})`))
    .join(', ')
}

export function hasCurrentApprovalBy(spec: Pick<SpecDetail, 'approvals' | 'current_version'>, userId?: string | null): boolean {
  if (!userId) return false
  return (spec.approvals ?? []).some(
    (a) => a.user?.id === userId && (a.is_current_version || a.version === spec.current_version),
  )
}

/**
 * Visible spec actions for the current user. Only `projects:update` + state matter (D-14):
 * owner/author/reviewer roles are never checked. Copy link is always available.
 */
export function resolveSpecActions(spec: SpecForActions, ctx: SpecActionContext): ResolvedAction<SpecUiAction>[] {
  const copy: ResolvedAction<SpecUiAction> = { id: 'copy-link' }
  if (!ctx.canUpdate) return [copy]

  const approvedByMe = hasCurrentApprovalBy(spec, ctx.userId)
  const actions: ResolvedAction<SpecUiAction>[] = []

  switch (spec.status) {
    case 'draft': {
      const empty = !spec.content || spec.content.trim().length === 0
      const open = spec.open_items ?? []
      let reason: string | undefined
      if (empty) reason = 'This spec has no content yet. Write it before sending for review.'
      else if (open.length > 0) reason = `Resolve open items first: ${describeOpenItems(open)}`
      actions.push({ id: 'submit', disabled: !!reason, reason })
      actions.push({ id: 'edit' }, { id: 'cancel' })
      break
    }
    case 'in_review':
      actions.push(approvedByMe ? { id: 'remove-approval' } : { id: 'approve' })
      actions.push(
        { id: 'back-to-draft' },
        { id: 'edit', reason: 'Saving a new version invalidates current approvals.' },
        { id: 'cancel' },
      )
      break
    case 'approved':
      if (approvedByMe) actions.push({ id: 'remove-approval' })
      actions.push(
        { id: 'edit', reason: 'Saving invalidates approvals and moves the spec back to In review.' },
        { id: 'cancel' },
      )
      break
    case 'in_progress':
      actions.push(
        { id: 'edit', reason: 'Amendment: a change note is required; no re-approval needed.' },
        { id: 'cancel' },
      )
      break
    case 'done':
    case 'cancelled':
      actions.push({ id: 'reopen' })
      break
  }

  actions.push(copy)
  return actions
}

/** Status reached by `reopen` (D-18): done → in_progress, cancelled → draft. */
export function specReopenTarget(status: SpecStatus): SpecStatus | null {
  if (status === 'done') return 'in_progress'
  if (status === 'cancelled') return 'draft'
  return null
}

/**
 * Spec board drag & drop (R-11): only draft → in_review (`submit`) and in_review → draft (`back-to-draft`).
 * Approved / In progress / Done are automatic or need an explicit Approve on the spec page (D-26).
 */
export function resolveSpecDrop(from: SpecStatus, to: SpecStatus): Extract<SpecAction, 'submit' | 'back-to-draft'> | null {
  if (from === 'draft' && to === 'in_review') return 'submit'
  if (from === 'in_review' && to === 'draft') return 'back-to-draft'
  return null
}

/** Columns that accept a drop for a card currently in `from`. */
export function specDropTargets(from: SpecStatus): SpecStatus[] {
  if (from === 'draft') return ['in_review']
  if (from === 'in_review') return ['draft']
  return []
}

export type EpicUiAction = 'cancel' | 'reopen'

/** planned/in_progress → Cancel; cancelled → Reopen (status recalculated, D-18); done → nothing. */
export function resolveEpicActions(epic: Pick<Epic, 'status'>, ctx: { canUpdate: boolean }): ResolvedAction<EpicUiAction>[] {
  if (!ctx.canUpdate) return []
  const s: EpicStatus = epic.status
  if (s === 'planned' || s === 'in_progress') return [{ id: 'cancel' }]
  if (s === 'cancelled') return [{ id: 'reopen' }]
  return []
}

/** Why a draft can't be submitted yet (from its detail: content / open items), or null when it can. */
export function submitBlockedReason(detail: Pick<SpecDetail, 'content' | 'open_items'> | undefined): string | null {
  if (!detail) return null
  if (!detail.content?.trim()) return 'Write content first'
  if ((detail.open_items ?? []).length > 0) return `Resolve open items first: ${describeOpenItems(detail.open_items)}`
  return null
}

/**
 * Why a draft can't be submitted, from the board / list summary stats alone (`has_content`, `open_items`).
 * `undefined` = the stats can't tell (older API without `has_content`): look at the detail instead.
 */
export function submitBlockedReasonFromStats(stats: SpecListStats | undefined): string | null | undefined {
  if (!stats) return undefined
  if (stats.has_content === false) return 'Write content first'
  if ((stats.open_items ?? 0) > 0) {
    const n = stats.open_items
    return `Resolve open items first: ${n} open item${n === 1 ? '' : 's'} (questions or [NEEDS CLARIFICATION])`
  }
  return stats.has_content === true ? null : undefined
}

/**
 * State actions offered on a spec list row (hover menu / context menu). Approve stays on the spec page
 * (D-26); Submit is offered on drafts and its guards (empty content, open items) come back as friendly
 * API errors because the list item has no content.
 */
export function specRowActions(status: SpecStatus, canUpdate: boolean): Exclude<SpecUiAction, 'approve' | 'remove-approval' | 'copy-link'>[] {
  if (!canUpdate) return []
  switch (status) {
    case 'draft':
      return ['submit', 'edit', 'cancel']
    case 'in_review':
      return ['back-to-draft', 'edit', 'cancel']
    case 'approved':
    case 'in_progress':
      return ['edit', 'cancel']
    case 'done':
    case 'cancelled':
      return ['reopen']
  }
}
