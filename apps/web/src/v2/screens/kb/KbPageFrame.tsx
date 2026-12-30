import { useMemo, type ReactNode } from 'react'
import { ErrorState } from '@v2/ui'
import { KbReferrerPolicy } from '@/components/kb/KbReferrerPolicy'
import { kbStrings } from '@/lib/kb-strings'
import { KbNotFound } from './KbNotFound'
import { KbShellContext, type KbShellValue } from './kb-shell-context'
import type { KbResolveState } from './useKbResolve'

interface KbPageFrameProps {
  state: KbResolveState
  /** Rendered once the location resolved (`ready`). */
  children: ReactNode
}

/**
 * Frame of every v2 KB screen: provides the shell value and mounts `<KbReferrerPolicy/>` (AC-38, BR-06)
 * around the page AND the not-found / error / loading views, like v1's KbShell does for all `/kb`
 * routes, so the `same-origin` referrer meta exists exactly while a KB location is shown.
 */
export function KbPageFrame({ state, children }: KbPageFrameProps) {
  const { spaceKey, page, capabilities, canonicalPath } = state
  const value = useMemo<KbShellValue>(
    () => ({ spaceKey, page, capabilities, canonicalPath }),
    [spaceKey, page, capabilities, canonicalPath],
  )

  let body: ReactNode
  if (state.status === 'not-found') {
    body = <KbNotFound />
  } else if (state.status === 'error') {
    body = <ErrorState error={state.error} onRetry={state.refetch} context={{ operation: 'kb.resolve' }} />
  } else if (state.status === 'loading') {
    body = (
      <div role="status" className="px-ay-16 py-ay-40 text-center text-ay-md text-ay-m">
        {kbStrings.shell.loading}
      </div>
    )
  } else {
    body = children
  }

  return (
    <KbShellContext.Provider value={value}>
      <KbReferrerPolicy />
      {body}
    </KbShellContext.Provider>
  )
}
