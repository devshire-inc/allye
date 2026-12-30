import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { toast } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbPage } from '@/types/kb.types'
import { KB_PRESENCE_INTERVAL_MS, KB_PRESENCE_MAX_VISIBLE, KB_PRESENCE_MIN_GAP_MS, KbPresence } from '../KbPresence'
import { kbCodedError, makeKbPage } from './harness'

// ALY-73.10 (AC-09, BR-08, D-03): the heartbeat and avatar cases of components/kb/__tests__/kb-presence.test.tsx that
// the v2 page tests (KbPage-presence.test.tsx) do not cover, run against the v2 KbPresence. ALY-55 is CANCELLED and
// has no repo artifacts: this is ALY-44 behavior ported. Covered there instead: capability gating, the 20 s pace,
// the 403 stop, the generic failure back-off and the avatar cap (see the mapping in regressions.test.tsx).

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({
    users: [
      { id: 'u2', name: 'Ana Souza' },
      { id: 'u3', name: 'Bento Lima' },
      { id: 'u4', name: 'Carla Dias' },
      { id: 'u5', name: 'Davi Reis' },
      { id: 'u6', name: 'Eva Cruz' },
    ],
    isLoading: false,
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
const t = kbStrings.presence
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const PAGE = makeKbPage({ id: 'p1', capabilities: WRITER })

const editors = (...ids: string[]) => ({
  page_id: 'p1',
  ttl_seconds: 60,
  editors: ids.map((user_id) => ({ user_id, last_seen_at: '2026-10-12T10:00:00Z' })),
})

let hasFocus = true
let visibility: DocumentVisibilityState = 'visible'

function setFocus(next: boolean) {
  hasFocus = next
  act(() => {
    window.dispatchEvent(new Event(next ? 'focus' : 'blur'))
  })
}
function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}
const flush = () => advance(0)

function mount(page: KbPage = PAGE) {
  const view = render(<KbPresence page={page} />)
  return { view, rerender: (next: KbPage) => view.rerender(<KbPresence page={next} />) }
}

beforeEach(() => {
  vi.useFakeTimers()
  hasFocus = true
  visibility = 'visible'
  vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocus)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.presence.mockReset()
  svc.presence.mockResolvedValue(editors())
  vi.mocked(toast.error).mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('KbPresence heartbeat (kb-presence parity)', () => {
  it('beats once immediately and then at exactly the 20 second pace while focused', async () => {
    mount()
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
    expect(svc.presence).toHaveBeenCalledWith('p1')
    await advance(KB_PRESENCE_INTERVAL_MS - 1)
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(svc.presence).toHaveBeenCalledTimes(2)
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(svc.presence).toHaveBeenCalledTimes(3)
  })

  it('does not beat when the window is not focused, then beats immediately on focus', async () => {
    hasFocus = false
    mount()
    await advance(60_000)
    expect(svc.presence).not.toHaveBeenCalled()
    setFocus(true)
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
  })

  it('stops on blur and when the document is hidden', async () => {
    mount()
    await flush()
    setFocus(false)
    await advance(120_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
    setFocus(true)
    await advance(KB_PRESENCE_MIN_GAP_MS)
    const afterRefocus = svc.presence.mock.calls.length
    expect(afterRefocus).toBeGreaterThanOrEqual(2)
    setVisibility('hidden')
    await advance(120_000)
    expect(svc.presence).toHaveBeenCalledTimes(afterRefocus)
  })

  it('leaves no timer behind on unmount', async () => {
    const { view } = mount()
    await flush()
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
    await advance(120_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
  })

  it('restarts for another page and ignores the answer of the previous one', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    svc.presence.mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
    const { rerender } = mount()
    await flush()
    rerender(makeKbPage({ id: 'p2', capabilities: WRITER }))
    // v2 deviation from v1 (harmless, never earlier than v1): the 4 s minimum gap is kept across pages too, so the
    // first beat for the new page waits out the gap since the previous beat instead of firing at once.
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await advance(KB_PRESENCE_MIN_GAP_MS)
    expect(svc.presence).toHaveBeenLastCalledWith('p2')
    await act(async () => resolveFirst(editors('u2')))
    expect(screen.queryByRole('group')).toBeNull()
  })
})

describe('KbPresence avatars (kb-presence parity)', () => {
  it('shows other actors with names and initials under an accessible group label', async () => {
    svc.presence.mockResolvedValue(editors('u2', 'u3'))
    mount()
    await flush()
    expect(screen.getByRole('group', { name: t.groupLabel })).toBeTruthy()
    expect(screen.getByLabelText(t.avatarLabel('Ana Souza'))).toBeTruthy()
    expect(screen.getByLabelText(t.avatarLabel('Bento Lima'))).toBeTruthy()
    expect(screen.getByText('AS')).toBeTruthy()
    expect(screen.getByText('BL')).toBeTruthy()
  })

  it('never shows the current user nor a raw id', async () => {
    svc.presence.mockResolvedValue(editors('u1', 'u-unknown-uuid'))
    mount()
    await flush()
    expect(screen.queryByLabelText(t.avatarLabel('Ana Souza'))).toBeNull()
    expect(screen.getByLabelText(t.avatarLabel(kbStrings.shell.unknownUser))).toBeTruthy()
    expect(document.body.textContent).not.toContain('u-unknown-uuid')
    expect(screen.getAllByLabelText(/is editing this page/)).toHaveLength(1)
  })

  it('caps visible avatars and shows +N', async () => {
    svc.presence.mockResolvedValue(editors('u2', 'u3', 'u4', 'u5', 'u6'))
    mount()
    await flush()
    expect(screen.getAllByLabelText(/is editing this page/)).toHaveLength(KB_PRESENCE_MAX_VISIBLE)
    const extra = 5 - KB_PRESENCE_MAX_VISIBLE
    expect(screen.getByText(t.more(extra))).toBeTruthy()
    expect(screen.getByLabelText(t.moreLabel(extra))).toBeTruthy()
  })

  it('renders nothing when nobody else is editing', async () => {
    mount()
    await flush()
    expect(screen.queryByRole('group')).toBeNull()
  })
})

describe('KbPresence failures (kb-presence parity, coded-error fixtures)', () => {
  it.each([403, 404, 500])('is silent on %i (no toast, no throw)', async (status) => {
    svc.presence.mockRejectedValue(kbCodedError('x', status))
    mount()
    await flush()
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('stops beating for the page after a 404 as it does after a 403', async () => {
    svc.presence.mockRejectedValue(kbCodedError('gone', 404, 'KB_NOT_FOUND'))
    mount()
    await flush()
    await advance(5 * 60_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
  })

  it('backs off after a 429 and recovers the normal pace after a success', async () => {
    svc.presence.mockRejectedValueOnce(kbCodedError('slow', 429, 'KB_LIMIT_EXCEEDED'))
    mount()
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(svc.presence).toHaveBeenCalledTimes(1) // backed off beyond the normal pace
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(svc.presence).toHaveBeenCalledTimes(2)
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(svc.presence).toHaveBeenCalledTimes(3) // success: back to 20 s
  })

  it('grows the delay on repeated failures instead of storming', async () => {
    svc.presence.mockRejectedValue(kbCodedError('x', 500))
    mount()
    await flush()
    await advance(10 * 60_000)
    expect(svc.presence.mock.calls.length).toBeLessThan(15)
  })

  it('does not stack beats while one is in flight', async () => {
    svc.presence.mockImplementation(() => new Promise(() => {}))
    mount()
    await flush()
    await advance(5 * 60_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
  })

  it('enforces the 4 s minimum gap when focus flaps', async () => {
    mount()
    await flush()
    for (let i = 0; i < 5; i += 1) {
      setFocus(false)
      setFocus(true)
    }
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await advance(KB_PRESENCE_MIN_GAP_MS)
    expect(svc.presence).toHaveBeenCalledTimes(2)
  })

  it('keeps the back-off across focus flapping after a 429', async () => {
    svc.presence.mockRejectedValueOnce(kbCodedError('slow', 429, 'KB_LIMIT_EXCEEDED'))
    mount()
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 4; i += 1) {
      await advance(5_000)
      setFocus(false)
      setFocus(true)
    }
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(1) // 20 s into a 40 s back-off
    await advance(20_000)
    expect(svc.presence).toHaveBeenCalledTimes(2)
  })

  it('honours Retry-After on a 429 when the error carries it', async () => {
    const error = kbCodedError('slow', 429, 'KB_LIMIT_EXCEEDED') as Error & { details?: unknown }
    error.details = { retry_after: 90 }
    svc.presence.mockRejectedValueOnce(error)
    mount()
    await flush()
    await advance(89_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
    await advance(1_000)
    expect(svc.presence).toHaveBeenCalledTimes(2)
  })

  it('does not apply a beat that resolves after blur', async () => {
    let resolveBeat: (value: unknown) => void = () => {}
    svc.presence.mockImplementationOnce(() => new Promise((resolve) => (resolveBeat = resolve)))
    mount()
    await flush()
    setFocus(false)
    await act(async () => resolveBeat(editors('u2')))
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('keeps avatars while blurred until ttl_seconds after the last answer, then leaves no timer', async () => {
    svc.presence.mockResolvedValue({ ...editors('u2'), ttl_seconds: 30 })
    mount()
    await flush()
    expect(screen.getByRole('group')).toBeTruthy()
    setFocus(false)
    await advance(29_000)
    expect(screen.getByRole('group')).toBeTruthy()
    await advance(1_000)
    expect(screen.queryByRole('group')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps avatars at least until the next beat can refresh them when ttl_seconds is short', async () => {
    svc.presence.mockResolvedValue({ ...editors('u2'), ttl_seconds: 5 })
    mount()
    await flush()
    setFocus(false)
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(screen.getByRole('group')).toBeTruthy()
    await advance(KB_PRESENCE_MIN_GAP_MS)
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('clears the avatars when a beat fails', async () => {
    svc.presence.mockResolvedValueOnce(editors('u2'))
    svc.presence.mockRejectedValue(kbCodedError('x', 500))
    mount()
    await flush()
    expect(screen.getByRole('group')).toBeTruthy()
    await advance(KB_PRESENCE_INTERVAL_MS)
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('stays stopped after a 403 even when focus returns', async () => {
    svc.presence.mockRejectedValue(kbCodedError('forbidden', 403, 'KB_FORBIDDEN'))
    mount()
    await flush()
    setFocus(false)
    setFocus(true)
    await advance(60_000)
    expect(svc.presence).toHaveBeenCalledTimes(1)
  })

  it('stops and restarts the heartbeat when the identity changes, dropping the previous identity answer', async () => {
    svc.presence.mockResolvedValue(editors('u2'))
    const { view } = mount()
    await flush()
    expect(screen.getByRole('group')).toBeTruthy()
    auth.current = { ...roleAuth('member'), user: { id: 'u9' }, tenant: { id: 't9' } }
    svc.presence.mockResolvedValue(editors())
    view.rerender(<KbPresence page={PAGE} />)
    expect(screen.queryByRole('group')).toBeNull()
    await flush()
    expect(svc.presence).toHaveBeenCalledTimes(2)
  })

  it('does not beat before the identity is loaded', async () => {
    auth.current = { ...roleAuth('member'), user: null, tenant: null }
    mount()
    await advance(60_000)
    expect(svc.presence).not.toHaveBeenCalled()
  })
})
