import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { LiveHeader, type LiveHeaderProps } from '../components/LiveHeader'

// LtTreeDesk v149 subtitle (ALY-264.18).
const LIVE_SUBTITLE =
  'Pick a session: its flight log is a tree of phases, slices and crew calls. Only metadata and short agent-written lines.'
const LIVE_FOOTER =
  'Shown: session id, agent kind, state, spec/task key, subagent type, timestamps and tool name. Detailed Live shows the agents\' and the Commander\'s short action lines. Never conversation, terminal or file content.'

const base: LiveHeaderProps = { waiting: 0, sessions: 5, crewOut: 2, connection: 'connected' }

function setReduced(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

afterEach(cleanup)

describe('LiveHeader (BR-01, AC-02, AC-10)', () => {
  it('shows the exact subtitle and footer', () => {
    setReduced(false)
    render(<LiveHeader {...base} />)
    expect(screen.getByText(LIVE_SUBTITLE)).toBeInTheDocument()
    expect(screen.getByText(LIVE_FOOTER).textContent).toBe(LIVE_FOOTER)
  })

  it('says that Detailed Live shows the captain too (ALY-284 AC-55)', () => {
    setReduced(false)
    render(<LiveHeader {...base} />)
    expect(screen.getByText(LIVE_FOOTER).textContent).toContain("Detailed Live shows the agents' and the Commander's short action lines.")
  })

  it('hides the waiting pill at 0, singular at 1, plural above', () => {
    setReduced(false)
    const { rerender } = render(<LiveHeader {...base} />)
    expect(screen.queryByTestId('live-waiting-pill')).toBeNull()
    rerender(<LiveHeader {...base} waiting={1} />)
    expect(screen.getByText('1 session waits for you')).toBeInTheDocument()
    rerender(<LiveHeader {...base} waiting={3} />)
    expect(screen.getByText('3 sessions wait for you')).toBeInTheDocument()
  })

  // ALY-264 AC-30 (LtTreeDesk v149 `working`): N sessions in the strip, M crew out over every session.
  it('count pill reads "▶ sessions N · crew out M" with a matching accessible name and no device count', () => {
    setReduced(false)
    const { rerender, container } = render(<LiveHeader {...base} />)
    const pill = screen.getByTestId('live-count-pill')
    expect(pill).toHaveTextContent('sessions 5 · crew out 2')
    expect(pill).toHaveAccessibleName('sessions 5 · crew out 2')
    expect(pill.textContent).not.toMatch(/working/)
    expect(pill).not.toHaveAttribute('title')
    expect(pill).toHaveClass('font-mono', 'text-ay-sm', 'text-ay-t2', 'bg-ay-p', 'border-ay-b2', 'rounded-ay-pill', 'h-ay-32', 'px-ay-12')
    expect(within(pill).getByText('▶')).toHaveClass('text-ay-a')
    expect(within(pill).getByText('▶')).toHaveAttribute('aria-hidden', 'true')
    rerender(<LiveHeader {...base} sessions={1} crewOut={0} />)
    expect(screen.getByTestId('live-count-pill')).toHaveTextContent('sessions 1 · crew out 0')
    expect(container.textContent).not.toMatch(/device/)
  })

  it('puts connection, wait and count on the title row, in that order, and no view toggle (ALY-215 AC-09, ALY-259 D-40)', () => {
    setReduced(false)
    render(<LiveHeader {...base} waiting={2} />)
    const row = screen.getByTestId('live-header-actions')
    const order = [...row.children].map((c) => c.getAttribute('data-testid'))
    expect(order).toEqual(['live-connection-pill', 'live-waiting-pill', 'live-count-pill'])
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull()
    // Same row as the title block: both are children of the header row.
    expect(row.parentElement).toBe(screen.getByRole('heading', { level: 1 }).closest('[data-testid="live-header-row"]'))
  })

  it('the wait pill slides in fresh and blinks its "?" (ALY-215 AC-09)', () => {
    setReduced(false)
    render(<LiveHeader {...base} waiting={1} />)
    const pill = screen.getByTestId('live-waiting-pill')
    expect(pill).toHaveClass('live-fresh', 'text-ay-warn', 'bg-ay-ws', 'border-ay-warn')
    const mark = within(pill).getByText('?')
    expect(mark).toHaveClass('live-blink')
    expect(mark).toHaveAttribute('aria-hidden', 'true')
  })

  it.each([
    ['connected', 'connected', 'text-ay-g'],
    ['reconnecting', 'reconnecting · as of 14:32', 'text-ay-warn'],
    ['offline', 'offline · as of 14:32', 'text-ay-red'],
  ] as const)('connection pill %s: "●" in the state color, then the word (LtDesk 159)', (connection, text, dot) => {
    setReduced(false)
    render(<LiveHeader {...base} connection={connection} asOf="14:32" />)
    const pill = screen.getByTestId('live-connection-pill')
    expect(pill.textContent).toBe(`●${text}`)
    expect(within(pill).getByText('●')).toHaveClass(dot)
    expect(within(pill).getByText('●')).toHaveAttribute('aria-hidden', 'true')
    expect(pill).toHaveClass('font-mono', 'text-ay-t2', 'bg-ay-p', 'border-ay-b2', 'h-ay-32')
  })

  it('connection pill without asOf shows the word only', () => {
    setReduced(false)
    render(<LiveHeader {...base} connection="offline" />)
    expect(screen.getByTestId('live-connection-pill').textContent).toBe('●offline')
  })

  it('an unknown connection value falls back to offline without throwing', () => {
    setReduced(false)
    render(<LiveHeader {...base} connection={'weird' as never} />)
    expect(screen.getByTestId('live-connection-pill').textContent).toBe('●offline')
  })

  it('cursor blinks by default and is static under reduced motion', () => {
    setReduced(false)
    const { container, unmount } = render(<LiveHeader {...base} />)
    const blink = container.querySelector('[data-cursor]')
    expect(blink).toHaveAttribute('data-cursor', 'blink')
    expect(blink).toHaveClass('live-blink')
    expect(blink?.className).not.toContain('animate-ay-pulse')
    unmount()
    setReduced(true)
    const r = render(<LiveHeader {...base} />)
    const cursor = r.container.querySelector('[data-cursor]')
    expect(cursor).toHaveAttribute('data-cursor', 'static')
    expect(cursor?.className).not.toMatch(/animate/)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('live_')
  })

  it('puts the view toggle first in the actions, on desktop and on the phone (ALY-267 D-21)', () => {
    setReduced(false)
    const toggle = <span data-testid="toggle" />
    const { rerender } = render(<LiveHeader {...base} viewToggle={toggle} />)
    const first = () => screen.getByTestId('live-header-actions').firstElementChild
    expect(first()).toBe(screen.getByTestId('toggle'))
    rerender(<LiveHeader {...base} compact viewToggle={toggle} />)
    expect(first()).toBe(screen.getByTestId('toggle'))
  })

  // Crumb 18 + 4 + title 32.
  it('keeps the short bar of the board in the ship view: no subtitle, no footer, the row centred', () => {
    setReduced(false)
    render(<LiveHeader {...base} view="ship" />)
    expect(screen.queryByText(LIVE_SUBTITLE)).toBeNull()
    expect(screen.queryByText(LIVE_FOOTER)).toBeNull()
    expect(screen.getByTestId('live-header-row')).toHaveClass('items-center')
    expect(screen.getByText('$ development / live')).toHaveClass('text-ay-sm')
    expect(screen.getByText('$ development / live').parentElement).toHaveClass('gap-ay-4')
    expect(screen.getByRole('heading', { level: 1 })).toHaveClass('text-ay-4xl', 'leading-none')
    expect(screen.getByTestId('live-count-pill')).toBeInTheDocument()
    expect(screen.getByTestId('live-connection-pill')).toBeInTheDocument()
  })

  describe('phone header (LtTreePhone v149)', () => {
    it('shows only "live_" (3xl) and the sessions pill (h 24, px 8, 2xs), no crumb, subtitle, footer or wait pill', () => {
      setReduced(false)
      const { container } = render(<LiveHeader {...base} waiting={2} compact />)
      const h1 = screen.getByRole('heading', { level: 1 })
      expect(h1).toHaveTextContent('live_')
      expect(h1).toHaveClass('font-mono', 'text-ay-3xl', 'font-bold')
      expect(screen.getByTestId('live-count-pill')).toHaveClass('h-ay-24', 'px-ay-8', 'text-ay-2xs')
      expect(screen.getByTestId('live-count-pill')).toHaveTextContent('sessions 5 · crew out 2')
      expect(screen.queryByText('$ development / live')).toBeNull()
      expect(screen.queryByText(LIVE_SUBTITLE)).toBeNull()
      expect(screen.queryByText(LIVE_FOOTER)).toBeNull()
      expect(screen.queryByTestId('live-waiting-pill')).toBeNull()
      expect(screen.queryByTestId('live-connection-pill')).toBeNull()
      expect(container.querySelector('[data-cursor="blink"]')).toHaveClass('live-blink')
    })

    it('adds the connection pill while not connected (D-47)', () => {
      setReduced(false)
      render(<LiveHeader {...base} connection="offline" asOf="09:05" compact />)
      const order = [...screen.getByTestId('live-header-actions').children].map((c) => c.getAttribute('data-testid'))
      expect(order).toEqual(['live-connection-pill', 'live-count-pill'])
      expect(screen.getByTestId('live-connection-pill')).toHaveTextContent('offline · as of 09:05')
      expect(screen.getByTestId('live-connection-pill')).toHaveClass('h-ay-24', 'text-ay-2xs')
    })
  })
})

// ALY-275 AC-01, D-12: the notifications entry is a slot, rendered in both forms and nowhere else.
describe('LiveHeader push slot (ALY-275 AC-01)', () => {
  const entry = <button type="button">Notifications</button>

  it('renders the slot last of the actions on the desktop form', () => {
    setReduced(false)
    render(<LiveHeader {...base} waiting={1} pushSlot={entry} />)
    const actions = screen.getByTestId('live-header-actions')
    expect(actions.lastElementChild).toBe(screen.getByRole('button', { name: 'Notifications' }))
  })

  it('renders the slot in the compact phone form', () => {
    setReduced(false)
    render(<LiveHeader {...base} compact pushSlot={entry} />)
    expect(screen.getByTestId('live-header-actions').lastElementChild).toBe(screen.getByRole('button', { name: 'Notifications' }))
  })

  it('renders the slot on the desktop ship form too', () => {
    setReduced(false)
    render(<LiveHeader {...base} view="ship" pushSlot={entry} />)
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
  })

  it('adds nothing without a slot', () => {
    setReduced(false)
    render(<LiveHeader {...base} />)
    expect(screen.queryByRole('button', { name: 'Notifications' })).toBeNull()
  })
})
