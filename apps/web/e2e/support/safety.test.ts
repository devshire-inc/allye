// @vitest-environment node
// Unit tests of the e2e safety checks: navigation stays in the app, teardown touches only this
// run's records, and credential-bearing requests are recognized for the host check.
import { describe, expect, it } from 'vitest'
import { E2eGuardError } from './prod-guard.ts'
import { appRelativePath, assertOwnedByRun, isCredentialRequest } from './safety.ts'

const BASE = 'https://staging.example/hq/'

describe('appRelativePath', () => {
  it('turns router paths into paths under the /hq/ base', () => {
    expect(appRelativePath('/settings', BASE)).toBe('settings')
    expect(appRelativePath('/', BASE)).toBe('')
    expect(appRelativePath('/kb/~me/page-ab12cd34ef', BASE)).toBe('kb/~me/page-ab12cd34ef')
    expect(appRelativePath('projects/ALY/tasks', BASE)).toBe('projects/ALY/tasks')
    expect(appRelativePath('//evil.com', BASE)).toBe('evil.com')
  })

  it('refuses paths that resolve off the app origin', () => {
    expect(() => appRelativePath('/https://evil.com', BASE)).toThrow(E2eGuardError)
    // Off-origin although its pathname is under /hq/: only the origin check catches it.
    expect(() => appRelativePath('/https://evil.com/hq/x', BASE)).toThrow(E2eGuardError)
    expect(() => appRelativePath('/\\/evil.com', BASE)).toThrow(E2eGuardError)
    expect(() => appRelativePath('javascript:alert(1)', BASE)).toThrow(E2eGuardError)
  })

  it('refuses paths that stay on the origin but leave the /hq/ base', () => {
    expect(() => appRelativePath('/\\evil.com', BASE)).toThrow(E2eGuardError)
    expect(() => appRelativePath('/../x', BASE)).toThrow(E2eGuardError)
    expect(() => appRelativePath('/%2e%2e/x', BASE)).toThrow(E2eGuardError)
  })

  it('names the target host, never the path', () => {
    expect(() => appRelativePath('/https://u:s3cret@evil.com/x', BASE)).toThrow(/evil\.com/)
    expect(() => appRelativePath('/https://u:s3cret@evil.com/x', BASE)).not.toThrow(/s3cret/)
  })
})

describe('assertOwnedByRun', () => {
  const prefix = 'e2e-20261014t153012-a1b2c3-'

  it('accepts the titles this run created, including edited ones', () => {
    expect(() => assertOwnedByRun(`${prefix}desktop-spec`, prefix, 'spec ALY-1')).not.toThrow()
    expect(() => assertOwnedByRun(`${prefix}mobile-kb-page-edited`, prefix, 'KB page')).not.toThrow()
  })

  it('refuses a record of someone else or of another run', () => {
    expect(() => assertOwnedByRun('Login with magic link', prefix, 'spec ALY-1')).toThrow(E2eGuardError)
    expect(() => assertOwnedByRun('e2e-20261013t000000-ffffff-desktop-spec', prefix, 'spec ALY-2')).toThrow(E2eGuardError)
    expect(() => assertOwnedByRun(` ${prefix}desktop-spec`, prefix, 'spec ALY-3')).toThrow(E2eGuardError)
  })

  it('refuses a record without a title', () => {
    expect(() => assertOwnedByRun(undefined, prefix, 'task ALY-1.1')).toThrow(E2eGuardError)
    expect(() => assertOwnedByRun('', prefix, 'task ALY-1.1')).toThrow(E2eGuardError)
    expect(() => assertOwnedByRun(42, prefix, 'task ALY-1.1')).toThrow(/task ALY-1\.1/)
  })

  it('refuses a prefix that is not an e2e run prefix', () => {
    expect(() => assertOwnedByRun('anything', '', 'spec ALY-1')).toThrow(E2eGuardError)
    expect(() => assertOwnedByRun('Real spec', 'Real', 'spec ALY-1')).toThrow(E2eGuardError)
  })
})

describe('isCredentialRequest', () => {
  // Quote, space and ampersand change under JSON and URL encoding, so each encoded form is its own branch.
  const password = 'S3cret "pass"&1'
  const request = (method: string, url: string, body: string | null = null) => ({ method, url, body })

  it('flags the login endpoint on any origin', () => {
    expect(isCredentialRequest(request('POST', 'https://api.staging.example/api/auth/login'), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://api.allye.app/api/auth/login?x=1'), password)).toBe(true)
  })

  it('flags the endpoints of a code by e-mail on any origin, and no others that look like them', () => {
    expect(isCredentialRequest(request('POST', 'https://api.allye.app/api/auth/code'), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://api.allye.app/api/auth/code/verify'), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://api.allye.app/api/auth/code/confirm/verify'), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://api.staging.example/api/auth/codes'), password)).toBe(false)
  })

  it('flags any request whose body carries the password or a password field', () => {
    expect(isCredentialRequest(request('POST', 'https://evil.example/collect', `raw=${password}`), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://evil.example/collect', JSON.stringify({ p: password })), password)).toBe(true)
    expect(isCredentialRequest(request('PUT', 'https://evil.example/x', '{"password": "other"}'), password)).toBe(true)
    expect(isCredentialRequest(request('POST', 'https://evil.example/x', 'user=a&password=b'), password)).toBe(true)
    expect(isCredentialRequest(request('PATCH', 'https://evil.example/x', `pwd=${encodeURIComponent(password)}`), password)).toBe(true)
  })

  it('ignores other requests', () => {
    expect(isCredentialRequest(request('GET', 'https://api.staging.example/api/auth/profile'), password)).toBe(false)
    expect(isCredentialRequest(request('POST', 'https://api.staging.example/api/tasks', '{"title":"x"}'), password)).toBe(false)
    expect(isCredentialRequest(request('POST', 'https://api.staging.example/api/tasks', null), password)).toBe(false)
  })
})
