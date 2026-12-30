import { buildHierarchy, safeKbPath } from '@/components/kb/kb-tree-utils'
import { extractShortId } from '@/lib/kb-url'
import type { KbCapabilities, KbTree, KbTreeNode } from '@/types/kb.types'
import { resolveKbLevel, type KbLocation } from './kb-location'
import type { KbSpaceEntries, KbSpaceEntry } from './kb-sidebar-state'

/**
 * Pure row model of the KB tree pane (ALY-253, option A `spaces_` minus Teams): the groups COMPANY, PROJECTS,
 * PERSONAL (BR-01), one depth-0 row per space and its nodes at depth 1..8 below the expanded rows only. A node is
 * a folder iff its cached `has_children` is true (BR-02). Selection comes from the URL only (BR-11): see
 * `kbSelectedRowId`. No React, no request: the caller memoizes `buildKbTreeGroups` on (trees, expansion,
 * selection) (NFR-03); the hierarchy of a tree is computed once per tree object.
 */

export type KbTreeRowKind = 'space' | 'folder' | 'page'
export type KbSpaceTone = 'accent' | 'warn' | 'blue' | 'violet' | 'company' | 'personal'
export type KbSpaceSummary = 'company' | 'project' | 'project · read only' | 'only you'
export type KbTreeStatus = 'pending' | 'error' | 'ready'

export interface KbSpaceTile {
  text: string
  tone: KbSpaceTone
}

/** What a space row knows about its space (BR-08, BR-12). */
export interface KbTreeSpaceInfo {
  name: string
  kind: KbSpaceEntry['kind']
  summary: KbSpaceSummary
  /** Nodes in the space's cached tree (0 until it loaded). */
  pageCount: number
  tile: KbSpaceTile
  /** The tree's capabilities, `null` until it loaded. */
  capabilities: KbCapabilities | null
  status: KbTreeStatus
}

/** The node part of a row, for the `Tree` pattern. */
export interface KbNodeRowRef {
  id: string
  title: string
  hasChildren: boolean
  node: KbTreeNode
}

export interface KbTreeRow {
  /** Space rows `space:<spaceKey>`; nodes their `id`. */
  id: string
  kind: KbTreeRowKind
  spaceKey: string
  /** Space rows `null`; top-level nodes `space:<spaceKey>`. */
  parentId: string | null
  /** Space 0, nodes 1..8. */
  depth: number
  /** Raw title (the caller shows "Untitled" for an empty one). */
  title: string
  /** Page rows only (`safeKbPath`); a space or folder title never navigates. */
  href: string | null
  /** Direct children; 0 on pages. */
  childCount: number
  hasChildren: boolean
  expanded: boolean
  /** From the URL only (BR-11). */
  selected: boolean
  /** `null` for space rows. */
  node: KbTreeNode | null
  space?: KbTreeSpaceInfo
}

export interface KbTreeGroup {
  id: 'company' | 'projects' | 'personal'
  rows: KbTreeRow[]
}

/** A tree query as the model reads it (`UseQueryResult<KbTree>` fits). */
export interface KbTreeSource {
  status: 'pending' | 'error' | 'success'
  data?: KbTree | undefined
}

export type KbTreeSources = Readonly<Record<string, KbTreeSource | undefined>>

export interface BuildKbTreeGroupsInput {
  entries: KbSpaceEntries
  trees: KbTreeSources
  /** Expanded row ids of a space (the space row's own flag is `space:<key>`). */
  expandedFor: (spaceKey: string) => ReadonlySet<string>
  selectedId: string | null
}

const SPACE_ROW_PREFIX = 'space:'
/** Depth of the deepest node the API returns (whole-space tree, cap 8). */
export const KB_TREE_MAX_DEPTH = 8

/** Row id of a space row. */
export function kbSpaceRowId(spaceKey: string): string {
  return SPACE_ROW_PREFIX + spaceKey
}

// ── Space presentation (BR-08, BR-12, D-16, D-17, D-18) ─────────────────────────────────────────────

