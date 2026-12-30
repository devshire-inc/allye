import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/organization.service', () => ({
  organizationService: {
    getSettings: vi.fn().mockResolvedValue({}),
    updateSettings: vi.fn().mockResolvedValue({}),
    getTenant: vi.fn().mockResolvedValue({}),
    updateTenant: vi.fn().mockResolvedValue({}),
    updateMfa: vi.fn().mockResolvedValue({}),
    getUsage: vi.fn(),
  },
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('@/lib/http-errors', () => ({
  extractApiErrorMessage: vi.fn().mockReturnValue('API Error'),
}))

import { organizationService } from '@/services/organization.service'
import { toast } from 'sonner'
import {
  useOrganizationSettings,
  useUpdateOrganizationSettings,
  useOrganizationTenant,
  useUpdateOrganizationTenant,
  useUpdateOrganizationMfa,
  useOrganizationUsage,
} from '@/hooks/use-organization'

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

describe('use-organization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useOrganizationSettings', () => {
    it('fetches organization settings', async () => {
      const mockSettings = { cascade_status_move: true }
      vi.mocked(organizationService.getSettings).mockResolvedValueOnce(mockSettings as unknown as Awaited<ReturnType<typeof organizationService.getSettings>>)

      const { result } = renderHook(() => useOrganizationSettings(), {
        wrapper: createWrapper(),
      })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(organizationService.getSettings).toHaveBeenCalled()
      expect(result.current.data).toEqual(mockSettings)
    })
  })

  describe('useUpdateOrganizationSettings', () => {
    it('calls service and shows success toast', async () => {
      const updated = { cascade_status_move: false }
      vi.mocked(organizationService.updateSettings).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof organizationService.updateSettings>>)

      const { result } = renderHook(() => useUpdateOrganizationSettings(), {
        wrapper: createWrapper(),
      })

      await act(async () => {
        await result.current.mutateAsync({ cascade_status_move: false })
      })

      expect(organizationService.updateSettings).toHaveBeenCalledWith({
        cascade_status_move: false,
      })
      expect(toast.success).toHaveBeenCalledWith('Settings updated successfully')
    })

    it('shows error toast on failure', async () => {
      vi.mocked(organizationService.updateSettings).mockRejectedValueOnce(
        new Error('Server error')
      )

      const { result } = renderHook(() => useUpdateOrganizationSettings(), {
        wrapper: createWrapper(),
      })

      await act(async () => {
        try {
          await result.current.mutateAsync({ cascade_status_move: false })
        } catch {
          // expected
        }
      })

      expect(toast.error).toHaveBeenCalledWith('API Error')
    })
  })

  describe('useOrganizationTenant', () => {
    it('fetches tenant data', async () => {
      const mockTenant = { id: '1', name: 'Org' }
      vi.mocked(organizationService.getTenant).mockResolvedValueOnce(mockTenant as unknown as Awaited<ReturnType<typeof organizationService.getTenant>>)

      const { result } = renderHook(() => useOrganizationTenant(), {
        wrapper: createWrapper(),
      })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(organizationService.getTenant).toHaveBeenCalled()
      expect(result.current.data).toEqual(mockTenant)
    })
  })

  describe('useUpdateOrganizationTenant', () => {
    it('calls service and shows success toast', async () => {
      const updated = { id: '1', name: 'Updated Org' }
      vi.mocked(organizationService.updateTenant).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof organizationService.updateTenant>>)

      const { result } = renderHook(() => useUpdateOrganizationTenant(), {
        wrapper: createWrapper(),
      })

      await act(async () => {
        await result.current.mutateAsync({ name: 'Updated Org' })
      })

      expect(organizationService.updateTenant).toHaveBeenCalledWith({ name: 'Updated Org' })
      expect(toast.success).toHaveBeenCalledWith('Organization info updated')
    })
  })

  describe('useUpdateOrganizationMfa', () => {
    it('calls service and shows success toast', async () => {
      const updated = { mfa_required: true }
      vi.mocked(organizationService.updateMfa).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof organizationService.updateMfa>>)

      const { result } = renderHook(() => useUpdateOrganizationMfa(), {
        wrapper: createWrapper(),
      })

      await act(async () => {
        await result.current.mutateAsync({ mfa_required: true })
      })

      expect(organizationService.updateMfa).toHaveBeenCalledWith({ mfa_required: true })
      expect(toast.success).toHaveBeenCalledWith('MFA settings updated')
    })
  })

  describe('useOrganizationUsage (ALY-343.2)', () => {
    it('asks once, reports a failure without retrying, and reads again when opened again', async () => {
      vi.mocked(organizationService.getUsage).mockRejectedValue(new Error('down'))
      const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } })
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )

      const first = renderHook(() => useOrganizationUsage(), { wrapper })
      await waitFor(() => expect(first.result.current.isError).toBe(true))
      expect(organizationService.getUsage).toHaveBeenCalledTimes(1)
      first.unmount()

      const usage = { plan: { name: 'Free', type: 'free' }, limits: [] }
      vi.mocked(organizationService.getUsage).mockResolvedValue(usage)
      const second = renderHook(() => useOrganizationUsage(), { wrapper })
      await waitFor(() => expect(second.result.current.data).toEqual(usage))
      second.unmount()

      renderHook(() => useOrganizationUsage(), { wrapper })
      await waitFor(() => expect(organizationService.getUsage).toHaveBeenCalledTimes(3))
    })
  })
})
