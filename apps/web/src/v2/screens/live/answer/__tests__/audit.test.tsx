import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useLiveRequests } from '@/hooks/use-live-requests'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import api from '@/services/api'
import { LIVE_RUN_UUID, makeLiveRequestChange, makePermissionRequest, makeQuestionRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import type { LiveRequest, LiveRequestAuditEntry, LiveRequestWire } from '@/types/live.types'

import { AuditEntry } from '../AuditEntry'
import { AuditList } from '../AuditList'

// AC-06: the owner's read-only audit of a session.

const sse = vi.hoisted(() => ({ handlers: new Map<string, (payload: unknown) => void>() }))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: (name: string, cb: (payload: unknown) => void) => sse.handlers.set(name, cb),
    off: (name: string) => sse.handlers.delete(name),
    isConnected: () => true,
    onConnectionChange: () => () => undefined,
  },
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))

const OPENED: LiveRequestAuditEntry = { event: 'opened', at: '2026-10-30T12:00:00.000Z', actor: 'plugin', device: null, latencyMs: null }

const rows = () => screen.getAllByRole('listitem')

// The md query decides the Sheet's rendering: a right drawer when wide, the bottom sheet below it.
const originalMatchMedia = window.matchMedia
const setViewport = (wide: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as unknown as typeof window.matchMedia
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.matchMedia = originalMatchMedia
})

