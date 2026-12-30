import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/api-catalog.service', () => ({
  apiCatalogService: {
    list: vi.fn().mockResolvedValue([]),
    getBySlug: vi.fn().mockResolvedValue(null),
    getOpenApiSpec: vi.fn().mockResolvedValue(null),
    getVersions: vi.fn().mockResolvedValue([]),
    getEnvironments: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({ id: '1' }),
    delete: vi.fn().mockResolvedValue(undefined),
    bulkDelete: vi.fn().mockResolvedValue(undefined),
    bulkUpdateStatus: vi.fn().mockResolvedValue(undefined),
    activateVersion: vi.fn().mockResolvedValue(undefined),
    importFromFile: vi.fn().mockResolvedValue({ id: '1' }),
    importFromUrl: vi.fn().mockResolvedValue({ id: '1' }),
  },
}))

import { apiCatalogService } from '@/services/api-catalog.service'
import { queryKeys } from '@/lib/query-keys'
import {
  useApiCatalog,
  useApiCatalogBySlug,
  useOpenApiSpec,
  useApiVersions,
  useApiEnvironments,
  useUpdateApiCatalog,
  useDeleteApiCatalog,
  useBulkDeleteApiCatalog,
  useBulkUpdateStatus,
  useActivateVersion,
  useImportFromFile,
  useImportFromUrl,
} from '@/hooks/use-api-catalog'

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('use-api-catalog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useApiCatalog', () => {
    it('fetches api catalog list', async () => {
      const apis = [{ id: '1', name: 'API A' }]
      vi.mocked(apiCatalogService.list).mockResolvedValueOnce(apis as unknown as Awaited<ReturnType<typeof apiCatalogService.list>>)

      const { result } = renderHook(() => useApiCatalog(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(apiCatalogService.list).toHaveBeenCalledWith({})
      expect(result.current.data).toEqual(apis)
    })

    it('passes filters to service', async () => {
      vi.mocked(apiCatalogService.list).mockResolvedValueOnce([] as unknown as Awaited<ReturnType<typeof apiCatalogService.list>>)

      const filters = { status: ['published' as const] }
      renderHook(() => useApiCatalog(filters), { wrapper: createWrapper() })

      await waitFor(() => expect(apiCatalogService.list).toHaveBeenCalledWith(filters))
    })

    // ALY-156 D-09: the list screens send `team_id`; the key follows the request.
    it('sends team_id and keys the list by it; a team change re-queries with the new team', async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )
      const { rerender } = renderHook(({ teamId }) => useApiCatalog({ team_id: teamId }), {
        wrapper,
        initialProps: { teamId: 'team-a' },
      })

      await waitFor(() => expect(apiCatalogService.list).toHaveBeenCalledWith({ team_id: 'team-a' }))
      expect(queryClient.getQueryCache().find({ queryKey: queryKeys.apiCatalog.list({ team_id: 'team-a' }), exact: true })).toBeDefined()

      rerender({ teamId: 'team-b' })
      await waitFor(() => expect(apiCatalogService.list).toHaveBeenLastCalledWith({ team_id: 'team-b' }))
      expect(queryClient.getQueryCache().find({ queryKey: queryKeys.apiCatalog.list({ team_id: 'team-b' }), exact: true })).toBeDefined()
    })

    it('sends nothing while disabled', async () => {
      const { result } = renderHook(() => useApiCatalog({ team_id: 'team-a' }, { enabled: false }), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(apiCatalogService.list).not.toHaveBeenCalled()
      expect(result.current.isLoading).toBe(false)
    })
  })

  describe('useApiCatalogBySlug', () => {
    it('fetches by slug', async () => {
      const api = { id: '1', slug: 'users-api' }
      vi.mocked(apiCatalogService.getBySlug).mockResolvedValueOnce(api as unknown as Awaited<ReturnType<typeof apiCatalogService.getBySlug>>)

      const { result } = renderHook(() => useApiCatalogBySlug('users-api'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(apiCatalogService.getBySlug).toHaveBeenCalledWith('users-api')
      expect(result.current.data).toEqual(api)
    })

    it('does not fetch when slug is undefined', async () => {
      renderHook(() => useApiCatalogBySlug(undefined), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(apiCatalogService.getBySlug).not.toHaveBeenCalled()
    })
  })

  describe('useOpenApiSpec', () => {
    it('fetches OpenAPI spec', async () => {
      const spec = { openapi: '3.0.0', paths: {} }
      vi.mocked(apiCatalogService.getOpenApiSpec).mockResolvedValueOnce(spec)

      const { result } = renderHook(() => useOpenApiSpec('api-1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(apiCatalogService.getOpenApiSpec).toHaveBeenCalledWith('api-1', undefined)
      expect(result.current.data).toEqual(spec)
    })

    it('does not fetch when slugOrId is undefined', async () => {
      renderHook(() => useOpenApiSpec(undefined), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(apiCatalogService.getOpenApiSpec).not.toHaveBeenCalled()
    })
  })

  describe('useApiVersions', () => {
    it('fetches versions for an API', async () => {
      const versions = [{ id: 'v1', version: '1.0.0' }]
      vi.mocked(apiCatalogService.getVersions).mockResolvedValueOnce(versions as unknown as Awaited<ReturnType<typeof apiCatalogService.getVersions>>)

      const { result } = renderHook(() => useApiVersions('api-1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(apiCatalogService.getVersions).toHaveBeenCalledWith('api-1')
      expect(result.current.data).toEqual(versions)
    })

    it('does not fetch when slugOrId is undefined', async () => {
      renderHook(() => useApiVersions(undefined), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(apiCatalogService.getVersions).not.toHaveBeenCalled()
    })
  })

  describe('useApiEnvironments', () => {
    it('fetches environments for an API', async () => {
      const envs = [{ id: 'e1', name: 'production' }]
      vi.mocked(apiCatalogService.getEnvironments).mockResolvedValueOnce(envs as unknown as Awaited<ReturnType<typeof apiCatalogService.getEnvironments>>)

      const { result } = renderHook(() => useApiEnvironments('api-1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(apiCatalogService.getEnvironments).toHaveBeenCalledWith('api-1')
    })
  })

  describe('useUpdateApiCatalog', () => {
    it('updates an API catalog entry', async () => {
      const updated = { id: '1', name: 'Updated API' }
      vi.mocked(apiCatalogService.update).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof apiCatalogService.update>>)

      const { result } = renderHook(() => useUpdateApiCatalog(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ id: '1', data: { title: 'Updated API' } })
      })

      expect(apiCatalogService.update).toHaveBeenCalledWith('1', { title: 'Updated API' })
    })
  })

  describe('useDeleteApiCatalog', () => {
    it('deletes an API catalog entry', async () => {
      vi.mocked(apiCatalogService.delete).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useDeleteApiCatalog(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('1')
      })

      expect(apiCatalogService.delete).toHaveBeenCalledWith('1')
    })
  })

  describe('useBulkDeleteApiCatalog', () => {
    it('deletes multiple API catalog entries', async () => {
      vi.mocked(apiCatalogService.bulkDelete).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useBulkDeleteApiCatalog(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync(['1', '2', '3'])
      })

      expect(apiCatalogService.bulkDelete).toHaveBeenCalledWith(['1', '2', '3'])
    })
  })

  describe('useBulkUpdateStatus', () => {
    it('bulk updates API lifecycle status', async () => {
      vi.mocked(apiCatalogService.bulkUpdateStatus).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useBulkUpdateStatus(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ ids: ['1', '2'], status: 'deprecated' })
      })

      expect(apiCatalogService.bulkUpdateStatus).toHaveBeenCalledWith(['1', '2'], 'deprecated')
    })
  })

  describe('useActivateVersion', () => {
    it('activates a specific version', async () => {
      vi.mocked(apiCatalogService.activateVersion).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useActivateVersion(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ specId: 'spec-1', versionId: 'v2' })
      })

      expect(apiCatalogService.activateVersion).toHaveBeenCalledWith('spec-1', 'v2')
    })
  })

  describe('useImportFromFile', () => {
    it('imports API from file', async () => {
      vi.mocked(apiCatalogService.importFromFile).mockResolvedValueOnce({ id: 'new' } as unknown as Awaited<ReturnType<typeof apiCatalogService.importFromFile>>)

      const { result } = renderHook(() => useImportFromFile(), { wrapper: createWrapper() })

      const formData = new FormData()
      await act(async () => {
        await result.current.mutateAsync(formData)
      })

      expect(apiCatalogService.importFromFile).toHaveBeenCalledWith(formData)
    })
  })

  describe('useImportFromUrl', () => {
    it('imports API from URL', async () => {
      vi.mocked(apiCatalogService.importFromUrl).mockResolvedValueOnce({ id: 'new' } as unknown as Awaited<ReturnType<typeof apiCatalogService.importFromUrl>>)

      const { result } = renderHook(() => useImportFromUrl(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ url: 'https://example.com/openapi.json' })
      })

      expect(apiCatalogService.importFromUrl).toHaveBeenCalledWith({ url: 'https://example.com/openapi.json' })
    })
  })
})
