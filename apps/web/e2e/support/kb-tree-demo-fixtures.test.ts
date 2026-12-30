// @vitest-environment node
// Unit tests of the KB tree demo data and its `/api` router (ALY-253.8, AC-32): the captures depend on the
// board shape (Allye › Decisions with 14 pages, the D-88 page, folders iff children) and on answers the app reads.
import { describe, expect, it } from 'vitest'
import { buildKbTreeDemo, DEMO_DECISION_TITLE, demoPage, demoSlug, routeDemoApi } from './kb-tree-demo-fixtures.ts'

const NOW = Date.UTC(2026, 9, 26, 12, 0, 0)
const demo = buildKbTreeDemo(NOW)
const answer = (method: string, url: string) => {
  const parsed = new URL(url, 'http://localhost')
  return routeDemoApi(demo, method, parsed.pathname, parsed.searchParams, 'allyelight')
}
const data = (url: string): unknown => (answer('GET', url)?.body as { data: unknown }).data

describe('KB tree demo data', () => {
  it('lists Company, the projects and Personal in that order, with no team space', () => {
    expect(demo.spaces.map((s) => `${s.space_kind}:${s.key}`)).toEqual(['company:_company', 'project:ALY', 'project:SHOP', 'project:DEMO', 'personal:~me'])
    expect(demo.spaces.find((s) => s.key === 'DEMO')?.capabilities.write).toBe(false)
  })

  it('models the board: Allye › Decisions holds 14 pages and the D-88 page sits inside it', () => {
    const aly = demo.trees.get('ALY') ?? []
    const decisions = aly.find((n) => n.title === 'Decisions')
    expect(decisions?.has_children).toBe(true)
    expect(aly.filter((n) => n.parent_id === decisions?.id)).toHaveLength(14)
    expect(demoPage(demo, DEMO_DECISION_TITLE).parent_id).toBe(decisions?.id)
  })

  it('marks a node as a folder exactly when it has children, with unique well-formed short ids', () => {
    const nodes = [...demo.trees.values()].flat()
    for (const node of nodes) expect(node.has_children).toBe(nodes.some((n) => n.parent_id === node.id))
    expect(new Set(nodes.map((n) => n.short_id)).size).toBe(nodes.length)
    for (const node of nodes) expect(node.short_id).toMatch(/^[A-Za-z0-9]{10}$/)
  })

  it('builds slugs from titles without accents or punctuation', () => {
    expect(demoSlug('RBAC — Roles e Permissões')).toBe('rbac-roles-e-permissoes')
    expect(demoSlug(DEMO_DECISION_TITLE)).toBe('demo-24-d-88-the-profile-cache-never-carries-the-acceptance')
  })
})

describe('routeDemoApi', () => {
  it('answers the profile with one team and the user settings with the run theme', () => {
    expect((data('/api/auth/profile') as { teams: unknown[] }).teams).toHaveLength(1)
    expect(data('/api/user-settings')).toEqual({ theme: 'allyelight' })
  })

  it('answers each whole-space tree with its nodes and capabilities, and not found for an unknown space', () => {
    const tree = data('/api/kb/spaces/~me/tree') as { nodes: unknown[]; capabilities: { write: boolean } }
    expect(tree.nodes).toEqual(demo.trees.get('~me'))
    expect(tree.capabilities.write).toBe(true)
    expect(answer('GET', '/api/kb/spaces/NOPE/tree')?.status).toBe(404)
  })

  it('resolves a page by its short id and answers not found for anything else', () => {
    const target = demoPage(demo, DEMO_DECISION_TITLE)
    expect(data(`/api/kb/pages/resolve?path=${encodeURIComponent(`/kb/ALY/${target.short_id}`)}`)).toEqual(target)
    expect(answer('GET', '/api/kb/pages/resolve?path=%2Fkb%2FALY%2Fzzzzzzzzzz')?.status).toBe(404)
    expect(data(`/api/kb/pages/${target.id}`)).toEqual(target)
  })

  it('leaves unknown routes to the caller', () => {
    expect(answer('GET', '/api/projects')).toBeNull()
    expect(answer('DELETE', `/api/kb/pages/${demoPage(demo, DEMO_DECISION_TITLE).id}`)).toBeNull()
  })
})
