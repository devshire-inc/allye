/**
 * AC-14: a v2 todo mutation refetches the v2 view and counts under the ["todos"] prefix.
 */
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getView: vi.fn(),
  getCounts: vi.fn(),
  updateTodo: vi.fn(),
  updateTodoStatus: vi.fn(),
}))

vi.mock('@/services/todo.service', () => ({ todoService: mocks }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ user: { id: 'user-a' } }) }))

import { useCompleteTodo } from '../use-todo-mutations'
import { useTodoCounts, useTodoView } from '../use-todo-queries'

function item(id: string, title: string) {
  return { id, user_id: 'user-a', title, content: '', status: 'pending', priority: 'medium', tags: [], scheduled_for: null, closed_at: null }
}
const counts = (v: string) => ({ today: { total: 0, overdue: 0, now: 0, later: 0, closed_today: null }, upcoming: 0, someday: 1, logbook: 0, version: v })

let client: QueryClient
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function mountAll() {
  return renderHook(
    () => ({ view: useTodoView('someday'), counts: useTodoCounts(), complete: useCompleteTodo() }),
    { wrapper },
  )
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } })
  for (const m of Object.values(mocks)) m.mockReset()
  mocks.getView.mockResolvedValue({ items: [item('s1', 'v2 s1')], next_cursor: null })
  mocks.getCounts.mockResolvedValue(counts('v1'))
})

describe('v2 todo hooks in one QueryClient', () => {
  it('a v2 mutation settles by refetching the v2 data', async () => {
    const { result } = mountAll()
    await waitFor(() => expect(result.current.view.items).toHaveLength(1))
    await waitFor(() => expect(result.current.counts.counts).toBeDefined())
    const calls = { view: mocks.getView.mock.calls.length, counts: mocks.getCounts.mock.calls.length }
    mocks.updateTodoStatus.mockResolvedValue(item('s1', 'done'))
    await act(async () => { await result.current.complete.mutateAsync('s1') })
    await waitFor(() => {
      expect(mocks.getView.mock.calls.length).toBeGreaterThan(calls.view)
      expect(mocks.getCounts.mock.calls.length).toBeGreaterThan(calls.counts)
    })
  })
})
