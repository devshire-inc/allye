// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApi = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
vi.mock('@/services/api', () => ({ default: mockApi }))

const { taskService } = await import('@/services/task.service')

const wrap = <T,>(data: T, pagination?: { limit: number; offset: number; total: number }) => ({
  data: { data: { statusCode: 200, message: 'ok', data, ...(pagination ? { pagination } : {}) } },
})

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue(wrap([]))
  mockApi.post.mockResolvedValue(wrap({}))
  mockApi.patch.mockResolvedValue(wrap({}))
  mockApi.delete.mockResolvedValue(wrap({}))
})

describe('taskService', () => {
  it('list sends filters and toggles', async () => {
    await taskService.list({ project_id: 'ALY', spec_id: 'ALY-7', mine: true, include_done: false, include_cancelled: true })
    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/tasks?project_id=ALY&spec_id=ALY-7&mine=true&include_done=false&include_cancelled=true&limit=200&offset=0',
    )
  })

  it('next asks for the next ready task and tolerates an empty answer', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ task: { id: 't1', key: 'ALY-1.1' } }))
    expect(await taskService.next({ assignee_id: 'me' })).toEqual({ task: { id: 't1', key: 'ALY-1.1' }, reason: undefined })
    expect(mockApi.get).toHaveBeenCalledWith('/api/tasks/next?assignee_id=me')
    mockApi.get.mockResolvedValueOnce(wrap({ task: null, reason: 'no_ready_tasks' }))
    expect(await taskService.next()).toEqual({ task: null, reason: 'no_ready_tasks' })
  })

  it('list rejects with the original error on failure', async () => {
    const error = new Error('x')
    mockApi.get.mockRejectedValueOnce(error)
    await expect(taskService.list()).rejects.toBe(error)
  })

  it('list rejects the whole load when a later page fails', async () => {
    const error = new Error('page 2')
    mockApi.get
      .mockResolvedValueOnce(wrap([{ id: 'a' }], { limit: 1, offset: 0, total: 2 }))
      .mockRejectedValueOnce(error)
    await expect(taskService.list()).rejects.toBe(error)
  })

  it('list returns [] on an empty success', async () => {
    mockApi.get.mockResolvedValueOnce(wrap([]))
    expect(await taskService.list()).toEqual([])
  })

  it('get / create / update / bulk', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ key: 'ALY-7.3' }))
    expect(await taskService.get('ALY-7.3')).toEqual({ key: 'ALY-7.3' })
    await taskService.create({ spec_id: 'ALY-7', title: 'Do it', depends_on_task_ids: ['ALY-7.1'] })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/tasks', {
      spec_id: 'ALY-7',
      title: 'Do it',
      depends_on_task_ids: ['ALY-7.1'],
    })
    await taskService.update('ALY-7.3', { assignee_id: null })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/api/tasks/ALY-7.3', { assignee_id: null })
    await taskService.bulkCreate('ALY-7', { tasks: [{ temp_id: 't1', title: 'x' }] })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/specs/ALY-7/tasks/bulk', { tasks: [{ temp_id: 't1', title: 'x' }] })
  })

  it('transitions', async () => {
    for (const action of ['start', 'stop', 'submit', 'request-changes', 'complete', 'cancel', 'reopen'] as const) {
      await taskService.transition('ALY-7.3', action)
      expect(mockApi.post).toHaveBeenLastCalledWith(`/api/tasks/ALY-7.3/${action}`, {})
    }
  })

  it('throws on transition error', async () => {
    mockApi.post.mockRejectedValueOnce(new Error('422'))
    await expect(taskService.transition('ALY-7.3', 'start')).rejects.toThrow('422')
  })

  it('dependencies', async () => {
    await taskService.dependencies('ALY-7.3')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/tasks/ALY-7.3/dependencies')
    await taskService.addDependency('ALY-7.3', 'ALY-7.1')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/tasks/ALY-7.3/dependencies', { depends_on_task_id: 'ALY-7.1' })
    await taskService.removeDependency('ALY-7.3', 'ALY-7.1')
    expect(mockApi.delete).toHaveBeenLastCalledWith('/api/tasks/ALY-7.3/dependencies/ALY-7.1')
  })
})