describe('AuditList (AC-06)', () => {
  it('lists the newest request first, by createdAt, whatever order it receives', () => {
    const requests: LiveRequest[] = [
      makePermissionRequest({ id: 'middle', tool: 'Edit', createdAt: '2026-10-30T12:05:00.000Z' }),
      makePermissionRequest({ id: 'oldest', tool: 'Read', createdAt: '2026-10-30T12:00:00.000Z' }),
      makePermissionRequest({ id: 'newest', tool: 'Grep', createdAt: '2026-10-30T12:10:00.000Z' }),
    ]
    render(<AuditList requests={requests} />)
    expect(rows().map((row) => /Grep|Edit|Read/.exec(row.textContent ?? '')?.[0])).toEqual(['Grep', 'Edit', 'Read'])
    expect(requests.map((r) => r.id)).toEqual(['middle', 'oldest', 'newest'])
  })

  it('shows kind, tool, state, who, client kind, informational device and latency from the answering entry', () => {
    render(
      <AuditList
        requests={[
          makeQuestionRequest({
            state: 'delivered',
            audit: [
              OPENED,
              { event: 'answered', at: '2026-10-30T12:00:20.000Z', actor: 'user', device: 'studio-laptop', latencyMs: 20_400, clientKind: 'interactive' },
              { event: 'delivered', at: '2026-10-30T12:00:21.000Z', actor: 'plugin', device: null, latencyMs: 900, clientKind: 'plugin' },
            ],
          }),
        ]}
      />,
    )
    const [row] = rows()
    expect(row).toHaveTextContent('question')
    expect(row).toHaveTextContent('AskUserQuestion')
    expect(row).toHaveTextContent('delivered')
    expect(row).toHaveTextContent('who you')
    expect(row).toHaveTextContent('client interactive')
    expect(row).toHaveTextContent('device (informational) studio-laptop')
    expect(row).toHaveTextContent('latency 20s')
  })

  it('takes the newest entry of a request nobody answered', () => {
    render(
      <AuditList
        requests={[
          makePermissionRequest({
            state: 'expired',
            audit: [OPENED, { event: 'expired', at: '2026-10-30T12:01:40.000Z', actor: 'system', device: null, latencyMs: null }],
          }),
        ]}
      />,
    )
    expect(rows()[0]).toHaveTextContent('permission')
    expect(rows()[0]).toHaveTextContent('expired')
    expect(rows()[0]).toHaveTextContent('who system')
  })

  it.each([
    ['pending', 'pending'],
    ['answered', 'sent'],
    ['delivered', 'delivered'],
    ['undelivered', 'not delivered'],
    ['terminal', 'answered in the terminal'],
    ['expired', 'expired'],
  ] as const)('names the state %s as %s', (state, label) => {
    render(<AuditList requests={[makePermissionRequest({ state, audit: [] })]} />)
    expect(rows()[0]).toHaveTextContent(label)
  })

  it('formats a latency under a second in milliseconds', () => {
    const answered: LiveRequestAuditEntry = { event: 'answered', at: OPENED.at, actor: 'user', device: null, latencyMs: 320 }
    render(<AuditList requests={[makePermissionRequest({ state: 'answered', audit: [OPENED, answered] })]} />)
    expect(rows()[0]).toHaveTextContent('latency 320 ms')
  })

  it('omits the client kind when absent and invents no device, latency or who', () => {
    render(<AuditList requests={[makePermissionRequest({ audit: [OPENED] })]} />)
    const text = rows()[0].textContent ?? ''
    expect(text).not.toContain('client')
    expect(text).not.toMatch(/undefined|null|NaN/)
    expect(text).toContain('who plugin')
    expect(text).toContain('latency —')
    expect(text).toContain('device (informational) —')
  })

  it('stays neutral for a request without audit entries and for a value outside the vocabulary', () => {
    const odd = { actor: 'robot', event: 'answered', at: OPENED.at, device: null, latencyMs: -5 } as unknown as LiveRequestAuditEntry
    render(
      <AuditList
        requests={[
          makePermissionRequest({ id: 'bare', tool: '', audit: [] }),
          makePermissionRequest({ id: 'odd', createdAt: '2026-10-30T11:00:00.000Z', state: 'future' as never, kind: 'future' as never, audit: [odd] }),
        ]}
      />,
    )
    const [bare, other] = rows().map((row) => row.textContent ?? '')
    expect(bare).toContain('who unknown')
    expect(bare).toContain('latency —')
    expect(bare).not.toMatch(/undefined|null|NaN/)
    expect(other).toContain('who unknown')
    expect(other).toContain('latency —')
    expect(other).not.toContain('future')
    expect(other).not.toMatch(/undefined|null|NaN/)
  })

  it('renders server text as cleaned plain text: no markup, link or title', () => {
    const device = '<img src=x onerror=alert(1)>\u202Elaptop'
    const clientKind = '<a href="https://evil.test">web</a>'
    render(
      <AuditList
        requests={[
          makePermissionRequest({
            tool: '<b>Ed\u200Bit</b>',
            audit: [{ event: 'answered', at: OPENED.at, actor: 'user', device, latencyMs: 10, clientKind }],
          }),
        ]}
      />,
    )
    const [row] = rows()
    expect(row.querySelector('img, a, b, svg')).toBeNull()
    expect(row.querySelector('[title]')).toBeNull()
    expect(row.textContent).not.toMatch(/[\u200B\u202E]/)
    expect(row).toHaveTextContent('<b>Ed it</b>')
    expect(row).toHaveTextContent('<a href=')
  })

  it('caps a long device name', () => {
    const device = 'd'.repeat(200)
    render(<AuditList requests={[makePermissionRequest({ audit: [{ ...OPENED, device }] })]} />)
    expect(rows()[0].textContent).not.toContain(device)
    expect(rows()[0].textContent).toContain(`${'d'.repeat(32)}…`)
  })

  it('shows metadata only: no question, option, phrase or decision text of a request', () => {
    render(
      <AuditList
        requests={[
          makeQuestionRequest({ id: 'q' }),
          makePermissionRequest({ id: 'p', phrase: 'Edit src/secret-plan.ts', decision: { summary: 'answered 2 questions' } }),
        ]}
      />,
    )
    const text = document.body.textContent ?? ''
    for (const hidden of ['Which scope', 'Scope', 'This slice', 'Unit', 'secret-plan', 'answered 2 questions']) {
      expect(text).not.toContain(hidden)
    }
  })

  it('shows the chosen option, its scope mark and the risk first on the details line (AC-09)', () => {
    render(
      <AuditList
        requests={[
          makePermissionRequest({
            id: 'a',
            risk: 'high',
            state: 'delivered',
            decision: { summary: 'allow', option: { id: 's', label: 'Yes, during this session', scope: 'session' } },
            audit: [{ event: 'answered', at: OPENED.at, actor: 'user', device: null, latencyMs: 10 }],
          }),
        ]}
      />,
    )
    const line = rows()[0].textContent ?? ''
    expect(line).toContain('Yes, during this session · this session · risk high · who you')
  })

  it.each([
    ['once', ''],
    ['session', ' · this session'],
    ['folder', ' · whole folder'],
    ['persistent', ' · persists'],
    ['something-new', ' · changes mode'],
  ])('writes the scope mark of %s as text', (scope, mark) => {
    render(
      <AuditList
        requests={[makePermissionRequest({ decision: { summary: 'allow', option: { id: 'o', label: 'Pick', scope } }, audit: [OPENED] })]}
      />,
    )
    expect(rows()[0].textContent).toContain(`Pick${mark} · risk normal`)
  })

  it('shows only the risk when no option was recorded, and never a message or a phrase', () => {
    render(<AuditList requests={[makePermissionRequest({ phrase: 'Edit src/secret-plan.ts', decision: { summary: 'deny' } })]} />)
    const text = rows()[0].textContent ?? ''
    expect(text).toContain('risk normal')
    expect(text).not.toContain('secret-plan')
    expect(text).not.toContain('deny')
  })

  it('writes the label as a plain capped text node', () => {
    render(
      <AuditList
        requests={[makePermissionRequest({ decision: { summary: null, option: { id: 'o', label: `<b>${'x'.repeat(200)}</b>`, scope: 'once' } } })]}
      />,
    )
    const [row] = rows()
    expect(row.querySelector('b, [title]')).toBeNull()
    expect(row.textContent).not.toContain('x'.repeat(100))
  })

  it('is read-only: a row holds no control', () => {
    render(<AuditList requests={[makePermissionRequest()]} />)
    const [row] = rows()
    expect(row.querySelector('button, a, input, select, textarea, [tabindex]')).toBeNull()
  })

  it('says so when the session has no requests', () => {
    render(<AuditList requests={[]} />)
    expect(screen.getByText('No requests in this session')).toBeInTheDocument()
    expect(screen.queryByRole('listitem')).toBeNull()
  })
})

