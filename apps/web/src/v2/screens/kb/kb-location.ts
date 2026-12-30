import { KB_RESERVED_SEGMENTS, extractShortId } from '@/lib/kb-url'
import type { KbTreeNode } from '@/types/kb.types'

/**
 * Parsed `/kb` location of the v2 KB group (ALY-73.20). Pure: no React, no router. Mirrors the five
 * patterns of `ROUTE_PATTERNS.kb`; anything else under (or outside) `/kb` is `unknown`.
 * `spaceParam` is the `?space=<project key>` that ProjectHeader links carry (the sidebar reads it).
 */
export type KbLocation =
  | { kind: 'home'; spaceParam: string | null }
  | { kind: 'search'; spaceParam: string | null }
  | { kind: 'trash'; spaceKey: string; spaceParam: string | null }
  | { kind: 'space'; spaceKey: string; spaceParam: string | null; level?: string }
  | { kind: 'page'; spaceKey: string; slugAndShortId: string; spaceParam: string | null }
  | { kind: 'unknown'; spaceParam: string | null }

const decode = (segment: string): string => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

const isReserved = (segment: string): boolean =>
  (KB_RESERVED_SEGMENTS as readonly string[]).includes(segment.toLowerCase())

/**
 * `?level=` (phone folder level, ALY-161.6, BR-06) is untrusted: it counts only when it appears exactly once and the
 * WHOLE value is a short id. Anything else yields undefined, so the location has no `level` key at all and an invalid
 * value is indistinguishable from none. The raw value is never kept, rendered or used to build anything.
 */
function parseKbLevelParam(search: string): string | undefined {
  const values = new URLSearchParams(search).getAll('level')
  if (values.length !== 1) return undefined
  const [value] = values
  return extractShortId(value) === value ? value : undefined
}

/**
 * Folder id for a parsed `level` short id, only when it is a folder (has children) in the already loaded,
 * team-scoped tree `nodes` of the ADDRESSED space; otherwise undefined (= space root), whether the id is unknown,
 * from another space or team, deleted, unreadable or a leaf. Pure: no request.
 */
export function resolveKbLevel(level: string | undefined, nodes: readonly KbTreeNode[]): string | undefined {
  if (level === undefined) return undefined
  const folder = nodes.find((n) => n.short_id === level)
  if (!folder) return undefined
  return nodes.some((n) => n.parent_id === folder.id) ? folder.id : undefined
}

/**
 * Router target of a level change: `pathname` unchanged plus a `search` built with URLSearchParams from a short id
 * that matches the pattern exactly; anything else gives the space root (no search). No template or concatenation.
 */
export function kbLevelTo(pathname: string, level: string | undefined): { pathname: string; search: string } {
  const params = new URLSearchParams()
  if (level !== undefined && extractShortId(level) === level) params.set('level', level)
  const query = params.toString()
  return { pathname, search: query === '' ? '' : ['?', query].join('') }
}

/**
 * Router-relative `pathname` (basename and hash already stripped, as `useLocation` gives it) and
 * `search` to a `KbLocation`. Prefix and reserved segments match case-insensitively like react-router;
 * a trailing slash is ignored. `/kb/trash` and `/kb/search/x` are `unknown`: a reserved segment is never
 * a space key.
 */
export function parseKbLocation(pathname: string, search: string): KbLocation {
  const spaceParam = new URLSearchParams(search).get('space') || null
  const segments = pathname.replace(/\/+$/, '').split('/').slice(1)
  if (segments.length === 0 || segments[0].toLowerCase() !== 'kb') return { kind: 'unknown', spaceParam }
  const rest = segments.slice(1)
  if (rest.some((segment) => segment === '')) return { kind: 'unknown', spaceParam }

  if (rest.length === 0) return { kind: 'home', spaceParam }
  const [first, second] = rest
  if (isReserved(first)) {
    if (first.toLowerCase() === 'search' && rest.length === 1) return { kind: 'search', spaceParam }
    if (first.toLowerCase() === 'trash' && rest.length === 2) return { kind: 'trash', spaceKey: decode(second), spaceParam }
    return { kind: 'unknown', spaceParam }
  }
  if (rest.length === 1) {
    const level = spaceParam === null ? parseKbLevelParam(search) : undefined
    return level === undefined
      ? { kind: 'space', spaceKey: decode(first), spaceParam }
      : { kind: 'space', spaceKey: decode(first), spaceParam, level }
  }
  if (rest.length === 2) return { kind: 'page', spaceKey: decode(first), slugAndShortId: decode(second), spaceParam }
  return { kind: 'unknown', spaceParam }
}

/** The `/kb/search` query string (ALY-160.6, BR-05): `q`, `space` and a validated `under`. */
export interface KbSearchParams {
  /** Raw `?q=` (callers bound it with `boundQuery`). */
  q: string
  space: string | null
  /** Short id of the folder to search under; undefined when absent or malformed. */
  under: string | undefined
}

/**
 * `under` is untrusted: it counts only when the WHOLE value is a short id (10 alphanumerics, the check the page
 * route uses). A slug-prefixed, padded, repeated-garbage or any other value is ignored, never sent or rendered.
 */
export function parseKbSearchParams(search: string): KbSearchParams {
  const params = new URLSearchParams(search)
  const under = params.get('under')
  return {
    q: params.get('q') ?? '',
    space: params.get('space') || null,
    under: under !== null && extractShortId(under) === under ? under : undefined,
  }
}
