/// <reference lib="webworker" />
import { addPlugins, cleanupOutdatedCaches, matchPrecache, precache } from 'workbox-precaching'
import type { PrecacheEntry } from 'workbox-precaching'

import { classifyRequest } from './classify'
import { handleNavigation, handlePrecache, isSkipWaiting, precacheResponseAllowed, sha256Hex } from './navigation'
import type { NavigationDeps } from './navigation'
import { handleNotificationClick, handlePush } from './push'

// The one service worker (ALY-273 D-03). Thin wiring: the decisions are in classify.ts and navigation.ts.
// - Precache: the shell set injected at build time (index.html, theme-boot.js, the initial and AppShell chunks, their CSS).
// - No runtime caching and no other route (D-06, D-08); the worker never takes control of open pages on its own (D-13).
// - Navigation is network first, with the hash-checked offline fallback (D-07, D-15).

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<PrecacheEntry | string> }

const manifest = self.__WB_MANIFEST

precache(manifest)
cleanupOutdatedCaches()
// AC-11: a response that is not ok, or HTML at a non-HTML URL, fails the install and keeps the active worker.
addPlugins([
  {
    cacheWillUpdate: async ({ request, response }: { request: Request; response: Response }) =>
      precacheResponseAllowed(request.url, response) ? response : null,
  },
])

const entryUrl = (entry: PrecacheEntry | string) => (typeof entry === 'string' ? entry : entry.url)
/** Absolute URLs of the precache entries, as the classifier compares them. */
const precachedUrls = manifest.map((entry) => new URL(entryUrl(entry), self.location.href).href)
/** The embedded sha256 of the files whose URL never changes (index.html, theme-boot.js), keyed by entry URL. */
const revisions: Record<string, string> = {}
for (const entry of manifest) {
  if (typeof entry !== 'string' && typeof entry.revision === 'string') revisions[entry.url] = entry.revision
}

const deps: NavigationDeps = {
  fetch: (request) => fetch(request),
  matchPrecache: (url) => matchPrecache(url),
  sha256: sha256Hex,
  revisions,
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  const kind = classifyRequest(
    { method: request.method, url: request.url, mode: request.mode, accept: request.headers.get('accept') },
    self.location.origin,
    (href) => precachedUrls.includes(href),
  )
  if (kind === 'navigate') event.respondWith(handleNavigation(request, deps))
  else if (kind === 'precache') event.respondWith(handlePrecache(request, deps))
})

self.addEventListener('message', (event) => {
  if (isSkipWaiting(event.data)) void self.skipWaiting()
})

// Web push (ALY-275 D-05): the handlers are in push.ts; the registration and the client list are read when an event
// fires, never at module load.
self.addEventListener('push', (event) => {
  handlePush(event, { showNotification: (title, options) => self.registration.showNotification(title, options) })
})

self.addEventListener('notificationclick', (event) => {
  handleNotificationClick(event, {
    origin: self.location.origin,
    matchAll: (options) => self.clients.matchAll(options),
    openWindow: (url) => self.clients.openWindow(url),
  })
})
