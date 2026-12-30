// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { KbSpace, KbTreeNode } from '@/types/kb.types'
import {
  KB_SEARCH_LIMIT,
  buildSearchParams,
  parseSearchInput,
  resolveUnderParam,
  widerScopes,
} from '../kb-search-state'
import { cpuNow } from '@/test/cpu-time'

const space = (key: string, id = `id-${key}`): KbSpace =>
  ({ id, key, name: key, space_kind: 'project', project_id: null, project_key: null, archived: false }) as unknown as KbSpace
const node = (title: string, short_id: string, id = `n-${short_id}`): KbTreeNode =>
  ({ id, short_id, title, parent_id: null, has_children: false }) as unknown as KbTreeNode

const spaces = [space('ALY'), space('~me'), space('_company')]
const nodes = [
  node('Welcome', 'aaaaaaaaaa'),
  node('Welcome guide', 'bbbbbbbbbb'),
  node('Árvore de Decisão', 'cccccccccc'),
  node('Runbook', 'dddddddddd'),
  node('Runbook', 'eeeeeeeeee'),
  node('Release notes', 'ffffffffff'),
  node('Release plan', 'gggggggggg'),
]
const ctx = { spaces, treeNodes: nodes }

describe('parseSearchInput (AC-09)', () => {
  it('returns plain text untouched', () => {
    expect(parseSearchInput('  hello   world ', ctx)).toEqual({ query: 'hello world' })
  })

  it('resolves in:KEY case-insensitively to a space token and strips it', () => {
    expect(parseSearchInput('deploy in:aly', ctx)).toEqual({
      query: 'deploy',
      space: { key: 'ALY', id: 'id-ALY' },
    })
    expect(parseSearchInput('IN:~ME notes', ctx).space?.key).toBe('~me')
    expect(parseSearchInput('in:_company', ctx).space?.key).toBe('_company')
  })

  it('reports no-space when the key matches nothing, and keeps the rest', () => {
    expect(parseSearchInput('deploy in:NOPE', ctx)).toEqual({ query: 'deploy', error: 'no-space' })
    expect(parseSearchInput('in:', ctx).error).toBe('no-space')
  })

  it('resolves under: exact title (case and accent insensitive) with a quoted multi-word title', () => {
    expect(parseSearchInput('under:"release notes" x', ctx)).toEqual({
      query: 'x',
      under: { shortId: 'ffffffffff', title: 'Release notes' },
    })
    expect(parseSearchInput('under:arvore', ctx).under?.shortId).toBe('cccccccccc')
    expect(parseSearchInput('under:"arvore de decisao"', ctx).under?.shortId).toBe('cccccccccc')
  })

  it('prefers an exact match over a prefix match', () => {
    expect(parseSearchInput('under:welcome', ctx).under?.shortId).toBe('aaaaaaaaaa')
  })

  it('accepts a unique prefix', () => {
    expect(parseSearchInput('under:welcome.', ctx).error).toBe('no-page')
    expect(parseSearchInput('under:"release n"', ctx).under?.shortId).toBe('ffffffffff')
  })

  it('treats an ambiguous title or prefix as no match', () => {
    expect(parseSearchInput('under:runbook', ctx).error).toBe('no-page')
    expect(parseSearchInput('under:"release"', ctx).error).toBe('no-page')
  })

  it('reports no-page for unknown or empty under, and no-space first when both fail', () => {
    expect(parseSearchInput('under:zzz', ctx)).toEqual({ query: '', error: 'no-page' })
    expect(parseSearchInput('under:', ctx).error).toBe('no-page')
    expect(parseSearchInput('under:zzz in:NOPE', ctx).error).toBe('no-space')
  })

  it('keeps the first token of each kind and drops repeats', () => {
    const out = parseSearchInput('in:aly in:~me under:runbook2 under:welcome', ctx)
    expect(out.space?.key).toBe('ALY')
  })

  it('does not treat in: inside a word as a token', () => {
    expect(parseSearchInput('login:aly main:x', ctx)).toEqual({ query: 'login:aly main:x' })
  })

  it('bounds the remaining query to 500 characters', () => {
    expect(parseSearchInput('a'.repeat(900), ctx).query).toHaveLength(500)
  })

  it('stays linear on hostile input and never throws', () => {
    const hostile = ['in:'.repeat(20000), 'under:"'.repeat(20000), `under:${'('.repeat(50000)}`, '\\'.repeat(50000), ' '.repeat(100000) + 'x']
    for (const text of hostile) {
      const start = cpuNow()
      expect(() => parseSearchInput(text, ctx)).not.toThrow()
      expect(cpuNow() - start).toBeLessThan(500)
    }
  })

  it('treats html and regex characters as plain text', () => {
    expect(parseSearchInput('<img src=x onerror=1> (a|b)* [', ctx).query).toBe('<img src=x onerror=1> (a|b)* [')
  })
})

describe('buildSearchParams (BR-05)', () => {
  it('sends exactly q, space, under_page, include_personal and limit', () => {
    expect(buildSearchParams({ query: 'x', spaceKey: 'ALY', underShortId: 'abcdefghij' })).toEqual({
      q: 'x',
      space: 'ALY',
      under_page: 'abcdefghij',
      include_personal: true,
      limit: 20,
    })
    expect(KB_SEARCH_LIMIT).toBe(20)
  })

  it('omits an undefined space and under_page (keys absent)', () => {
    const params = buildSearchParams({ query: 'x' })
    expect(Object.keys(params).sort()).toEqual(['include_personal', 'limit', 'q'])
  })
})

describe('resolveUnderParam (AC-08)', () => {
  it('resolves a short id present in the loaded tree to its title', () => {
    expect(resolveUnderParam('ffffffffff', nodes)).toEqual({ shortId: 'ffffffffff', title: 'Release notes' })
  })

  it('ignores a foreign, unknown, missing or malformed under', () => {
    expect(resolveUnderParam('zzzzzzzzzz', nodes)).toBeUndefined()
    expect(resolveUnderParam(undefined, nodes)).toBeUndefined()
    expect(resolveUnderParam('bad', nodes)).toBeUndefined()
    expect(resolveUnderParam('ffffffffff', [])).toBeUndefined()
  })
})

describe('widerScopes (BR-05 pills)', () => {
  const under = { shortId: 'ffffffffff', title: 'Release notes' }
  it('folder scope widens to this space then all spaces', () => {
    expect(widerScopes({ space: 'ALY', under })).toEqual([
      { level: 'space', scope: { space: 'ALY' } },
      { level: 'all', scope: {} },
    ])
  })
  it('space scope widens to all spaces only', () => {
    expect(widerScopes({ space: 'ALY' })).toEqual([{ level: 'all', scope: {} }])
  })
  it('all spaces has nothing wider', () => {
    expect(widerScopes({})).toEqual([])
  })
  it('an under without a space skips straight to all spaces', () => {
    expect(widerScopes({ under })).toEqual([{ level: 'all', scope: {} }])
  })
})
