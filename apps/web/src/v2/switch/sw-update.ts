import { isElectron } from '@/lib/desktop'
import { flushAll } from '@/lib/local-drafts'
import { SKIP_WAITING_MESSAGE, SW_SCOPE, SW_URL } from '@/lib/pwa/sw-protocol'
import { setUpdateAction } from '@/lib/pwa/update-action'
import { Logger } from '@/services/logger.service'
import { reloadPage } from '@v2/patterns/shared/reload'
import { toast } from '@v2/ui'

// The lazy half of the service worker wiring (ALY-273 D-04): PwaBridge imports this module after mount, only when its own
// guards pass, so none of it is in the initial chunks. It registers the one worker with the native API (no workbox-window)
// and keeps it fresh. It also owns the new-version prompt (ALY-273.4): when a new worker waits and the page has a controller,
// one persistent toast offers Reload (flush, SKIP_WAITING, one reload) or Later, and the Reload action is handed to the
// screens through lib/pwa/update-action (D-17). RootToaster, mounted through @v2/switch, renders the toast.

/** The hourly update check (AC-16). */
const UPDATE_INTERVAL_MS = 60 * 60 * 1000

/** The fixed id of the one update toast: a second offer replaces it instead of stacking (AC-12). */
const UPDATE_TOAST_ID = 'sw-update-available'
const UPDATE_TEXT = 'A new version of Allye is available.'
/** Bound of the pre-reload flush (AC-13); `flushAll` never rejects. */
const FLUSH_TIMEOUT_MS = 2000
/** The reload happens this long after SKIP_WAITING at the latest, so Reload cannot hang (AC-13). */
const CONTROLLER_CHANGE_FALLBACK_MS = 3000

const noop = () => undefined

/**
 * True only for a production web build with the kill switch off, outside Electron (AC-02, AC-03, BR-05). PwaBridge checks the
 * same constants so the import itself leaves the desktop build; the repeat here keeps this entry safe on its own.
 */
function allowed(): boolean {
  return import.meta.env.PROD && import.meta.env.MODE !== 'desktop' && import.meta.env.VITE_PWA_KILL !== '1' && !isElectron()
}

/** Runs `fn` once the window `load` event has fired (at once when it already has); returns the cancel. */
function afterLoad(fn: () => void): () => void {
  if (document.readyState === 'complete') {
    fn()
    return noop
  }
  window.addEventListener('load', fn, { once: true })
  return () => window.removeEventListener('load', fn)
}

/** Checks for a new worker; a rejection (offline, a rolled-back build) is ignored and retried at the next check (AC-16). */
function checkForUpdate(registration: ServiceWorkerRegistration): void {
  try {
    Promise.resolve(registration.update()).catch(noop)
  } catch {
    // An invalid-state throw is as harmless as a rejection.
  }
}

/**
 * The new-version prompt of one registration (AC-12 to AC-15, BR-03, D-09, D-17). A worker is offered when it waits (at
 * register time) or an installing one reaches `installed`, and only with a controller: the first install shows nothing, as
 * the normal worker never claims (D-13). The tab-local state lives in this closure, so a page load starts clean (AC-14).
 * Returns the cleanup (listeners, update action, toast); a Reload already pressed still finishes.
 */
