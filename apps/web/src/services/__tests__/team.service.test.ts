// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { teamService } = await import('@/services/team.service')

beforeEach(() => {
  vi.clearAllMocks()
})

const mockTeam = { id: 'team-1', name: 'Dev', prefix: 'DEV', description: 'Development team' }
const mockUser = { id: 'u-1', name: 'John', email: 'john@test.com', status: 'active' }
const mockAccessGroup = { id: 'ag-1', name: 'Admin', description: 'Full access' }

// ---------------------------------------------------------------------------
// teamService.listUsers
// ---------------------------------------------------------------------------
describe('teamService.listUsers', () => {
  it('should return normalized users', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [mockUser] } })

    const result = await teamService.listUsers()

    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('/api/users'))
    expect(result).toHaveLength(1)
  })

  it('should pass filter params', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [] } })

    await teamService.listUsers({ search: 'john', teamId: 'team-1' })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('search=john')
    expect(url).toContain('teamId=team-1')
  })

  it('should extract access_group_id from tenant_users', async () => {
    const userWithNested = {
      ...mockUser,
      tenant_users: [{ access_groups: [{ group_id: 'ag-1' }] }],
    }
    mockApi.get.mockResolvedValueOnce({ data: { data: [userWithNested] } })

    const result = await teamService.listUsers()

    expect(result[0].access_group_id).toBe('ag-1')
  })
})

// ---------------------------------------------------------------------------
// teamService.listTeams
// ---------------------------------------------------------------------------
describe('teamService.listTeams', () => {
  it('should return teams', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { teams: [mockTeam] } })

    const result = await teamService.listTeams()

    expect(mockApi.get).toHaveBeenCalledWith('/api/teams?limit=100')
    expect(result).toEqual([mockTeam])
  })

  it('should handle nested data response', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [mockTeam] } })

    const result = await teamService.listTeams()

    expect(result).toEqual([mockTeam])
  })
})

// ---------------------------------------------------------------------------
// teamService.listTeamsSummary
// ---------------------------------------------------------------------------
describe('teamService.listTeamsSummary', () => {
  it('should return team summaries', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { teams: [{ id: 'team-1', name: 'Dev', prefix: 'DEV' }] } })

    const result = await teamService.listTeamsSummary()

    expect(mockApi.get).toHaveBeenCalledWith('/api/teams/summary')
    expect(result).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// teamService.getTeam
// ---------------------------------------------------------------------------
describe('teamService.getTeam', () => {
  it('should return a team', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { team: mockTeam } })

    const result = await teamService.getTeam('team-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/teams/team-1')
    expect(result).toEqual(mockTeam)
  })
})

// ---------------------------------------------------------------------------
// teamService.createTeam / updateTeam / deleteTeam
// ---------------------------------------------------------------------------
describe('teamService.createTeam', () => {
  it('should create a team', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { team: mockTeam } })

    const result = await teamService.createTeam({ name: 'Dev', prefix: 'DEV' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/teams', { name: 'Dev', prefix: 'DEV' })
    expect(result).toEqual(mockTeam)
  })
})

describe('teamService.updateTeam', () => {
  it('should update a team', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { team: { ...mockTeam, name: 'Updated' } } })

    const result = await teamService.updateTeam('team-1', { name: 'Updated' })

    expect(result.name).toBe('Updated')
  })
})

describe('teamService.deleteTeam', () => {
  it('should delete a team', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await teamService.deleteTeam('team-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/teams/team-1')
  })
})

// ---------------------------------------------------------------------------
// teamService user operations
// ---------------------------------------------------------------------------
describe('teamService.createUser', () => {
  it('should create a user', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { user: mockUser } })

    const result = await teamService.createUser({ email: 'john@test.com' } as Parameters<typeof teamService.createUser>[0])

    expect(mockApi.post).toHaveBeenCalledWith('/api/users', { email: 'john@test.com' })
    expect(result).toEqual(mockUser)
  })
})

describe('teamService.updateUser', () => {
  it('should update a user', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { user: { ...mockUser, name: 'Jane' } } })

    const result = await teamService.updateUser('u-1', { name: 'Jane' })

    expect(result.name).toBe('Jane')
  })
})

