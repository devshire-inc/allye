/**
 * Epics hooks (contract §6.2). Status is calculated by the API; cancel/reopen are manual (D-18).
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { epicService } from '@/services/epic.service'
import { queryKeys } from '@/lib/query-keys'
import { notifyProjectsError } from '@/lib/projects/notify-error'
import { invalidateProjectsCascade } from '@/lib/projects/invalidation'
import type { CreateEpicDto, EpicStatus, UpdateEpicDto } from '@/types/projects.types'

export function useEpics(projectIdOrKey: string | undefined, options: { status?: EpicStatus; enabled?: boolean } = {}) {
  const filters = { project_id: projectIdOrKey ?? '', ...(options.status ? { status: options.status } : {}) }
  return useQuery({
    queryKey: queryKeys.epics.list(filters),
    queryFn: () => epicService.list(filters),
    enabled: !!projectIdOrKey && (options.enabled ?? true),
  })
}

export function useEpic(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.epics.detail(idOrKey ?? ''),
    queryFn: () => epicService.get(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
  })
}

export function useCreateEpic() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (dto: CreateEpicDto) => epicService.create(dto),
    onSuccess: (epic) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.epics.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      toast.success(`Epic ${epic?.key ?? ''} created`)
    },
    onError: (error) => notifyProjectsError(error, { operation: 'epic.create' }),
  })
}

export function useCancelEpic() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, reason }: { idOrKey: string; reason?: string }) => epicService.cancel(idOrKey, { reason }),
    onSuccess: (result) => {
      invalidateProjectsCascade(queryClient)
      const open = result?.warnings?.open_specs ?? []
      toast.success(`Epic ${result?.epic?.key ?? ''} cancelled`)
      if (open.length > 0) toast.info(`${open.length} open spec(s) were not cancelled: ${open.map((s) => s.key).join(', ')}`)
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'epic.cancel', entityKey: vars.idOrKey }),
  })
}

export function useReopenEpic() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, reason }: { idOrKey: string; reason?: string }) => epicService.reopen(idOrKey, { reason }),
    onSuccess: (epic) => {
      invalidateProjectsCascade(queryClient)
      toast.success(`Epic ${epic?.key ?? ''} reopened`)
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'epic.reopen', entityKey: vars.idOrKey }),
  })
}

export function useUpdateEpic() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, dto }: { idOrKey: string; dto: UpdateEpicDto }) => epicService.update(idOrKey, dto),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.epics.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'epic.update', entityKey: vars.idOrKey }),
  })
}
