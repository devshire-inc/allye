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

const { memberService } = await import('@/services/member.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// memberService.searchMembers
// ---------------------------------------------------------------------------

describe('memberService.searchMembers', () => {
  const mockMembers = [
    { id: '1', name: 'Alice', email: 'alice@example.com', avatar_url: 'https://example.com/alice.png' },
    { id: '2', name: 'Bob', email: 'bob@example.com' },
  ]

  it('should return mapped members from envelope response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(mockMembers))

    const result = await memberService.searchMembers()

    expect(mockApi.get).toHaveBeenCalledWith('/api/members?limit=100')
    expect(result).toEqual([
      { id: '1', name: 'Alice', email: 'alice@example.com', avatar_url: 'https://example.com/alice.png' },
      { id: '2', name: 'Bob', email: 'bob@example.com', avatar_url: undefined },
    ])
  })

  it('should pass query, teamId and limit as query params', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await memberService.searchMembers({ query: 'alice', teamId: 'team-1', limit: 10 })

    expect(mockApi.get).toHaveBeenCalledWith('/api/members?query=alice&teamId=team-1&limit=10')
  })

  it('should handle nested envelope { data: [...] }', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse({ data: mockMembers }))

    const result = await memberService.searchMembers()

    expect(result).toHaveLength(2)
    expect(result[0].name).toBe('Alice')
  })

  it('should fallback name to email when name is missing', async () => {
    const membersNoName = [{ id: '1', email: 'test@example.com' }]
    mockApi.get.mockResolvedValueOnce(mockApiResponse(membersNoName))

    const result = await memberService.searchMembers()

    expect(result[0].name).toBe('test@example.com')
  })

  it('should fallback name to "Unknown member" when both name and email are missing', async () => {
    const membersNoInfo = [{ id: '1' }]
    mockApi.get.mockResolvedValueOnce(mockApiResponse(membersNoInfo))

    const result = await memberService.searchMembers()

    expect(result[0].name).toBe('Unknown member')
  })

  it('should return [] when the request succeeds with no members', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await expect(memberService.searchMembers()).resolves.toEqual([])
  })

  it('should rethrow the original error on failure', async () => {
    const failure = mockApiError(500)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockApi.get.mockRejectedValueOnce(failure)

    await expect(memberService.searchMembers()).rejects.toBe(failure)
    // The raw error (headers, params, PII) must not be logged.
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })
})
