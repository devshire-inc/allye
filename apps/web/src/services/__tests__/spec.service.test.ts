// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApi = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
vi.mock('@/services/api', () => ({ default: mockApi }))

const { specService } = await import('@/services/spec.service')

const wrap = <T,>(data: T, pagination?: { limit: number; offset: number; total: number }) => ({
  data: { data: { statusCode: 200, message: 'ok', data, ...(pagination ? { pagination } : {}) } },
})

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue(wrap([]))
  mockApi.post.mockResolvedValue(wrap({}))
  mockApi.patch.mockResolvedValue(wrap({}))
  mockApi.delete.mockResolvedValue(wrap([]))
})

describe('specService', () => {
  it('list sends include_done / include_cancelled', async () => {
    await specService.list({ project_id: 'ALY', include_done: true, include_cancelled: false, epic_id: 'none' })
    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/specs?project_id=ALY&include_done=true&include_cancelled=false&epic_id=none&limit=200&offset=0',
    )
  })

  it('list rejects with the original error on failure', async () => {
    const error = new Error('x')
    mockApi.get.mockRejectedValueOnce(error)
    await expect(specService.list({ project_id: 'ALY' })).rejects.toBe(error)
  })

  it('list rejects the whole load when a later page fails', async () => {
    const error = new Error('page 2')
    mockApi.get
      .mockResolvedValueOnce(wrap([{ id: 'a' }], { limit: 1, offset: 0, total: 2 }))
      .mockRejectedValueOnce(error)
    await expect(specService.list({ project_id: 'ALY' })).rejects.toBe(error)
  })

  it('list returns [] on an empty success', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([]))
    expect(await specService.list({ project_id: 'ALY' })).toEqual([])
  })

  it('get / create / update with change_note', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ key: 'ALY-7' }))
    expect(await specService.get('ALY-7')).toEqual({ key: 'ALY-7' })
    await specService.create({ project_id: 'ALY', title: 'Login' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/specs', { project_id: 'ALY', title: 'Login' })
    await specService.update('ALY-7', { content: 'x', change_note: 'amend' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/specs/ALY-7', { content: 'x', change_note: 'amend' })
  })

  it('transitions use the API route names and empty bodies where required', async () => {
    await specService.transition('ALY-7', 'submit', { reason: 'ignored' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/submit', {})
    await specService.transition('ALY-7', 'back-to-draft', { reason: 'r' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/back-to-draft', { reason: 'r' })
    await specService.transition('ALY-7', 'approve', { version: 3 })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/approve', { version: 3 })
    await specService.transition('ALY-7', 'remove-approval')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/remove-approval', {})
    await specService.transition('ALY-7', 'cancel')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/cancel', {})
    await specService.transition('ALY-7', 'reopen')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/reopen', {})
  })

  it('throws on transition error', async () => {
    mockApi.post.mockRejectedValueOnce(new Error('409'))
    await expect(specService.transition('ALY-7', 'submit')).rejects.toThrow('409')
  })

  it('versions, diff and revert', async () => {
    await specService.versions('ALY-7')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/versions')
    await specService.version('ALY-7', 2)
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/versions/2')
    await specService.diff('ALY-7', 1, 3)
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/versions/1/diff/3')
    await specService.revert('ALY-7', 1)
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/versions/1/revert', {})
    await specService.revert('ALY-7', 1, 'back')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/versions/1/revert', { change_note: 'back' })
  })

  it('reviewers', async () => {
    await specService.reviewers('ALY-7')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/reviewers')
    await specService.addReviewers('ALY-7', ['u1'])
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/reviewers', { user_ids: ['u1'] })
    await specService.removeReviewer('ALY-7', 'u1')
    expect(mockApi.delete).toHaveBeenLastCalledWith('/api/specs/ALY-7/reviewers/u1')
  })

  it('anchors, coverage and dependencies', async () => {
    await specService.anchors('ALY-7')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/anchors')
    await specService.anchors('ALY-7', true)
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/anchors?include_deprecated=true')
    await specService.coverage('ALY-7')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/coverage')
    await specService.dependencies('ALY-7')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/specs/ALY-7/dependencies')
    await specService.addDependency('ALY-7', 'ALY-3')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/dependencies', { depends_on_spec_id: 'ALY-3' })
    await specService.removeDependency('ALY-7', 'ALY-3')
    expect(mockApi.delete).toHaveBeenLastCalledWith('/api/specs/ALY-7/dependencies/ALY-3')
  })
})
