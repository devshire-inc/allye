import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  extractShortId,
  isNotFoundShape,
  kbAbsoluteUrl,
  scrubKbPath,
  scrubKbText,
  toCanonicalSuffix,
} from '@/lib/kb-url'
import { KbApiError } from '@/services/kb.service'

afterEach(() => vi.unstubAllEnvs())

describe('extractShortId', () => {
  it('takes the text after the last hyphen', () => {
    expect(extractShortId('deploy-guide-k7Xp3mQ9ab')).toBe('k7Xp3mQ9ab')
  })
  it('uses the whole segment when there is no slug', () => {
    expect(extractShortId('k7Xp3mQ9ab')).toBe('k7Xp3mQ9ab')
  })
  it('keeps case', () => {
    expect(extractShortId('x-AbCdEfGhIj')).toBe('AbCdEfGhIj')
  })
  it('returns null for malformed segments', () => {
    expect(extractShortId('')).toBeNull()
    expect(extractShortId('title-')).toBeNull()
    expect(extractShortId('title-short')).toBeNull()
    expect(extractShortId('title-k7Xp3mQ9a%2F')).toBeNull()
    expect(extractShortId(undefined)).toBeNull()
  })
})

describe('isNotFoundShape', () => {
  const err = (status: number, code: KbApiError['code']) => new KbApiError({ status, code, message: 'x' })
  it('treats unknown, unreadable and malformed answers alike', () => {
    expect(isNotFoundShape(err(404, 'KB_NOT_FOUND'))).toBe(true)
    expect(isNotFoundShape(err(403, 'KB_FORBIDDEN'))).toBe(true)
    expect(isNotFoundShape(err(400, null))).toBe(true)
    expect(isNotFoundShape(err(422, 'KB_INVALID_CONTENT'))).toBe(true)
  })
  it('does not hide server failures', () => {
    expect(isNotFoundShape(err(500, null))).toBe(false)
    expect(isNotFoundShape(new Error('network'))).toBe(false)
    expect(isNotFoundShape(null)).toBe(false)
  })
})

describe('scrubKbPath', () => {
  it('reduces a page path to /kb/:space/:shortId and drops query and hash', () => {
    expect(scrubKbPath('/kb/ALY/deploy-guide-k7Xp3mQ9ab')).toBe('/kb/ALY/k7Xp3mQ9ab')
    expect(scrubKbPath('/kb/~me/secret-title-k7Xp3mQ9ab?q=secret#section')).toBe('/kb/~me/k7Xp3mQ9ab')
    expect(scrubKbPath('/kb/_company/k7Xp3mQ9ab')).toBe('/kb/_company/k7Xp3mQ9ab')
  })
  it('leaves non-kb paths untouched', () => {
    expect(scrubKbPath('/projects/ALY/specs/ALY-1')).toBe('/projects/ALY/specs/ALY-1')
    expect(scrubKbPath('/kbx/a/b-c')).toBe('/kbx/a/b-c')
    expect(scrubKbPath('/')).toBe('/')
  })
  it('keeps the reserved routes without query', () => {
    expect(scrubKbPath('/kb')).toBe('/kb')
    expect(scrubKbPath('/kb/search?q=private')).toBe('/kb/search')
    expect(scrubKbPath('/kb/trash/ALY')).toBe('/kb/trash/ALY')
  })
  it('matches /kb case-insensitively and emits lowercase', () => {
    expect(scrubKbPath('/KB/ALY/Secret-Title-k7Xp3mQ9ab')).toBe('/kb/ALY/k7Xp3mQ9ab')
    expect(scrubKbPath('/Kb')).toBe('/kb')
    expect(scrubKbPath('/KB/Search?q=x')).toBe('/kb/search')
  })
  it('collapses an unparseable page segment to the space only', () => {
    expect(scrubKbPath('/kb/ALY/some secret title')).toBe('/kb/ALY')
  })
})

describe('scrubKbText', () => {
  it('rewrites every /kb page path inside free text', () => {
    const out = scrubKbText('GET /kb/ALY/my-private-page-k7Xp3mQ9ab?x=1 failed at /kb/~me/other-AbCdEfGhIj')
    expect(out).toContain('/kb/ALY/k7Xp3mQ9ab')
    expect(out).toContain('/kb/~me/AbCdEfGhIj')
    expect(out).not.toContain('private')
  })
  it('handles uppercase /KB and percent-encoded forms', () => {
    expect(scrubKbText('at /KB/ALY/Leaky-Title-k7Xp3mQ9ab')).toBe('at /kb/ALY/k7Xp3mQ9ab')
    const encoded = scrubKbText('/login?redirect=%2Fkb%2FALY%2Fleaky-title-k7Xp3mQ9ab%3Fq%3Dsecret')
    expect(encoded).toBe('/login?redirect=%2Fkb%2FALY%2Fk7Xp3mQ9ab')
    expect(scrubKbText('%2Fapi%2Fkb%2Fpages%2Fabc')).toBe('%2Fapi%2Fkb%2Fpages%2Fabc')
  })
  it('leaves other text alone', () => {
    expect(scrubKbText('GET /api/kb/pages/abc failed')).toBe('GET /api/kb/pages/abc failed')
  })
})

describe('toCanonicalSuffix', () => {
  it('appends the fragment to the server url_path', () => {
    expect(toCanonicalSuffix('/kb/ALY/deploy-guide-k7Xp3mQ9ab', '#install')).toBe(
      '/kb/ALY/deploy-guide-k7Xp3mQ9ab#install',
    )
    expect(toCanonicalSuffix('/kb/ALY/deploy-guide-k7Xp3mQ9ab')).toBe('/kb/ALY/deploy-guide-k7Xp3mQ9ab')
  })
  it('refuses anything that is not an in-app /kb path', () => {
    expect(toCanonicalSuffix('https://evil.example/kb/a/b')).toBeNull()
    expect(toCanonicalSuffix('//evil.example')).toBeNull()
    expect(toCanonicalSuffix('/projects')).toBeNull()
    expect(toCanonicalSuffix(undefined)).toBeNull()
  })
})

describe('absolute url', () => {
  it('kbAbsoluteUrl joins the configured web origin and the canonical path', () => {
    vi.stubEnv('VITE_KB_WEB_ORIGIN', 'https://app.example.com/hq/')
    expect(kbAbsoluteUrl('/kb/ALY/x-k7Xp3mQ9ab')).toBe('https://app.example.com/hq/kb/ALY/x-k7Xp3mQ9ab')
  })
})
