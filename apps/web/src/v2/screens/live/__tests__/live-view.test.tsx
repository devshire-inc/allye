import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement, type ComponentType, type Ref } from 'react'
import { useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '@/test/render'
import { makeLiveRun, makeLiveSnapshot, makeLiveStep } from '@/test/fixtures/live'
import type { LiveConnectionState, LiveRun } from '@/types/live.types'


// The Tree | Ship switch (ALY-267 AC-43, AC-09, AC-63, D-04, D-21), through the screen: the toggle, `?view=` and what
// the body shows. The chunk is a stub, so these tests see the host's seam and no canvas; a rejected chunk is a getter
// that throws while the loader reads the export, and each test imports a fresh screen because `lazy` caches its result.

interface ShipStubProps {
  runs: readonly LiveRun[]
  focused: LiveRun | null
  onSelect(runId: string): void
  mobile: boolean
  compact: boolean
  connection: LiveConnectionState
  sectionRef: Ref<HTMLElement>
  onOpenInTree(nodeId: string | null): void
  onUnavailable(reason: string): void
  headerSlot?: HTMLElement | null
}

const h = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getRunEvents: vi.fn(),
  devices: vi.fn(),
  realtime: { connection: 'connected' as string, lastFetchedAt: null as number | null },
  pollGates: [] as (boolean | undefined)[],
  ship: null as unknown,
  chunkBroken: false,
}))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => h.realtime }))
vi.mock('@/hooks/use-live', async (orig) => {
  const mod = await orig<typeof import('@/hooks/use-live')>()
  return {
    ...mod,
    useLive: (opts?: { pollWhileVisible?: boolean }) => {
      h.pollGates.push(opts?.pollWhileVisible)
      return mod.useLive(opts)
    },
  }
})
vi.mock('../ship/ShipView', () => ({
  get ShipView() {
    if (h.chunkBroken) throw new Error('Failed to fetch dynamically imported module')
    return function ShipStub(props: ShipStubProps) {
      h.ship = props
      return createElement('section', { ref: props.sectionRef, 'data-testid': 'live-ship' })
    }
  },
}))

const ship = () => h.ship as ShipStubProps

const STORAGE_KEY = 'allye_v2_live_view'
const LAYOUT_WIDTH = window.innerWidth
const PHONE_WIDTH = 800

const RUN_A = makeLiveRun({ id: 'r-a', shortId: 'a1b2', role: 'bridge' })
const RUN_B = makeLiveRun({ id: 'r-b', shortId: 'c3d4', role: 'session' })

function Where() {
  return <output data-testid="where">{useLocation().search}</output>
}

let LiveScreen: ComponentType

const mount = (entry = '/live') =>
  renderWithProviders(
    <>
      <LiveScreen />
      <Where />
    </>,
    { routerProps: { initialEntries: [entry] } },
  )

function setWidth(width: number) {
  window.innerWidth = width
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
}

const toggle = () => screen.findByRole('tablist', { name: 'Live view' })
const tab = (name: 'tree' | 'ship') => within(screen.getByRole('tablist', { name: 'Live view' })).getByRole('tab', { name })
const treeShown = () => screen.findByRole('navigation', { name: 'Sessions' })

beforeEach(async () => {
  vi.resetModules()
  ;({ default: LiveScreen } = await import('../LiveScreen'))
  h.chunkBroken = false
  h.ship = null
  h.pollGates = []
  h.realtime = { connection: 'connected', lastFetchedAt: null }
  h.getSnapshot.mockReset()
  h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [RUN_A, RUN_B] }))
  h.getRunEvents.mockReset()
  h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null })
  h.devices.mockReset()
  h.devices.mockResolvedValue([{ id: 'd1' }])
  window.localStorage.clear()
  setWidth(LAYOUT_WIDTH)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.localStorage.clear()
  setWidth(LAYOUT_WIDTH)
})

