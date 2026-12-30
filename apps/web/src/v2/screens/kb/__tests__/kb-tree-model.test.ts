import { describe, expect, it } from 'vitest'
import type { KbTree } from '@/types/kb.types'
import { parseKbLocation } from '../kb-location'
import { buildKbSpaceEntries } from '../kb-sidebar-state'
import {
  KB_TILE_TONE_CLASSES,
  buildKbTreeGroups,
  kbRevealPath,
  kbScopeToken,
  kbSelectedRowId,
  kbSpaceRowId,
  kbSpaceTile,
  kbSpaceVisibility,
  type KbTreeRow,
  type KbTreeSources,
} from '../kb-tree-model'
import { FULL_CAPS, makeKbSpace, makeKbSpaceSet, makeKbTree, makeKbTreeNode } from './harness'

// ALY-253.2: the pure row model of the KB tree pane (BR-01, BR-02, BR-08, BR-09, BR-11, BR-12, D-16..D-19, NFR-03).

const ready = (tree: KbTree) => ({ status: 'success' as const, data: tree })

/** ALY: Decisions (folder) > ADR-1 (page), Roadmap (page). */
function alyTree(): KbTree {
  return makeKbTree([
    makeKbTreeNode('dec', { title: 'Decisions', has_children: true, position: 'a0' }),
    makeKbTreeNode('adr', { title: 'ADR-1', parent_id: 'dec', position: 'a0' }),
    makeKbTreeNode('road', { title: 'Roadmap', position: 'a1' }),
  ])
}

function entries() {
  return buildKbSpaceEntries([
    ...makeKbSpaceSet(),
    makeKbSpace({ id: 'space-bea', key: 'SHOP', name: 'Shop', project_key: 'SHOP' }),
  ])
}

function trees(over: KbTreeSources = {}): KbTreeSources {
  return {
    _company: ready(makeKbTree([makeKbTreeNode('hb', { title: 'Handbook' })])),
    ALY: ready(alyTree()),
    SHOP: ready(makeKbTree([], { read: true, write: false, delete: false })),
    '~me': ready(makeKbTree([])),
    ...over,
  }
}

const none = () => new Set<string>()
const rowsOf = (groups: ReturnType<typeof buildKbTreeGroups>) => groups.flatMap((g) => g.rows)
const row = (groups: ReturnType<typeof buildKbTreeGroups>, id: string) => rowsOf(groups).find((r) => r.id === id) as KbTreeRow