describe('teamService.updateUserStatus', () => {
  it('should update user status', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { user: { ...mockUser, status: 'inactive' } } })

    const result = await teamService.updateUserStatus('u-1', 'inactive')

    expect(mockApi.patch).toHaveBeenCalledWith('/api/users/u-1/status', { status: 'inactive' })
    expect(result.status).toBe('inactive')
  })
})

describe('teamService.updateUserAccessGroup', () => {
  it('should update user access group', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { user: mockUser } })

    await teamService.updateUserAccessGroup('u-1', 'ag-1')

    expect(mockApi.patch).toHaveBeenCalledWith('/api/users/u-1/access-group', { accessGroupId: 'ag-1' })
  })
})

describe('teamService.resendInvite', () => {
  it('should resend invite', async () => {
    mockApi.post.mockResolvedValueOnce({})
    await teamService.resendInvite('u-1')
    expect(mockApi.post).toHaveBeenCalledWith('/api/users/u-1/resend-invite')
  })
})

describe('teamService.deleteUser', () => {
  it('should delete a user', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await teamService.deleteUser('u-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/users/u-1')
  })
})

// ---------------------------------------------------------------------------
// teamService team member operations
// ---------------------------------------------------------------------------
describe('teamService.addTeamMember', () => {
  it('should add a team member', async () => {
    mockApi.post.mockResolvedValueOnce({})
    await teamService.addTeamMember('team-1', 'u-1', 'admin')
    expect(mockApi.post).toHaveBeenCalledWith('/api/teams/team-1/members', { user_id: 'u-1', role: 'admin' })
  })
})

describe('teamService.removeTeamMember', () => {
  it('should remove a team member', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await teamService.removeTeamMember('team-1', 'u-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/teams/team-1/members/u-1')
  })
})

// ---------------------------------------------------------------------------
// teamService access group operations
// ---------------------------------------------------------------------------
describe('teamService.listAccessGroups', () => {
  it('should return access groups', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { accessGroups: [mockAccessGroup] } })

    const result = await teamService.listAccessGroups()

    expect(mockApi.get).toHaveBeenCalledWith('/api/access-groups')
    expect(result).toEqual([mockAccessGroup])
  })
})

describe('teamService.createAccessGroup', () => {
  it('should create an access group', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { accessGroup: mockAccessGroup } })

    const result = await teamService.createAccessGroup({ name: 'Admin' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/access-groups', { name: 'Admin' })
    expect(result).toEqual(mockAccessGroup)
  })
})

describe('teamService.updateAccessGroup', () => {
  it('should update an access group', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { accessGroup: { ...mockAccessGroup, name: 'Super Admin' } } })

    const result = await teamService.updateAccessGroup('ag-1', { name: 'Super Admin' })

    expect(result.name).toBe('Super Admin')
  })
})

describe('teamService.deleteAccessGroup', () => {
  it('should delete an access group', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await teamService.deleteAccessGroup('ag-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/access-groups/ag-1')
  })
})

// ---------------------------------------------------------------------------
// teamService.getTeamManagementData
// ---------------------------------------------------------------------------
describe('teamService.getTeamManagementData', () => {
  it('should aggregate users, teams, and access groups', async () => {
    // Each sub-call has its own format
    mockApi.get
      .mockResolvedValueOnce({ data: { data: [mockUser] } }) // listUsers
      .mockResolvedValueOnce({ data: { teams: [mockTeam] } }) // listTeams
      .mockResolvedValueOnce({ data: { accessGroups: [mockAccessGroup] } }) // listAccessGroups

    const result = await teamService.getTeamManagementData()

    expect(result.users).toHaveLength(1)
    expect(result.teams).toHaveLength(1)
    expect(result.accessGroups).toHaveLength(1)
  })

  it('should return empty arrays when sub-calls fail', async () => {
    mockApi.get.mockRejectedValue(new Error('fail'))

    const result = await teamService.getTeamManagementData()

    expect(result.users).toEqual([])
    expect(result.teams).toEqual([])
    expect(result.accessGroups).toEqual([])
  })
})
