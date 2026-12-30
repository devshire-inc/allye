import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { ThemeProvider } from '@/hooks/use-theme'
import { makeLiveSnapshot } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'
import type { LiveEventsPage, LiveRun } from '@/types/live.types'

import LiveScreen from '../LiveScreen'
import { fakeCanvas } from '../ship/__tests__/helpers/fake-canvas'
import { CONTRACT_ENDED_RUN, CONTRACT_LIVE_RUN, CONTRACT_PAGE, CONTRACT_SPECS, fieldsBeyondContract } from '../ship/__tests__/fixtures/aly-262-contract'

// ALY-267 AC-55: the Ship view on today's API. The real screen, the real ship chunk and the real events hook run over the fixture of
// the contract; only the service answers are stubbed, plus what jsdom lacks of a canvas, so a field the contract does not carry
// cannot be what makes this work.

const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), getRunEvents: vi.fn(), devices: vi.fn() }))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

const EMPTY_PAGE: LiveEventsPage = { events: [], nextBefore: null }

function serve(runs: LiveRun[], page: LiveEventsPage) {
  expect(fieldsBeyondContract({ runs, page, specs: CONTRACT_SPECS })).toEqual([])
  h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs, specs: CONTRACT_SPECS }))
  h.getRunEvents.mockResolvedValue(page)
}

const mount = () =>
  renderWithProviders(
    <ThemeProvider>
      <LiveScreen />
    </ThemeProvider>,
    { routerProps: { initialEntries: ['/live?view=ship'] } },
  )

const roster = () => screen.findByRole('list', { name: /^Crew of / })

beforeEach(() => {
  h.getSnapshot.mockReset()
  h.getRunEvents.mockReset()
  h.devices.mockReset()
  h.devices.mockResolvedValue([{ id: 'd1' }])
  fakeCanvas()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, width: 1200, height: 800, toJSON: () => null })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetLiveClock()
  localStorage.clear()
})

describe('the Ship view over the ALY-262 contract (AC-55)', () => {
  it('has an ended mission: its crew, a row with the tree parts, and its replay', async () => {
    serve([CONTRACT_ENDED_RUN], CONTRACT_PAGE)
    mount()
    const crew = within(await roster())
    expect(await crew.findByRole('button', { name: /^Scout/ })).toBeInTheDocument()
    for (const name of [/^Engineer 7\.1/, /^Shield/, /^Inspector/, /^Archivist/]) expect(crew.getAllByRole('button', { name }).length).toBeGreaterThan(0)

    fireEvent.click(crew.getByRole('button', { name: /^Scout/ }))
    const detail = within(crew.getByRole('button', { name: /^Scout/ }).closest('li')!)
    expect(detail.getByText('Map the code')).toHaveAttribute('data-agent-said')
    for (const said of detail.getAllByText('Map ready')) expect(said).toHaveAttribute('data-agent-said')
    expect(detail.getByRole('button', { name: /2 actions · Read · Search/ })).toBeInTheDocument()
    expect(detail.getByRole('button', { name: /^Open in the tree · Scout/ })).toBeInTheDocument()

    expect(screen.getByRole('group', { name: 'Replay' })).toBeInTheDocument()
  })

  it('draws a live session from the snapshot alone, and sends its owner to the terminal', async () => {
    serve([CONTRACT_LIVE_RUN], EMPTY_PAGE)
    mount()
    const crew = within(await roster())
    const engineer = await crew.findByRole('button', { name: /^Engineer/ })
    fireEvent.click(engineer)
    await waitFor(() => expect(within(engineer.closest('li')!).getAllByText('Run the build').length).toBeGreaterThan(1))
    expect(screen.getByRole('group', { name: 'Needs you' })).toHaveTextContent('permission prompt')
    expect(screen.getByText('answer in the terminal')).toBeInTheDocument()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('group', { name: 'Replay' })).toBeNull()
  })
})