describe('AuditList over the live request list (AC-06)', () => {
  const list = (requests: LiveRequestWire[]) => ({ data: { data: { requests } } }) as never
  const settle = () => act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS + 5))

  function Session() {
    return <AuditList requests={useLiveRequests(LIVE_RUN_UUID).requests} />
  }

  it('reads the answer from the refetched audit after the stream moves the row, not the opening entry', async () => {
    vi.useFakeTimers()
    const get = vi.mocked(api.get)
    get.mockReset()
    get.mockResolvedValueOnce(list([makePermissionRequest()]))
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <Session />
      </QueryClientProvider>,
    )
    await settle()
    expect(rows()[0]).toHaveTextContent('who plugin')

    get.mockResolvedValueOnce(
      list([
        makePermissionRequest({
          state: 'answered',
          phrase: null,
          nonce: undefined,
          hash: undefined,
          audit: [
            OPENED,
            { event: 'answered', at: '2026-10-30T12:00:20.000Z', actor: 'user', device: 'studio-laptop', latencyMs: 20_400 },
          ],
        }),
      ]),
    )
    act(() => sse.handlers.get('request')?.(makeLiveRequestChange('answered')))
    await settle()
    await settle()

    expect(rows()[0]).toHaveTextContent('sent')
    expect(rows()[0]).toHaveTextContent('who you')
    expect(rows()[0]).not.toHaveTextContent('who plugin')
    expect(rows()[0]).toHaveTextContent('device (informational) studio-laptop')
    expect(rows()[0]).toHaveTextContent('latency 20s')
  })
})

describe('AuditEntry (AC-06, AC-12)', () => {
  // NFR-03: the bottom sheet's `r` surface drops its text under 4.5:1 in nord, osakajade, solarizedlight and tokyonightday.
  it('stands on the p surface below md, the sticky header included', async () => {
    setViewport(false)
    const user = userEvent.setup()
    render(<AuditEntry requests={[makePermissionRequest()]} available />)
    await user.click(screen.getByRole('button', { name: 'Audit' }))
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveClass('bg-ay-p')
    expect(sheet).not.toHaveClass('bg-ay-r')
    expect(sheet.querySelector('.bg-ay-r')).toBeNull()
    expect(screen.getByText('Request audit').parentElement?.parentElement).toHaveClass('bg-ay-p')
  })

  it('renders nothing when the request list is not available', () => {
    const { container } = render(<AuditEntry requests={[makePermissionRequest()]} available={false} />)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it.each([
    ['the desktop drawer', true],
    ['the phone bottom sheet', false],
  ])('opens the list in %s only on request', async (_, wide) => {
    setViewport(wide)
    const user = userEvent.setup()
    render(<AuditEntry requests={[makePermissionRequest()]} available />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Audit' }))
    const panel = await screen.findByRole('dialog', { name: 'Request audit' })
    expect(within(panel).getAllByRole('listitem')).toHaveLength(1)
    expect(within(panel).getByText(/informational and not verified/)).toBeInTheDocument()
  })

  it('closes from its visible Close control', async () => {
    setViewport(true)
    const user = userEvent.setup()
    render(<AuditEntry requests={[]} available />)
    await user.click(screen.getByRole('button', { name: 'Audit' }))
    const panel = await screen.findByRole('dialog', { name: 'Request audit' })
    expect(within(panel).getByText('No requests in this session')).toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
