import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { toast } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPresence } from '../KbPresence'
import { kbCodedError, makeKbPage } from './harness'

// ALY-73.4 (AC-02, BR-04): presence is the writers' heartbeat, gated by kb.page.presence; failures are silent.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({
    users: [
      { id: 'u2', name: 'Grace Hopper' },
      { id: 'u3', name: 'Alan Turing' },
      { id: 'u4', name: 'Edsger Dijkstra' },
      { id: 'u5', name: 'Barbara Liskov' },
    ],
  }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { presence: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})

const svc = vi.mocked(kbService)
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const READER: KbCapabilities = { read: true, write: false, delete: false }

const editorsOf = (...ids: string[]) => ({
  page_id: 'page-1',
  ttl_seconds: 30,
  editors: ids.map((user_id) => ({ user_id, last_seen_at: '2026-10-16T00:00:00Z' })),
})

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.presence.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('KbPresence (AC-02)', () => {
  it('a writer beats for the page and shows the OTHER editors (self and repeats dropped, max 3 plus a counter)', async () => {
    svc.presence.mockResolvedValue(editorsOf('u1', 'u2', 'u2', 'u3', 'u4', 'u5'))
    render(<KbPresence page={makeKbPage({ capabilities: WRITER })} />)
    await tick(10)
    expect(svc.presence).toHaveBeenCalledWith('page-1')
    const group = screen.getByRole('group', { name: kbStrings.presence.groupLabel })
    expect(group.querySelectorAll('[role="img"][aria-label$="is editing this page"]')).toHaveLength(3)
    expect(screen.getByRole('img', { name: kbStrings.presence.avatarLabel('Grace Hopper') })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: kbStrings.presence.moreLabel(1) })).toHaveTextContent('+1')
  })

  it('beats again every 20 seconds while the page is focused, and stops on unmount', async () => {
    svc.presence.mockResolvedValue(editorsOf('u2'))
    const view = render(<KbPresence page={makeKbPage({ capabilities: WRITER })} />)
    await tick(10)
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await tick(20_000)
    expect(svc.presence).toHaveBeenCalledTimes(2)
    view.unmount()
    await tick(60_000)
    expect(svc.presence).toHaveBeenCalledTimes(2)
  })

  it('a reader (no kb.page.presence) never beats and shows nothing', async () => {
    svc.presence.mockResolvedValue(editorsOf('u2'))
    const { container } = render(<KbPresence page={makeKbPage({ capabilities: READER })} />)
    await tick(60_000)
    expect(svc.presence).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
  })

  it('does not beat while the window is unfocused', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    svc.presence.mockResolvedValue(editorsOf('u2'))
    render(<KbPresence page={makeKbPage({ capabilities: WRITER })} />)
    await tick(60_000)
    expect(svc.presence).not.toHaveBeenCalled()
  })

  it('403 ends the loop for the page; no toast, no avatars', async () => {
    svc.presence.mockRejectedValue(kbCodedError('forbidden', 403, 'KB_FORBIDDEN'))
    const { container } = render(<KbPresence page={makeKbPage({ capabilities: WRITER })} />)
    await tick(10)
    await tick(300_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
    expect(container).toBeEmptyDOMElement()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('other failures back off silently and drop stale avatars', async () => {
    svc.presence.mockResolvedValueOnce(editorsOf('u2')).mockRejectedValue(kbCodedError('boom', 500, null))
    render(<KbPresence page={makeKbPage({ capabilities: WRITER })} />)
    await tick(10)
    expect(screen.getByRole('group', { name: kbStrings.presence.groupLabel })).toBeInTheDocument()
    await tick(20_000)
    expect(svc.presence).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('group')).toBeNull()
    await tick(30_000)
    expect(svc.presence).toHaveBeenCalledTimes(2) // doubled delay (40 s), not 20 s
    await tick(20_000)
    expect(svc.presence).toHaveBeenCalledTimes(3)
    expect(toast.error).not.toHaveBeenCalled()
  })
})