describe('buildKbTreeGroups (ALY-253 BR-01, BR-02, BR-08)', () => {
  it('lists COMPANY, PROJECTS (list order) and PERSONAL with one depth-0 space row each', () => {
    const groups = buildKbTreeGroups({ entries: entries(), trees: trees(), expandedFor: none, selectedId: null })
    expect(groups.map((g) => g.id)).toEqual(['company', 'projects', 'personal'])
    expect(groups.map((g) => g.rows.map((r) => r.id))).toEqual([['space:_company'], ['space:ALY', 'space:SHOP'], ['space:~me']])
    for (const r of rowsOf(groups)) {
      expect(r).toMatchObject({ kind: 'space', depth: 0, parentId: null, node: null, href: null })
    }
  })

  it('omits a group with no space (no company, no project) but always keeps PERSONAL', () => {
    const only = buildKbSpaceEntries([makeKbSpace({ id: 'space-me', space_kind: 'personal', key: '~me', project_id: null, project_key: null })])
    const groups = buildKbTreeGroups({ entries: only, trees: {}, expandedFor: none, selectedId: null })
    expect(groups.map((g) => g.id)).toEqual(['personal'])
  })

  it('shows "<summary> · N pages" data and direct-children counts on collapsed space rows', () => {
    const groups = buildKbTreeGroups({ entries: entries(), trees: trees(), expandedFor: none, selectedId: null })
    expect(row(groups, 'space:ALY')).toMatchObject({
      childCount: 2,
      hasChildren: true,
      expanded: false,
      space: { kind: 'project', summary: 'project', pageCount: 3, status: 'ready', capabilities: FULL_CAPS },
    })
    expect(row(groups, 'space:SHOP').space).toMatchObject({ summary: 'project · read only', pageCount: 0 })
    expect(row(groups, 'space:SHOP')).toMatchObject({ childCount: 0, hasChildren: false })
    expect(row(groups, 'space:_company').space).toMatchObject({ summary: 'company', pageCount: 1 })
    expect(row(groups, 'space:~me').space).toMatchObject({ summary: 'only you', pageCount: 0 })
  })

  it('renders only the space row while its tree is pending or failed, with that status', () => {
    const groups = buildKbTreeGroups({
      entries: entries(),
      trees: trees({ ALY: { status: 'pending' }, SHOP: { status: 'error' } }),
      expandedFor: () => new Set(['space:ALY', 'space:SHOP']),
      selectedId: null,
    })
    expect(groups[1].rows.map((r) => r.id)).toEqual(['space:ALY', 'space:SHOP'])
    expect(row(groups, 'space:ALY').space?.status).toBe('pending')
    expect(row(groups, 'space:SHOP').space?.status).toBe('error')
  })

  it('descends only into expanded rows; folder iff has_children, pages carry a safe href and no count', () => {
    const expanded = new Set(['space:ALY', 'dec'])
    const groups = buildKbTreeGroups({
      entries: entries(),
      trees: trees(),
      expandedFor: (key) => (key === 'ALY' ? expanded : none()),
      selectedId: 'adr',
    })
    expect(groups[1].rows.map((r) => [r.id, r.kind, r.depth])).toEqual([
      ['space:ALY', 'space', 0],
      ['dec', 'folder', 1],
      ['adr', 'page', 2],
      ['road', 'page', 1],
      ['space:SHOP', 'space', 0],
    ])
    expect(row(groups, 'dec')).toMatchObject({ parentId: 'space:ALY', childCount: 1, hasChildren: true, expanded: true, href: null, title: 'Decisions' })
    expect(row(groups, 'adr')).toMatchObject({ parentId: 'dec', childCount: 0, hasChildren: false, expanded: false, selected: true, href: '/kb/ALY/adr-adrxxxxxxx' })
    expect(rowsOf(groups).filter((r) => r.selected).map((r) => r.id)).toEqual(['adr'])
  })

  it('treats a page whose has_children is false as a page even when expanded ids name it (BR-02)', () => {
    const groups = buildKbTreeGroups({
      entries: entries(),
      trees: trees(),
      expandedFor: () => new Set(['space:ALY', 'road']),
      selectedId: null,
    })
    expect(row(groups, 'road')).toMatchObject({ kind: 'page', expanded: false })
  })

  it('drops an unsafe url_path to a null href', () => {
    const tree = makeKbTree([makeKbTreeNode('x', { url_path: 'javascript:alert(1)' })])
    const groups = buildKbTreeGroups({ entries: entries(), trees: trees({ ALY: ready(tree) }), expandedFor: () => new Set(['space:ALY']), selectedId: null })
    expect(row(groups, 'x').href).toBeNull()
  })
})

describe('kbSelectedRowId (BR-11: selection from the URL only)', () => {
  const t = trees()
  const at = (path: string, search = '') => kbSelectedRowId(parseKbLocation(path, search), t)

  it('maps page, ?level folder, space and root routes', () => {
    expect(at('/kb/ALY/adr-1-adrxxxxxxx')).toBe('adr')
    expect(at('/kb/ALY', '?level=decxxxxxxx')).toBe('dec')
    expect(at('/kb/ALY', '?level=roadxxxxxx')).toBe('space:ALY')
    expect(at('/kb/ALY')).toBe('space:ALY')
    expect(at('/kb')).toBeNull()
  })

  it('selects nothing for a page not in the cached tree, search or trash', () => {
    expect(at('/kb/ALY/gone-zzzzzzzzzz')).toBeNull()
    expect(at('/kb/search', '?q=x')).toBeNull()
    expect(at('/kb/trash/ALY')).toBeNull()
  })
})

describe('kbRevealPath (BR-07)', () => {
  const nodes = alyTree().nodes
  it('returns the space row then the ancestors, root first; the folder itself only when asked', () => {
    expect(kbRevealPath(nodes, 'ALY', 'adr')).toEqual(['space:ALY', 'dec'])
    expect(kbRevealPath(nodes, 'ALY', 'dec')).toEqual(['space:ALY'])
    expect(kbRevealPath(nodes, 'ALY', 'dec', true)).toEqual(['space:ALY', 'dec'])
    expect(kbRevealPath(nodes, 'ALY', 'unknown')).toEqual(['space:ALY'])
  })
})