/** Tile colour pairs: `ay` token classes only. */
export const KB_TILE_TONE_CLASSES: Readonly<Record<KbSpaceTone, { text: string; bg: string }>> = {
  accent: { text: 'text-ay-a', bg: 'bg-ay-as' },
  warn: { text: 'text-ay-warn', bg: 'bg-ay-ws' },
  blue: { text: 'text-ay-blue', bg: 'bg-ay-cs' },
  violet: { text: 'text-ay-vio', bg: 'bg-ay-r' },
  company: { text: 'text-ay-cyan', bg: 'bg-ay-cs' },
  personal: { text: 'text-ay-red', bg: 'bg-ay-rs' },
}

const PROJECT_TONES: readonly KbSpaceTone[] = ['accent', 'warn', 'blue', 'violet']

/** FNV-1a over UTF-16 code units: the same project key gives the same tone on every render and device. */
function stableHash(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function kbSpaceTile(entry: Pick<KbSpaceEntry, 'key' | 'kind'>): KbSpaceTile {
  if (entry.kind === 'company') return { text: 'CO', tone: 'company' }
  if (entry.kind === 'personal') return { text: 'ME', tone: 'personal' }
  return { text: Array.from(entry.key).slice(0, 4).join(''), tone: PROJECT_TONES[stableHash(entry.key) % PROJECT_TONES.length] }
}

/** Who can see a space (D-18): `/kb/spaces` has no team name. */
export function kbSpaceVisibility(entry: Pick<KbSpaceEntry, 'key' | 'kind'>): string {
  if (entry.kind === 'company') return 'everyone in the workspace'
  if (entry.kind === 'personal') return 'only you'
  return `${entry.key} members`
}

export function kbSpaceSummary(kind: KbSpaceEntry['kind'], capabilities: KbCapabilities | null): KbSpaceSummary {
  if (kind === 'company') return 'company'
  if (kind === 'personal') return 'only you'
  return capabilities && !capabilities.write ? 'project · read only' : 'project'
}

// ── Rows ────────────────────────────────────────────────────────────────────────────────────────────

const hierarchies = new WeakMap<KbTree, Map<string | null, KbTreeNode[]>>()

/** Children by parent id (`null` = space root), sorted; computed once per tree object. */
function childrenOf(tree: KbTree): Map<string | null, KbTreeNode[]> {
  let children = hierarchies.get(tree)
  if (!children) {
    children = buildHierarchy(tree.nodes).children
    hierarchies.set(tree, children)
  }
  return children
}

function spaceRows(entry: KbSpaceEntry, input: BuildKbTreeGroupsInput): KbTreeRow[] {
  const source = input.trees[entry.key]
  const tree = source?.data
  const status: KbTreeStatus = tree ? 'ready' : source?.status === 'error' ? 'error' : 'pending'
  const expanded = input.expandedFor(entry.key)
  const children = tree ? childrenOf(tree) : null
  const top = children?.get(null) ?? []
  const spaceId = kbSpaceRowId(entry.key)
  const capabilities = tree?.capabilities ?? null
  const rows: KbTreeRow[] = [
    {
      id: spaceId,
      kind: 'space',
      spaceKey: entry.key,
      parentId: null,
      depth: 0,
      title: entry.name,
      href: null,
      childCount: top.length,
      hasChildren: top.length > 0,
      expanded: expanded.has(spaceId),
      selected: input.selectedId === spaceId,
      node: null,
      space: {
        name: entry.name,
        kind: entry.kind,
        summary: kbSpaceSummary(entry.kind, capabilities),
        pageCount: tree?.nodes.length ?? 0,
        tile: kbSpaceTile(entry),
        capabilities,
        status,
      },
    },
  ]
  if (!children || !expanded.has(spaceId)) return rows

  // Depth-first, one pass, descending only into expanded folders.
  const stack: { node: KbTreeNode; depth: number; parentId: string }[] = []
  const pushChildren = (list: readonly KbTreeNode[], depth: number, parentId: string) => {
    for (let i = list.length - 1; i >= 0; i -= 1) stack.push({ node: list[i], depth, parentId })
  }
  pushChildren(top, 1, spaceId)
  while (stack.length > 0) {
    const { node, depth, parentId } = stack.pop() as (typeof stack)[number]
    const folder = node.has_children
    const own = children.get(node.id) ?? []
    const open = folder && expanded.has(node.id)
    rows.push({
      id: node.id,
      kind: folder ? 'folder' : 'page',
      spaceKey: entry.key,
      parentId,
      depth,
      title: node.title,
      href: folder ? null : safeKbPath(node.url_path),
      childCount: folder ? own.length : 0,
      hasChildren: folder,
      expanded: open,
      selected: input.selectedId === node.id,
      node,
    })
    if (open) pushChildren(own, depth + 1, node.id)
  }
  return rows
}

/** The pane's groups in order COMPANY, PROJECTS, PERSONAL; a group without spaces is omitted (BR-01). */
export function buildKbTreeGroups(input: BuildKbTreeGroupsInput): KbTreeGroup[] {
  const { company, projects, personal } = input.entries
  const groups: KbTreeGroup[] = []
  if (company) groups.push({ id: 'company', rows: spaceRows(company, input) })
  if (projects.length > 0) groups.push({ id: 'projects', rows: projects.flatMap((entry) => spaceRows(entry, input)) })
  groups.push({ id: 'personal', rows: spaceRows(personal, input) })
  return groups
}

// ── Selection, reveal, scope ────────────────────────────────────────────────────────────────────────

/**
 * The selected row from the URL (BR-11): page route → that page (once its tree is cached); `?level=` → that
 * folder (`resolveKbLevel`; unknown equals the space root) ; `/kb/:space` → the space row; `/kb` → none. Search,
 * trash and unknown routes give `null`: the caller keeps its previous selection there.
 */
export function kbSelectedRowId(location: KbLocation, trees: KbTreeSources): string | null {
  if (location.kind === 'space') {
    const nodes = trees[location.spaceKey]?.data?.nodes ?? []
    return resolveKbLevel(location.level, nodes) ?? kbSpaceRowId(location.spaceKey)
  }
  if (location.kind === 'page') {
    const shortId = extractShortId(location.slugAndShortId)
    if (!shortId) return null
    return trees[location.spaceKey]?.data?.nodes.find((n) => n.short_id === shortId)?.id ?? null
  }
  return null
}

/**
 * Rows to expand so `targetId` (UUID or short id) shows: the space row, then its ancestors root first, plus the
 * target itself when `includeTarget` (a `?level=` folder is shown expanded). Unknown target: the space row only.
 */
export function kbRevealPath(
  nodes: readonly KbTreeNode[],
  spaceKey: string,
  targetId: string,
  includeTarget = false,
): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const target = nodes.find((n) => n.id === targetId || n.short_id === targetId)
  const ancestors: string[] = []
  const seen = new Set<string>()
  let parent = target?.parent_id ? byId.get(target.parent_id) : undefined
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id)
    ancestors.unshift(parent.id)
    parent = parent.parent_id ? byId.get(parent.parent_id) : undefined
  }
  return [kbSpaceRowId(spaceKey), ...ancestors, ...(target && includeTarget ? [target.id] : [])]
}

