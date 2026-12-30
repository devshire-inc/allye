// @vitest-environment node
// Unit tests of the e2e PROD guard (AC-10). Vitest picks them up (vitest.config.ts include), so they
// run in CI with test:cov; Playwright's testMatch (`*.spec.ts`) leaves them alone.
import { describe, expect, it } from 'vitest'
import { assertNonProdHost, E2eGuardError, resolveE2eBaseUrl } from './prod-guard.ts'

const refuses = (url: string | undefined, allowed?: string) =>
  expect(() => resolveE2eBaseUrl(url, allowed)).toThrow(E2eGuardError)

const HML = 'staging.allye.app,api-staging.allye.app'
const BASE = 'https://staging.allye.app/hq/'

const refusesTarget = (url: string, allowed?: string, base: string = BASE) =>
  expect(() => assertNonProdHost(url, base, allowed, 'the login request')).toThrow(E2eGuardError)

const acceptsTarget = (url: string, allowed?: string, base: string = BASE) =>
  expect(() => assertNonProdHost(url, base, allowed, 'the login request')).not.toThrow()

describe('resolveE2eBaseUrl: PROD refusal', () => {
  it('refuses the PROD web app and the PROD API', () => {
    refuses('https://allye.app/hq')
    refuses('https://api.allye.app')
    refuses('https://app.allye.app/hq')
    refuses('https://www.allye.app')
    refuses('https://ALLYE.app./hq')
    refuses('https://allye.app./hq')
  })

  it('refuses PROD even when E2E_ALLOWED_HOSTS lists it', () => {
    refuses('https://allye.app/hq', 'allye.app,api.allye.app')
    refuses('https://allye.app./hq', 'allye.app.')
    refuses('https://api.allye.app', '*.allye.app')
    refuses('https://stagingprod.allye.app/hq', '*.allye.app')
    refuses('https://allye.app', 'app')
  })

  it('refuses the PROD Cloudflare Pages project and its previews', () => {
    refuses('https://allye-app.pages.dev/hq', 'pages.dev')
    refuses('https://abc123.allye-app.pages.dev/hq', '*.pages.dev')
  })

  it('refuses the legacy devshire.app hosts, even when allowlisted', () => {
    refuses('https://devshire.app')
    refuses('https://allye.devshire.app/hq')
    refuses('https://allye-api.devshire.app', 'devshire.app,*.devshire.app')
  })

  it('refuses *.allye.app hosts that are not named, including look-alikes of a named one', () => {
    refuses('https://staging.allye.app/hq')
    for (const host of ['evilstaging.allye.app', 'stagingprod.allye.app', 'staging-x.allye.app', 'staging-allye.app', 'staging.allye.app.evil.com', 'x.staging.allye.app', 'staging.allye.app.allye.app']) {
      refuses(`https://${host}/hq`, HML)
    }
  })

  it('does not let a wildcard or another entry unlock a host of the product domain', () => {
    refuses('https://api.allye.app', HML)
    refuses('https://api.allye.app', `api.allye.app,${HML},*.allye.app`)
    refuses('https://mcp.allye.app', 'mcp.allye.app')
    refuses('https://x.staging.allye.app/hq', `${HML},*.staging.allye.app`)
  })

  it('refuses hosts outside the allowlist', () => {
    refuses('https://example.com/hq')
    refuses('https://web-staging.pages.dev/hq')
    refuses('http://192.168.0.10:3000/hq')
  })

  it('refuses a missing, invalid or non-http URL', () => {
    refuses(undefined)
    refuses('')
    refuses('localhost:3000/hq')
    refuses('not a url')
    refuses('file:///tmp/hq')
    refuses('ftp://localhost/hq')
  })

  it('never echoes URL credentials in the refusal message', () => {
    expect(() => resolveE2eBaseUrl('https://user:s3cret@allye.app/hq', undefined)).toThrow(E2eGuardError)
    expect(() => resolveE2eBaseUrl('https://user:s3cret@allye.app/hq', undefined)).not.toThrow(/s3cret/)
  })
})

