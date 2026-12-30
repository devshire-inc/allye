import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { organizationService } from '@/services/organization.service'
import { queryKeys } from '@/lib/query-keys'
import { extractApiErrorMessage } from '@/lib/http-errors'

/** Plan and amounts used (ALY-343): read again each time it mounts; a failure waits for the user's Retry. */
export function useOrganizationUsage() {
  return useQuery({
    queryKey: queryKeys.organization.usage(),
    queryFn: () => organizationService.getUsage(),
    staleTime: 0,
    retry: false,
  })
}

export function useOrganizationSettings() {
  return useQuery({
    queryKey: queryKeys.organization.settings(),
    queryFn: () => organizationService.getSettings(),
  })
}

export function useUpdateOrganizationSettings() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: { cascade_status_move?: boolean }) =>
      organizationService.updateSettings(data),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.organization.settings(), updated)
      toast.success('Settings updated successfully')
    },
    onError: (error) => {
      toast.error(extractApiErrorMessage(error))
    },
  })
}

export function useOrganizationTenant() {
  return useQuery({
    queryKey: queryKeys.organization.tenant(),
    queryFn: () => organizationService.getTenant(),
  })
}

export function useUpdateOrganizationTenant() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: { name?: string; description?: string }) =>
      organizationService.updateTenant(data),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.organization.tenant(), updated)
      toast.success('Organization info updated')
    },
    onError: (error) => {
      toast.error(extractApiErrorMessage(error))
    },
  })
}

export function useUpdateOrganizationMfa() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: { mfa_required: boolean }) =>
      organizationService.updateMfa(data),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.organization.tenant(), updated)
      toast.success('MFA settings updated')
    },
    onError: (error) => {
      toast.error(extractApiErrorMessage(error))
    },
  })
}