describe('the header on the ship (D-19)', () => {
  it('keeps the same header as the tree: the ship has nothing of its own in it', async () => {
    setWidth(PHONE_WIDTH)
    mount()
    await screen.findByTestId('live-ship')
    expect(screen.getByTestId('live-count-pill')).toBeInTheDocument()
  })

  it('keeps the tree header on the mobile layout', async () => {
    setWidth(PHONE_WIDTH)
    window.localStorage.setItem(STORAGE_KEY, 'tree')
    mount()
    await treeShown()
    expect(screen.getByTestId('live-count-pill')).toBeInTheDocument()
    expect(tab('ship').closest('[role="tablist"]')).not.toHaveClass('coarse:p-ay-0')
  })

  it('keeps the desktop header on the ship at the desktop breakpoint', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'ship')
    mount()
    await screen.findByTestId('live-ship')
    expect(screen.getByTestId('live-count-pill')).toBeInTheDocument()
  })
})

describe('the default view (AC-43, D-04)', () => {
  it('shows the tree on desktop with no stored choice, and offers tree and ship', async () => {
    mount()
    await treeShown()
    expect(within(await toggle()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['tree', 'ship'])
    expect(tab('tree')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('live-ship')).toBeNull()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('shows the ship first on the mobile layout with no stored choice', async () => {
    setWidth(PHONE_WIDTH)
    mount()
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
    expect(ship()).toMatchObject({ mobile: true, compact: false })
    expect(tab('ship')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).toBeNull()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('keeps a stored tree on the mobile layout and a stored ship on desktop', async () => {
    setWidth(PHONE_WIDTH)
    window.localStorage.setItem(STORAGE_KEY, 'tree')
    const first = mount()
    await treeShown()
    first.unmount()
    setWidth(LAYOUT_WIDTH)
    window.localStorage.setItem(STORAGE_KEY, 'ship')
    mount()
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
  })

  it.each(['deck', 'SHIP', '', 'constructor'])('falls back to the default for the stored value %j', async (stored) => {
    window.localStorage.setItem(STORAGE_KEY, stored)
    mount()
    await treeShown()
    expect(screen.queryByTestId('live-ship')).toBeNull()
  })

  it('shows the default when the storage cannot be read', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    mount()
    expect(await treeShown()).toBeInTheDocument()
  })

  it('never reads the dead allye:live:view key', async () => {
    window.localStorage.setItem('allye:live:view', 'ship')
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    mount()
    await treeShown()
    expect(getItem.mock.calls.filter(([key]) => key === 'allye:live:view')).toEqual([])
    expect(screen.queryByTestId('live-ship')).toBeNull()
  })
})

describe('?view= (AC-43, D-21)', () => {
  it('overrides the stored choice for the visit and stores nothing', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'tree')
    mount('/live?view=ship')
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
  })

  it('overrides the mobile default', async () => {
    setWidth(PHONE_WIDTH)
    mount('/live?view=tree')
    expect(await treeShown()).toBeInTheDocument()
  })

  it.each(['garbage', ''])('falls to the default of the layout for the unknown value %j, over a stored choice', async (value) => {
    window.localStorage.setItem(STORAGE_KEY, 'ship')
    const desktop = mount(`/live?view=${value}`)
    await treeShown()
    expect(screen.queryByTestId('live-ship')).toBeNull()
    desktop.unmount()
    setWidth(PHONE_WIDTH)
    window.localStorage.setItem(STORAGE_KEY, 'tree')
    mount(`/live?view=${value}`)
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
  })

  it('shares ?session= with the view: a ship link selects that session', async () => {
    mount('/live?view=ship&session=c3d4')
    await screen.findByTestId('live-ship')
    await waitFor(() => expect(ship().focused?.id).toBe('r-b'))
  })

  it('keeps ?view= when a session is picked', async () => {
    mount('/live?view=ship')
    await screen.findByTestId('live-ship')
    act(() => ship().onSelect('r-b'))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?view=ship&session=c3d4'))
  })
})

describe('the toggle (AC-43, D-21)', () => {
  it('stores the choice and swaps the body', async () => {
    mount()
    await treeShown()
    await userEvent.click(tab('ship'))
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).toBeNull()
    expect(screen.queryByTestId('live-session-body')).toBeNull()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('ship')
    await userEvent.click(tab('tree'))
    expect(await treeShown()).toBeInTheDocument()
    expect(screen.queryByTestId('live-ship')).toBeNull()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
  })

  it('wins over ?view= and leaves ?session= alone', async () => {
    mount('/live?view=ship&session=c3d4')
    await screen.findByTestId('live-ship')
    await userEvent.click(tab('tree'))
    expect(await treeShown()).toBeInTheDocument()
    expect(screen.getByTestId('where').textContent).toBe('?session=c3d4')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
  })

  it('still works when the storage cannot be written', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    mount()
    await treeShown()
    await userEvent.click(tab('ship'))
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
  })
})

