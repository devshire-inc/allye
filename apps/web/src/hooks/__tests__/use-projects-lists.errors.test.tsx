import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockProjectService = { list: vi.fn(), listApps: vi.fn() }
const mockSpecService = { list: vi.fn() }
const mockTaskService = { list: vi.fn() }
const mockEpicService = { list: vi.fn() }
vi.mock('@/services/project.service', () => ({ projectService: mockProjectService }))
vi.mock('@/services/spec.service', () => ({ specService: mockSpecService }))
vi.mock('@/services/task.service', () => ({ taskService: mockTaskService }))
vi.mock('@/services/epic.service', () => ({ epicService: mockEpicService }))

const { useProjects, useProjectApps } = await import('@/hooks/use-projects')
const { useSpecs } = await import('@/hooks/use-specs')
const { useTasks } = await import('@/hooks/use-tasks')
const { useEpics } = await import('@/hooks/use-epics')

function wrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

beforeEach(() => vi.clearAllMocks())

describe('list hooks expose a rejected load as the query error', () => {
  const error = new Error('boom')

  it.each<[string, () => { isError: boolean; error: unknown; data: unknown }, ReturnType<typeof vi.fn>]>([
    ['useProjects', () => useProjects(), mockProjectService.list],
    ['useProjectApps', () => useProjectApps('ALY'), mockProjectService.listApps],
    ['useSpecs', () => useSpecs({ project_id: 'p1' }), mockSpecService.list],
    ['useTasks', () => useTasks({ project_id: 'p1' }), mockTaskService.list],
    ['useEpics', () => useEpics('ALY'), mockEpicService.list],
  ])('%s', async (_name, useHook, serviceFn) => {
    serviceFn.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useHook(), { wrapper: wrapper() })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(error)
    expect(result.current.data).toBeUndefined()
  })
})
