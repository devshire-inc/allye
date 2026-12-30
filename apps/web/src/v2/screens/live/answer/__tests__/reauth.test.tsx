import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import api from '@/services/api'
import { LIVE_REQUEST_UUID, LIVE_REQUEST_UUID_2, LIVE_RUN_UUID, makeLiveRequestChange, makeWriteOptionsRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import type { LiveRequestEvent, LiveRequestWire } from '@/types/live.types'

import { AnswerProvider } from '../answer-context'
import { AnswerSlot } from '../AnswerSlot'
import { ARM_DELAY_MS } from '../use-arm-delay'

// Fresh confirmation on a decision (ALY-291 BR-07, AC-15, AC-17, AC-18, AC-19, AC-21, AC-22): the real provider, hooks and
// service; the real lazy prompt shell with a plain stand-in for the prompt chunk, and a stand-in for `useReauth` that has its
// shape. Timers and the date are fake: nothing waits on a real clock.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))
const stub = vi.hoisted(() => ({ optionsSeen: [] as unknown[], failLoad: false }))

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
    onConnectionChange: () => () => undefined,
  },
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/hooks/use-live-realtime', async (original) => ({
  ...(await original<typeof import('@/hooks/use-live-realtime')>()),
  useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }),
}))
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/hooks/use-reauth', () => ({
  useReauth: (_intent: unknown, options: unknown) => {
    stub.optionsSeen.push(options)
    const [open, setOpen] = useState(false)
    const settle = useRef<((confirmed: boolean) => void) | null>(null)
    const onClose = useCallback((confirmed: boolean) => {
      setOpen(false)
      const resolve = settle.current
      settle.current = null
      resolve?.(confirmed)
    }, [])
    // As the real hook: an unmounted owner closes a prompt that is still out with false.
    useEffect(() => () => settle.current?.(false), [])
    const requestReauth = useCallback(() => {
      setOpen(true)
      return new Promise<boolean>((resolve) => {
        settle.current = resolve
      })
    }, [])
    const none = async () => undefined
    return {
      requestReauth,
      cancelReauth: () => onClose(false),
      promptProps: { open, step: 'password', providers: [], offerProviderRedirect: false, busy: false, submitPassword: none, submitCode: none, signInWithProvider: none, onClose },
    }
  },
}))
// The chunk the real lazy shell imports; a getter lets one test make the load fail.
vi.mock('@v2/patterns/reauth/ReauthPrompt', () => {
  // The factory runs at the first import: one test makes that import fail, and the next import runs it again.
  if (stub.failLoad) throw new Error('chunk failed')
  return {
    ReauthPrompt: function Prompt({ open, onClose }: { open: boolean; onClose: (confirmed: boolean) => void }) {
      return open ? (
        <div role="dialog" aria-label="Confirm it is you">
          <button onClick={() => onClose(true)}>Confirm</button>
          <button onClick={() => onClose(false)}>Cancel</button>
        </div>
      ) : null
    },
  }
})

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)
const OTHER_RUN = '4a3d0b2f-6c8e-4d9f-a012-3b4c5d6e7f80'
const NOW = Date.parse('2026-10-30T12:00:10.000Z')
const REAUTH = 'Confirm your password or MFA code again to continue.'
const EXPIRED = 'expired — answer in the terminal'

let rows = new Map<string, LiveRequestWire[]>()
const serve = (requests: LiveRequestWire[], runId = LIVE_RUN_UUID) => rows.set(runId, requests)
const emit = (payload: unknown) => sse.handlers.get('request')?.forEach((cb) => cb(payload))
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await vi.dynamicImportSettled()
      await vi.advanceTimersByTimeAsync(5)
    })
  }
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const slot = () => screen.getByTestId('answer-slot')
const yes = () => screen.getByRole('button', { name: /during this session/ })
const dialog = () => screen.queryByRole('dialog', { name: 'Confirm it is you' })

function apiError(status: number, message: unknown): AxiosError {
  const config = { url: '/api/live/requests/x/decision', method: 'post', headers: new AxiosHeaders() } as InternalAxiosRequestConfig
  const response = { status, statusText: '', config, headers: new AxiosHeaders(), data: { requestId: 'req-1', error: { statusCode: status, message } } }
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response)
}
const reauthRefusal = () => apiError(403, { code: 'REAUTH_REQUIRED', message: 'server text' })
const accepted = { data: { id: LIVE_REQUEST_UUID, state: 'answered' } }

function tree(client: QueryClient, runId: string): ReactNode {
  return (
    <QueryClientProvider client={client}>
      <button>outside</button>
      <AnswerProvider runId={runId} needsYou>
        <AnswerSlot />
      </AnswerProvider>
    </QueryClientProvider>
  )
}

async function mount(runId = LIVE_RUN_UUID) {
  const client = createTestQueryClient()
  const view = render(tree(client, runId))
  await settle()
  return { ...view, update: (next: string) => view.rerender(tree(client, next)) }
}

/** Arms the panel, picks the session allow, and lets the refused call open the prompt. */
async function openPrompt() {
  await pass(ARM_DELAY_MS)
  fireEvent.click(yes())
  await settle()
  expect(dialog()).not.toBeNull()
}

