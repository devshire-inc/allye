import { describe, expect, it } from 'vitest'
import { authReturnPath, sessionReturnPath } from '../auth-return-path'

describe('sessionReturnPath (ALY-275 AC-12, D-13)', () => {
  it.each(['abcd', 'abcde', 'abcdef', 'abcdef0', 'abcdef01', '0123', '89ab'])('keeps a valid id %s on /live and /hq/live', (id) => {
    expect(sessionReturnPath('/live', `?session=${id}`)).toBe(`/live?session=${id}`)
    expect(sessionReturnPath('/hq/live', `?session=${id}`)).toBe(`/live?session=${id}`)
  })

  it.each([
    ['uppercase hex', '?session=ABCD'],
    ['mixed case', '?session=abCD'],
    ['3 characters', '?session=abc'],
    ['9 characters', '?session=abcdef012'],
    ['not hex', '?session=abcg'],
    ['empty value', '?session='],
    ['no value', '?session'],
    ['space', '?session=abcd%20'],
    ['trailing space', '?session=abcd '],
    ['newline', '?session=abcd\u000a'],
    ['null byte', '?session=abcd\u0000'],
    ['a foreign param', '?foo=1'],
    ['a duplicate session param', '?session=abcd&session=abce'],
    ['the OAuth code alone', '?code=1'],
    ['a hash in the search', '?session=abcd#x'],
    ['a different key case', '?Session=abcd'],
    ['a search without the question mark', 'session=abcd'],
    ['an empty search', ''],
    ['only a question mark', '?'],
  ])('drops %s', (_name, search) => {
    expect(sessionReturnPath('/live', search)).toBeNull()
    expect(sessionReturnPath('/hq/live', search)).toBeNull()
  })

  it.each([
    '/live/x',
    '/live/',
    '/livex',
    '/hq/livex',
    '/hq/live/x',
    '/hq/hq/live',
    '/LIVE',
    '/',
    '',
    '/hq',
    '/hq/',
    '/projects',
    '/kb',
    '/login',
    '//live',
    '//evil.example/live',
    '/\\live',
    '\\live',
    '/live\u0000',
    '/live\u000a',
    '/live\u007f',
    'live',
    'https://evil.example/live',
    '/hq/auth/callback',
    '/auth/callback',
    '/auth/live',
    '/live/../auth/callback',
  ])('returns null for the pathname %j', (pathname) => {
    expect(sessionReturnPath(pathname, '?session=abcd')).toBeNull()
  })

  it.each([
    ['?session=abcd&code=xyz', '/live?session=abcd'],
    ['?code=xyz&session=abcd', '/live?session=abcd'],
    ['?session=abcd&foo=1&bar=2', '/live?session=abcd'],
    ['?session=abcd&', '/live?session=abcd'],
    ['?session=%61bcd', '/live?session=abcd'],
  ])('keeps only the session parameter of %s', (search, expected) => {
    expect(sessionReturnPath('/live', search)).toBe(expected)
    expect(sessionReturnPath('/hq/live', search)).toBe(expected)
  })

  it('never returns anything under /auth, with or without ?code=', () => {
    expect(sessionReturnPath('/hq/auth/callback', '?code=1')).toBeNull()
    expect(sessionReturnPath('/auth/callback', '?code=1&session=abcd')).toBeNull()
    expect(sessionReturnPath('/live', '?code=xyz')).toBeNull()
    expect(sessionReturnPath('/live', '?session=abcd&code=xyz')).not.toContain('code')
  })

  it('returns a path the reader accepts unchanged', () => {
    const path = sessionReturnPath('/hq/live', '?session=abcd')
    expect(path).toBe('/live?session=abcd')
    expect(authReturnPath(path)).toBe('/live?session=abcd')
  })

  it('survives a round trip through encodeURIComponent and authReturnPath', () => {
    const path = sessionReturnPath('/live', '?session=abcd01')
    expect(authReturnPath(decodeURIComponent(encodeURIComponent(path ?? '')))).toBe('/live?session=abcd01')
  })
})
