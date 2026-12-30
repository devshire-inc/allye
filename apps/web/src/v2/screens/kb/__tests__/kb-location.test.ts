// @vitest-environment node
import { matchPath } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { ROUTE_PATTERNS } from '@v2/switch/route-ids'
import type { KbTreeNode } from '@/types/kb.types'
import { kbLevelTo, parseKbLocation, parseKbSearchParams, resolveKbLevel } from '../kb-location'

const none = { spaceParam: null }

describe('parseKbLocation', () => {
  it.each([
    ['/kb', '', { kind: 'home', ...none }],
    ['/kb/', '', { kind: 'home', ...none }],
    ['/KB', '', { kind: 'home', ...none }],
    ['/kb', '?space=ALY', { kind: 'home', spaceParam: 'ALY' }],
    ['/kb/search', '', { kind: 'search', ...none }],
    ['/kb/Search/', '?space=ALY', { kind: 'search', spaceParam: 'ALY' }],
    ['/kb/trash/ALY', '', { kind: 'trash', spaceKey: 'ALY', ...none }],
    ['/kb/trash/~me', '', { kind: 'trash', spaceKey: '~me', ...none }],
    ['/kb/ALY', '', { kind: 'space', spaceKey: 'ALY', ...none }],
    ['/kb/~me', '?space=X', { kind: 'space', spaceKey: '~me', spaceParam: 'X' }],
    ['/kb/ALY/intro-abcdefghij', '', { kind: 'page', spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij', ...none }],
    ['/kb/ALY/abcdefghij', '', { kind: 'page', spaceKey: 'ALY', slugAndShortId: 'abcdefghij', ...none }],
    ['/kb/A%20B/x%2Dabcdefghij', '', { kind: 'page', spaceKey: 'A B', slugAndShortId: 'x-abcdefghij', ...none }],
  ])('%s%s', (pathname, search, expected) => {
    expect(parseKbLocation(pathname, search)).toEqual(expected)
  })

  it.each(['/kb/trash', '/kb/search/x', '/kb/trash/a/b', '/kb/a/b/c', '/kbx', '/other', '/', '/kb//x'])(
    '%s is unknown (reserved segments are never space keys)',
    (pathname) => {
      expect(parseKbLocation(pathname, '').kind).toBe('unknown')
    },
  )

  it('keeps a malformed escape as is instead of throwing', () => {
    expect(parseKbLocation('/kb/%E0%A4%A', '')).toEqual({ kind: 'space', spaceKey: '%E0%A4%A', ...none })
  })

  it('ignores an empty ?space=', () => {
    expect(parseKbLocation('/kb', '?space=')).toEqual({ kind: 'home', ...none })
  })

  it('agrees with ROUTE_PATTERNS.kb: every pattern is a known kind, nothing else under /kb is', () => {
    const samples: Record<string, string> = {
      '/kb': '/kb',
      '/kb/search': '/kb/search',
      '/kb/trash/:spaceKey': '/kb/trash/ALY',
      '/kb/:spaceKey': '/kb/ALY',
      '/kb/:spaceKey/:slugAndShortId': '/kb/ALY/p-abcdefghij',
    }
    expect(Object.keys(samples).sort()).toEqual([...ROUTE_PATTERNS.kb].sort())
    for (const pattern of ROUTE_PATTERNS.kb) {
      const path = samples[pattern]
      expect(matchPath(pattern, path)).not.toBeNull()
      expect(parseKbLocation(path, '').kind).not.toBe('unknown')
    }
  })
})

describe('parseKbSearchParams (ALY-160.6, BR-05)', () => {
  it('reads q, space and a well-formed under short id', () => {
    expect(parseKbSearchParams('?q=hello%20world&space=ALY&under=abcdefghij')).toEqual({
      q: 'hello world',
      space: 'ALY',
      under: 'abcdefghij',
    })
  })

  it('defaults to an empty q and no space or under', () => {
    expect(parseKbSearchParams('')).toEqual({ q: '', space: null, under: undefined })
  })

  it.each(['short', 'abcdefghijk', 'abc-defghij', 'x-abcdefghij', 'abcdefghi!', '<script>', '../../etc', 'abcdefghi\u00e9', ' abcdefghij', ''])(
    'ignores a malformed under %j',
    (under) => {
      expect(parseKbSearchParams(`?q=a&under=${encodeURIComponent(under)}`).under).toBeUndefined()
    },
  )

  it('keeps the first under when repeated and never reads it from other keys', () => {
    expect(parseKbSearchParams('?under=abcdefghij&under=zzzzzzzzzz').under).toBe('abcdefghij')
    expect(parseKbSearchParams('?Under=abcdefghij').under).toBeUndefined()
  })

  it('keeps spaceParam of the search location unchanged', () => {
    expect(parseKbLocation('/kb/search', '?space=ALY&under=abcdefghij')).toEqual({ kind: 'search', spaceParam: 'ALY' })
  })
})

const node = (id: string, shortId: string, parentId: string | null): KbTreeNode => ({
  id,
  short_id: shortId,
  url_path: `/kb/ALY/p-${shortId}`,
  space_kind: 'project',
  parent_id: parentId,
  title: id,
  position: 'a',
  has_children: false,
  version: 1,
  revision: 1,
  updated_at: '2026-01-01T00:00:00Z',
})

const spaceA = [node('f1', 'folderAAAA', null), node('c1', 'childAAAAA', 'f1'), node('leaf', 'leafAAAAAA', null)]
const spaceB = [node('f2', 'folderBBBB', null), node('c2', 'childBBBBB', 'f2')]
const noLevel = { kind: 'space', spaceKey: 'ALY', spaceParam: null }

describe('level parameter of the space location (ALY-161.6, BR-06, AC-12)', () => {
  it('keeps a well-formed short id on the space location', () => {
    expect(parseKbLocation('/kb/ALY', '?level=folderAAAA')).toEqual({ ...noLevel, level: 'folderAAAA' })
  })

  it('does not add level to other kinds', () => {
    expect(parseKbLocation('/kb/ALY/intro-abcdefghij', '?level=folderAAAA')).toEqual({
      kind: 'page',
      spaceKey: 'ALY',
      slugAndShortId: 'intro-abcdefghij',
      spaceParam: null,
    })
    expect(parseKbLocation('/kb', '?level=folderAAAA')).toEqual({ kind: 'home', spaceParam: null })
  })

  const invalid = [
    '',
    'short',
    'folderAAAAA',
    '//evil',
    'javascript:alert(1)',
    '%2F%2Fevil',
    '..',
    '../../etc',
    'x-folderAAAA',
    ' folderAAAA',
    'folderAAA\u00e9',
    '\uff26olderAAA',
    'a'.repeat(5000),
    'folderAAAA%00',
  ]

  it.each(invalid)('drops the malformed level %j with output identical to no level', (raw) => {
    const location = parseKbLocation('/kb/ALY', `?level=${encodeURIComponent(raw)}`)
    expect(location).toEqual(noLevel)
    expect(Object.keys(location).sort()).toEqual(Object.keys(noLevel).sort())
    expect(JSON.stringify(location)).not.toContain(raw === '' ? 'level' : raw)
  })

  it('drops a double-encoded or raw percent-encoded value', () => {
    expect(parseKbLocation('/kb/ALY', '?level=%252F%252Fevil')).toEqual(noLevel)
    expect(parseKbLocation('/kb/ALY', '?level=%2F%2Fevil')).toEqual(noLevel)
  })

  it('drops repeated level params even when the first is valid', () => {
    expect(parseKbLocation('/kb/ALY', '?level=folderAAAA&level=childAAAAA')).toEqual(noLevel)
    expect(parseKbLocation('/kb/ALY', '?level=a&level=b')).toEqual(noLevel)
    expect(parseKbLocation('/kb/ALY', '?Level=folderAAAA')).toEqual(noLevel)
  })

  it('drops level when combined with ?space=', () => {
    expect(parseKbLocation('/kb/ALY', '?space=OTHER&level=folderAAAA')).toEqual({ ...noLevel, spaceParam: 'OTHER' })
    expect(parseKbLocation('/kb/ALY', '?level=folderAAAA&space=')).toEqual({ ...noLevel, level: 'folderAAAA' })
  })

  describe('resolveKbLevel', () => {
    it('returns the folder id when the short id is a folder of the loaded tree', () => {
      expect(resolveKbLevel('folderAAAA', spaceA)).toBe('f1')
    })

    it('returns undefined (space root) for undefined, another space or team, deleted, leaf and malformed ids', () => {
      expect(resolveKbLevel(undefined, spaceA)).toBeUndefined()
      expect(resolveKbLevel('folderBBBB', spaceA)).toBeUndefined()
      expect(resolveKbLevel('folderAAAA', spaceB)).toBeUndefined()
      expect(resolveKbLevel('deletedAAA', spaceA)).toBeUndefined()
      expect(resolveKbLevel('leafAAAAAA', spaceA)).toBeUndefined()
      expect(resolveKbLevel('childAAAAA', spaceA)).toBeUndefined()
      expect(resolveKbLevel('//evil', spaceA)).toBeUndefined()
      expect(resolveKbLevel('folderAAAA', [])).toBeUndefined()
    })

    it('treats a deleted folder like one that never existed', () => {
      const afterDelete = spaceA.filter((n) => n.id !== 'f1')
      expect(resolveKbLevel('folderAAAA', afterDelete)).toBe(resolveKbLevel('neverExist', afterDelete))
    })
  })

  describe('kbLevelTo', () => {
    it('builds pathname and search from URLSearchParams for a valid short id', () => {
      expect(kbLevelTo('/kb/ALY', 'folderAAAA')).toEqual({ pathname: '/kb/ALY', search: '?level=folderAAAA' })
    })

    it('returns the bare pathname for the root or an invalid id and never echoes the raw value', () => {
      expect(kbLevelTo('/kb/ALY', undefined)).toEqual({ pathname: '/kb/ALY', search: '' })
      const out = kbLevelTo('/kb/ALY', '//evil')
      expect(out).toEqual({ pathname: '/kb/ALY', search: '' })
      expect(JSON.stringify(out)).not.toContain('evil')
    })
  })
})
