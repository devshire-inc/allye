import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatRedirectHost } from '@/v2/screens/auth/lib/redirect-host'
import { oauthService } from '@/services/oauth.service'

const ON_DEVICE = 'an app on this device'

describe('formatRedirectHost', () => {
  it('describes an empty host as a native app link', () => {
    expect(formatRedirectHost('')).toEqual({ text: 'a native app link (no website host)', hint: null })
  })

  it.each(['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '127.1.2.3', '127.255.255.255', '[::1]'])(
    'gives loopback %s the on-device hint and shows the host itself',
    (host) => {
      expect(formatRedirectHost(host)).toEqual({ text: host, hint: ON_DEVICE })
    },
  )

  it.each(['localhost.evil.com', '127.evil.com', '2130706433', '0x7f.1', 'user@host', '127.0.0.256', '127.0.0', '127.0.0.1.5', 'localhost..', '[::2]', 'example.com'])(
    'gives %s no hint and shows it as given',
    (host) => {
      expect(formatRedirectHost(host)).toEqual({ text: host, hint: null })
    },
  )

  it('shows punycode undecoded', () => {
    expect(formatRedirectHost('xn--80ak6aa92e.com')).toEqual({ text: 'xn--80ak6aa92e.com', hint: null })
  })

  it('leaves a host of exactly 120 characters unchanged', () => {
    const host = `${'a'.repeat(57)}.${'b'.repeat(58)}.com`
    expect(host).toHaveLength(120)
    expect(formatRedirectHost(host).text).toBe(host)
  })

  it('shortens a long host on label boundaries and keeps the whole registrable label', () => {
    const host = `${Array.from({ length: 30 }, () => 'aaaa').join('.')}.evilgoogle.com`
    expect(host.length).toBeGreaterThan(120)
    const { text, hint } = formatRedirectHost(host)
    expect(hint).toBeNull()
    expect(text.endsWith('evilgoogle.com')).toBe(true)
    expect(text).not.toContain('…google.com')
    const [head, tail] = text.split('…')
    expect(head.replace(/\.$/, '').length).toBeLessThanOrEqual(60)
    expect(head.replace(/\.$/, '').split('.').every((l) => l === 'aaaa')).toBe(true)
    expect(tail.length).toBeLessThanOrEqual(40)
    expect(tail.split('.').every((l) => l === 'aaaa' || l === 'evilgoogle' || l === 'com')).toBe(true)
  })

  it('keeps the last two labels even when they exceed 40 characters', () => {
    const big = 'b'.repeat(45)
    const host = `${Array.from({ length: 30 }, () => 'aaaa').join('.')}.${big}.com`
    const { text } = formatRedirectHost(host)
    expect(text.endsWith(`…${big}.com`)).toBe(true)
    expect(text.length).toBeLessThan(host.length)
  })

  it('keeps the registrable label whole on a long host with a trailing dot', () => {
    const big = 'x'.repeat(45)
    const host = `${'aaaa.'.repeat(30)}${big}.com.`
    expect(host).toHaveLength(200)
    const { text } = formatRedirectHost(host)
    expect(text.endsWith(`…${big}.com.`)).toBe(true)
    expect(text.length).toBeLessThan(host.length)
  })

  it('does not throw on degenerate long hosts', () => {
    for (const host of ['a'.repeat(200), `${'a'.repeat(100)}.${'b'.repeat(100)}`, '.'.repeat(200), `${'a.'.repeat(100)}.`, `..${'a'.repeat(130)}`]) {
      expect(() => formatRedirectHost(host)).not.toThrow()
      expect(typeof formatRedirectHost(host).text).toBe('string')
    }
  })
})

describe('WHATWG URL hostnames for custom schemes (AC-10)', () => {
  it('reads the authority host of a non-special scheme', () => {
    expect(new URL('cursor://vscode/x').hostname).toBe('vscode')
  })
  it('gives an empty hostname for a single-slash custom scheme', () => {
    expect(new URL('myapp:/cb').hostname).toBe('')
  })
})

describe('interaction schema redirect_host (AC-01)', () => {
  const uid = 'uid_123'
  const base = {
    interaction_uid: uid,
    client: { id: 'c1', display_name: 'App' },
    resource: 'https://mcp.allye.app/mcp',
    scopes: ['mcp:tools'],
    eligible_tenants: [],
    expires_at: '2026-11-30T10:00:00.000Z',
    csrf_token: 'a'.repeat(43),
  }

  function serve(body: unknown) {
    vi.stubEnv('VITE_OAUTH_ISSUER_URL', 'https://api.allye.app/oauth/v2')
    localStorage.setItem('access_token', 't')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(body) }))
  }

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    localStorage.removeItem('access_token')
  })

  it('keeps redirect_host when present', async () => {
    serve({ ...base, redirect_host: 'cursor.sh' })
    expect((await oauthService.getConsentInteraction(uid)).redirect_host).toBe('cursor.sh')
  })

  it('defaults redirect_host to an empty string when absent', async () => {
    serve(base)
    expect((await oauthService.getConsentInteraction(uid)).redirect_host).toBe('')
  })
})