function watchForUpdate(registration: ServiceWorkerRegistration): () => void {
  const container = navigator.serviceWorker
  const cleanups = new Set<() => void>()
  let stopped = false
  let offered: ServiceWorker | null = null
  let releaseOffered = noop
  let reloading: Promise<void> | null = null

  /**
   * The Reload action: flush the editors (bounded), post SKIP_WAITING and reload once on `controllerchange`, or after 3 s.
   * The listener exists only after THIS tab pressed Reload, so any other controllerchange reloads nothing (AC-15).
   */
  async function run(): Promise<void> {
    let flushed = false
    let changed = false
    let reloaded = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const fire = () => {
      if (reloaded) return
      reloaded = true
      clearTimeout(timer)
      container.removeEventListener('controllerchange', onChange)
      reloadPage()
    }
    const onChange = () => {
      changed = true
      if (flushed) fire()
    }
    container.addEventListener('controllerchange', onChange)
    try {
      await flushAll(FLUSH_TIMEOUT_MS)
    } catch {
      // flushAll never rejects; a surprise must not leave the button dead, the device draft mirror keeps the text.
    }
    flushed = true
    try {
      ;(offered ?? registration.waiting)?.postMessage(SKIP_WAITING_MESSAGE)
    } catch {
      // The 3 s fallback still reloads onto the current build.
    }
    if (changed) fire()
    else timer = setTimeout(fire, CONTROLLER_CHANGE_FALLBACK_MS)
  }
  const reload = (): Promise<void> => (reloading ??= run())

  const offer = (worker: ServiceWorker) => {
    if (stopped || worker === offered) return
    releaseOffered()
    offered = worker
    const onState = () => {
      if (worker.state !== 'redundant' || offered !== worker) return
      release()
      setUpdateAction(null)
      toast.dismiss(UPDATE_TOAST_ID)
      offered = null
    }
    const release = () => worker.removeEventListener('statechange', onState)
    worker.addEventListener('statechange', onState)
    releaseOffered = release
    setUpdateAction(reload)
    toast(UPDATE_TEXT, {
      id: UPDATE_TOAST_ID,
      duration: Infinity,
      action: { label: 'Reload', onClick: () => void reload() },
      cancel: { label: 'Later', onClick: () => toast.dismiss(UPDATE_TOAST_ID) },
    })
  }

  const onUpdateFound = () => {
    const installing = registration.installing
    if (!installing) return
    const onState = () => {
      if (installing.state !== 'installed') return
      installing.removeEventListener('statechange', onState)
      if (container.controller) offer(installing)
    }
    installing.addEventListener('statechange', onState)
    cleanups.add(() => installing.removeEventListener('statechange', onState))
  }

  registration.addEventListener('updatefound', onUpdateFound)
  if (registration.waiting && container.controller) offer(registration.waiting)

  return () => {
    stopped = true
    registration.removeEventListener('updatefound', onUpdateFound)
    for (const cleanup of cleanups) cleanup()
    releaseOffered()
    if (offered) {
      setUpdateAction(null)
      toast.dismiss(UPDATE_TOAST_ID)
      offered = null
    }
  }
}

/**
 * Registers `/hq/sw.js` (scope `/hq/`, `updateViaCache: 'none'`) after the load event, then calls `registration.update()`
 * whenever the page becomes visible and every hour while it stays open. A failure or a browser without workers is logged
 * once and never thrown: the app runs as it does without a worker. Returns the cleanup (listeners and timer).
 */
export function registerServiceWorker(): () => void {
  if (!allowed()) return noop
  let stopped = false
  let teardown = noop
  const fail = (error: unknown) => {
    Logger.warn('[pwa] service worker registration failed', { reason: error instanceof Error ? error.name : 'unknown' })
  }
  const start = () => {
    if (stopped) return
    if (!('serviceWorker' in navigator)) {
      Logger.warn('[pwa] service workers are not supported in this browser')
      return
    }
    let registering: Promise<ServiceWorkerRegistration>
    try {
      registering = navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE, updateViaCache: 'none' })
    } catch (error) {
      fail(error)
      return
    }
    registering.then((registration) => {
      if (stopped) return
      const stopPrompt = watchForUpdate(registration)
      const onVisible = () => {
        if (document.visibilityState === 'visible') checkForUpdate(registration)
      }
      document.addEventListener('visibilitychange', onVisible)
      const timer = setInterval(() => checkForUpdate(registration), UPDATE_INTERVAL_MS)
      teardown = () => {
        document.removeEventListener('visibilitychange', onVisible)
        clearInterval(timer)
        stopPrompt()
      }
    }, fail)
  }
  const cancelLoad = afterLoad(start)
  return () => {
    stopped = true
    cancelLoad()
    teardown()
  }
}
