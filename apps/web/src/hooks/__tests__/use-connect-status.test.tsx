import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/lib/query-keys'
import type { HookDevice } from '@/services/hook-credentials.service'
import type { OAuthGrant } from '@/services/oauth.service'
import type { LiveRun, LiveSnapshot } from '@/types/live.types'

const auth = vi.hoisted(() => ({ tenant: { id: 't1', name: 'Acme Dev' } as { id: string; name: string } | null }))
const svc = vi.hoisted(() => ({
  listGrants: vi.fn(),
  listDevices: vi.fn(),
  getSnapshot: vi.fn(),
}))
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ tenant: auth.tenant }) }))
vi.mock('@/services/oauth.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/oauth.service')>()),
  oauthService: { listGrants: svc.listGrants },
}))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: svc.listDevices } }))
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: svc.getSnapshot } }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), toast) }))

import {
  CONNECT_GRANTS_LIMIT,
  CONNECT_POLL_MS,
  isActiveGrant,
  useConnectGrants,
  useConnectStatus,
} from '@/hooks/use-connect-status'

const NOW = Date.parse('2026-10-26T12:00:00.000Z')

function grant(overrides: Partial<OAuthGrant> = {}): OAuthGrant {
  return {
    id: 'g1',
    clientId: 'c1',
    clientName: 'Claude Code',
    tenantId: 't1',
    tenantName: 'Acme Dev',
    resource: 'https://mcp.allye.app/mcp',
    scopes: [],
    createdAt: '2026-10-20T10:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    ...overrides,
  }
}

function device(overrides: Partial<HookDevice> = {}): HookDevice {
  return {
    id: 'd1',
    deviceName: 'laptop',
    clientKind: 'claude-code',
    clientName: 'Claude Code',
    tenantId: 't1',
    tenantName: 'Acme Dev',
    createdAt: '2026-10-01T10:00:00.000Z',
    lastUsedAt: '2026-10-25T10:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function run(id: string, startedAt: string, overrides: Partial<LiveRun> = {}): LiveRun {
  return {
    id,
    shortId: id,
    agentKind: 'claude-code',
    deviceName: 'laptop',
    role: 'mothership',
    mode: null,
    state: 'working',
    stateSince: startedAt,
    startedAt,
    lastEventAt: startedAt,
    endedAt: null,
    endReason: null,
    stale: false,
    tool: null,
    noteCode: null,
    attention: null,
    binding: null,
    gates: [],
    returnedCount: 0,
    subagents: [],
    ...overrides,
  } as LiveRun
}

function snapshot(runs: LiveRun[]): LiveSnapshot {
  return { serverTime: '2026-10-26T12:00:00.000Z', runs, specs: [], events: [] }
}

let client: QueryClient
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
)

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  auth.tenant = { id: 't1', name: 'Acme Dev' }
  svc.listGrants.mockReset().mockResolvedValue({ items: [], nextCursor: null })
  svc.listDevices.mockReset().mockResolvedValue([])
  svc.getSnapshot.mockReset().mockResolvedValue(snapshot([]))
  Object.values(toast).forEach((fn) => fn.mockClear())
})

afterEach(() => {
  vi.useRealTimers()
})

describe('isActiveGrant (BR-01)', () => {
  it('is active only for the tenant, not revoked and not expired', () => {
    expect(isActiveGrant(grant(), 't1', NOW)).toBe(true)
    expect(isActiveGrant(grant({ tenantId: 't2' }), 't1', NOW)).toBe(false)
    expect(isActiveGrant(grant({ revokedAt: '2026-10-21T00:00:00.000Z' }), 't1', NOW)).toBe(false)
    expect(isActiveGrant(grant({ expiresAt: '2026-10-26T11:59:59.000Z' }), 't1', NOW)).toBe(false)
    expect(isActiveGrant(grant({ expiresAt: '2026-10-26T12:00:00.000Z' }), 't1', NOW)).toBe(false)
    expect(isActiveGrant(grant({ expiresAt: '2026-10-26T12:00:01.000Z' }), 't1', NOW)).toBe(true)
  })
})

