import { useQuery } from '@tanstack/react-query'
import { memoryGraphService } from '@/services/memory-graph.service'
import { queryKeys } from '@/lib/query-keys'
import type { RelationEdge } from '@/types/graph.types'

export function useMemoryRelations(memoryId: string | undefined) {
  const query = useQuery({
    queryKey: queryKeys.memories.relations(memoryId!),
    queryFn: () => memoryGraphService.getRelations(memoryId!),
    enabled: !!memoryId,
  })

  const outgoing: RelationEdge[] = query.data?.outgoing ?? []
  const incoming: RelationEdge[] = query.data?.incoming ?? []

  return {
    ...query,
    outgoing,
    incoming,
    allRelations: [...outgoing, ...incoming],
  }
}
