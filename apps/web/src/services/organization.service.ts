import api from './api'
import type { TenantSettings, TenantInfo, PlanUsage } from '@/types/organization.types'

// Raw payloads may come in camelCase or snake_case
type RawTenantSettings = {
  id: string
  tenantId?: string
  tenant_id?: string
  cascadeStatusMove?: boolean
  cascade_status_move?: boolean
  createdAt?: string
  created_at?: string
  updatedAt?: string
  updated_at?: string
}

type RawTenantInfo = {
  id: string
  name: string
  description?: string | null
  type: string
  status: string
  mfaRequired?: boolean
  mfa_required?: boolean
  createdAt?: string
  created_at?: string
  updatedAt?: string
  updated_at?: string
}

function transformSettings(raw: RawTenantSettings): TenantSettings {
  return {
    id: raw.id,
    tenantId: raw.tenantId || raw.tenant_id,
    cascadeStatusMove: raw.cascadeStatusMove ?? raw.cascade_status_move ?? false,
    createdAt: raw.createdAt || raw.created_at,
    updatedAt: raw.updatedAt || raw.updated_at,
  }
}

function transformTenant(raw: RawTenantInfo): TenantInfo {
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description || undefined,
    type: raw.type,
    status: raw.status,
    mfaRequired: raw.mfaRequired ?? raw.mfa_required ?? false,
    createdAt: raw.createdAt || raw.created_at,
    updatedAt: raw.updatedAt || raw.updated_at,
  }
}

function extractData<T>(response: { data: unknown }): T | undefined {
  const payload = response.data
  if (!payload || typeof payload !== 'object') return payload as T

  const obj = payload as Record<string, unknown>
  if ('data' in obj && typeof obj.data === 'object' && obj.data !== null) {
    const innerData = obj.data as Record<string, unknown>
    if ('data' in innerData) return innerData.data as T
    return obj.data as T
  }
  return payload as T
}

function isAmount(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** A malformed answer is an error, never zeros or "Unlimited" (ALY-343.2). */
function readUsage(raw: unknown): PlanUsage {
  const usage = raw as Partial<PlanUsage> | null | undefined
  const readable =
    typeof usage?.plan?.name === 'string' &&
    typeof usage.plan.type === 'string' &&
    Array.isArray(usage.limits) &&
    usage.limits.length > 0 &&
    usage.limits.every(
      (line) =>
        typeof line?.feature === 'string' &&
        (line.scope === 'organization' || line.scope === 'user') &&
        (line.unit === 'count' || line.unit === 'mb') &&
        isAmount(line.used) &&
        (line.limit === null || isAmount(line.limit)),
    )
  if (!readable) throw new Error('Unreadable plan usage answer')
  return usage as PlanUsage
}

export const organizationService = {
  async getUsage(): Promise<PlanUsage> {
    const response = await api.get('/api/organization/usage')
    return readUsage(extractData<unknown>(response))
  },

  async getSettings(): Promise<TenantSettings> {
    const response = await api.get('/api/organization/settings')
    const raw = extractData<RawTenantSettings>(response)
    return transformSettings(raw)
  },

  async updateSettings(data: { cascade_status_move?: boolean }): Promise<TenantSettings> {
    const response = await api.patch('/api/organization/settings', data)
    const raw = extractData<RawTenantSettings>(response)
    return transformSettings(raw)
  },

  async getTenant(): Promise<TenantInfo> {
    const response = await api.get('/api/organization/tenant')
    const raw = extractData<RawTenantInfo>(response)
    return transformTenant(raw)
  },

  async updateTenant(data: { name?: string; description?: string }): Promise<TenantInfo> {
    const response = await api.patch('/api/organization/tenant', data)
    const raw = extractData<RawTenantInfo>(response)
    return transformTenant(raw)
  },

  async updateMfa(data: { mfa_required: boolean }): Promise<TenantInfo> {
    const response = await api.patch('/api/organization/mfa', data)
    const raw = extractData<RawTenantInfo>(response)
    return transformTenant(raw)
  },
}
