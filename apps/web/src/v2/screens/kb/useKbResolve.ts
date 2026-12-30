import { useEffect, useMemo } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { kbService } from '@/services/kb.service'
import { queryKeys } from '@/lib/query-keys'
import { KB_RESERVED_SEGMENTS, extractShortId, isNotFoundShape, toCanonicalSuffix } from '@/lib/kb-url'
import type { KbCapabilities, KbPage } from '@/types/kb.types'
import { KB_NO_CAPABILITIES, type KbShellValue } from './kb-shell-context'

export interface UseKbResolveParams {
  /** `:spaceKey` of the route (null on `/kb`). */
  spaceKey: string | null
  /** `:slugAndShortId`; undefined on routes without a page. */
  slugAndShortId?: string
  /** `?space=<project key>` of ProjectHeader links; the space when the path names none. */
  spaceParam?: string | null
}

export type KbResolveState = KbShellValue & {
  status: 'loading' | 'ready' | 'not-found' | 'error'
  /** The raw failure when `status` is `error` (feed it to `ErrorState`/`toUserError`). */
  error: unknown
  refetch: () => void
}

/**
 * Resolves the page of `/kb/:spaceKey/:slugAndShortId` (short id only: the API's `url_path` is
 * canonical), replaces a non-canonical location, warms the page cache and classifies the outcome.
 * Not-found is ONE state for malformed, missing and unreadable pages (`isNotFoundShape`: BR-05);
 * network and 5xx failures are the distinct, retryable `error` state.
 */
export function useKbResolve({ spaceKey, slugAndShortId, spaceParam = null }: UseKbResolveParams): KbResolveState {
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const isPageRoute = slugAndShortId !== undefined
  const reserved = !!spaceKey && (KB_RESERVED_SEGMENTS as readonly string[]).includes(spaceKey)
  const shortId = isPageRoute ? extractShortId(slugAndShortId) : null
  const malformed = isPageRoute && (reserved || !shortId || !spaceKey || /[/?#\s]/.test(spaceKey))
  const resolvePath = isPageRoute && !malformed ? `/kb/${spaceKey}/${shortId}` : ''

  const resolved = useQuery({
    queryKey: queryKeys.kb.resolved(resolvePath),
    queryFn: () => kbService.resolvePage(resolvePath),
    enabled: !!resolvePath,
    retry: false,
  })
  const page: KbPage | null = resolved.data ?? null

  useEffect(() => {
    if (!page) return
    queryClient.setQueryData(queryKeys.kb.page(page.id), page)
    if (!page.canonical && page.url_path !== location.pathname) {
      const target = toCanonicalSuffix(page.url_path, location.hash)
      if (target) navigate(target, { replace: true })
    }
  }, [page, location.pathname, location.hash, navigate, queryClient])

  const { refetch } = resolved
  return useMemo<KbResolveState>(() => {
    const capabilities: KbCapabilities = page?.capabilities ?? KB_NO_CAPABILITIES
    let status: KbResolveState['status'] = 'ready'
    if (malformed || (resolved.isError && isNotFoundShape(resolved.error))) status = 'not-found'
    else if (resolved.isError) status = 'error'
    else if (isPageRoute && !page) status = 'loading'
    return {
      status,
      error: status === 'error' ? resolved.error : null,
      refetch: () => void refetch(),
      spaceKey: spaceKey ?? (spaceParam || null),
      page,
      capabilities,
      canonicalPath: page?.url_path ?? null,
    }
  }, [malformed, resolved.isError, resolved.error, isPageRoute, page, spaceKey, spaceParam, refetch])
}
