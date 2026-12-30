import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import { useAuth } from '@/contexts/auth.context'
import { isAgentKind, type AgentKind } from '@/lib/agent-kinds'
import { queryKeys } from '@/lib/query-keys'
import type { HookDevice } from '@/services/hook-credentials.service'
import { oauthService, type OAuthGrant } from '@/services/oauth.service'

import { useHookCredentials } from './use-hook-credentials'
import { useLive } from './use-live'

/** Refetch interval of grants, hook credentials and Live while the connect dialog is open and the tab is visible (ALY-254 BR-05). */
export const CONNECT_POLL_MS = 5000
/** First page only: N in "Agents · N" is the number of active grants of this page (ALY-254 BR-01). */
export const CONNECT_GRANTS_LIMIT = 100

export type ConnectQueryStatus = 'pending' | 'error' | 'success'

/** Active MCP grant of the tenant: not revoked, not expired (ALY-254 BR-01). */
export function isActiveGrant(grant: OAuthGrant, tenantId: string, now: number): boolean {
  return grant.tenantId === tenantId && grant.revokedAt === null && Date.parse(grant.expiresAt) > now
}

const time = (iso: string | null): number => {
  if (iso === null) return -Infinity
  const t = Date.parse(iso)
  return Number.isNaN(t) ? -Infinity : t
}

export interface ConnectGrantsResult {
  status: ConnectQueryStatus
  /** Current tenant, active, newest first. */
  activeGrants: OAuthGrant[]
  count: number
}

const NO_GRANTS: OAuthGrant[] = []

/**
 * The tenant's MCP grants (first page). Fetched on mount and on window focus with the default staleTime;
 * `polling` adds the 5 s refetch (visible tab only). A failed read never toasts: the caller shows the state.
 */
export function useConnectGrants({ polling = false }: { polling?: boolean } = {}): ConnectGrantsResult {
  const { tenant } = useAuth()
  const tenantId = tenant?.id ?? null
  const query = useQuery({
    queryKey: queryKeys.oauth.grants(tenantId),
    queryFn: () => oauthService.listGrants({ tenantId: tenantId as string, limit: CONNECT_GRANTS_LIMIT }),
    enabled: tenantId !== null,
    refetchOnWindowFocus: true,
    refetchInterval: polling ? CONNECT_POLL_MS : false,
    refetchIntervalInBackground: false,
  })
  const items = query.data?.items
  const activeGrants = useMemo(() => {
    if (!items || tenantId === null) return NO_GRANTS
    const now = Date.now()
    return items.filter((grant) => isActiveGrant(grant, tenantId, now)).sort((a, b) => time(b.createdAt) - time(a.createdAt))
  }, [items, tenantId])
  return { status: query.status, activeGrants, count: activeGrants.length }
}

export interface ConnectRunning {
  runningCount: number
  newestRunningSpecKey: string | null
}

export interface ConnectStatus {
  grants: ConnectGrantsResult
  hooks: { status: ConnectQueryStatus; devices: HookDevice[] }
  /** Running runs per tool (ALY-353 BR-02); a tool without one has no entry. */
  live: { status: ConnectQueryStatus; byKind: Partial<Record<AgentKind, ConnectRunning>> }
}

const NO_DEVICES: HookDevice[] = []

/**
 * Grants, paired devices of this tenant and running Live runs. With `polling` off only the grants query is
 * enabled by this hook; with it on all three refetch every 5 s (Live through `useLive`'s merged queryFn).
 */
export function useConnectStatus({ polling }: { polling: boolean }): ConnectStatus {
  const { tenant } = useAuth()
  const tenantId = tenant?.id ?? null
  const grants = useConnectGrants({ polling })
  const devicesQuery = useHookCredentials({ enabled: polling, refetchInterval: polling ? CONNECT_POLL_MS : false })
  const liveQuery = useLive({ enabled: polling, ...(polling ? { refetchInterval: CONNECT_POLL_MS } : {}) })

  const allDevices = devicesQuery.data
  const devices = useMemo(() => {
    if (!allDevices || tenantId === null) return NO_DEVICES
    return allDevices.filter((device) => device.tenantId === tenantId).sort((a, b) => time(b.lastUsedAt) - time(a.lastUsedAt))
  }, [allDevices, tenantId])

  const runs = liveQuery.data?.runs
  const byKind = useMemo(() => {
    const running = (runs ?? []).filter((run) => run.endedAt === null)
    const result: ConnectStatus['live']['byKind'] = {}
    // Newest first, so the first run of a tool gives its spec key.
    for (const run of running.sort((a, b) => time(b.startedAt) - time(a.startedAt))) {
      const kind = run.agentKind
      if (!isAgentKind(kind)) continue
      const current = result[kind]
      if (current) current.runningCount += 1
      else {
        const binding = run.binding
        result[kind] = { runningCount: 1, newestRunningSpecKey: binding && 'spec' in binding ? binding.spec.key : null }
      }
    }
    return result
  }, [runs])

  return {
    grants,
    hooks: { status: devicesQuery.status, devices },
    live: { status: liveQuery.status, byKind },
  }
}
