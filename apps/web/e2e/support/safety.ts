import { E2eGuardError } from './prod-guard.ts'

/**
 * Safety checks of the e2e flows. Pure module (no Playwright import): safety.test.ts runs in vitest.
 * - `appRelativePath`: every navigation stays on the app origin and under its `/hq/` base.
 * - `assertOwnedByRun`: teardown cancels or trashes a record only when its title carries this
 *   run's prefix.
 * - `isCredentialRequest`: which requests carry the E2E credentials, so their host is checked
 *   before they leave the browser.
 */

/**
 * Relative path for `page.goto` under the `<origin>/hq/` base (`/settings` → `settings`). Throws
 * `E2eGuardError` when it would resolve off the app origin (`/https://evil.com`, `/\/evil.com`) or
 * outside the base path (`/\evil.com`, `/../x`); the message names the host only.
 */
export function appRelativePath(route: string, baseUrl: string): string {
  const relative = route.replace(/^\/+/, '')
  const base = new URL(baseUrl)
  const target = new URL(relative, base)
  if (target.origin !== base.origin) {
    throw new E2eGuardError(`Refusing to navigate to "${target.host || target.protocol}": not the app origin.`)
  }
  if (!target.pathname.startsWith(base.pathname)) {
    throw new E2eGuardError(`Refusing to navigate outside the app base path ${base.pathname}.`)
  }
  return relative
}

/**
 * Throws unless `title` (read back from the API just before a cancel or delete) starts with this run's
 * prefix `e2e-<runId>-`, so teardown never touches a record the run did not create.
 */
export function assertOwnedByRun(title: unknown, prefix: string, what: string): void {
  if (!prefix.startsWith('e2e-') || prefix.length <= 'e2e-'.length) {
    throw new E2eGuardError(`Refusing to clean up ${what}: "${prefix}" is not an e2e run prefix.`)
  }
  if (typeof title !== 'string' || !title.startsWith(prefix)) {
    throw new E2eGuardError(`Refusing to clean up ${what}: its title does not start with this run's prefix "${prefix}".`)
  }
}

const SIGN_IN_PATH = /\/api\/auth\/(login|code(\/.*)?)$/

/**
 * True for a request that carries the E2E credentials: the login endpoint or one of a code by e-mail on any origin, or any
 * request with a body holding the password (raw, JSON-escaped or URL-encoded) or a `password` field.
 */
export function isCredentialRequest(request: { method: string; url: string; body: string | null }, password: string): boolean {
  let pathname = ''
  try {
    pathname = new URL(request.url).pathname
  } catch {
    pathname = ''
  }
  if (SIGN_IN_PATH.test(pathname)) return true
  const method = request.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD') return false
  const body = request.body ?? ''
  if (body === '') return false
  const forms = [password, JSON.stringify(password).slice(1, -1), encodeURIComponent(password)].filter((form) => form !== '')
  return forms.some((form) => body.includes(form)) || /"password"\s*:/i.test(body) || /(^|[&?])password=/i.test(body)
}
