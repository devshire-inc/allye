/**
 * PROD refusal of the e2e runner (AC-10).
 *
 * - `resolveE2eBaseUrl` checks E2E_BASE_URL while `playwright.config.ts` loads, so a refused host
 *   stops the run before any browser starts.
 * - `assertNonProdHost` checks every other host the run sends data to: every request carrying the
 *   credentials (before it leaves the browser) and the API base used for setup and teardown.
 *
 * Allowed hosts (exact or subdomain match, on label boundaries): localhost, 127.0.0.1 and the hosts of the optional
 * comma-separated E2E_ALLOWED_HOSTS (an entry may start with `*.`); `assertNonProdHost` also accepts the base host.
 * The product's own domains hold production: a host there needs an E2E_ALLOWED_HOSTS entry with exactly that name (no
 * wildcard, no parent), and the names of production are refused whatever E2E_ALLOWED_HOSTS says. Messages name the
 * host only, never the full URL (it may carry credentials).
 *
 * Pure module (no Playwright import): its unit tests run in vitest.
 */

export class E2eGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'E2eGuardError'
  }
}

export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['localhost', '127.0.0.1']

/** Domains of the product; a test host inside one of them is allowed by its exact name only. */
const PRODUCT_DOMAINS: readonly string[] = ['allye.app', 'allye-app.pages.dev', 'devshire.app']
/** Production, never a test host. */
const PROD_HOSTS: readonly string[] = ['www', 'app', 'api', 'mcp'].map((name) => `${name}.allye.app`).concat(PRODUCT_DOMAINS)

/** The web app is served under this basename (BrowserRouter basename, Vite `base`). */
export const APP_BASENAME = '/hq'

const normalizeHost = (host: string): string => host.trim().toLowerCase().replace(/\.+$/, '')

/** True when `host` is `entry` or one of its subdomains (label boundary, so `evilstaging` ≠ `staging`). */
const matchesHost = (host: string, entry: string): boolean => host === entry || host.endsWith(`.${entry}`)

/** `named`: the E2E_ALLOWED_HOSTS entries as written, so a wildcard never opens a product domain. */
function isProdHost(host: string, named: readonly string[]): boolean {
  if (PROD_HOSTS.includes(host)) return true
  if (!PRODUCT_DOMAINS.some((domain) => matchesHost(host, domain))) return false
  return matchesHost(host, 'allye-app.pages.dev') || matchesHost(host, 'devshire.app') || !named.includes(host)
}

function parseAllowedHosts(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map(normalizeHost)
    .filter((entry) => entry.length > 0)
}

/** Parses an http(s) URL; the error names the variable or target, never the URL itself. */
function parseHttpUrl(raw: string, what: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new E2eGuardError(`${what} is not a valid absolute URL.`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new E2eGuardError(`${what} must use http or https (got "${url.protocol}").`)
  }
  return url
}

/** Throws unless `host` is outside PROD and in `allowed`; `what` names what is refused ("the e2e run"). */
function checkHost(host: string, entries: readonly string[], what: string): void {
  const allowed = entries.map((entry) => entry.replace(/^\*\./, ''))
  if (isProdHost(host, entries)) {
    throw new E2eGuardError(
      `Refusing ${what}: "${host}" is a production host. Use localhost, or name a test host in E2E_ALLOWED_HOSTS.`,
    )
  }
  if (!allowed.some((entry) => matchesHost(host, entry))) {
    throw new E2eGuardError(
      `Refusing ${what}: "${host}" is not in the allowlist (${allowed.join(', ')}). ` +
        'Add it to E2E_ALLOWED_HOSTS (comma-separated) only if it is not production.',
    )
  }
}

/**
 * Validates E2E_BASE_URL and returns the app base URL with a trailing slash (`<origin>/hq/`), the
 * Playwright `baseURL`. E2E_BASE_URL is the web origin, with or without `/hq` (appended when
 * missing); any other path is refused. Throws `E2eGuardError` for a missing or invalid URL, a PROD
 * host or a host outside the allowlist.
 */
export function resolveE2eBaseUrl(raw: string | undefined, allowedHosts: string | undefined): string {
  const value = raw?.trim() ?? ''
  if (value === '') {
    throw new E2eGuardError('E2E_BASE_URL is required (e.g. http://localhost:3000/hq).')
  }
  const url = parseHttpUrl(value, 'E2E_BASE_URL')
  checkHost(normalizeHost(url.hostname), [...DEFAULT_ALLOWED_HOSTS, ...parseAllowedHosts(allowedHosts)], 'the e2e run')

  const path = url.pathname.replace(/\/+$/, '')
  if (path !== '' && path !== APP_BASENAME) {
    throw new E2eGuardError(`E2E_BASE_URL must be the web origin, optionally followed by ${APP_BASENAME} (got path "${path}").`)
  }
  return `${url.origin}${APP_BASENAME}/`
}

/**
 * Refuses `target` (a credential-bearing request, the API base) unless its host is outside PROD and is the base
 * host, localhost, 127.0.0.1 or in E2E_ALLOWED_HOSTS. `what` names the target in the
 * message ("the login request"); the URL itself is never echoed.
 */
export function assertNonProdHost(target: string, baseUrl: string, allowedHosts: string | undefined, what: string): void {
  const host = normalizeHost(parseHttpUrl(target, what).hostname)
  const baseHost = normalizeHost(parseHttpUrl(baseUrl, 'the base URL').hostname)
  checkHost(host, [...DEFAULT_ALLOWED_HOSTS, ...parseAllowedHosts(allowedHosts), baseHost], what)
}
