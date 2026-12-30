import { describe, expect, it } from 'vitest'

import { postTermsReturnPath, safeReturnPath } from '../../lib/safe-return-path'

describe('safeReturnPath', () => {
  const CORPUS = [
    '//evil',
    '\\\\evil',
    'https://evil.example',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '/hq//evil',
    '/hq/\\evil',
    '/hq/%2F%2Fevil',
    '/hq/%2f%2fevil',
    '/%5Cevil',
    '///evil',
    '/\\/evil',
    'https:/\\evil',
    '/a\nb',
    '/a\u0000b',
    '/a%0d%0ab',
    'evil',
    '',
    null,
    undefined,
  ]

  it('falls back to root for every unsafe return path in the fuzz corpus', () => {
    for (const raw of CORPUS) expect(safeReturnPath(raw as string | null | undefined), String(raw)).toBe('/')
  })

  it('keeps a plain in-app path and a consent path', () => {
    expect(safeReturnPath('/projects/x?y=1')).toBe('/projects/x?y=1')
    expect(safeReturnPath('/hq/projects/x')).toBe('/projects/x')
    expect(safeReturnPath('/oauth/consent?interaction_uid=abc')).toBe('/oauth/consent?interaction_uid=abc')
  })

  it('drops a consent path with a forged uid', () => {
    expect(safeReturnPath('/oauth/consent?interaction_uid=a%2F..%2Fb')).toBe('/')
  })
})

describe('postTermsReturnPath', () => {
  it.each([
    '/accept-terms',
    '/accept-terms?redirect=/x',
    '/accept-terms#top',
    '/hq/accept-terms',
    '/ACCEPT-TERMS',
    '/accept-terms/x',
    '/accept-terms/',
    '/accept%2Dterms',
    '/hq',
    '/hq/',
  ])('sends %s to the root', (raw) => {
    expect(postTermsReturnPath(raw)).toBe('/')
  })

  it('leaves every other path as safeReturnPath returns it', () => {
    for (const raw of ['/projects/x?y=1', '/hq/projects/x', '/accept-termsx', '/oauth/consent?interaction_uid=abc', '//evil', null]) {
      expect(postTermsReturnPath(raw), String(raw)).toBe(safeReturnPath(raw))
    }
  })
})