describe('useConnectGrants', () => {
  it('reads the first page of the tenant under queryKeys.oauth.grants and keeps active grants newest first', async () => {
    svc.listGrants.mockResolvedValue({
      items: [
        grant({ id: 'old', createdAt: '2026-10-01T00:00:00.000Z' }),
        grant({ id: 'other-tenant', tenantId: 't2' }),
        grant({ id: 'revoked', revokedAt: '2026-10-21T00:00:00.000Z' }),
        grant({ id: 'expired', expiresAt: '2020-01-01T00:00:00.000Z' }),
        grant({ id: 'new', createdAt: '2026-10-24T00:00:00.000Z' }),
      ],
      nextCursor: 'more',
    })
    const { result } = renderHook(() => useConnectGrants(), { wrapper })
    expect(result.current.status).toBe('pending')
    await waitFor(() => expect(result.current.status).toBe('success'))

    expect(svc.listGrants).toHaveBeenCalledTimes(1)
    expect(svc.listGrants).toHaveBeenCalledWith({ tenantId: 't1', limit: CONNECT_GRANTS_LIMIT })
    expect(CONNECT_GRANTS_LIMIT).toBe(100)
    expect(result.current.activeGrants.map((g) => g.id)).toEqual(['new', 'old'])
    expect(result.current.count).toBe(2)
    expect(client.getQueryData(queryKeys.oauth.grants('t1'))).toBeDefined()
  })

  it('is empty and successful with no grant', async () => {
    const { result } = renderHook(() => useConnectGrants(), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(result.current).toMatchObject({ activeGrants: [], count: 0 })
  })

  it('does not fetch without a tenant', async () => {
    auth.tenant = null
    const { result } = renderHook(() => useConnectGrants(), { wrapper })
    await act(async () => {
      await Promise.resolve()
    })
    expect(svc.listGrants).not.toHaveBeenCalled()
    expect(result.current.status).toBe('pending')
    expect(result.current.count).toBe(0)
  })

  it('reports an error without a toast (D-19)', async () => {
    svc.listGrants.mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => useConnectGrants({ polling: true }), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.count).toBe(0)
    expect(Object.values(toast).every((fn) => fn.mock.calls.length === 0)).toBe(true)
  })

  it('does not poll while closed and polls every 5 s while open (BR-05)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    const closed = renderHook(() => useConnectGrants(), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS * 3)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(1)
    closed.unmount()

    svc.listGrants.mockClear()
    client.clear()
    const open = renderHook(() => useConnectGrants({ polling: true }), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(3)

    open.rerender()
    open.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS * 2)
    })
    expect(svc.listGrants).toHaveBeenCalledTimes(3)
  })

  it('refetches on window focus', async () => {
    const { result } = renderHook(() => useConnectGrants(), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('success'))
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    await waitFor(() => expect(svc.listGrants.mock.calls.length).toBeGreaterThanOrEqual(2))
  })
})

