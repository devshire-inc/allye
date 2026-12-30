// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse, mockApiError } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { activityEventService } = await import('@/services/activity-event.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// activityEventService.getActivityEvents
// ---------------------------------------------------------------------------

describe('activityEventService.getActivityEvents', () => {
  const mockEvents = [
    { id: '1', event_type: 'created', entity_type: 'task', entity_id: 'wi-1' },
    { id: '2', event_type: 'updated', entity_type: 'task', entity_id: 'wi-1' },
  ]

  it('should return activity events from nested API response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(mockEvents))

    const result = await activityEventService.getActivityEvents({
      entity_type: 'task',
      entity_id: 'wi-1',
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/activity-events?entity_type=task&entity_id=wi-1',
    )
    expect(result).toEqual(mockEvents)
  })

  it('should pass optional filter, limit and offset params', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await activityEventService.getActivityEvents({
      entity_type: 'task',
      entity_id: 'wi-1',
      filter: 'comment',
      limit: 10,
      offset: 5,
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/activity-events?entity_type=task&entity_id=wi-1&filter=comment&limit=10&offset=5',
    )
  })

  it('should skip empty string values in query params', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await activityEventService.getActivityEvents({
      entity_type: 'task',
      entity_id: 'wi-1',
      filter: '',
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/activity-events?entity_type=task&entity_id=wi-1',
    )
  })

  it('should return empty array when the response has no items', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    const result = await activityEventService.getActivityEvents({
      entity_type: 'task',
      entity_id: 'wi-1',
    })

    expect(result).toEqual([])
  })

  it('should rethrow the original error on failure', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(
      activityEventService.getActivityEvents({ entity_type: 'task', entity_id: 'wi-1' }),
    ).rejects.toBe(error)
  })
})
