// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PUSH_TAG,
  DEFAULT_PUSH_URL,
  PUSH_TAG_RE,
  PUSH_URL_RE,
  checkPushTag,
  checkPushUrl,
  pushSessionId,
} from '@/lib/pwa/push-url'

describe('checkPushUrl (ALY-275 AC-08, BR-03)', () => {
  it('keeps the two accepted shapes', () => {
    expect(checkPushUrl('/hq/live')).toBe('/hq/live')
    expect(checkPushUrl('/hq/live?session=abcd')).toBe('/hq/live?session=abcd')
    expect(checkPushUrl('/hq/live?session=0123abcd')).toBe('/hq/live?session=0123abcd')
    expect(checkPushUrl('/hq/live?session=a1b2c3')).toBe('/hq/live?session=a1b2c3')
  })

  const rejected: Array<[string, unknown]> = [
    ['protocol relative', '//evil'],
    ['protocol relative to a host and path', '//evil.example/hq/live'],
    ['absolute', 'https://x'],
    ['absolute to the same path', 'https://example.com/hq/live'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['path traversal', '/hq/live/../admin'],
    ['encoded traversal', '/hq/live/%2e%2e/admin'],
    ['encoded dots only', '%2e%2e'],
    ['sub path', '/hq/live/x'],
    ['other area', '/hq/kb'],
    ['no leading slash', 'hq/live'],
    ['a foreign parameter', '/hq/live?x=1'],
    ['a foreign parameter after the id', '/hq/live?session=abcd&x=1'],
    ['a foreign parameter before the id', '/hq/live?x=1&session=abcd'],
    ['an uppercase id', '/hq/live?session=ABCD'],
    ['a 9 character id', '/hq/live?session=0123abcd9'],
    ['a 3 character id', '/hq/live?session=abc'],
    ['an empty id', '/hq/live?session='],
    ['a non hex id', '/hq/live?session=abcg'],
    ['a trailing hash', '/hq/live?session=abcd#x'],
    ['a trailing hash on the plain path', '/hq/live#x'],
    ['a trailing newline', '/hq/live\n'],
    ['a trailing newline after the id', '/hq/live?session=abcd\n'],
    ['a trailing carriage return', '/hq/live\r'],
    ['a leading space', ' /hq/live'],
    ['a trailing space', '/hq/live '],
    ['a nul character', '/hq/live\u0000'],
    ['a line separator', '/hq/live '],
    ['an empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { url: '/hq/live?session=abcd' }],
    ['an array', ['/hq/live?session=abcd']],
    ['a boxed string', Object('/hq/live?session=abcd')],
  ]

  it.each(rejected)('falls back to /hq/live for %s', (_name, value) => {
    expect(checkPushUrl(value)).toBe(DEFAULT_PUSH_URL)
  })

  it('has the exact default', () => {
    expect(DEFAULT_PUSH_URL).toBe('/hq/live')
  })

  it('keeps the regex exact: no flags, anchored', () => {
    expect(PUSH_URL_RE.flags).toBe('')
    expect(PUSH_URL_RE.source).toBe('^\\/hq\\/live(\\?session=[0-9a-f]{4,8})?$')
  })
})

describe('pushSessionId', () => {
  it('returns the validated id of a session url', () => {
    expect(pushSessionId('/hq/live?session=abcd')).toBe('abcd')
    expect(pushSessionId('/hq/live?session=0123abcd')).toBe('0123abcd')
  })

  it('returns null for plain Live and for anything that does not pass', () => {
    expect(pushSessionId('/hq/live')).toBeNull()
    expect(pushSessionId('/hq/live?session=ABCD')).toBeNull()
    expect(pushSessionId('/hq/live?session=abcd&x=1')).toBeNull()
    expect(pushSessionId('//evil')).toBeNull()
    expect(pushSessionId('/hq/live?session=abcd\n')).toBeNull()
  })
})

describe('checkPushTag (ALY-275 AC-08)', () => {
  const longest = 'a'.repeat(32)

  it('keeps a valid tag', () => {
    expect(checkPushTag('abc')).toBe('abc')
    expect(checkPushTag('A_b-9')).toBe('A_b-9')
    expect(checkPushTag('x')).toBe('x')
    expect(checkPushTag(longest)).toBe(longest)
  })

  const rejected: Array<[string, unknown]> = [
    ['33 characters', 'a'.repeat(33)],
    ['an empty tag', ''],
    ['a space', 'a b'],
    ['a slash', 'a/b'],
    ['a dot', 'a.b'],
    ['a plus', 'a+b'],
    ['an equals sign', 'abc='],
    ['a trailing newline', `${longest.slice(0, 8)}\n`],
    ['a non ascii letter', 'café'],
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
    ['an object', { tag: 'abc' }],
    ['an array', ['abc']],
  ]

  it.each(rejected)('falls back to allye-live for %s', (_name, value) => {
    expect(checkPushTag(value)).toBe(DEFAULT_PUSH_TAG)
  })

  it('has the exact default and regex', () => {
    expect(DEFAULT_PUSH_TAG).toBe('allye-live')
    expect(PUSH_TAG_RE.flags).toBe('')
    expect(PUSH_TAG_RE.source).toBe('^[A-Za-z0-9_-]{1,32}$')
  })
})
