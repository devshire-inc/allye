// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { collectParticipants } from '@/lib/projects/participants'
import { toSideBySide } from '@/lib/projects/diff'

describe('collectParticipants', () => {
  it('deduplicates people and merges roles', () => {
    const result = collectParticipants(
      {
        owner: { id: 'u1', name: 'Ana' },
        reviewers: [{ id: 'u2', name: 'Bento' }],
        approvals: [
          { id: 'a', user: { id: 'u1', name: 'Ana' }, version: 1, is_current_version: true, comment: null, source: 'web', self_approval: true, created_at: '' },
        ],
      },
      [{ assignee: { id: 'u2', name: 'Bento' } }, { assignee: null }],
      [{ id: 'u3', name: 'Caio' }],
    )
    expect(result).toEqual([
      { id: 'u1', name: 'Ana', roles: ['Owner', 'Approver'] },
      { id: 'u2', name: 'Bento', roles: ['Reviewer', 'Assignee'] },
      { id: 'u3', name: 'Caio', roles: ['Commenter'] },
    ])
  })
})

describe('toSideBySide', () => {
  it('pairs deletions with additions and numbers both sides', () => {
    const rows = toSideBySide({
      old_start: 10,
      old_lines: 3,
      new_start: 10,
      new_lines: 2,
      lines: [
        { type: 'context', text: 'a' },
        { type: 'del', text: 'b' },
        { type: 'del', text: 'c' },
        { type: 'add', text: 'B' },
      ],
    })
    expect(rows).toEqual([
      { left: { no: 10, line: { type: 'context', text: 'a' } }, right: { no: 10, line: { type: 'context', text: 'a' } } },
      { left: { no: 11, line: { type: 'del', text: 'b' } }, right: { no: 11, line: { type: 'add', text: 'B' } } },
      { left: { no: 12, line: { type: 'del', text: 'c' } }, right: undefined },
    ])
  })
})
