import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/comment.service', () => ({
  commentService: {
    getComments: vi.fn().mockResolvedValue([]),
    createComment: vi.fn().mockResolvedValue({}),
    updateComment: vi.fn().mockResolvedValue({}),
    deleteComment: vi.fn().mockResolvedValue(undefined),
    toggleReaction: vi.fn().mockResolvedValue({}),
  },
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
  },
}))

vi.mock('@/lib/http-errors', () => ({
  extractApiErrorMessage: vi.fn().mockReturnValue('API Error'),
}))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: vi.fn(),
    off: vi.fn(),
  },
}))

import { commentService } from '@/services/comment.service'
import { toast } from 'sonner'
import {
  useComments,
  useCreateComment,
  useUpdateComment,
  useDeleteComment,
  useToggleReaction,
} from '@/hooks/use-comments'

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

describe('use-comments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useComments', () => {
    it('fetches comments for an entity', async () => {
      const mockComments = [
        { id: '1', content: 'Comment 1', reactions: {} },
        { id: '2', content: 'Comment 2', reactions: {} },
      ]
      vi.mocked(commentService.getComments).mockResolvedValueOnce(mockComments as unknown as Awaited<ReturnType<typeof commentService.getComments>>)

      const { result } = renderHook(() => useComments('task', 'wi-1'), {
        wrapper: createWrapper(),
      })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(commentService.getComments).toHaveBeenCalledWith({
        entity_type: 'task',
        entity_id: 'wi-1',
      })
      expect(result.current.data).toEqual(mockComments)
    })

    it('does not fetch when entityId is empty', async () => {
      renderHook(() => useComments('task', ''), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(commentService.getComments).not.toHaveBeenCalled()
    })
  })

  describe('useCreateComment', () => {
    it('creates comment and calls service', async () => {
      const created = { id: '3', content: 'New comment' }
      vi.mocked(commentService.createComment).mockResolvedValueOnce(created as unknown as Awaited<ReturnType<typeof commentService.createComment>>)

      const { result } = renderHook(() => useCreateComment(), { wrapper: createWrapper() })

      let response: unknown
      await act(async () => {
        response = await result.current.mutateAsync({
          entity_type: 'task',
          entity_id: 'wi-1',
          content: 'New comment',
        })
      })

      expect(commentService.createComment).toHaveBeenCalledWith({
        entity_type: 'task',
        entity_id: 'wi-1',
        content: 'New comment',
      })
      expect(response).toEqual(created)
    })

    it('shows error toast on failure', async () => {
      vi.mocked(commentService.createComment).mockRejectedValueOnce(new Error('Failed'))

      const { result } = renderHook(() => useCreateComment(), { wrapper: createWrapper() })

      await act(async () => {
        try {
          await result.current.mutateAsync({
            entity_type: 'task',
            entity_id: 'wi-1',
            content: 'New comment',
          })
        } catch {
          // expected
        }
      })

      expect(toast.error).toHaveBeenCalledWith('API Error')
    })
  })

  describe('useUpdateComment', () => {
    it('updates comment and calls service', async () => {
      const updated = { id: '1', content: 'Updated' }
      vi.mocked(commentService.updateComment).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof commentService.updateComment>>)

      const { result } = renderHook(() => useUpdateComment(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({
          id: '1',
          entityType: 'task',
          entityId: 'wi-1',
          data: { content: 'Updated' },
        })
      })

      expect(commentService.updateComment).toHaveBeenCalledWith('1', { content: 'Updated' })
    })
  })

  describe('useDeleteComment', () => {
    it('deletes comment and calls service', async () => {
      vi.mocked(commentService.deleteComment).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useDeleteComment(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({
          id: '1',
          entityType: 'task',
          entityId: 'wi-1',
        })
      })

      expect(commentService.deleteComment).toHaveBeenCalledWith('1')
    })

    it('shows error toast on failure', async () => {
      vi.mocked(commentService.deleteComment).mockRejectedValueOnce(new Error('Failed'))

      const { result } = renderHook(() => useDeleteComment(), { wrapper: createWrapper() })

      await act(async () => {
        try {
          await result.current.mutateAsync({
            id: '1',
            entityType: 'task',
            entityId: 'wi-1',
          })
        } catch {
          // expected
        }
      })

      expect(toast.error).toHaveBeenCalledWith('API Error')
    })
  })

  describe('useToggleReaction', () => {
    it('toggles reaction and calls service', async () => {
      vi.mocked(commentService.toggleReaction).mockResolvedValueOnce({} as unknown as Awaited<ReturnType<typeof commentService.toggleReaction>>)

      const { result } = renderHook(() => useToggleReaction(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({
          commentId: '1',
          emoji: '👍',
          entityType: 'task',
          entityId: 'wi-1',
          userId: 'user-1',
        })
      })

      expect(commentService.toggleReaction).toHaveBeenCalledWith('1', '👍')
    })
  })
})
