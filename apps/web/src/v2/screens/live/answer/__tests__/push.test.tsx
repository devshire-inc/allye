import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIVE_NOTIFY_SEEN_MAX, useLiveRequestNotify } from '@/hooks/use-live-request-notify'
import { makeLiveRequestChange, makeLiveRequestEvent, LIVE_REQUEST_UUID, LIVE_REQUEST_UUID_2 } from '@/test/fixtures/live-requests'
import { LIVE_REQUEST_SSE_EVENT } from '@/types/live.types'
import { AppShell } from '@v2/shell/AppShell'
import { LiveRequestNotifier } from '@v2/shell/LiveRequestNotifier'

// The renderer half of the Electron notification (ALY-270 AC-11, D-10): any signed-in route, one call per request id,
// no argument ever crosses the bridge. The main-process half is in src/__tests__/desktop-live-notify.test.ts.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: (name: string, cb: (payload: unknown) => void) => {
      const set = sse.handlers.get(name) ?? new Set()
      sse.handlers.set(name, set.add(cb))
    },
    off: (name: string, cb: (payload: unknown) => void) => {
      sse.handlers.get(name)?.delete(cb)
    },
    isConnected: () => true,
    onConnectionChange: () => () => {},
  },
}))
// Only the data edges of the shell, as in AppShell.integration.test.tsx.
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-projects', () => ({
  useProjects: () => ({ data: [], isLoading: false, isError: false }),
  useProject: () => ({ data: undefined }),
}))
vi.mock('@/hooks/use-specs', () => ({ useSpecs: () => ({ data: [], isLoading: false, isError: false }) }))
vi.mock('@/hooks/use-epics', () => ({ useEpics: () => ({ data: [], isLoading: false, isError: false }) }))
vi.mock('@/services/oauth.service', () => ({ oauthService: { listGrants: vi.fn(() => new Promise(() => {})) } }))
vi.mock('@/services/kb.service', () => ({ kbService: { getPage: vi.fn().mockResolvedValue(null), search: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/contexts/auth.context', async () => {
  const { roleAuth } = await import('@v2/access/testing')
  return {
    useAuth: () => ({
      ...roleAuth('admin'),
      user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
      tenant: { id: 't1', name: 'Acme', type: 'org' },
      switchTeam: vi.fn(),
      logout: vi.fn(),
    }),
  }
})

const listeners = () => sse.handlers.get(LIVE_REQUEST_SSE_EVENT)?.size ?? 0
const emit = (payload: unknown) => sse.handlers.get(LIVE_REQUEST_SSE_EVENT)?.forEach((cb) => cb(payload))
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function electron() {
  const notifyLiveRequest = vi.fn()
  window.electronAPI = {
    notifyLiveRequest,
    isMaximized: vi.fn().mockResolvedValue(false),
    onMaximizedChange: vi.fn(() => vi.fn()),
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
    platform: 'linux',
    onUpdateAvailable: vi.fn(() => vi.fn()),
    onUpdateProgress: vi.fn(() => vi.fn()),
    onUpdateDownloaded: vi.fn(() => vi.fn()),
  } as never
  return notifyLiveRequest
}

function renderShell() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/projects']}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="*" element={<p>screen body</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => sse.handlers.clear())
afterEach(() => {
  delete window.electronAPI
})

describe('useLiveRequestNotify (AC-11)', () => {
  it('asks the bridge once for a new pending answerable request, with no argument', () => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    emit(makeLiveRequestEvent())
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith()
  })

  it('counts each request id once, a repeated event included', () => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID }))
    emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID }))
    emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID_2 }))
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('ignores a request that is not answerable, then counts it when it turns answerable', () => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    emit(makeLiveRequestEvent({ answerable: false, nonce: undefined, hash: undefined }))
    expect(notify).not.toHaveBeenCalled()
    emit(makeLiveRequestEvent())
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it.each(['answered', 'delivered', 'undelivered', 'terminal', 'expired'] as const)('ignores a request in state %s', (state) => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    emit(makeLiveRequestEvent({ state }))
    emit(makeLiveRequestChange(state))
    expect(notify).not.toHaveBeenCalled()
  })

  it.each([
    ['null', null],
    ['a string', 'request'],
    ['no id', { state: 'pending', answerable: true }],
    ['a non-uuid id', { id: 'r1', state: 'pending', answerable: true }],
    ['a truthy non-boolean answerable', { id: LIVE_REQUEST_UUID, state: 'pending', answerable: 'true' }],
  ])('drops a malformed event without throwing: %s', (_name, payload) => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    expect(() => emit(payload)).not.toThrow()
    expect(notify).not.toHaveBeenCalled()
  })

  it('keeps a bounded set of seen ids: the oldest is forgotten first', () => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    for (let n = 0; n <= LIVE_NOTIFY_SEEN_MAX; n += 1) emit(makeLiveRequestEvent({ id: uuid(n) }))
    expect(notify).toHaveBeenCalledTimes(LIVE_NOTIFY_SEEN_MAX + 1)
    // The newest stay seen; the first one left the set.
    emit(makeLiveRequestEvent({ id: uuid(LIVE_NOTIFY_SEEN_MAX) }))
    expect(notify).toHaveBeenCalledTimes(LIVE_NOTIFY_SEEN_MAX + 1)
    emit(makeLiveRequestEvent({ id: uuid(0) }))
    expect(notify).toHaveBeenCalledTimes(LIVE_NOTIFY_SEEN_MAX + 2)
  })

  it('reads nothing but the id, state and answerable of the event: no text or secret is touched', () => {
    const notify = electron()
    render(<LiveRequestNotifier />)
    const read: string[] = []
    const event = new Proxy(makeLiveRequestEvent(), {
      get: (target, key, receiver) => {
        read.push(String(key))
        return Reflect.get(target, key, receiver)
      },
    })
    emit(event)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(new Set(read)).toEqual(new Set(['id', 'state', 'answerable']))
  })

  it('stops listening on unmount', () => {
    electron()
    const { unmount } = render(<LiveRequestNotifier />)
    expect(listeners()).toBe(1)
    unmount()
    expect(listeners()).toBe(0)
  })

  it('outside Electron the hook adds no listener', () => {
    const Probe = () => {
      useLiveRequestNotify()
      return null
    }
    render(<Probe />)
    expect(listeners()).toBe(0)
  })
})

describe('AppShell mount (AC-11)', () => {
  it('Electron: the notifier runs on a signed-in route that is not Live', () => {
    const notify = electron()
    renderShell()
    expect(listeners()).toBe(1)
    emit(makeLiveRequestEvent())
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('web: nothing is mounted and no listener exists', () => {
    renderShell()
    expect(listeners()).toBe(0)
  })
})
