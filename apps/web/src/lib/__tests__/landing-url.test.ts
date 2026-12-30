// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

import { landingUrl } from '@/lib/landing-url'

afterEach(() => vi.unstubAllEnvs())

describe('landingUrl', () => {
  it('defaults to https://allye.app', () => {
    vi.stubEnv('VITE_LANDING_URL', '')
    expect(landingUrl('/terms')).toBe('https://allye.app/terms')
    expect(landingUrl('/privacy')).toBe('https://allye.app/privacy')
  })
  it('uses VITE_LANDING_URL', () => {
    vi.stubEnv('VITE_LANDING_URL', 'https://landing.example.test')
    expect(landingUrl('/terms')).toBe('https://landing.example.test/terms')
  })
  it('trims trailing slashes', () => {
    vi.stubEnv('VITE_LANDING_URL', 'https://landing.example.test//')
    expect(landingUrl('/privacy')).toBe('https://landing.example.test/privacy')
  })
  it('falls back on an invalid value', () => {
    vi.stubEnv('VITE_LANDING_URL', 'not a url')
    expect(landingUrl('/terms')).toBe('https://allye.app/terms')
  })
  it('falls back on a non-http(s) value', () => {
    vi.stubEnv('VITE_LANDING_URL', 'javascript:alert(1)')
    expect(landingUrl('/terms')).toBe('https://allye.app/terms')
    vi.stubEnv('VITE_LANDING_URL', 'ftp://example.test')
    expect(landingUrl('/terms')).toBe('https://allye.app/terms')
  })

  it('builds the waitlist link from the root path', () => {
    vi.stubEnv('VITE_LANDING_URL', '')
    expect(landingUrl('/')).toBe('https://allye.app/')
    vi.stubEnv('VITE_LANDING_URL', 'https://landing.example.test/')
    expect(landingUrl('/')).toBe('https://landing.example.test/')
  })

  it('builds docs links on the same validated base', () => {
    vi.stubEnv('VITE_LANDING_URL', '')
    expect(landingUrl('/docs/install/codex')).toBe('https://allye.app/docs/install/codex')
    vi.stubEnv('VITE_LANDING_URL', 'https://landing.example.test//')
    expect(landingUrl('/docs/mcp/allye-plugin')).toBe('https://landing.example.test/docs/mcp/allye-plugin')
  })
})
