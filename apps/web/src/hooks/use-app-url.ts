import { useCallback } from 'react'
import { useHref } from 'react-router-dom'

/**
 * Absolute, shareable URL for an in-app path, router-aware: `/hq` basename on the web
 * (BrowserRouter) and `#/…` on desktop (HashRouter).
 */
export function useAppUrl(): (path: string) => string {
  const base = useHref('/')
  return useCallback(
    (path: string) => new URL(`${base.replace(/\/$/, '')}${path}`, window.location.href).toString(),
    [base],
  )
}
