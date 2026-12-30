// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  hasCurrentApprovalBy,
  hasOpenQuestions,
  resolveEpicActions,
  resolveSpecActions,
  resolveSpecDrop,
  specDropTargets,
  specReopenTarget,
} from '@/lib/projects/spec-actions'
import type { SpecApproval, SpecDetail, SpecStatus } from '@/types/projects.types'

function spec(status: SpecStatus, extra: Partial<SpecDetail> = {}) {
  return {
    status,
    content: '# Spec\n- [AC-01] works',
    current_version: 2,
    approvals: [] as SpecApproval[],
    open_items: [],
    ...extra,
  }
}

function approval(userId: string, version: number): SpecApproval {
  return {
    id: `a-${userId}-${version}`,
    user: { id: userId, name: userId },
    version,
    is_current_version: version === 2,
    comment: null,
    source: 'web',
    self_approval: false,
    created_at: '2026-10-01T00:00:00Z',
  }
}

const ids = (s: ReturnType<typeof spec>, userId = 'me', canUpdate = true) =>
  resolveSpecActions(s, { canUpdate, userId }).map((a) => a.id)

describe('resolveSpecActions', () => {
  it('draft: submit, edit, cancel, copy link', () => {
    expect(ids(spec('draft'))).toEqual(['submit', 'edit', 'cancel', 'copy-link'])
  })

  it('draft: submit disabled when content is empty', () => {
    const [submit] = resolveSpecActions(spec('draft', { content: '  ' }), { canUpdate: true, userId: 'me' })
    expect(submit).toMatchObject({ id: 'submit', disabled: true })
  })

  it('draft: submit disabled with open items', () => {
    const s = spec('draft', { open_items: [{ type: 'question', anchor: 'Q-01', line: 4 }] })
    const [submit] = resolveSpecActions(s, { canUpdate: true, userId: 'me' })
    expect(submit.disabled).toBe(true)
    expect(submit.reason).toContain('Q-01')
  })

  it('in_review: approve when the user has not approved the current version', () => {
    expect(ids(spec('in_review', { approvals: [approval('me', 1)] }))).toEqual([
      'approve',
      'back-to-draft',
      'edit',
      'cancel',
      'copy-link',
    ])
  })

  it('in_review: remove approval only with own approval on the current version', () => {
    const s = spec('in_review', { approvals: [approval('me', 2)] })
    expect(ids(s)).toContain('remove-approval')
    expect(ids(s)).not.toContain('approve')
    expect(ids(s, 'someone-else')).toContain('approve')
    expect(ids(s, 'someone-else')).not.toContain('remove-approval')
  })

  it('approved: remove approval (if own), edit, cancel', () => {
    expect(ids(spec('approved', { approvals: [approval('me', 2)] }))).toEqual([
      'remove-approval',
      'edit',
      'cancel',
      'copy-link',
    ])
    expect(ids(spec('approved', { approvals: [approval('x', 2)] }))).toEqual(['edit', 'cancel', 'copy-link'])
  })

  it('in_progress: edit (amendment) and cancel', () => {
    expect(ids(spec('in_progress'))).toEqual(['edit', 'cancel', 'copy-link'])
  })

  it('done and cancelled: reopen and copy link', () => {
    expect(ids(spec('done'))).toEqual(['reopen', 'copy-link'])
    expect(ids(spec('cancelled'))).toEqual(['reopen', 'copy-link'])
  })

  it('no state exposes delete', () => {
    const states: SpecStatus[] = ['draft', 'in_review', 'approved', 'in_progress', 'done', 'cancelled']
    for (const s of states) expect(ids(spec(s)) as string[]).not.toContain('delete')
  })

  it('without update only copy link is visible', () => {
    expect(ids(spec('in_review'), 'me', false)).toEqual(['copy-link'])
  })

  it('non-owner with update sees every action (D-14)', () => {
    const s = spec('draft', { owner: { id: 'owner', name: 'Owner' } } as Partial<SpecDetail>)
    expect(ids(s, 'not-the-owner')).toEqual(['submit', 'edit', 'cancel', 'copy-link'])
  })
})

describe('spec helpers', () => {
  it('hasOpenQuestions uses open_items', () => {
    expect(hasOpenQuestions({ open_items: [] })).toBe(false)
    expect(hasOpenQuestions({ open_items: [{ type: 'needs_clarification', line: 1 }] })).toBe(true)
  })

  it('hasCurrentApprovalBy', () => {
    expect(hasCurrentApprovalBy({ approvals: [approval('me', 2)], current_version: 2 }, 'me')).toBe(true)
    expect(hasCurrentApprovalBy({ approvals: [approval('me', 1)], current_version: 2 }, 'me')).toBe(false)
    expect(hasCurrentApprovalBy({ approvals: [approval('me', 2)], current_version: 2 }, null)).toBe(false)
  })

  it('reopen targets (D-18)', () => {
    expect(specReopenTarget('done')).toBe('in_progress')
    expect(specReopenTarget('cancelled')).toBe('draft')
    expect(specReopenTarget('draft')).toBeNull()
  })

  it('board drops: only submit and back-to-draft', () => {
    expect(resolveSpecDrop('draft', 'in_review')).toBe('submit')
    expect(resolveSpecDrop('in_review', 'draft')).toBe('back-to-draft')
    expect(resolveSpecDrop('in_review', 'approved')).toBeNull()
    expect(resolveSpecDrop('approved', 'in_progress')).toBeNull()
    expect(resolveSpecDrop('draft', 'done')).toBeNull()
    expect(specDropTargets('draft')).toEqual(['in_review'])
    expect(specDropTargets('approved')).toEqual([])
  })
})

describe('resolveEpicActions', () => {
  it('planned / in_progress → cancel; cancelled → reopen; done → none', () => {
    expect(resolveEpicActions({ status: 'planned' }, { canUpdate: true }).map((a) => a.id)).toEqual(['cancel'])
    expect(resolveEpicActions({ status: 'in_progress' }, { canUpdate: true }).map((a) => a.id)).toEqual(['cancel'])
    expect(resolveEpicActions({ status: 'cancelled' }, { canUpdate: true }).map((a) => a.id)).toEqual(['reopen'])
    expect(resolveEpicActions({ status: 'done' }, { canUpdate: true })).toEqual([])
  })

  it('without update there are no actions', () => {
    expect(resolveEpicActions({ status: 'planned' }, { canUpdate: false })).toEqual([])
  })
})