describe('the ship body (AC-07, AC-43, D-21)', () => {
  it('hands Live data to the ship: runs, the focused run, the connection and the layout flags', async () => {
    h.realtime = { connection: 'reconnecting', lastFetchedAt: null }
    mount('/live?view=ship&session=c3d4')
    await screen.findByTestId('live-ship')
    await waitFor(() => expect(ship().focused?.id).toBe('r-b'))
    expect(ship().runs.map((r) => r.id).sort()).toEqual(['r-a', 'r-b'])
    expect(ship().connection).toBe('reconnecting')
    expect(ship().mobile).toBe(false)
    expect(ship().compact).toBe(false)
  })

  it('keeps the safety poll: the ship section feeds the gate', async () => {
    mount('/live?view=ship')
    await screen.findByTestId('live-ship')
    await waitFor(() => expect(h.pollGates.at(-1)).toBe(true))
  })

  it('fills the content area: full height, no padding, nothing to scroll, no page grid', async () => {
    mount('/live?view=ship')
    const section = await screen.findByTestId('live-ship')
    const root = screen.getByTestId('live-screen')
    expect(root).toHaveClass('relative', 'isolate', 'flex', 'flex-col', 'h-full', 'min-h-ay-0', 'overflow-hidden')
    expect(root).not.toHaveClass('p-ay-16')
    expect(section.parentElement).toHaveClass('min-h-ay-0', 'flex-1')
    expect(root.querySelector(':scope > [data-tone]')).toBeNull()
  })

  it('leaves the tree layout as it was', async () => {
    mount()
    await treeShown()
    const root = screen.getByTestId('live-screen')
    expect(root).toHaveClass('relative', 'isolate', 'flex', 'flex-col', 'gap-ay-12', 'p-ay-16')
    expect(root).not.toHaveClass('h-full')
    expect(root.querySelector(':scope > [data-tone]')).not.toBeNull()
  })

  it('shows the Live empty state with no sessions, and never mounts the ship', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    mount('/live?view=ship')
    expect(await screen.findByTestId('live-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('live-ship')).toBeNull()
    expect(h.ship).toBeNull()
  })

  it('goes to the tree from "open in the tree"', async () => {
    mount('/live?view=ship')
    await screen.findByTestId('live-ship')
    act(() => ship().onOpenInTree('task:ALY-1.1'))
    expect(await treeShown()).toBeInTheDocument()
  })

  describe('with a node to reveal (ALY-267 D-22, contract 10)', () => {
    const node = (id: string) => document.querySelector(`li[data-node-id="${id}"]`)
    const head = (id: string) => node(id)!.querySelector('[data-node-head]')!
    const stripPick = (runId: string) => userEvent.click(document.querySelector<HTMLElement>(`[data-run-id="${runId}"] button`)!)
    const planned = async () => waitFor(() => expect(node('planning')).toHaveAttribute('data-highlight', 'true'))

    beforeEach(() => {
      h.getRunEvents.mockResolvedValue({
        events: [],
        nextBefore: null,
        steps: [makeLiveStep({ key: 'r', id: 'r', role: 'recon', taskKey: null })],
      })
    })

    it('opens the node of the tree it just mounted, keeps the session and drops the view param', async () => {
      mount('/live?view=ship&session=a1b2')
      await screen.findByTestId('live-ship')
      act(() => ship().onOpenInTree('planning'))
      await treeShown()
      await planned()
      expect(head('planning')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('button', { name: /jump to Commander/ })).toBeInTheDocument()
      expect(screen.getByTestId('where')).toHaveTextContent(/^\?session=a1b2$/)
      expect(screen.getByRole('region', { name: 'Selected session' })).toHaveTextContent('a1b2')
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
    })

    it('opens the flight log following when there is no node', async () => {
      mount('/live?view=ship')
      await screen.findByTestId('live-ship')
      act(() => ship().onOpenInTree(null))
      await treeShown()
      expect(await screen.findByText('● following live')).toBeInTheDocument()
      await waitFor(() => expect(node('planning')).not.toBeNull())
      expect(document.querySelector('[data-highlight]')).toBeNull()
    })

    it('does not reveal again after a trip to the ship and back', async () => {
      mount('/live?view=ship')
      await screen.findByTestId('live-ship')
      act(() => ship().onOpenInTree('planning'))
      await treeShown()
      await planned()
      await userEvent.click(tab('ship'))
      await screen.findByTestId('live-ship')
      await userEvent.click(tab('tree'))
      await treeShown()
      await waitFor(() => expect(node('planning')).not.toBeNull())
      expect(document.querySelector('[data-highlight]')).toBeNull()
      expect(screen.getByText('● following live')).toBeInTheDocument()
    })

    it('does not reveal again after a trip to another session and back', async () => {
      mount('/live?view=ship')
      await screen.findByTestId('live-ship')
      act(() => ship().onOpenInTree('planning'))
      await treeShown()
      await planned()
      await stripPick('r-b')
      await stripPick('r-a')
      await waitFor(() => expect(node('planning')).not.toBeNull())
      expect(document.querySelector('[data-highlight]')).toBeNull()
      expect(screen.getByText('● following live')).toBeInTheDocument()
    })
  })
})

describe('when the ship cannot run (AC-43, AC-63)', () => {
  const notice = () => screen.findByRole('alert')

  it('shows the tree under a specific notice when the chunk fails, and logs once', async () => {
    h.chunkBroken = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    window.localStorage.setItem(STORAGE_KEY, 'ship')
    mount()
    expect(await notice()).toHaveTextContent('The ship could not be loaded')
    expect(await treeShown()).toBeInTheDocument()
    expect(screen.queryByTestId('live-ship')).toBeNull()
    expect(tab('tree')).toHaveAttribute('aria-selected', 'true')
    const header = screen.getByTestId('live-header-row')
    expect(header.compareDocumentPosition(await notice()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(log.mock.calls.filter(([message]) => String(message).includes('ship chunk'))).toHaveLength(1)
  })

  it('shows the tree under a specific notice when the canvas fails', async () => {
    mount('/live?view=ship')
    await screen.findByTestId('live-ship')
    act(() => ship().onUnavailable('canvas'))
    expect(await notice()).toHaveTextContent('no canvas')
    expect(await treeShown()).toBeInTheDocument()
    expect(screen.queryByTestId('live-ship')).toBeNull()
  })

  it('keeps the tree usable under the notice', async () => {
    h.chunkBroken = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mount('/live?view=ship')
    const strip = await treeShown()
    await userEvent.click(strip.querySelector<HTMLElement>('[data-run-id="r-b"] button')!)
    expect(screen.getByRole('region', { name: 'Selected session' })).toHaveTextContent('c3d4')
    expect(await notice()).toBeInTheDocument()
  })

  it('retries with a real reload: a fresh lazy would hit the cached rejection', async () => {
    h.chunkBroken = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    try {
      mount('/live?view=ship')
      await notice()
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('stays on the tree on request: the notice goes, the choice is stored and ?view= leaves the URL', async () => {
    h.chunkBroken = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mount('/live?view=ship&session=c3d4')
    await notice()
    await userEvent.click(screen.getByRole('button', { name: 'Stay on the tree' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await treeShown()).toBeInTheDocument()
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('tree')
    expect(screen.getByTestId('where').textContent).toBe('?session=c3d4')
  })

  it('tries the ship again from the toggle', async () => {
    mount('/live?view=ship')
    await screen.findByTestId('live-ship')
    act(() => ship().onUnavailable('canvas'))
    await notice()
    await userEvent.click(tab('ship'))
    expect(await screen.findByTestId('live-ship')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows no notice with no sessions: there is no tree to fall back to', async () => {
    h.chunkBroken = true
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    mount('/live?view=ship')
    expect(await screen.findByTestId('live-empty')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
