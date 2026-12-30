/**
 * Comments Hooks - TanStack Query integration
 */

import { useEffect } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { commentService } from '@/services/comment.service'
import { queryKeys } from '@/lib/query-keys'
import { extractApiErrorMessage } from '@/lib/http-errors'
import { sseService } from '@/lib/sse-service'
import type { Comment } from '@/types/comment'

/**
 * Hook to set up SSE listeners for real-time comment updates
 * Automatically invalidates cache when comment events arrive
 */
function useCommentsSSEListeners(entityType: string, entityId: string) {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!entityId) return

    const handleCommentCreated = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.comments.byEntity(entityType, entityId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    }

    const handleCommentUpdated = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.comments.byEntity(entityType, entityId) })
    }

    const handleCommentDeleted = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.comments.byEntity(entityType, entityId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    }

    const handleCommentReaction = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.comments.byEntity(entityType, entityId) })
    }

    // SSE listeners for real-time updates from other users
    sseService.on('comment.created', handleCommentCreated)
    sseService.on('comment.updated', handleCommentUpdated)
    sseService.on('comment.deleted', handleCommentDeleted)
    sseService.on('comment.reaction', handleCommentReaction)

    return () => {
      sseService.off('comment.created', handleCommentCreated)
      sseService.off('comment.updated', handleCommentUpdated)
      sseService.off('comment.deleted', handleCommentDeleted)
      sseService.off('comment.reaction', handleCommentReaction)
    }
  }, [entityType, entityId, queryClient])
}

// Fetch comments for an entity
export function useComments(entityType: string, entityId: string) {
  // Set up SSE listeners for real-time updates
  useCommentsSSEListeners(entityType, entityId)

  return useQuery({
    queryKey: queryKeys.comments.byEntity(entityType, entityId),
    queryFn: () =>
      commentService.getComments({
        entity_type: entityType,
        entity_id: entityId,
      }),
    enabled: !!entityId,
  })
}

// Create comment mutation
export function useCreateComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: {
      entity_type: string
      entity_id: string
      content: string
      mentions?: { type: string; id: string; display: string }[]
    }) => commentService.createComment(data),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.comments.byEntity(variables.entity_type, variables.entity_id),
      })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error) => {
      toast.error(extractApiErrorMessage(error))
    },
  })
}

// Update comment mutation
export function useUpdateComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id: string
      entityType: string
      entityId: string
      data: {
        content: string
        mentions?: { type: string; id: string; display: string }[]
      }
    }) => commentService.updateComment(id, data),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.comments.byEntity(variables.entityType, variables.entityId),
      })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error) => {
      toast.error(extractApiErrorMessage(error))
    },
  })
}

// Delete comment mutation
export function useDeleteComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({
      id,
    }: {
      id: string
      entityType: string
      entityId: string
    }) => commentService.deleteComment(id),
    onMutate: async ({ id, entityType, entityId }) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.comments.byEntity(entityType, entityId),
      })
      const prev = queryClient.getQueryData<Comment[]>(
        queryKeys.comments.byEntity(entityType, entityId),
      )
      if (prev) {
        queryClient.setQueryData(
          queryKeys.comments.byEntity(entityType, entityId),
          prev.filter((c) => c.id !== id),
        )
      }
      return { prev }
    },
    onError: (error, variables, context) => {
      if (context?.prev) {
        queryClient.setQueryData(
          queryKeys.comments.byEntity(variables.entityType, variables.entityId),
          context.prev,
        )
      }
      toast.error(extractApiErrorMessage(error))
    },
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.comments.byEntity(variables.entityType, variables.entityId),
      })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}

// Toggle reaction mutation with optimistic update
export function useToggleReaction() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({
      commentId,
      emoji,
    }: {
      commentId: string
      emoji: string
      entityType: string
      entityId: string
      userId: string
    }) => commentService.toggleReaction(commentId, emoji),
    onMutate: async ({ commentId, emoji, entityType, entityId, userId }) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.comments.byEntity(entityType, entityId),
      })
      const prev = queryClient.getQueryData<Comment[]>(
        queryKeys.comments.byEntity(entityType, entityId),
      )
      if (prev) {
        queryClient.setQueryData(
          queryKeys.comments.byEntity(entityType, entityId),
          prev.map((comment) => {
            if (comment.id !== commentId) return comment
            const reactions = { ...comment.reactions }
            const users = reactions[emoji] ? [...reactions[emoji]] : []
            const userIndex = users.indexOf(userId)
            if (userIndex >= 0) {
              users.splice(userIndex, 1)
              if (users.length === 0) {
                delete reactions[emoji]
              } else {
                reactions[emoji] = users
              }
            } else {
              reactions[emoji] = [...users, userId]
            }
            return { ...comment, reactions }
          }),
        )
      }
      return { prev }
    },
    onError: (_err, variables, context) => {
      if (context?.prev) {
        queryClient.setQueryData(
          queryKeys.comments.byEntity(variables.entityType, variables.entityId),
          context.prev,
        )
      }
    },
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.comments.byEntity(variables.entityType, variables.entityId),
      })
    },
  })
}

/** Resolve / unresolve a comment (D-16). Optimistic on the entity's cached list. */
export function useSetCommentResolved() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({
      id,
      resolved,
    }: {
      id: string
      resolved: boolean
      entityType: string
      entityId: string
      resolvedBy?: { id: string; name: string } | null
    }) => (resolved ? commentService.resolveComment(id) : commentService.unresolveComment(id)),
    onMutate: async ({ id, resolved, entityType, entityId, resolvedBy }) => {
      const key = queryKeys.comments.byEntity(entityType, entityId)
      await queryClient.cancelQueries({ queryKey: key })
      const prev = queryClient.getQueryData<Comment[]>(key)
      if (prev) {
        queryClient.setQueryData(
          key,
          prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  resolved_at: resolved ? new Date().toISOString() : null,
                  resolved_by: resolved ? (resolvedBy ?? c.resolved_by ?? null) : null,
                }
              : c,
          ),
        )
      }
      return { prev }
    },
    onError: (error, variables, context) => {
      if (context?.prev) {
        queryClient.setQueryData(queryKeys.comments.byEntity(variables.entityType, variables.entityId), context.prev)
      }
      toast.error(extractApiErrorMessage(error))
    },
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.comments.byEntity(variables.entityType, variables.entityId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}
