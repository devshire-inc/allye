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

const { organizationService } = await import('@/services/organization.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// organization.service uses extractData (triple-nested)
function tripleWrap<T>(data: T) {
  return { data: { data: { data } } }
}

const rawSettings = {
  id: 's-1',
  tenant_id: 't-1',
  cascade_status_move: true,
  created_at: '2025-01-01',
  updated_at: '2025-01-02',
}

const rawTenant = {
  id: 't-1',
  name: 'Allye Dev',
  type: 'individual',
  status: 'active',
  mfa_required: false,
  created_at: '2025-01-01',
  updated_at: '2025-01-02',
}

// ---------------------------------------------------------------------------
// organizationService.getSettings
// ---------------------------------------------------------------------------
describe('organizationService.getSettings', () => {
  it('should return transformed settings', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrap(rawSettings))

    const result = await organizationService.getSettings()

    expect(mockApi.get).toHaveBeenCalledWith('/api/organization/settings')
    expect(result.tenantId).toBe('t-1')
    expect(result.cascadeStatusMove).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// organizationService.updateSettings
// ---------------------------------------------------------------------------
describe('organizationService.updateSettings', () => {
  it('should update and return transformed settings', async () => {
    mockApi.patch.mockResolvedValueOnce(tripleWrap({ ...rawSettings, cascade_status_move: false }))

    const result = await organizationService.updateSettings({ cascade_status_move: false })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/organization/settings', { cascade_status_move: false })
    expect(result.cascadeStatusMove).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// organizationService.getTenant
// ---------------------------------------------------------------------------
describe('organizationService.getTenant', () => {
  it('should return transformed tenant info', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrap(rawTenant))

    const result = await organizationService.getTenant()

    expect(mockApi.get).toHaveBeenCalledWith('/api/organization/tenant')
    expect(result.name).toBe('Allye Dev')
    expect(result.mfaRequired).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// organizationService.updateTenant
// ---------------------------------------------------------------------------
describe('organizationService.updateTenant', () => {
  it('should update and return transformed tenant', async () => {
    mockApi.patch.mockResolvedValueOnce(tripleWrap({ ...rawTenant, name: 'New Name' }))

    const result = await organizationService.updateTenant({ name: 'New Name' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/organization/tenant', { name: 'New Name' })
    expect(result.name).toBe('New Name')
  })
})

// ---------------------------------------------------------------------------
// organizationService.updateMfa
// ---------------------------------------------------------------------------
describe('organizationService.updateMfa', () => {
  it('should update MFA setting and return transformed tenant', async () => {
    mockApi.patch.mockResolvedValueOnce(tripleWrap({ ...rawTenant, mfa_required: true }))

    const result = await organizationService.updateMfa({ mfa_required: true })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/organization/mfa', { mfa_required: true })
    expect(result.mfaRequired).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// organizationService.getUsage (ALY-343.2, D-02)
// ---------------------------------------------------------------------------
describe('organizationService.getUsage', () => {
  const usage = {
    plan: { name: 'Free', type: 'free' },
    limits: [
      { feature: 'max_projects', scope: 'organization', unit: 'count', used: 2, limit: 3 },
      { feature: 'storage_mb', scope: 'organization', unit: 'mb', used: 0, limit: null },
      { feature: 'max_widgets', scope: 'user', unit: 'count', used: 1, limit: 0 },
    ],
  }

  it('reads the plan and the limits, keeping null and 0 apart', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { timestamp: 'now', data: usage } })

    const result = await organizationService.getUsage()

    expect(mockApi.get).toHaveBeenCalledWith('/api/organization/usage')
    expect(result).toEqual(usage)
  })

  const line = usage.limits[0]
  it.each([
    ['nothing', undefined],
    ['an empty object', {}],
    ['no plan', { limits: usage.limits }],
    ['no limits', { plan: usage.plan, limits: [] }],
    ['a missing amount', { plan: usage.plan, limits: [{ ...line, used: undefined }] }],
    ['a missing limit', { plan: usage.plan, limits: [{ ...line, limit: undefined }] }],
    ['a text limit', { plan: usage.plan, limits: [{ ...line, limit: '3' }] }],
    ['an unknown unit', { plan: usage.plan, limits: [{ ...line, unit: 'gb' }] }],
  ])('fails on %s instead of showing zeros', async (_, data) => {
    mockApi.get.mockResolvedValueOnce({ data: { data } })

    await expect(organizationService.getUsage()).rejects.toThrow('Unreadable plan usage answer')
  })
})
