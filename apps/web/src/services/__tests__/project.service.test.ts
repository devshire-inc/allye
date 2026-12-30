// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApi = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
vi.mock('@/services/api', () => ({ default: mockApi }))

const { projectService } = await import('@/services/project.service')

const wrap = <T,>(data: T, pagination?: { limit: number; offset: number; total: number }) => ({
  data: { data: { statusCode: 200, message: 'ok', data, ...(pagination ? { pagination } : {}) } },
})

beforeEach(() => vi.clearAllMocks())

describe('projectService', () => {
  it('list sends filters and unwraps the envelope', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([{ id: 'p1', key: 'ALY' }], { limit: 200, offset: 0, total: 1 }))
    const result = await projectService.list({ team_id: 't1', status: 'active' })
    expect(mockApi.get).toHaveBeenCalledWith('/api/projects?team_id=t1&status=active&limit=200&offset=0')
    expect(result).toEqual([{ id: 'p1', key: 'ALY' }])
  })

  it('list paginates while offset + limit < total', async () => {
    mockApi.get
      .mockResolvedValueOnce(wrap([{ id: 'a' }, { id: 'b' }], { limit: 2, offset: 0, total: 3 }))
      .mockResolvedValueOnce(wrap([{ id: 'c' }], { limit: 2, offset: 2, total: 3 }))
    const result = await projectService.list()
    expect(result.map((p) => p.id)).toEqual(['a', 'b', 'c'])
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/projects?limit=200&offset=2')
  })

  it('list rejects with the original error on failure', async () => {
    const error = new Error('x')
    mockApi.get.mockRejectedValueOnce(error)
    await expect(projectService.list()).rejects.toBe(error)
  })

  it('list rejects the whole load when a later page fails', async () => {
    const error = new Error('page 2')
    mockApi.get
      .mockResolvedValueOnce(wrap([{ id: 'a' }], { limit: 1, offset: 0, total: 2 }))
      .mockRejectedValueOnce(error)
    await expect(projectService.list()).rejects.toBe(error)
  })

  it('list returns [] on an empty success', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([], { limit: 200, offset: 0, total: 0 }))
    expect(await projectService.list()).toEqual([])
  })

  it('get uses the key and throws on error', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ id: 'p1', key: 'ALY' }))
    expect(await projectService.get('ALY')).toEqual({ id: 'p1', key: 'ALY' })
    expect(mockApi.get).toHaveBeenCalledWith('/api/projects/ALY')
    mockApi.get.mockRejectedValueOnce(new Error('404'))
    await expect(projectService.get('NOPE')).rejects.toThrow('404')
  })

  it('create / update / archive / unarchive', async () => {
    mockApi.post.mockResolvedValue(wrap({ id: 'p1' }))
    mockApi.patch.mockResolvedValue(wrap({ id: 'p1' }))
    await projectService.create({ name: 'Allye', key: 'ALY' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects', { name: 'Allye', key: 'ALY' })
    await projectService.update('ALY', { name: 'New' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/projects/ALY', { name: 'New' })
    await projectService.archive('ALY')
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects/ALY/archive')
    await projectService.unarchive('ALY')
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects/ALY/unarchive')
  })

  it('overview and task graph', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ specs_total: 3 }))
    expect(await projectService.overview('ALY')).toEqual({ specs_total: 3 })
    expect(mockApi.get).toHaveBeenCalledWith('/api/projects/ALY/overview')
    mockApi.get.mockResolvedValueOnce(wrap({ nodes: [], edges: [] }))
    await projectService.taskGraph('ALY', { spec_id: 'ALY-7', include_done: false })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/projects/ALY/task-graph?spec_id=ALY-7&include_done=false')
  })

  it('listApps sends include_archived only when requested', async () => {
    mockApi.get.mockResolvedValue(wrap([{ id: 'app1' }]))
    await projectService.listApps('ALY')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/projects/ALY/apps')
    await projectService.listApps('ALY', { include_archived: true })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/projects/ALY/apps?include_archived=true')
  })

  it('listApps rejects with the original error on failure', async () => {
    const error = new Error('x')
    mockApi.get.mockRejectedValueOnce(error)
    await expect(projectService.listApps('ALY')).rejects.toBe(error)
  })

  it('listApps returns [] on an empty success', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([]))
    expect(await projectService.listApps('ALY')).toEqual([])
  })

  it('app create / update / archive / unarchive accept name or UUID', async () => {
    mockApi.post.mockResolvedValue(wrap({ id: 'app1' }))
    mockApi.patch.mockResolvedValue(wrap({ id: 'app1' }))
    await projectService.createApp('ALY', { name: 'web' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects/ALY/apps', { name: 'web' })
    await projectService.updateApp('ALY', 'web', { description: 'd' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/projects/ALY/apps/web', { description: 'd' })
    await projectService.archiveApp('ALY', 'my app')
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects/ALY/apps/my%20app/archive', {})
    await projectService.unarchiveApp('ALY', '0b9c4a8e-1111-4222-8333-444455556666')
    expect(mockApi.post).toHaveBeenCalledWith('/api/projects/ALY/apps/0b9c4a8e-1111-4222-8333-444455556666/unarchive', {})
  })
})
