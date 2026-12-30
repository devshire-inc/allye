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

const { userService } = await import('@/services/user.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// userService.searchUsers
// ---------------------------------------------------------------------------

describe('userService.searchUsers', () => {
  const mockUsers = [
    { id: '1', name: 'Alice', email: 'alice@example.com', avatar_url: 'https://avatar.url' },
    { id: '2', name: 'Bob', email: 'bob@example.com' },
  ]

  it('should return mapped users from envelope response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(mockUsers))

    const result = await userService.searchUsers()

    expect(mockApi.get).toHaveBeenCalledWith('/api/users?limit=20')
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({
      id: '1',
      name: 'Alice',
      email: 'alice@example.com',
      avatar_url: 'https://avatar.url',
    })
  })

  it('should pass query params', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await userService.searchUsers({ query: 'test', teamId: 'team-1', limit: 5 })

    expect(mockApi.get).toHaveBeenCalledWith('/api/users?query=test&teamId=team-1&limit=5')
  })

  it('should fallback name to email when name is missing', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([{ id: '1', email: 'a@b.com' }]))

    const result = await userService.searchUsers()

    expect(result[0].name).toBe('a@b.com')
  })

  it('should fallback name to "Unknown user" when both missing', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([{ id: '1' }]))

    const result = await userService.searchUsers()

    expect(result[0].name).toBe('Unknown user')
  })

  it('should return [] when the request succeeds with no users', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await expect(userService.searchUsers()).resolves.toEqual([])
  })

  it('should rethrow the original error on failure', async () => {
    const failure = new Error('fail')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockApi.get.mockRejectedValueOnce(failure)

    await expect(userService.searchUsers()).rejects.toBe(failure)
    // The raw error (headers, params, PII) must not be logged.
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })
})

// ---------------------------------------------------------------------------
// userService.getUser
// ---------------------------------------------------------------------------

describe('userService.getUser', () => {
  it('should return user from envelope response', async () => {
    const user = { id: '1', name: 'Alice', email: 'alice@example.com' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(user))

    const result = await userService.getUser('1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/users/1')
    expect(result).toEqual(user)
  })

  it('should return null only when the API answers 404', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(404, 'Not found'))

    await expect(userService.getUser('999')).resolves.toBeNull()
  })

  it('should rethrow the original error on a 500', async () => {
    const failure = mockApiError(500, 'Server error')
    mockApi.get.mockRejectedValueOnce(failure)

    await expect(userService.getUser('1')).rejects.toBe(failure)
  })

  it('should rethrow a generic error', async () => {
    const failure = new Error('boom')
    mockApi.get.mockRejectedValueOnce(failure)

    await expect(userService.getUser('1')).rejects.toBe(failure)
  })

  it('should rethrow a network error that has no response', async () => {
    const failure = Object.assign(new Error('Network Error'), { isAxiosError: true })
    mockApi.get.mockRejectedValueOnce(failure)

    await expect(userService.getUser('1')).rejects.toBe(failure)
  })
})
