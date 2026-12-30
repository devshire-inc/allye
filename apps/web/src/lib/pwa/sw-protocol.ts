// The contract between the page and the service worker (ALY-273 D-03, D-13). Import-free on purpose: the worker build
// has no `@/` alias, so src/sw imports this file by relative path, and the page side imports it as `@/lib/pwa/sw-protocol`.

/** Where the worker is served (vite.config.ts: `base` `/hq/` plus `sw.js`). */
export const SW_URL = '/hq/sw.js'
/** The scope of the one worker (D-03). */
export const SW_SCOPE = '/hq/'
/** OAuth returns here with `?code=`: it passes through the worker so the code never meets a cache (BR-01). */
export const AUTH_PREFIX = '/hq/auth/'
/** The only message the page sends to the worker: apply the waiting worker now (ALY-273 contracts). */
export const SKIP_WAITING_MESSAGE = { type: 'SKIP_WAITING' } as const
