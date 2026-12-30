import { generatePath } from 'react-router-dom'
import { buildHierarchy, safeKbPath } from '@/components/kb/kb-tree-utils'
import { formatRelativeAge } from '@/lib/memory-graph-v2/format-relative-age'
import type { KbTreeNode } from '@/types/kb.types'

/**
 * Pure state of the v2 KB home screens (ALY-73.26): copy that only the home uses, link helpers and the
 * small derivations shared by the root overview (`KbHome`) and the space and folder overviews (`KbSpaceHome`,
 * `KbFolderOverview`, ALY-253). No React, no router hooks.
 */
export const kbHomeStrings = {
  spaces: 'Spaces',
  pickUp: 'Pick up where you left off',
  pickUpEmpty: 'Pages you open appear here.',
  favourites: 'Favourites',
  spaceCard: (name: string) => `Open ${name}`,
  project: 'Project',
  /** Root, space and folder overviews (ALY-253 F22-F28, AC-24, AC-25). */
  overview: {
    rootTitle: 'kb',
    rootDescription:
      'Spaces are the roots. Where a page lives decides who sees it: Company, your projects, you. Inside each space, folders are free.',
    spacesCount: (count: number) => `Spaces · ${count}`,
    insideCount: (count: number) => `Inside · ${count}`,
    /** Name of the cards region of a space or folder overview (the space home's "<name> pages" region). */
    insideLabel: (title: string) => `${title} pages`,
    newPage: 'New page',
    templates: 'Templates',
    openPage: 'Open page',
    untitled: 'Untitled',
    readOnly: 'Read only',
    private: 'Private',
    pinnedEmpty: 'Pages you pin appear here.',
    pageCount: (count: number) => (count === 1 ? '1 page' : `${count} pages`),
  },
  /** Space overview (ALY-160.4, ALY-253 D-22): the empty-space copy and the agent-activity line. */
  spaceHome: {
    emptyProjectBody: 'Start from the standard structure, a template or a blank page.',
    emptyWriterBody: 'Start from a template or a blank page.',
    /** Agent-activity line (ALY-160.5): plain text, author, source and mission only. */
    agentLine: {
      count: (count: number) => (count === 1 ? '1 agent update today' : `${count} agent updates today`),
      sections: (titles: string) => `in ${titles}`,
      by: (names: string) => `by ${names}`,
      mission: (ref: string) => `mission ${ref}`,
      newSpace: 'No agent activity yet · agents file into Decisions and Changelog once they exist',
    },
  },
  /** Search page tokens, scope pills and the include-personal switch (ALY-160.7). */
  search: {
    scopeLabel: 'Search scope',
    scopeFolder: 'This folder',
    scopeSpace: 'This space',
    scopeAll: 'All spaces',
    widenTo: (label: string) => `Widen search to ${label.toLowerCase()}`,
    tokenIn: (key: string) => `in:${key}`,
    tokenUnder: (title: string) => `under:${title}`,
    includePersonal: 'Include my private notes',
    noSpaceMatch: 'No space you can read matches that in: token. Nothing was searched.',
    noPageMatch: 'No page in that space matches that under: token. Nothing was searched.',
  },
  /** Trash screen and its pane level (ALY-160.8, QA-025): the `trash_` heading and the way back. */
  trash: {
    heading: 'trash',
    regionLabel: 'Trash',
    back: 'Back to space',
    backTo: (space: string) => `Back to ${space}`,
    levelLabel: 'Trash level',
    count: (count: number) => `${count} deleted · restore puts them back`,
    rowsLabel: 'Deleted pages',
    /** "Delete forever" per trashed batch root (ALY-160.10, BR-08, AC-14, AC-15). */
    purgeAction: 'Delete forever',
    purgeLabel: (title: string) => `Delete forever ${title}`,
    purgeConfirmTitle: 'Delete forever?',
    purgeConfirmBody: (title: string) => `"${title}" and everything below it will be deleted too. This cannot be undone.`,
    purgeCancel: 'Cancel',
    purgePartial: 'Part of this page was deleted. The list was refreshed.',
    purgeUnavailable: 'Delete forever is not available yet.',
  },
} as const

/** Cap of the "pick up" lists: the home is an entry point, the sidebar keeps the full lists. */
export const KB_HOME_LIST_LIMIT = 6

/** `/kb/:spaceKey`: the space landing (encoded by the router). */
export function kbSpacePath(spaceKey: string): string {
  return generatePath('/kb/:spaceKey', { spaceKey })
}

/** Trashed batch roots, newest deletion first (AC-12); an unparseable time sorts last, ties keep list order. */
export function sortTrashNewestFirst<T extends { deleted_at: string }>(items: readonly T[]): T[] {
  const time = (item: T) => {
    const ms = new Date(item.deleted_at).getTime()
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => time(b.item) - time(a.item) || a.index - b.index)
    .map(({ item }) => item)
}

/** Only a definitive "this page is gone" drops a stored id: never 403, 400, 422, 5xx or network errors. */
export function isDefinitiveNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, code } = error as { status?: unknown; code?: unknown }
  return status === 404 || code === 'KB_NOT_FOUND'
}

/** Children of `parentId` (`null` = the space root) in tree order; nodes whose parent is missing surface as roots. */
export function kbOverviewChildren(nodes: readonly KbTreeNode[] | undefined, parentId: string | null): KbTreeNode[] {
  if (!nodes || nodes.length === 0) return []
  return buildHierarchy([...nodes]).children.get(parentId) ?? []
}

/** The folders from the space root down to `folderId` (included), root first; a cycle or a missing parent stops it. */
export function kbFolderPath(nodes: readonly KbTreeNode[], folderId: string): KbTreeNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const path: KbTreeNode[] = []
  const seen = new Set<string>()
  let cursor = byId.get(folderId)
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    path.unshift(cursor)
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined
  }
  return path
}

/** Age of a page card (F27): `3d`, `2w`, `just now`, with the full date as its title; empty for a bad time. */
export function kbCardAge(iso: string): { label: string; title: string } {
  const time = new Date(iso).getTime()
  if (Number.isNaN(time)) return { label: '', title: '' }
  return {
    label: formatRelativeAge(iso),
    title: new Date(time).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }),
  }
}

/** Overview eyebrow (F23): `$ kb / <space> / <folders…>` lowercased; the root overview is `$ kb /`. */
export function kbOverviewEyebrow(segments: readonly string[]): string {
  return segments.length === 0 ? '$ kb /' : ['$ kb', ...segments.map((segment) => segment.toLowerCase())].join(' / ')
}

/** Space segment of a canonical page path (`/kb/<space>/<slug>-<id>`), or null for a path that is not one. */
export function kbPageSpaceSegment(urlPath: unknown): string | null {
  const path = safeKbPath(urlPath)
  if (!path) return null
  const [, , segment] = path.split('/')
  return segment || null
}
