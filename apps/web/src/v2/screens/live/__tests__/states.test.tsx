import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makeLiveRun, makeLiveSnapshot } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'

const h = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  devices: vi.fn(),
  realtime: { connection: 'connected' as string, lastFetchedAt: null as number | null },
}))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({
  liveService: { getSnapshot: h.getSnapshot, getRunEvents: async () => ({ events: [], nextBefore: null }), getRunRequests: async () => [] },
}))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => h.realtime }))

import LiveScreen from '../LiveScreen'

const render = () => renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live'] } })

describe('Live states (ALY-205.6)', () => {
  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
  })
  afterEach(cleanup)

  it('AC-04: not paired shows the pairing guide and a link to Settings Devices', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [], specs: [] }))
    h.devices.mockResolvedValue([])
    render()
    expect(await screen.findByText(/\/allye:hooks pair/)).toBeInTheDocument()
    // ALY-353 BR-04: the one command is for Claude Code; other tools are sent to the guided setup.
    expect(screen.getByTestId('live-unpaired')).toHaveTextContent(
      'Run /allye:hooks pair in Claude Code to link it to Allye. For other tools, the guided setup offers pairing where the tool supports it. Paired devices are managed in Settings.',
    )
    const link = screen.getByRole('link', { name: /devices/i })
    expect(link.getAttribute('href')).toBe('/settings?tab=devices')
  })

  it('AC-04: paired with no sessions shows the exact empty text', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [], specs: [] }))
    render()
    expect(await screen.findByText('No agent sessions right now')).toBeInTheDocument()
    expect(screen.queryByText(/\/allye:hooks pair/)).toBeNull()
  })

  it('BR-06: a failed devices lookup never claims not paired', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [], specs: [] }))
    h.devices.mockRejectedValue(new Error('x'))
    render()
    expect(await screen.findByText('No agent sessions right now')).toBeInTheDocument()
  })

  it('shows loading skeletons while the snapshot loads', () => {
    h.getSnapshot.mockReturnValue(new Promise(() => {}))
    render()
    expect(screen.getByRole('status', { name: /loading live/i })).toBeInTheDocument()
  })

  it('AC-05: error shows ErrorState and Retry refetches', async () => {
    h.getSnapshot.mockRejectedValueOnce(new Error('boom'))
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [], specs: [] }))
    render()
    await userEvent.click(await screen.findByRole('button', { name: /retry/i }))
    expect(await screen.findByText('No agent sessions right now')).toBeInTheDocument()
    expect(h.getSnapshot).toHaveBeenCalledTimes(2)
  })

  it.each(['reconnecting', 'offline'])('AC-05: %s keeps the list', async (connection) => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    h.realtime = { connection, lastFetchedAt: Date.now() }
    render()
    expect((await screen.findAllByRole('listitem')).length).toBeGreaterThan(0)
    expect(screen.getByTestId('live-screen')).toHaveAttribute('data-connection', connection)
    expect(screen.queryByText('No agent sessions right now')).toBeNull()
  })
  it('keeps loading while the devices query is pending on an empty snapshot', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [], specs: [] }))
    h.devices.mockReturnValue(new Promise(() => {}))
    render()
    await waitFor(() => expect(h.getSnapshot).toHaveBeenCalled())
    expect(await screen.findByRole('status', { name: /loading live/i })).toBeInTheDocument()
    expect(screen.queryByText(/\/allye:hooks pair/)).toBeNull()
    expect(screen.queryByText('No agent sessions right now')).toBeNull()
  })

  it('AC-05: keeps the list and shows no ErrorState when a refetch rejects', async () => {
    h.getSnapshot.mockResolvedValueOnce(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    h.getSnapshot.mockRejectedValue(new Error('down'))
    const { queryClient } = render()
    expect((await screen.findAllByRole('listitem')).length).toBeGreaterThan(0)
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['live'] }).catch(() => {})
    })
    await waitFor(() => expect(h.getSnapshot).toHaveBeenCalledTimes(2))
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
  })

  it('runs present with an empty device list still show the list', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    h.devices.mockResolvedValue([])
    render()
    expect((await screen.findAllByRole('listitem')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/\/allye:hooks pair/)).toBeNull()
  })
})
