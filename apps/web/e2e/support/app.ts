/// <reference lib="dom" />
import { expect, type Locator, type Page, type Route } from '@playwright/test'
import { e2eEnv, readCredentials } from './env.ts'
import { assertNonProdHost, E2eGuardError } from './prod-guard.ts'
import { appRelativePath, isCredentialRequest } from './safety.ts'

export { seedRetiredSwitchKeys, UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from './seed.ts'

/**
 * Relative path for `page.goto` under the `/hq/` baseURL (`/settings` → `settings`). Every flow
 * navigates through it: a path that would resolve off the app origin or outside `/hq/` throws.
 */
export const appPath = (route: string): string => appRelativePath(route, e2eEnv().baseUrl)

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Matches the app URL of `route` (router path, e.g. `/settings`), with any query or hash. */
export function appUrl(route: string): RegExp {
  const base = escapeRegExp(e2eEnv().baseUrl.replace(/\/$/, ''))
  const path = route === '/' ? '/?' : escapeRegExp(route)
  return new RegExp(`^${base}${path}(?:[?#].*)?$`)
}

/** Refuses a host the run is about to send data to (PROD, or outside the allowlist); names the host only. */
export function assertSafeTarget(url: string, what: string): void {
  assertNonProdHost(url, e2eEnv().baseUrl, process.env.E2E_ALLOWED_HOSTS, what)
}

/** Throws unless the page is on the app origin: credentials are typed, and the API called, only there. */
export function assertOnAppOrigin(page: Page, what: string): void {
  const expected = new URL(e2eEnv().baseUrl).origin
  let origin = 'null'
  let host = 'an unknown page'
  try {
    const current = new URL(page.url())
    origin = current.origin
    host = current.host || current.protocol
  } catch {
    // Not a URL: refused below.
  }
  if (origin !== expected) throw new E2eGuardError(`Refusing ${what}: the page is on "${host}", not on the app origin.`)
}

/**
 * Sets an input's value without exposing it: Playwright's `fill()` puts the value in step titles
 * (reports, traces). Uses the native setter so React sees the change.
 */
export async function fillSecret(field: Locator, value: string): Promise<void> {
  await field.evaluate((element, text) => {
    if (!(element instanceof HTMLInputElement)) throw new Error('fillSecret: the target is not an input')
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!setValue) throw new Error('fillSecret: no native value setter')
    setValue.call(element, text)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }, value)
}

const LOGIN_PATH = '/api/auth/login'

type Landing = 'app' | 'mfa' | 'unverified'