describe('useConnectStatus', () => {
  it('with polling off reads only the grants: hook credentials and Live are not requested', async () => {
    const { result } = renderHook(() => useConnectStatus({ polling: false }), { wrapper })
    await waitFor(() => expect(result.current.grants.status).toBe('success'))
    expect(svc.listDevices).not.toHaveBeenCalled()
    expect(svc.getSnapshot).not.toHaveBeenCalled()
    expect(result.current.hooks).toEqual({ status: 'pending', devices: [] })
    expect(result.current.live).toEqual({ status: 'pending', byKind: {} })
  })

  it('with polling on summarizes the grants, the devices of this tenant and the running runs', async () => {
    svc.listGrants.mockResolvedValue({ items: [grant()], nextCursor: null })
    svc.listDevices.mockResolvedValue([
      device({ id: 'a', deviceName: 'older', lastUsedAt: '2026-10-20T00:00:00.000Z' }),
      device({ id: 'b', deviceName: 'never', lastUsedAt: null }),
      device({ id: 'c', deviceName: 'newest', lastUsedAt: '2026-10-26T00:00:00.000Z' }),
      device({ id: 'x', deviceName: 'elsewhere', tenantId: 't2' }),
    ])
    svc.getSnapshot.mockResolvedValue(
      snapshot([
        run('r1', '2026-10-26T10:00:00.000Z', { binding: { epic: null, spec: { key: 'ALY-1', title: 'one' }, taskKey: null, source: 'x' } }),
        run('r2', '2026-10-26T11:00:00.000Z', { binding: { epic: null, spec: { key: 'ALY-2', title: 'two' }, taskKey: null, source: 'x' } }),
        run('r3', '2026-10-26T11:30:00.000Z', { endedAt: '2026-10-26T11:45:00.000Z' }),
      ]),
    )
    const { result } = renderHook(() => useConnectStatus({ polling: true }), { wrapper })
    await waitFor(() => {
      expect(result.current.grants.status).toBe('success')
      expect(result.current.hooks.status).toBe('success')
      expect(result.current.live.status).toBe('success')
    })
    expect(result.current.grants.count).toBe(1)
    expect(result.current.hooks.devices.map((d) => d.deviceName)).toEqual(['newest', 'older', 'never'])
    expect(result.current.live).toEqual({ status: 'success', byKind: { 'claude-code': { runningCount: 2, newestRunningSpecKey: 'ALY-2' } } })
    // Live goes through the merged queryFn and lands in the single Live key.
    expect(client.getQueryData(queryKeys.live.snapshot())).toBeDefined()
  })

  it('counts the running runs and takes the newest spec key per tool (ALY-353 BR-02)', async () => {
    const bound = (key: string) => ({ binding: { epic: null, spec: { key, title: key }, taskKey: null, source: 'x' } })
    svc.getSnapshot.mockResolvedValue(
      snapshot([
        run('r1', '2026-10-26T10:00:00.000Z', bound('ALY-1')),
        run('r2', '2026-10-26T11:00:00.000Z', { agentKind: 'codex', ...bound('ALY-2') }),
        run('r3', '2026-10-26T09:00:00.000Z', { agentKind: 'codex', ...bound('ALY-3') }),
        run('r4', '2026-10-26T11:30:00.000Z', { agentKind: 'opencode', endedAt: '2026-10-26T11:45:00.000Z' }),
        run('r5', '2026-10-26T11:30:00.000Z', { agentKind: 'constructor' }),
      ]),
    )
    const { result } = renderHook(() => useConnectStatus({ polling: true }), { wrapper })
    await waitFor(() => expect(result.current.live.status).toBe('success'))
    expect(result.current.live.byKind).toEqual({
      'claude-code': { runningCount: 1, newestRunningSpecKey: 'ALY-1' },
      codex: { runningCount: 2, newestRunningSpecKey: 'ALY-2' },
    })
  })

  it('has no spec key for a hidden or missing binding', async () => {
    svc.getSnapshot.mockResolvedValue(
      snapshot([run('r1', '2026-10-26T10:00:00.000Z', { binding: { hidden: true } })]),
    )
    const { result } = renderHook(() => useConnectStatus({ polling: true }), { wrapper })
    await waitFor(() => expect(result.current.live.status).toBe('success'))
    expect(result.current.live).toEqual({ status: 'success', byKind: { 'claude-code': { runningCount: 1, newestRunningSpecKey: null } } })
  })

  it('polls grants, hook credentials and Live every 5 s while open (AC-19)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    const { unmount } = renderHook(() => useConnectStatus({ polling: true }), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect([svc.listGrants, svc.listDevices, svc.getSnapshot].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS)
    })
    expect([svc.listGrants, svc.listDevices, svc.getSnapshot].map((fn) => fn.mock.calls.length)).toEqual([2, 2, 2])
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_POLL_MS * 2)
    })
    expect([svc.listGrants, svc.listDevices, svc.getSnapshot].map((fn) => fn.mock.calls.length)).toEqual([2, 2, 2])
  })

  it('shows an error per query without a toast', async () => {
    svc.listDevices.mockRejectedValue(new Error('devices down'))
    svc.getSnapshot.mockRejectedValue(new Error('live down'))
    const { result } = renderHook(() => useConnectStatus({ polling: true }), { wrapper })
    await waitFor(() => {
      expect(result.current.hooks.status).toBe('error')
      expect(result.current.live.status).toBe('error')
    })
    expect(Object.values(toast).every((fn) => fn.mock.calls.length === 0)).toBe(true)
  })
})
