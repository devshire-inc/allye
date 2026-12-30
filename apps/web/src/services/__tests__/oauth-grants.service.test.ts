import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OAuthGrantsError, oauthService } from '@/services/oauth.service'

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    get: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('@/services/api', () => ({ default: mockApi }))

const grant = {
  id: 'grant/opaque-id',
  clientId: 'client-a',
  clientName: 'Local client',
  tenantId: 'tenant-a',
  tenantName: 'Acme',
  resource: 'https://mcp.allye.app/mcp',
  scopes: ['mcp:tools'],
  createdAt: '2026-09-01T10:00:00.000Z',
  expiresAt: '2026-11-30T10:00:00.000Z',
  revokedAt: null,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('oauthService grant inventory', () => {

  it('rejects a malformed success response instead of rendering untrusted grant data', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        data: {
          items: [{ ...grant, resource: 'not a URL' }],
          nextCursor: null,
        },
      },
    })

    await expect(oauthService.listGrants()).rejects.toEqual(expect.any(OAuthGrantsError))
  })

  it('rejects invalid pagination input before making a request', async () => {
    await expect(oauthService.listGrants({ limit: 101 })).rejects.toThrow('request is invalid')
    expect(mockApi.get).not.toHaveBeenCalled()
  })

  it('does not confirm revocation from an uncommitted or malformed success response', async () => {
    mockApi.delete.mockResolvedValue({ status: 202 })
    await expect(oauthService.revokeGrant(grant.id)).rejects.toEqual(expect.any(OAuthGrantsError))
  })
})
