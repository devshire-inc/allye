import { vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { ConfirmProvider } from '@v2/ui'
import { KbDialogProvider } from '../dialog-store'
import { KbShellContext } from '../kb-shell-context'
import { KbApiError } from '@/services/kb.service'
import type { KbCapabilities, KbErrorCode, KbPage, KbSpace, KbTree, KbTreeNode } from '@/types/kb.types'

/** A KB API rejection as `kbService` throws it (`toKbApiError` already applied). */
export function kbCodedError(message: string, status: number, code: KbErrorCode | null = null): KbApiError {
  return new KbApiError({ code, status, message })
}

export const FULL_CAPS: KbCapabilities = { read: true, write: true, delete: true }

export function makeKbPage(overrides: Partial<KbPage> = {}): KbPage {
  return {
    id: 'page-1',
    short_id: 'abcdefghij',
    url_path: '/kb/ALY/intro-abcdefghij',
    space_kind: 'project',
    space_id: 'space-1',
    parent_id: null,
    title: 'Intro',
    content_md: '# Intro',
    content_sha256: 'sha',
    position: 'a0',
    version: 1,
    revision: 1,
    canonical: true,
    created_by: 'u1',
    updated_by: 'u1',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    deleted_at: null,
    capabilities: FULL_CAPS,
    ...overrides,
  } as KbPage
}

export function makeQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
}

/** Providers for KB screens: a fresh QueryClient and a MemoryRouter at `path`. */
export function kbWrapper(path = '/kb', client = makeQueryClient()) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(
      QueryClientProvider,
      { client },
      createElement(MemoryRouter, { initialEntries: [path] }, children),
    )
  }
}

/** A space as `GET /kb/spaces` lists it (project space by default). */
export function makeKbSpace(overrides: Partial<KbSpace> = {}): KbSpace {
  return {
    id: 'space-1',
    space_kind: 'project',
    key: 'ALY',
    name: 'Allye',
    project_id: 'proj-1',
    project_key: 'ALY',
    archived: false,
    capabilities: FULL_CAPS,
    ...overrides,
  }
}

/** A tree node; `url_path` follows the canonical `/kb/<space>/<slug>-<short id>` shape. */
export function makeKbTreeNode(id: string, overrides: Partial<KbTreeNode> = {}): KbTreeNode {
  const short = id.padEnd(10, 'x').slice(0, 10)
  return {
    id,
    short_id: short,
    url_path: `/kb/ALY/${id}-${short}`,
    space_kind: 'project',
    parent_id: null,
    title: id.toUpperCase(),
    position: id,
    has_children: false,
    version: 1,
    revision: 1,
    updated_at: '2026-10-01T00:00:00Z',
    ...overrides,
  }
}

export function makeKbTree(nodes: KbTreeNode[], capabilities: KbCapabilities = FULL_CAPS): KbTree {
  return { space_id: 'space-1', parent_id: null, depth: 8, capabilities, nodes }
}

// ── Dialog test helpers (ALY-73.6) ─────────────────────────────────────────────────────────────────

/** `window.matchMedia` where only `(min-width: 768px)` (md) answers `mdUp`; restore the original yourself. */
export function stubMediaMd(mdUp: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('min-width: 768px') ? mdUp : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia
}

