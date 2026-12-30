import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import api from '@/services/api'
import { LIVE_REQUEST_UUID, LIVE_RUN_UUID, makePermissionRequest, makeQuestionRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import { makeLiveRun, makeLiveSpec } from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRequestWire } from '@/types/live.types'

import { AnswerProvider } from '../answer/answer-context'
import { CaptainCard } from '../components/CaptainCard'
import { Timeline } from '../components/Timeline'
import { useFollow } from '../hooks/use-follow'
import { clarityOf } from '../model/clarity'
import { mergeTimeline } from '../model/timeline'
import { treeClarity } from '../model/clarity-tree'
import type { TreeModel } from '../model/tree'

// ALY-286.11: a session that needs you must give the Captain card a way to the answer. The card never hosts the form and never
// submits: an answerable request raises an "Answer" control that pauses follow and brings the row's slot into view (the one
// AnswerSlot, with its owner gate, its 600 ms arm delay and no default button); no answerable request says "answer in the
// terminal". The real provider, hooks and model run; only the network is faked.

vi.mock('@/lib/sse-service', () => ({ sseService: { on: () => undefined, off: () => undefined, isConnected: () => true, onConnectionChange: () => () => undefined } }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)
const NOW = Date.parse('2026-10-30T12:00:10.000Z')
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))

let rows: LiveRequestWire[] = []

const clarity = () =>
  clarityOf({ tasks: [{ key: 'ALY-9.2', title: 'Second thing', status: 'in_progress' }], steps: [], mode: 'mission', watcherPassed: false, reopenedAfterWatcher: false, pr: null, state: 'waiting_input', trail: null, texts: false })

function Card({ needsYou, compact, onAnswer }: { needsYou: boolean; compact: boolean; onAnswer: () => void }) {
  const pinnedRef = useRef<HTMLDivElement | null>(null)
  return <CaptainCard runId={LIVE_RUN_UUID} clarity={clarity()} compact={compact} motion={false} pinnedRef={pinnedRef} needsYou={needsYou} onAnswer={onAnswer} />
}

async function mount({ needsYou = true, compact = false } = {}) {
  const onAnswer = vi.fn()
  const client = createTestQueryClient()
  const view = render(
    <QueryClientProvider client={client}>
      <AnswerProvider runId={LIVE_RUN_UUID} needsYou={needsYou}>
        <Card needsYou={needsYou} compact={compact} onAnswer={onAnswer} />
      </AnswerProvider>
    </QueryClientProvider>,
  )
  await settle()
  return { ...view, onAnswer }
}

const region = () => screen.getByRole('region', { name: 'Commander' })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetLiveClock()
  rows = []
  get.mockReset()
  post.mockReset()
  get.mockImplementation(async () => ({ data: { data: { requests: rows } } }))
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each([
  ['desktop', false],
  ['phone', true],
])('Captain card answer control, %s', (_name, compact) => {
  it('an answerable request gives an Answer control that only calls onAnswer: no form, no submit', async () => {
    rows = [makeQuestionRequest()]
    const { onAnswer } = await mount({ compact })
    const control = within(region()).getByRole('button', { name: 'Answer' })
    expect(within(region()).queryByTestId('answer-slot')).toBeNull()
    expect(within(region()).queryByText('answer in the terminal')).toBeNull()
    fireEvent.click(control)
    expect(onAnswer).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(post).not.toHaveBeenCalled()
  })

  it('a session that needs you with no request says "answer in the terminal" and has no control', async () => {
    const { onAnswer } = await mount({ compact })
    expect(within(region()).getByText('answer in the terminal')).toBeInTheDocument()
    expect(within(region()).queryByRole('button', { name: 'Answer' })).toBeNull()
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('a request that is not answerable says "answer in the terminal"', async () => {
    rows = [makePermissionRequest({ answerable: false })]
    await mount({ compact })
    expect(within(region()).getByText('answer in the terminal')).toBeInTheDocument()
    expect(within(region()).queryByRole('button', { name: 'Answer' })).toBeNull()
  })

  it('a session that does not need you shows neither', async () => {
    rows = [makePermissionRequest()]
    await mount({ needsYou: false, compact })
    expect(within(region()).queryByRole('button', { name: 'Answer' })).toBeNull()
    expect(within(region()).queryByText('answer in the terminal')).toBeNull()
  })
})

describe('useFollow.showAnswer', () => {
  const MODEL = { nodes: [], rootRows: [] } as unknown as TreeModel

  it('stops following and brings the answer row into view, focusing its slot without any click', () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    const { result } = renderHook(() => {
      const pinnedRef = useRef<HTMLDivElement | null>(null)
      return useFollow({ runId: 'r', model: MODEL, pinnedRef })
    })
    const list = document.createElement('div')
    list.innerHTML = '<ul><li data-answer-row=""><div data-testid="answer-slot" tabindex="-1"></div></li></ul>'
    document.body.append(list)
    ;(result.current.listRef as { current: HTMLDivElement | null }).current = list
    expect(result.current.following).toBe(true)
    act(() => result.current.showAnswer())
    expect(result.current.following).toBe(false)
    expect(scrolled).toHaveBeenCalled()
    expect(document.activeElement).toBe(list.querySelector('[data-testid="answer-slot"]'))
    list.remove()
  })

  it('still pauses when no answer row is mounted', () => {
    const { result } = renderHook(() => useFollow({ runId: 'r', model: MODEL }))
    act(() => result.current.showAnswer())
    expect(result.current.following).toBe(false)
  })
})

describe('through the real Timeline', () => {
  const task = (key: string, title: string, position: number) => ({ key, title, status: 'in_progress' as const, blocked: false, position, dependsOn: [] })

  function timeline(compact: boolean) {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', state: 'waiting_input', binding: { epic: null, spec: { key: 'ALY-9', title: 'Nine' }, taskKey: null, source: 'launch' } })
    const specs = [makeLiveSpec({ key: 'ALY-9', tasks: [task('ALY-9.1', 'First thing', 0), task('ALY-9.2', 'Second thing', 1)] })]
    const page: LiveEventsPage = { events: [], nextBefore: null, steps: [], runTrail: null }
    const entries = mergeTimeline({ pages: [page], tail: [], run })
    const events: UseLiveRunEventsResult = { pages: [page], tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null, fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn() }
    return (
      <QueryClientProvider client={createTestQueryClient()}>
        <AnswerProvider runId={LIVE_RUN_UUID} needsYou>
          <Timeline run={run} entries={entries} events={events} specs={specs} compact={compact} reducedMotion={false} onOpenKey={vi.fn()} clarity={treeClarity({ run, entries, specs, pages: [page], detailedLive: true })} />
        </AnswerProvider>
      </QueryClientProvider>
    )
  }

  it.each([false, true])('the card of a waiting_input mission run wires needsYou and onAnswer: Answer pauses follow (compact %s)', async (compact) => {
    rows = [makeQuestionRequest()]
    render(timeline(compact))
    await settle()
    expect(screen.queryByText(/jump to/)).toBeNull()
    fireEvent.click(within(region()).getByRole('button', { name: 'Answer' }))
    expect(screen.getByText(/jump to/)).toBeInTheDocument()
    expect(post).not.toHaveBeenCalled()
  })

  it('without a request the Timeline card says "answer in the terminal"', async () => {
    render(timeline(false))
    await settle()
    expect(within(region()).getByText('answer in the terminal')).toBeInTheDocument()
  })
})

void LIVE_REQUEST_UUID