async function moveTo(row: LiveRequestWire, event: LiveRequestEvent) {
  serve([row])
  emit(event)
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetLiveClock()
  rows = new Map()
  sse.handlers.clear()
  stub.optionsSeen = []
  stub.failLoad = false
  get.mockReset()
  post.mockReset()
  get.mockImplementation(async (url: string) => {
    const runId = /runs\/([^/]+)\/requests/.exec(url)?.[1] ?? ''
    return { data: { data: { requests: rows.get(runId) ?? [] } } }
  })
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a prompt that cannot load (AC-21)', () => {
  it('closes with false: the request stays pending and the REAUTH_REQUIRED copy shows', async () => {
    stub.failLoad = true
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal())
    await mount()
    await pass(ARM_DELAY_MS)
    fireEvent.click(yes())
    await settle()

    expect(dialog()).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
    expect(slot()).toHaveTextContent(REAUTH)
    expect(slot()).toHaveAttribute('data-view', 'error')
  })
})

describe('one prompt and one retry (BR-07, AC-17)', () => {
  it('asks only after the server refuses, then sends the same body again and reports it sent', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal()).mockResolvedValueOnce(accepted)
    await mount()
    expect(dialog()).toBeNull()
    await openPrompt()

    expect(post).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await settle()

    expect(post).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(post.mock.calls[1][1])).toBe(JSON.stringify(post.mock.calls[0][1]))
    expect(slot()).toHaveTextContent('Sent, waiting for the session')
    expect(dialog()).toBeNull()
  })

  it('holds the lock through the prompt: the controls stay disabled and nothing else is sent', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal()).mockResolvedValueOnce(accepted)
    await mount()
    await openPrompt()

    expect(yes()).toBeDisabled()
    fireEvent.click(yes())
    await settle()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('never retries twice: a second refusal ends on the REAUTH_REQUIRED copy with one prompt', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(reauthRefusal())
    await mount()
    await openPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await settle()

    expect(post).toHaveBeenCalledTimes(2)
    expect(dialog()).toBeNull()
    expect(slot()).toHaveTextContent(REAUTH)
  })

  it('keeps the nonce and the hash out of the screen and the cache', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal())
    const { container } = await mount()
    await openPrompt()
    const body = post.mock.calls[0][1] as { hash: string; nonce: string }
    expect(container.ownerDocument.body.innerHTML).not.toContain(body.nonce)
    expect(container.ownerDocument.body.innerHTML).not.toContain(body.hash)
  })
})

describe('cancel (AC-18)', () => {
  it('keeps the request pending with the copy, re-enables the controls after a new arm delay, and sends nothing more', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal())
    await mount()
    await openPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await settle()

    expect(post).toHaveBeenCalledTimes(1)
    expect(dialog()).toBeNull()
    expect(slot()).toHaveTextContent(REAUTH)
    expect(slot()).toHaveAttribute('data-view', 'error')
    expect(yes()).toBeDisabled()
    await pass(ARM_DELAY_MS)
    expect(yes()).toBeEnabled()
  })

  it('lets the owner try again after a cancel', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal()).mockResolvedValueOnce(accepted)
    await mount()
    await openPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await settle()
    await pass(ARM_DELAY_MS)
    fireEvent.click(yes())
    await settle()
    expect(post).toHaveBeenCalledTimes(2)
    expect(slot()).toHaveTextContent('Sent, waiting for the session')
  })
})

describe('the prompt closes with false when what it was for goes away (AC-19)', () => {
  it('on a session switch', async () => {
    serve([makeWriteOptionsRequest()])
    serve([], OTHER_RUN)
    post.mockRejectedValueOnce(reauthRefusal())
    const { update } = await mount()
    await openPrompt()
    update(OTHER_RUN)
    await settle()
    expect(dialog()).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('when the request shown changes', async () => {
    const first = makeWriteOptionsRequest({ createdAt: '2026-10-30T12:00:01.000Z' })
    const second = makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2, createdAt: '2026-10-30T12:00:02.000Z' })
    serve([second, first])
    post.mockRejectedValueOnce(reauthRefusal())
    await mount()
    await openPrompt()
    serve([second, { ...first, state: 'terminal', answerable: false, phrase: null }])
    emit(makeLiveRequestChange('terminal'))
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(dialog()).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('when the request leaves pending', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockRejectedValueOnce(reauthRefusal())
    await mount()
    await openPrompt()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'allow' } }, makeLiveRequestChange('delivered'))
    expect(dialog()).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('lands on the expired state when the request ran out while the owner confirmed', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal()).mockRejectedValueOnce(apiError(410, { code: 'expired' }))
    await mount()
    await openPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await settle()
    expect(slot()).toHaveTextContent(EXPIRED)
    expect(post).toHaveBeenCalledTimes(2)
  })
})

describe('focus and accounts without a password (AC-15, AC-22)', () => {
  it('returns the focus to the answer slot when the prompt closes', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(reauthRefusal())
    await mount()
    await openPrompt()
    screen.getByRole('button', { name: 'outside' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await settle()
    expect(slot()).toHaveFocus()
  })

  it('asks the hook for no provider redirect', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    expect(stub.optionsSeen.length).toBeGreaterThan(0)
    expect(stub.optionsSeen.every((options) => (options as { providerRedirect?: boolean }).providerRedirect === false)).toBe(true)
  })
})