/** `window.matchMedia` where `(min-width: 1024px)` (lg) answers `lgUp` and md and below too; restore the original yourself. */
export function stubMediaLg(lgUp: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('1024px') ? lgUp : query.includes('768px'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia
}

/** Company, one project (`ALY`) and the personal space, as `GET /kb/spaces` lists them. */
export function makeKbSpaceSet(): KbSpace[] {
  return [
    makeKbSpace({ id: 'space-co', space_kind: 'company', key: '_company', name: 'Company', project_id: null, project_key: null }),
    makeKbSpace(),
    makeKbSpace({ id: 'space-me', space_kind: 'personal', key: '~me', name: 'Personal', project_id: null, project_key: null }),
  ]
}

/** Answers `kbService.tree(key, ...)` from `trees[key]` (a missing key rejects like an unreadable space). */
export function treeAnswers(trees: Record<string, KbTree>) {
  return async (key: string): Promise<KbTree> => {
    const tree = trees[key]
    if (!tree) throw kbCodedError('forbidden', 403, 'KB_FORBIDDEN')
    return tree
  }
}

// ── Page test helpers (ALY-73.4) ───────────────────────────────────────────────────────────────────

/**
 * Providers of `KbPage`: QueryClient, MemoryRouter at the page's `url_path`, the shell value `KbPageFrame`
 * gives (the page, its own capabilities), a `ConfirmProvider` and the dialog store.
 */
export function kbPageWrapper(page: KbPage, client = makeQueryClient(), path = page.url_path) {
  const Router = kbWrapper(path, client)
  return function PageWrapper({ children }: { children: ReactNode }) {
    return createElement(
      Router,
      null,
      createElement(
        ConfirmProvider,
        null,
        createElement(
          KbDialogProvider,
          null,
          createElement(
            KbShellContext.Provider,
            {
              value: {
                spaceKey: page.url_path.split('/')[2] ?? null,
                page,
                capabilities: page.capabilities,
                canonicalPath: page.url_path,
              },
            },
            children,
          ),
        ),
      ),
    )
  }
}

// ── Security, attachment and regression helpers (ALY-73.10) ─────────────────────────────────────────

/** `KbPageFrame`'s state for a READY location of `page` (the frame also mounts the referrer policy). */
export function kbReadyState(page: KbPage) {
  return {
    status: 'ready' as const,
    error: null,
    refetch: () => {},
    spaceKey: page.url_path.split('/')[2] ?? null,
    page,
    capabilities: page.capabilities,
    canonicalPath: page.url_path,
  }
}

/** jsdom has no layout: the Range and Element rect shims ProseMirror needs under a real editor. */
export function installRectShims(): void {
  const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList
  Range.prototype.getClientRects = emptyRects
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects
}

/** An IntersectionObserver the test drives by hand (`intersect(el)`); install with `installFakeIntersectionObserver`. */
export class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  targets = new Set<Element>()
  constructor(readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
    FakeIntersectionObserver.instances.push(this)
  }
  observe(el: Element) {
    this.targets.add(el)
  }
  unobserve(el: Element) {
    this.targets.delete(el)
  }
  disconnect() {
    this.targets.clear()
  }
  static intersect(el: Element) {
    for (const observer of FakeIntersectionObserver.instances) {
      if (observer.targets.has(el)) observer.callback([{ target: el, isIntersecting: true }])
    }
  }
  static watched(root: ParentNode) {
    return Array.from(root.querySelectorAll('[data-kb-attachment-image]')).filter((el) =>
      FakeIntersectionObserver.instances.some((o) => o.targets.has(el)),
    )
  }
}

/** Replaces `window.IntersectionObserver`; pair with `vi.unstubAllGlobals()` in `afterEach`. */
export function installFakeIntersectionObserver(): void {
  FakeIntersectionObserver.instances = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  Object.defineProperty(window, 'IntersectionObserver', { configurable: true, writable: true, value: FakeIntersectionObserver })
}

/** The XHR the signed-URL PUT of an attachment upload goes through; the test settles it by hand. */
export class FakeXHR {
  static instances: FakeXHR[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = null
  status = 0
  aborted = false
  withCredentials = false
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  constructor() {
    FakeXHR.instances.push(this)
  }
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  send(body: unknown) {
    this.body = body
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total })
  }
  respond(status: number) {
    this.status = status
    this.onload?.()
  }
}

// ── Capability matrix data (ALY-73.2; AC-11, BR-01, BR-04) ─────────────────────────────────────────

export interface KbCapabilitySet {
  name: string
  caps: KbCapabilities
}

/** The capability sets the matrix covers: the API may grant `delete` without `write`. */
export const KB_CAPABILITY_SETS: readonly KbCapabilitySet[] = [
  { name: 'no access', caps: { read: false, write: false, delete: false } },
  { name: 'read-only', caps: { read: true, write: false, delete: false } },
  { name: 'writer', caps: { read: true, write: true, delete: false } },
  { name: 'deleter', caps: { read: true, write: true, delete: true } },
  { name: 'delete without write', caps: { read: true, write: false, delete: true } },
]

const READ_GATES = ['kb.space.listed', 'kb.page.read', 'kb.page.copy-to-space']
const WRITE_GATES = [
  'kb.copy.target',
  'kb.page.edit',
  'kb.page.title.edit',
  'kb.page.history.restore',
  'kb.page.create-child',
  'kb.tree.reorder',
  'kb.space.trash-link',
  'kb.space.empty.create',
  'kb.page.empty.templates',
  'kb.page.presence',
  'kb.page.capture',
  'kb.palette.create',
]

/**
 * HAND-DERIVED from v1 (the gate inventory rows' sources): the KB gates each capability set passes in v1. Never
 * computed from the v2 wrappers. `kb.spec-pages` is the SpecPage panel (ALY-72) and is fed by the list's own
 * `forbidden` flag, not by a page capability set.
 */
export const V1_KB_GATES: Record<string, readonly string[]> = {
  'no access': [],
  'read-only': READ_GATES,
  writer: [...READ_GATES, ...WRITE_GATES],
  deleter: [...READ_GATES, ...WRITE_GATES, 'kb.page.delete'],
  'delete without write': [...READ_GATES, 'kb.page.delete'],
}

/** True when `set` passes `gate` in v1. */
export function v1Passes(set: string, gate: string): boolean {
  return (V1_KB_GATES[set] ?? []).includes(gate)
}
