// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { canWriteProject, resolveProjectAccess } from '@/lib/projects/permissions'

const all = ['select', 'insert', 'update'].map((a) => `projects:${a}`)

describe('projects permissions', () => {
  it('reads with projects:select only', () => {
    const access = resolveProjectAccess({ permissions: ['projects:select'], userTeamIds: ['t1'], projectTeamId: 't1' })
    expect(access).toEqual({ canRead: true, canCreate: false, canUpdate: false, canManage: false })
  })

  it('writes in the own team', () => {
    expect(canWriteProject({ permissions: all, userTeamIds: ['t1'], projectTeamId: 't1' }, 'update')).toBe(true)
    expect(canWriteProject({ permissions: all, userTeamIds: ['t1'], projectTeamId: 't1' }, 'insert')).toBe(true)
  })

  it('cannot write in another team without manage', () => {
    expect(canWriteProject({ permissions: all, userTeamIds: ['t1'], projectTeamId: 't2' }, 'update')).toBe(false)
  })

  it('manage unlocks another team', () => {
    const perms = [...all, 'projects:manage']
    expect(canWriteProject({ permissions: perms, userTeamIds: ['t1'], projectTeamId: 't2' }, 'update')).toBe(true)
  })

  it('does not use work_items permissions', () => {
    const perms = ['work_items:select', 'work_items:update']
    expect(resolveProjectAccess({ permissions: perms, userTeamIds: ['t1'], projectTeamId: 't1' }).canUpdate).toBe(false)
  })

  it('without a project team only checks the action', () => {
    expect(canWriteProject({ permissions: ['projects:insert'], userTeamIds: [] }, 'insert')).toBe(true)
  })
})