describe('resolveE2eBaseUrl: allowed hosts', () => {
  it('accepts localhost and 127.0.0.1', () => {
    expect(resolveE2eBaseUrl('http://localhost:8080/hq', undefined)).toBe('http://localhost:8080/hq/')
    expect(resolveE2eBaseUrl('http://127.0.0.1:3000/hq/', undefined)).toBe('http://127.0.0.1:3000/hq/')
  })

  it('accepts a host of the product domain that E2E_ALLOWED_HOSTS names', () => {
    expect(resolveE2eBaseUrl('https://staging.allye.app/hq', HML)).toBe('https://staging.allye.app/hq/')
    expect(resolveE2eBaseUrl('https://api-staging.allye.app/hq', HML)).toBe('https://api-staging.allye.app/hq/')
  })

  it('accepts hosts from E2E_ALLOWED_HOSTS (exact or subdomain, optional *. prefix)', () => {
    const allowed = ' web-staging.pages.dev , *.example.com,'
    expect(resolveE2eBaseUrl('https://web-staging.pages.dev/hq', allowed)).toBe('https://web-staging.pages.dev/hq/')
    expect(resolveE2eBaseUrl('https://staging.example.com/hq', allowed)).toBe('https://staging.example.com/hq/')
    expect(resolveE2eBaseUrl('https://example.com/hq', allowed)).toBe('https://example.com/hq/')
  })
})

describe('resolveE2eBaseUrl: /hq basename', () => {
  it('appends /hq to a bare origin and keeps an explicit /hq', () => {
    expect(resolveE2eBaseUrl('http://localhost:3000', undefined)).toBe('http://localhost:3000/hq/')
    expect(resolveE2eBaseUrl('http://localhost:3000/', undefined)).toBe('http://localhost:3000/hq/')
    expect(resolveE2eBaseUrl('http://localhost:3000/hq', undefined)).toBe('http://localhost:3000/hq/')
    expect(resolveE2eBaseUrl('http://localhost:3000/hq/?x=1#y', undefined)).toBe('http://localhost:3000/hq/')
  })

  it('refuses any other path (the base is the web origin, optionally followed by /hq)', () => {
    refuses('http://localhost:3000/hq/login')
    refuses('http://localhost:3000/app')
  })
})

describe('assertNonProdHost: hosts the run sends data to (login request, API base)', () => {
  it('accepts a named API, the base host, localhost and 127.0.0.1', () => {
    acceptsTarget('https://api-staging.allye.app/api/auth/login', HML)
    acceptsTarget('https://API-STAGING.allye.app./api/auth/login', HML)
    acceptsTarget('https://staging.allye.app/api/auth/login', HML)
    acceptsTarget('http://localhost:3001/api/auth/login', undefined, 'http://localhost:3000/hq/')
    acceptsTarget('http://127.0.0.1:3001', undefined, 'http://localhost:3000/hq/')
  })

  it('accepts the base host and E2E_ALLOWED_HOSTS', () => {
    acceptsTarget('https://web-staging.pages.dev/api/auth/login', 'web-staging.pages.dev', 'https://web-staging.pages.dev/hq/')
    acceptsTarget('https://api.staging.example.com', '*.example.com', 'https://staging.example.com/hq/')
  })

  it('refuses PROD API hosts from an HML or local base, even when allowlisted', () => {
    refusesTarget('https://api.allye.app/api/auth/login')
    refusesTarget('https://allye.app/api/auth/login', 'allye.app')
    refusesTarget('https://api.allye.app./api/auth/login', '*.allye.app')
    refusesTarget('https://stagingprod.allye.app/api/auth/login', '*.allye.app')
    refusesTarget('https://allye-api.devshire.app/api/auth/login', 'devshire.app')
    refusesTarget('https://api.allye.app', undefined, 'http://localhost:3000/hq/')
  })

  it('refuses PROD and look-alike hosts as targets while the HML API host is allowed', () => {
    refusesTarget('https://api.allye.app/api/auth/login', HML, 'https://api-staging.allye.app/hq/')
    refusesTarget('https://allye.app/api/auth/login', 'allye.app')
    refusesTarget('https://app.allye.app/api/auth/login', '*.allye.app')
    refusesTarget('https://api-staging.allye.app.evil.com/api/auth/login', HML)
    refusesTarget('https://evilapi-staging.allye.app/api/auth/login', HML)
    refusesTarget('https://x.api-staging.allye.app/api/auth/login', 'api-staging.allye.app')
  })

  it('refuses hosts that are neither the base, local nor allowlisted', () => {
    refusesTarget('https://api.example.com/api/auth/login')
    refusesTarget('https://staging.allye.app.evil.com/api/auth/login')
    refusesTarget('https://evilstaging.allye.app/api/auth/login')
  })

  it('refuses an invalid or non-http URL without echoing it', () => {
    refusesTarget('not a url')
    refusesTarget('ftp://api-staging.allye.app')
    expect(() => assertNonProdHost('https://u:s3cret@api.allye.app', BASE, undefined, 'the API')).not.toThrow(/s3cret/)
  })
})