export interface KbScopeToken {
  /** `all`, `in:<KEY>` or `under:<first 12 characters of the folder title, lowercased>`. */
  chip: string
  /** What `/kb/search` receives: `space` and the folder's short id as `under`. */
  params: { space?: string; under?: string }
}

const underChip = (title: string) => `under:${Array.from(title).slice(0, 12).join('').toLowerCase()}`

/**
 * Search scope of the selection (BR-09, D-19): none → all, space → `in:`, folder → `under:`, page → its parent's
 * scope (pass the space's `nodes` to find a folder parent; without them a page scopes to its space).
 */
export function kbScopeToken(row: KbTreeRow | null, nodes?: readonly KbTreeNode[]): KbScopeToken {
  if (!row) return { chip: 'all', params: {} }
  const space = { chip: `in:${row.spaceKey}`, params: { space: row.spaceKey } }
  if (row.kind === 'space' || !row.node) return space
  if (row.kind === 'folder') return { chip: underChip(row.node.title), params: { space: row.spaceKey, under: row.node.short_id } }
  const parentId = row.node.parent_id
  const parent = parentId ? nodes?.find((n) => n.id === parentId) : undefined
  return parent ? { chip: underChip(parent.title), params: { space: row.spaceKey, under: parent.short_id } } : space
}
