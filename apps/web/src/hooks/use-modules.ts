/**
 * Modules Hook - TanStack Query implementation
 * Fetches available modules for permissions
 */

import { useQuery } from '@tanstack/react-query'
import { modulesService, type TModule } from '@/services/modules.service'

export type { TModule }

/**
 * Hook for fetching available modules
 */
export function useAvailableModules() {
  const {
    data: modules = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['modules', 'available'],
    queryFn: () => modulesService.getAvailableModules(),
  })

  return {
    modules,
    isLoading,
    error: error?.message ?? null,
    refetch,
  }
}
