// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApi = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
vi.mock('@/services/api', () => ({ default: mockApi }))

const { epicService } = await import('@/services/epic.service')

const wrap = <T,>(data: T, pagination?: { limit: number; offset: number; total: number }) => ({
  data: { data: { statusCode: 200, message: 'ok', data, ...(pagination ? { pagination } : {}) } },
})

beforeEach(() => vi.clearAllMocks())

describe('epicService', () => {
  it('list filters by project', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([{ id: 'e1' }]))
    expect(await epicService.list({ project_id: 'ALY' })).toEqual([{ id: 'e1' }])
    expect(mockApi.get).toHaveBeenCalledWith('/api/epics?project_id=ALY&limit=200&offset=0')
  })

  it('list rejects with the original error on failure', async () => {
    const error = new Error('x')
    mockApi.get.mockRejectedValueOnce(error)
    await expect(epicService.list({ project_id: 'ALY' })).rejects.toBe(error)
  })

  it('list rejects the whole load when a later page fails', async () => {
    const error = new Error('page 2')
    mockApi.get
      .mockResolvedValueOnce(wrap([{ id: 'a' }], { limit: 1, offset: 0, total: 2 }))
      .mockRejectedValueOnce(error)
    await expect(epicService.list({ project_id: 'ALY' })).rejects.toBe(error)
  })

  it('list returns [] on an empty success', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([]))
    expect(await epicService.list({ project_id: 'ALY' })).toEqual([])
  })

  it('get throws on error', async () => {
    mockApi.get.mockRejectedValueOnce(new Error('404'))
    await expect(epicService.get('ALY-E1')).rejects.toThrow()
  })

  it('create / update / cancel / reopen', async () => {
    mockApi.post.mockResolvedValue(wrap({ id: 'e1' }))
    mockApi.patch.mockResolvedValue(wrap({ id: 'e1' }))
    await epicService.create({ project_id: 'ALY', title: 'Auth' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/epics', { project_id: 'ALY', title: 'Auth' })
    await epicService.update('ALY-E1', { title: 'X' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/epics/ALY-E1', { title: 'X' })
    await epicService.cancel('ALY-E1', { reason: 'scope' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/epics/ALY-E1/cancel', { reason: 'scope' })
    await epicService.reopen('ALY-E1')
    expect(mockApi.post).toHaveBeenCalledWith('/api/epics/ALY-E1/reopen', {})
  })
})