/** Where a sign-in ended, or null while it is still on the login page. */
async function landingNow(page: Page): Promise<Landing | null> {
  const path = new URL(page.url()).pathname
  if (/\/mfa\//.test(path)) return 'mfa'
  if (await page.getByText('Email not verified', { exact: true }).isVisible()) return 'unverified'
  if (!/\/login\/?$/.test(path) && (await page.getByRole('main').first().isVisible())) return 'app'
  return null
}

const SETTLE_MS = 1_000

/**
 * Where a sign-in ended, once the URL has not changed for SETTLE_MS: the guest route may briefly show
 * the app at `/` before the login page's own navigation (e.g. to the MFA page) lands.
 */
async function settledLanding(page: Page): Promise<Landing | null> {
  let url = page.url()
  let since = Date.now()
  let landed: Landing | null = null
  await expect
    .poll(
      async () => {
        if (page.url() !== url) {
          url = page.url()
          since = Date.now()
        }
        landed = await landingNow(page)
        return landed !== null && Date.now() - since >= SETTLE_MS
      },
      {
        message: 'sign-in did not complete: still on the login page (check E2E_EMAIL and E2E_PASSWORD)',
        timeout: 30_000,
        intervals: [250],
      },
    )
    .toBe(true)
  return landed
}

const PREREQUISITE: Record<Exclude<Landing, 'app'>, string> = {
  mfa: 'E2E account prerequisite: no MFA (the sign-in asked for an MFA code).',
  unverified: 'E2E account prerequisite: a verified email (the sign-in reported "Email not verified").',
}

/**
 * Signs in with the password through the login steps already on screen and waits for the app shell. While the form is
 * submitted, every request that carries the credentials (the endpoints of the sign-in on any origin, or any body
 * holding the password or a `password` field: safety.ts) gets the PROD host check before it leaves the
 * browser; a refused one is aborted and the run stops. The bodies are only matched, never logged.
 * Redirects: `route.fallback()` does not re-intercept a 307/308 hop of an allowed request. That path is
 * moot here: the login request is a non-simple (JSON) CORS request, so a redirect to another origin
 * needs a fresh CORS preflight (with `Origin: null`) that the target must accept before the body is
 * sent again.
 * Returns the API base URL of this build (from the login request URL: `VITE_API_URL`, or the web
 * origin); the response is never read. Fails with the missing account prerequisite when the sign-in
 * settles on MFA or "Email not verified".
 */
export async function signInThroughForm(page: Page): Promise<string> {
  const { email, password } = readCredentials()
  await expect(page.getByRole('heading', { name: 'Sign in to your account' })).toBeVisible()
  assertOnAppOrigin(page, 'to type the E2E credentials')

  const login: { url?: string; refused?: unknown } = {}
  const anyRequest = '**/*'
  const guardCredentials = async (route: Route): Promise<void> => {
    const request = route.request()
    if (!isCredentialRequest({ method: request.method(), url: request.url(), body: request.postData() }, password)) {
      return route.fallback()
    }
    try {
      assertSafeTarget(request.url(), 'a request carrying the E2E credentials')
    } catch (error) {
      login.refused ??= error
      return route.abort('blockedbyclient')
    }
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith(LOGIN_PATH)) login.url = request.url()
    return route.fallback()
  }
  await page.route(anyRequest, guardCredentials)
  try {
    await fillSecret(page.getByLabel('Email', { exact: true }), email)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('button', { name: 'Enter your password', exact: true }).click()
    await fillSecret(page.getByLabel('Password', { exact: true }), password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect
      .poll(() => login.url !== undefined || login.refused !== undefined, {
        message: 'the login request was not sent (did the form reject E2E_EMAIL or E2E_PASSWORD?)',
      })
      .toBe(true)
  } finally {
    await page.unroute(anyRequest, guardCredentials)
  }
  if (login.refused !== undefined) throw login.refused
  if (login.url === undefined) throw new Error('the login request was not sent')
  const apiBase = login.url.slice(0, login.url.lastIndexOf(LOGIN_PATH))

  const landed = await settledLanding(page)
  if (landed !== null && landed !== 'app') throw new Error(PREREQUISITE[landed])
  return apiBase
}

/** True when the browser holds a session (the token itself is never read here). */
export async function hasSession(page: Page): Promise<boolean> {
  return page.evaluate(() => window.localStorage.getItem('access_token') !== null)
}

export async function storedValue(page: Page, key: string): Promise<string | null> {
  return page.evaluate((name) => window.localStorage.getItem(name), key)
}

interface ApiCallResult {
  status: number
  body: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Payload of an API response body, with the app's `extractData` rule (`{ data: { data: T } }` or `{ data: T }`). */
export function apiData(body: unknown): unknown {
  if (!isRecord(body)) return body
  const inner = body.data
  if (isRecord(inner) && !Array.isArray(inner) && 'data' in inner) return inner.data
  return 'data' in body ? body.data : body
}

function errorMessage(body: unknown): string {
  if (!isRecord(body)) return ''
  const source = isRecord(body.data) ? body.data : body
  return typeof source.message === 'string' ? source.message : ''
}

/**
 * Setup and teardown through the API with the session the test already holds. The request runs inside
 * the page (`fetch` with the app's stored token and team header): these helpers never read the token.
 * The session itself (the worker's storage state, which holds it) stays in worker memory only; it is
 * never printed or persisted. The API base is checked against the PROD guard when the helper is
 * created, and every call checks that the page is on the app origin first.
 */
export class AppApi {
  private readonly page: Page
  private readonly base: string

  constructor(page: Page, base: string) {
    assertSafeTarget(base, 'the API base')
    this.page = page
    this.base = base
  }

  private async onApp(): Promise<void> {
    if (!this.page.url().startsWith(e2eEnv().baseUrl)) await this.page.goto(appPath('/'))
  }

  async call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    await this.onApp()
    assertOnAppOrigin(this.page, `the API call ${method} ${path}`)
    const result: ApiCallResult = await this.page.evaluate(
      async ({ base, method, path, body }) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        const token = window.localStorage.getItem('access_token')
        if (token) headers.Authorization = `Bearer ${token}`
        const teamId = window.localStorage.getItem('allye_current_team_id')
        if (teamId) headers['X-Team-Id'] = teamId
        const response = await fetch(`${base}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        let parsed: unknown = null
        try {
          parsed = await response.json()
        } catch {
          parsed = null
        }
        return { status: response.status, body: parsed }
      },
      { base: this.base, method, path, body },
    )
    if (result.status >= 400) {
      throw new Error(`${method} ${path} failed with HTTP ${result.status}${errorMessage(result.body) ? `: ${errorMessage(result.body)}` : ''}`)
    }
    return apiData(result.body)
  }

  async currentTeamId(): Promise<string | null> {
    await this.onApp()
    return storedValue(this.page, 'allye_current_team_id')
  }
}

/** Reads a string field of an API object, failing with a clear message when it is missing. */
export function field(value: unknown, key: string, what: string): string {
  const raw = isRecord(value) ? value[key] : undefined
  if (typeof raw === 'string' && raw !== '') return raw
  if (typeof raw === 'number') return String(raw)
  throw new Error(`${what}: the API response has no "${key}"`)
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
