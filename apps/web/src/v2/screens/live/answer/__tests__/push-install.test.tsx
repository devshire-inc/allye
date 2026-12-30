import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetPushClientForTests } from '@/lib/pwa/push-client'
import { makeLiveSnapshot } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'

// ALY-275 AC-06, BR-06, D-11 at the screen: on an iPhone in a browser tab the Live header entry opens the install sheet of
// the installable spec and asks for no permission. The screen is the real LiveScreen with its data edges faked, as in
// live-screen.test.tsx.
const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), requestPermission: vi.fn() }))

vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { id: 'u1', email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({
  liveService: { getSnapshot: h.getSnapshot, getRunEvents: async () => ({ events: [], nextBefore: null }), getRunRequests: async () => [] },
}))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

import LiveScreen from '../../LiveScreen'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'

beforeEach(() => {
  resetPushClientForTests()
  h.getSnapshot.mockReset().mockResolvedValue(makeLiveSnapshot({ runs: [] }))
  h.requestPermission.mockReset()
  const registration = { waiting: null, installing: null, active: {}, update: vi.fn(), pushManager: { getSubscription: async () => null, subscribe: vi.fn() } }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => registration, ready: Promise.resolve(registration) },
  })
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    writable: true,
    value: Object.assign(function Notification() {}, { permission: 'default', requestPermission: h.requestPermission }),
  })
  Object.defineProperty(window, 'PushManager', { configurable: true, writable: true, value: function PushManager() {} })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'Notification')
  Reflect.deleteProperty(window, 'PushManager')
})

describe('Live header: Install Allye to get notifications (ALY-275 AC-06, BR-06)', () => {
  it('AC-06: on an iPhone tab, selecting the entry opens the install sheet and asks for no permission', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE)
    renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live'] } })

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Install Allye to get notifications' }))

    const sheet = await screen.findByRole('dialog', { name: 'Install Allye' })
    expect(within(sheet).getByText('Choose Add to Home Screen.')).toBeInTheDocument()
    expect(h.requestPermission).not.toHaveBeenCalled()
  })
})
