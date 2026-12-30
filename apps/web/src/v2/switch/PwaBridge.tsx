import { useEffect } from 'react'
import { isElectron } from '@/lib/desktop'
import { pendingFlushCount } from '@/lib/local-drafts'
import { hasDirtyWork } from '@v2/patterns/shared/dirty-work'
import { reloadPage } from '@v2/patterns/shared/reload'

const RELOAD_KEY_PREFIX = 'allye:chunk-reload:'
// The sessionStorage keys of an OAuth round trip (lib/oauth-pkce.ts VERIFIER_KEY and RETURN_KEY), read here without
// removing them. Not imported: oauth-pkce is shared with lazy chunks, so importing it would pull the whole module into
// the initial chunk (+0.8 kB gzip). The test of this file stores them through `storeVerifier`, so a rename fails it.
const OAUTH_PENDING_KEYS = ['allye_oauth_verifier', 'allye_oauth_return']

function oauthPending(): boolean {
  try {
    return OAUTH_PENDING_KEYS.some((key) => sessionStorage.getItem(key) !== null)
  } catch {
    return false
  }
}

/**
 * `vite:preloadError` recovery (ALY-273.5, AC-17, BR-03, D-10): one automatic reload per build id and tab, only when it
 * cannot lose work. `pendingFlushCount() === 0` means no editor is mounted (no flusher is registered), so the
 * reload needs no flush; `hasDirtyWork()` (ALY-292.2) covers the forms that hold unsaved text without a flusher
 * (composer, create dialogs, settings forms, a KB page session). Otherwise nothing happens, no once-per-build key is
 * written (the reload stays available once the work is saved) and the existing chunk error state stays for the user's
 * Reload, which flushes first. The event is never cancelled (no `preventDefault`), so the error state still renders.
 */
function recoverFromStaleChunk(): void {
  if (!navigator.onLine || pendingFlushCount() > 0 || hasDirtyWork() || location.pathname.startsWith('/hq/auth/') || oauthPending()) return
  const build = document.querySelector('meta[name="app-version"]')?.getAttribute('content') || 'dev'
  const key = RELOAD_KEY_PREFIX + build
  try {
    if (sessionStorage.getItem(key) !== null) return
    // The key goes in before the reload; storage that drops the write would loop, so read it back.
    sessionStorage.setItem(key, '1')
    if (sessionStorage.getItem(key) !== '1') return
  } catch {
    return
  }
  reloadPage()
}

/**
 * Eager and tiny (ALY-273 D-04): renders nothing; after mount it imports `sw-update.ts`, which registers the worker.
 * `MODE !== 'desktop'` is a compile-time constant, so the desktop build drops the import (AC-03, BR-05); `PROD` keeps the
 * Vite dev server out, `VITE_PWA_KILL` is the kill build (ALY-273.7) and `isElectron()` covers development Electron.
 */
export function PwaBridge(): null {
  // Web production only: the dev server serves no hashed chunks and Electron loads local files, so neither can hold
  // a stale chunk. Independent of the kill switch and of the worker registration below.
  useEffect(() => {
    if (!import.meta.env.PROD || import.meta.env.MODE === 'desktop' || isElectron()) return undefined
    window.addEventListener('vite:preloadError', recoverFromStaleChunk)
    return () => window.removeEventListener('vite:preloadError', recoverFromStaleChunk)
  }, [])
  useEffect(() => {
    if (!import.meta.env.PROD || import.meta.env.MODE === 'desktop' || import.meta.env.VITE_PWA_KILL === '1' || isElectron()) return undefined
    let cancelled = false
    let stop: (() => void) | undefined
    import('./sw-update').then(
      (module) => {
        if (!cancelled) stop = module.registerServiceWorker()
      },
      // A chunk that does not load leaves the app as it is without a worker.
      () => undefined,
    )
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])
  return null
}
