import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { AxiosError, CanceledError } from 'axios'

// ALY-286 AC-02: `@/lib/http-errors` is NOT mocked here, so the toast text is what the real
// extractApiErrorMessage returns for a failure that is nobody's bug.
vi.mock('@/services/comment.service', () => ({
  commentService: { createComment: vi.fn(), getComments: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@/services/storage.service', () => ({
  storageService: { deleteAttachment: vi.fn(), uploadImage: vi.fn(), listAttachments: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@/services/organization.service', () => ({
  organizationService: { updateSettings: vi.fn(), updateTenant: vi.fn(), updateMfa: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/sse-service', () => ({ sseService: { on: vi.fn(), off: vi.fn() } }))

import { toast } from 'sonner'
import { commentService } from '@/services/comment.service'
import { organizationService } from '@/services/organization.service'
import { RefreshTimeoutError } from '@/lib/token-refresh'
import { Logger } from '@/services/logger.service'
import { useCreateComment } from '@/hooks/use-comments'
import { useUpdateOrganizationTenant } from '@/hooks/use-organization'

function wrapper() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const TIMEOUT = 'Allye took too long to respond.'
const NETWORK = "Can't reach Allye."

type Mutation = { mutateAsync: (input: unknown) => Promise<unknown> }
type Case = readonly [string, () => Mutation, () => { mockRejectedValueOnce: (e: unknown) => unknown }, unknown]

const hooks: Case[] = [
  ['comments', () => useCreateComment() as Mutation, () => vi.mocked(commentService.createComment), { entity_type: 'task', entity_id: 't', content: 'x' }],
  ['organization', () => useUpdateOrganizationTenant() as Mutation, () => vi.mocked(organizationService.updateTenant), { name: 'x' }],
]

describe.each(hooks)('%s hook toast (AC-02)', (_name, useHook, service, input) => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
  })

  it.each([
    ['a refresh timeout', () => new RefreshTimeoutError('no answer in 30000 ms'), TIMEOUT],
    ['an axios timeout', () => new AxiosError('timeout of 15000ms exceeded', 'ETIMEDOUT'), TIMEOUT],
    ['no response', () => new AxiosError('Network Error', 'ERR_NETWORK'), NETWORK],
  ])('shows the shared copy for %s', async (_n, make, title) => {
    service().mockRejectedValueOnce(make())
    const { result } = renderHook(useHook, { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(input).catch(() => undefined)
    })
    expect(toast.error).toHaveBeenCalledWith(title)
  })

  it.each([
    ['a CanceledError', () => new CanceledError()],
    ['an ERR_CANCELED axios error', () => new AxiosError('canceled', 'ERR_CANCELED')],
  ])('never shows the network copy or the library text for %s (ALY-292 AC-10)', async (_n, make) => {
    service().mockRejectedValueOnce(make())
    const { result } = renderHook(useHook, { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(input).catch(() => undefined)
    })
    const shown = vi.mocked(toast.error).mock.calls.map(([text]) => String(text))
    expect(shown.some((text) => text.includes(NETWORK))).toBe(false)
    expect(shown.some((text) => text.toLowerCase() === 'canceled')).toBe(false)
  })
})
