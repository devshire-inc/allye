import { isDesktop } from '@/lib/desktop'

export type ProjectTab = 'overview' | 'specs' | 'tasks' | 'settings'

export const PROJECT_TABS: ProjectTab[] = ['overview', 'specs', 'tasks', 'settings']

const enc = encodeURIComponent

export function projectsPath(): string {
  return '/projects'
}

export function projectPath(projectKey: string, tab?: ProjectTab, search?: Record<string, string | undefined>): string {
  const base = `/projects/${enc(projectKey)}${tab ? `/${tab}` : ''}`
  return base + toSearch(search)
}

export function epicPath(projectKey: string, epicKey: string): string {
  return `/projects/${enc(projectKey)}/epics/${enc(epicKey)}`
}

/**
 * Spec page link. Anchors use `#AC-03` on the web (BrowserRouter) and `?anchor=AC-03` on desktop,
 * where the HashRouter already uses the hash for the route (D-26, R-13).
 */
export function specPath(projectKey: string, specKey: string, anchor?: string, desktop: boolean = isDesktop()): string {
  const base = `/projects/${enc(projectKey)}/specs/${enc(specKey)}`
  if (!anchor) return base
  return desktop ? `${base}?anchor=${enc(anchor)}` : `${base}#${anchor}`
}

/** Link to an anchor on the current spec page: `#AC-03` (web) or `?anchor=AC-03` (desktop). */
export function anchorHref(anchor: string, desktop: boolean = isDesktop()): string {
  return desktop ? `?anchor=${enc(anchor)}` : `#${anchor}`
}

/** Search string that opens the task drawer on any project route (F6 drawer; F5 quick view). */
export function taskSearch(taskKey: string): string {
  return `?task=${enc(taskKey)}`
}

function toSearch(search?: Record<string, string | undefined>): string {
  if (!search) return ''
  const params = new URLSearchParams()
  Object.entries(search).forEach(([k, v]) => {
    if (v !== undefined && v !== '') params.set(k, v)
  })
  const s = params.toString()
  return s ? `?${s}` : ''
}

/** Full-page task route (same content as the drawer): `/projects/ALY/tasks/ALY-7.1`. */
export function taskPagePath(projectKey: string, taskKey: string): string {
  return `/projects/${enc(projectKey)}/tasks/${enc(taskKey)}`
}