describe('kbScopeToken (BR-09, D-19)', () => {
  const scopeNodes = [
    makeKbTreeNode('dec', { title: 'Architecture Decisions', has_children: true }),
    makeKbTreeNode('adr', { title: 'ADR-1', parent_id: 'dec' }),
    makeKbTreeNode('road', { title: 'Roadmap' }),
  ]
  const groups = buildKbTreeGroups({
    entries: entries(),
    trees: trees({ ALY: ready(makeKbTree(scopeNodes)) }),
    expandedFor: () => new Set(['space:ALY', 'dec']),
    selectedId: null,
  })

  it('all, in:<KEY>, under:<12 lowercased chars> and the page parent scope', () => {
    expect(kbScopeToken(null)).toEqual({ chip: 'all', params: {} })
    expect(kbScopeToken(row(groups, 'space:ALY'))).toEqual({ chip: 'in:ALY', params: { space: 'ALY' } })
    expect(kbScopeToken(row(groups, 'dec'))).toEqual({ chip: 'under:architecture', params: { space: 'ALY', under: 'decxxxxxxx' } })
    expect(kbScopeToken(row(groups, 'adr'), scopeNodes)).toEqual({ chip: 'under:architecture', params: { space: 'ALY', under: 'decxxxxxxx' } })
    expect(kbScopeToken(row(groups, 'road'), scopeNodes)).toEqual({ chip: 'in:ALY', params: { space: 'ALY' } })
  })
})

describe('space tiles and visibility (BR-12, D-17, D-18)', () => {
  it('CO and ME on their fixed pairs; a project gets its first 4 key chars on a stable pair', () => {
    expect(kbSpaceTile({ key: '_company', kind: 'company' })).toEqual({ text: 'CO', tone: 'company' })
    expect(kbSpaceTile({ key: '~me', kind: 'personal' })).toEqual({ text: 'ME', tone: 'personal' })
    const first = kbSpaceTile({ key: 'SHOPDEMO', kind: 'project' })
    expect(first.text).toBe('SHOP')
    expect(['accent', 'warn', 'blue', 'violet']).toContain(first.tone)
    expect(kbSpaceTile({ key: 'SHOPDEMO', kind: 'project' })).toEqual(first)
    const tones = new Set(['ALY', 'SHOP', 'DEMO', 'OPS', 'WEB', 'API', 'MOB', 'DOC'].map((key) => kbSpaceTile({ key, kind: 'project' }).tone))
    expect(tones.size).toBeGreaterThan(1)
  })

  it('maps every tone to ay token classes', () => {
    expect(KB_TILE_TONE_CLASSES).toEqual({
      accent: { text: 'text-ay-a', bg: 'bg-ay-as' },
      warn: { text: 'text-ay-warn', bg: 'bg-ay-ws' },
      blue: { text: 'text-ay-blue', bg: 'bg-ay-cs' },
      violet: { text: 'text-ay-vio', bg: 'bg-ay-r' },
      company: { text: 'text-ay-cyan', bg: 'bg-ay-cs' },
      personal: { text: 'text-ay-red', bg: 'bg-ay-rs' },
    })
  })

  it('visibility strings per kind', () => {
    expect(kbSpaceVisibility({ key: '_company', kind: 'company' })).toBe('everyone in the workspace')
    expect(kbSpaceVisibility({ key: 'ALY', kind: 'project' })).toBe('ALY members')
    expect(kbSpaceVisibility({ key: '~me', kind: 'personal' })).toBe('only you')
  })

  it('space rows carry the tile', () => {
    const groups = buildKbTreeGroups({ entries: entries(), trees: trees(), expandedFor: none, selectedId: null })
    expect(row(groups, 'space:ALY').space?.tile).toEqual(kbSpaceTile({ key: 'ALY', kind: 'project' }))
    expect(kbSpaceRowId('ALY')).toBe('space:ALY')
  })
})
