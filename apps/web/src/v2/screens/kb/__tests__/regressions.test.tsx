import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '@v2/ui'
import { MarkdownViewer } from '@v2/patterns/editor/viewer/MarkdownViewer'
import { applyMoveLocal, ancestorIds, buildChildrenMap, computeMove, descendantIds, flattenVisible, nestFromDelta, safeKbPath } from '@/components/kb/kb-tree-utils'
import { KB_PREFS_PREFIX, clearKbLocalPrefs } from '@/lib/kb-local-prefs'
import { KB_STANDARD_STRUCTURE } from '@/lib/kb-templates'
import { teamScopeStore } from '@/lib/team-scope-store'
import { extractShortId, isNotFoundShape, kbAbsoluteUrl, scrubKbPath, scrubKbText, toCanonicalSuffix } from '@/lib/kb-url'
import { queryKeys } from '@/lib/query-keys'
import { kbService } from '@/services/kb.service'
import type { KbCreateResult, KbTree } from '@/types/kb.types'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { KB_DIALOG_BACKOFF_MS, useCaptureKbNote, useCopyKbPage, useCreateKbPageNode, useKbStandardStructure } from '../kb-dialog-queries'
import { resetKbPageTitleState, useKbPageTitle } from '../kb-page-session'
import { readKbExpanded, writeKbExpanded } from '../kb-sidebar-state'
import { KbPickUp } from '../KbHome'
import { KbPhoneShortcuts } from '../KbPhoneTree'
import { paneStrings } from '../pane-strings'
import { useDeleteKbNode, useKbFavourites, useKbRecents, useMoveKbNode } from '../kb-queries'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

/*
 * ALY-73.10 (AC-09, BR-08, D-03): the ALY-44/ALY-63 KB baseline proven against the v2 KB.
 *
 * ALY-55 is CANCELLED and has no repo artifacts: its "regressions" are the EXISTING ALY-44/ALY-63 KB tests of
 * components/kb/__tests__ (the behavior on develop). This file lists, for every v1 test file, where the v2
 * proof lives, and holds the cases that had none and need no production change (cache
 * coherence of the dialog and move/delete mutations, dialog host listener cleanup, local preference
 * clearing, the title store, the lazy Mermaid, the shared URL and tree helpers). Siblings of this file:
 * regressions-presence.test.tsx (kb-presence), regressions-tree.test.tsx (kb-trash delete navigation).
 *
 * MAPPING (v1 test file -> v2 test files; "shared" = the logic under test is a shared non-visual module that
 * v2 imports and the v1 test still runs against):
 *  kb-security.test.ts      -> screens/kb/__tests__/security.test.tsx (screens), patterns/editor/__tests__/{viewer-security,
 *                              viewer-policy,strict-images,mermaid-view,source-rules}
 *  kb-redos.test.ts         -> screens/kb/__tests__/redos.test.tsx, patterns/editor/__tests__/redos.test.ts
 *  kb-attachments.test.tsx  -> screens/kb/__tests__/attachments.test.tsx, KbPage-attachments.test.tsx,
 *                              patterns/editor/__tests__/kb-attachments.test.tsx
 *  kb-right-rail.test.tsx   -> KbRightRail.test.tsx, KbPage-rail.test.tsx, KbPage.test.tsx (heading ids, fragment scroll),
 *                              patterns/editor/__tests__/kb-page-links.test.tsx (picker, [[ guards, paste conversion)
 *                              [KbSpecPages: consumed by pages/SpecPage, owned by ALY-72, not in this slice]
 *  kb-roundtrip.test.ts, kb-blocks-wiring.test.tsx, kb-editor-menus.test.tsx
 *                           -> patterns/editor/__tests__/{roundtrip,editor-roundtrip,editor-presets,kb-preset,menus-*}
 *  kb-shell.test.tsx        -> resolve.test, not-found.test, KbGroupRouter.test, layout.test, KbScreen.test, home*.test
 *                              [v1 slot registry cases: dropped, v2 builds its own slots (D-01)]
 *  kb-shell-url.test.ts     -> "URL helpers" below (shared lib/kb-url), kb-location.test.ts
 *  kb-shell-redirect.test.tsx / kb-shell-logger.test.ts
 *                           -> shared lib/kb-url + lib/logger: unchanged by v2, the v1 tests still run; scrubbing helpers
 *                              are re-proven in "URL helpers" below. (v2 Login: auth screens, not this area.)
 *  kb-shell-menus-app/-mobile.test.tsx
 *                           -> v2/shell/__tests__/{AppNav,nav-map,MoreScreen,MobileTabBar}.test.tsx
 *  kb-sidebar.test.tsx      -> sidebar.test.tsx, kb-queries.test.tsx (favourites, recents), layout.test.tsx (recent recording);
 *                              clearKbLocalPrefs / expansion: "local preferences" below
 *                              GAP (production, see report): sidebar resize, collapse and Cmd+\ have no v2 counterpart
 *  kb-tree.test.tsx         -> tree.test.tsx, patterns/tree/__tests__/Tree.test.tsx; pure helpers: "tree helpers" below
 *  kb-history.test.tsx      -> KbHistory.test.tsx
 *  kb-trash.test.tsx        -> KbTrash.test.tsx, KbPage.test.tsx (delete), tree.test.tsx (delete), regressions-tree.test.tsx
 *  kb-search.test.tsx       -> KbSearch.test.tsx, KbSearch-palette.test.tsx, v2/shell/CommandPalette/__tests__/KbSearch.test.tsx
 *                              GAP (production, see report): the v1 palette "Create" row has no v2 counterpart
 *  kb-presence.test.tsx     -> KbPage-presence.test.tsx, regressions-presence.test.tsx
 *  kb-create.test.tsx       -> KbPage-session.test.tsx (title), dialogs.test.tsx (create, template, standard structure),
 *                              "cache coherence" and "standard structure" below
 *                              GAP (production): empty-page body hint + template chips, "Type '/' for blocks" placeholder
 *  kb-responsive.test.tsx   -> layout.test.tsx (drawer), patterns/editor/__tests__/{menus-drag,menus-block}.test.tsx (touch, long press, undo)
 *  kb-personal.test.tsx     -> dialogs.test.tsx (capture), dialogs-copy-move.test.tsx, KbPage.test.tsx (private label), "capture" below
 *                              GAP (production): the "Meeting - {date}" template offer on an empty personal note
 *  kb-page-editor.test.tsx  -> KbPage-session.test.tsx (autosave, recovery, conflicts, keepalive close: the shared KbPageSession
 *                              that the v1 test still exercises), KbPage.test.tsx, patterns/editor/__tests__/menus-block (Copy link)
 *  src/__tests__/kb-bundle.test.ts -> unchanged (scans all of src, v2 included) + "Mermaid is lazy" below
 */

const hoisted = vi.hoisted(() => ({
  mermaidLoaded: vi.fn(),
  auth: { current: {} as Record<string, unknown> },
}))
vi.mock('mermaid', () => {
  hoisted.mermaidLoaded()
  return { default: { initialize: vi.fn(), render: vi.fn().mockRejectedValue(new Error('mocked')) } }
})
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => hoisted.auth.current,
  useOptionalAuth: () => hoisted.auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      createPage: vi.fn(),
      capture: vi.fn(),
      copyPage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)
const MERMAID_LOADED_BEFORE_ANY_TEST = hoisted.mermaidLoaded.mock.calls.length

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  hoisted.auth.current = { user: { id: 'u1' }, tenant: { id: 't1' } }
  for (const fn of Object.values(svc)) (fn as ReturnType<typeof vi.fn>).mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── Mermaid is lazy (NFR-03) ────────────────────────────────────────────────────────────────────────

describe('Mermaid is loaded lazily in v2 (NFR-03, ported from src/__tests__/kb-bundle.test.ts)', () => {
  // src/__tests__/kb-bundle.test.ts globs every /src/** file (v2 included) and is part of this slice's verify.
  const sources = import.meta.glob('/src/v2/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
  const STATIC_MERMAID = [
    /\bimport\s+(?:type\s+)?[\w*${}\s,]+?\s+from\s+['"]mermaid(?:\/[^'"]*)?['"]/,
    /\bimport\s+['"]mermaid(?:\/[^'"]*)?['"]/,
    /\bexport\s+(?:type\s+)?[\w*${}\s,]+?\s+from\s+['"]mermaid(?:\/[^'"]*)?['"]/,
    /\brequire\s*\(\s*['"]mermaid(?:\/[^'"]*)?['"]\s*\)/,
  ]
  const isTest = (path: string) => /\/(__tests__|testing|fixtures)\//.test(path) || /\.(test|spec)\.[tj]sx?$/.test(path)
  const production = Object.entries(sources).filter(([path]) => !isTest(path))

  it('no production source under src/v2 imports mermaid statically', () => {
    expect(production.length).toBeGreaterThan(100)
    expect(production.filter(([, source]) => STATIC_MERMAID.some((re) => re.test(source))).map(([path]) => path)).toEqual([])
  })

  it('the v2 Mermaid render step imports mermaid dynamically, and MermaidView does not import it at all', () => {
    const render = sources['/src/v2/patterns/editor/mermaid/render.ts']
    const view = sources['/src/v2/patterns/editor/mermaid/MermaidView.tsx']
    expect(render).toBeTruthy()
    expect(/\bimport\(\s*['"]mermaid['"]\s*\)/.test(render)).toBe(true)
    expect(view).toBeTruthy()
    expect(/['"]mermaid['"]/.test(view)).toBe(false)
  })

  it('at runtime the library loads only when a diagram renders, never for a page without one', async () => {
    expect(MERMAID_LOADED_BEFORE_ANY_TEST).toBe(0)
    const plain = render(<MarkdownViewer content={'# Title\n\nNo diagram here.'} kb={{}} />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(hoisted.mermaidLoaded).not.toHaveBeenCalled()
    plain.unmount()
    render(<MarkdownViewer content={'```mermaid\ngraph TD\n A-->B\n```'} kb={{}} />)
    await waitFor(() => expect(hoisted.mermaidLoaded).toHaveBeenCalledTimes(1))
  })
})

// ── Cache coherence of the dialog and move/delete mutations ──────────────────────────

const isInvalidated = (client: ReturnType<typeof makeQueryClient>, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated === true

function wrap(client = makeQueryClient()) {
  const Wrapper = kbWrapper('/kb', client)
  return { client, Wrapper }
}

const created = (over: Partial<KbCreateResult> = {}): KbCreateResult =>
  ({
    id: 'real-1',
    short_id: 'realshort1',
    url_path: '/kb/ALY/new-realshort1',
    space_kind: 'project',
    version: 1,
    revision: 1,
    updated_at: '2026-10-02T00:00:00Z',
    ...over,
  }) as KbCreateResult

function seedTrees(client: ReturnType<typeof makeQueryClient>, root?: KbTree) {
  client.setQueryData(queryKeys.kb.tree('ALY'), root ?? makeKbTree([makeKbTreeNode('p', { position: 'a0' }), makeKbTreeNode('q', { position: 'a1' })]))
  client.setQueryData(queryKeys.kb.tree('ALY', 'p'), makeKbTree([]))
  client.setQueryData(queryKeys.kb.tree('OTHER'), makeKbTree([]))
  client.setQueryData(queryKeys.kb.tree('~me'), makeKbTree([]))
  client.setQueryData(queryKeys.kb.spaces(), [])
}

describe('cache coherence: useCreateKbPageNode', () => {
  it('shows an optimistic temp node under the parent while the request runs, then swaps it for the real ids', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    let resolve!: (value: KbCreateResult) => void
    svc.createPage.mockImplementation(() => new Promise<KbCreateResult>((r) => (resolve = r)))
    const { result } = renderHook(() => useCreateKbPageNode(), { wrapper: Wrapper })
    act(() => {
      void result.current.mutateAsync({ space: 'ALY', parent: 'p', title: 'New page' })
    })
    await waitFor(() => expect((client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.some((n) => n.id.startsWith('kb-temp-'))).toBe(true))
    const during = (client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes
    const temp = during.find((n) => n.id.startsWith('kb-temp-'))!
    expect(temp).toMatchObject({ parent_id: 'p', title: 'New page', has_children: false })
    expect(during.find((n) => n.id === 'p')?.has_children).toBe(true)
    await act(async () => resolve(created()))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const after = (client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes
    expect(after.some((n) => n.id.startsWith('kb-temp-'))).toBe(false)
    expect(after.find((n) => n.id === 'real-1')).toMatchObject({ parent_id: 'p', title: 'New page', short_id: 'realshort1', url_path: '/kb/ALY/new-realshort1' })
  })

  it('drops only its own temp node when the real one is already in the tree (a refetch raced the answer)', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    let resolve!: (value: KbCreateResult) => void
    svc.createPage.mockImplementation(() => new Promise<KbCreateResult>((r) => (resolve = r)))
    const { result } = renderHook(() => useCreateKbPageNode(), { wrapper: Wrapper })
    act(() => {
      void result.current.mutateAsync({ space: 'ALY', parent: null, title: 'Raced' })
    })
    await waitFor(() => expect((client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.some((n) => n.id.startsWith('kb-temp-'))).toBe(true))
    client.setQueryData<KbTree>(queryKeys.kb.tree('ALY'), (tree) => ({
      ...tree!,
      nodes: [...tree!.nodes, makeKbTreeNode('real-1', { title: 'Raced', position: 'a9' })],
    }))
    await act(async () => resolve(created()))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const ids = (client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.map((n) => n.id)
    expect(ids.filter((id) => id === 'real-1')).toHaveLength(1)
    expect(ids.some((id) => id.startsWith('kb-temp-'))).toBe(false)
  })

  it('removes the temp node on failure, restores the parent flag, rejects with the raw coded error and keeps other trees', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    const failure = kbCodedError('limit', 429, 'KB_LIMIT_EXCEEDED')
    svc.createPage.mockRejectedValue(failure)
    const { result } = renderHook(() => useCreateKbPageNode(), { wrapper: Wrapper })
    await act(async () => {
      await expect(result.current.mutateAsync({ space: 'ALY', parent: 'p', title: 'Nope' })).rejects.toBe(failure)
    })
    const nodes = (client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes
    expect(nodes.map((n) => n.id)).toEqual(['p', 'q'])
    expect(nodes.find((n) => n.id === 'p')?.has_children).toBe(false)
    expect(client.getQueryData(queryKeys.kb.tree('OTHER'))).toBeTruthy()
  })

  it('invalidates the space list only on success, no tree query (ALY-253 AC-13)', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    svc.createPage.mockResolvedValue(created())
    const { result } = renderHook(() => useCreateKbPageNode(), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ space: 'ALY', parent: null, title: 'Fresh' })
    })
    await waitFor(() => expect(isInvalidated(client, queryKeys.kb.spaces())).toBe(true))
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('ALY', 'p'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('~me'))).toBe(false)
  })

  it('also invalidates after a failure (settled), never another space', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    svc.createPage.mockRejectedValue(kbCodedError('x', 500, null))
    const { result } = renderHook(() => useCreateKbPageNode(), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ space: 'ALY', parent: null, title: 'x' }).catch(() => undefined)
    })
    await waitFor(() => expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(true))
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
  })
})

describe('cache coherence: capture and copy', () => {
  it('capture invalidates the personal (~me) trees and the space list, nothing else', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    svc.capture.mockResolvedValue({ ...created(), space_kind: 'personal' } as never)
    const { result } = renderHook(() => useCaptureKbNote(), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync()
    })
    expect(svc.capture).toHaveBeenCalledWith({ content_md: '' })
    await waitFor(() => expect(isInvalidated(client, queryKeys.kb.tree('~me'))).toBe(true))
    expect(isInvalidated(client, queryKeys.kb.spaces())).toBe(true)
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
  })

  it('capture failure invalidates nothing and rejects with the raw error', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    const failure = kbCodedError('full', 429, 'KB_LIMIT_EXCEEDED')
    svc.capture.mockRejectedValue(failure)
    const { result } = renderHook(() => useCaptureKbNote(), { wrapper: Wrapper })
    await act(async () => {
      await expect(result.current.mutateAsync()).rejects.toBe(failure)
    })
    expect(isInvalidated(client, queryKeys.kb.tree('~me'))).toBe(false)
  })

  it('copy sends the space id and invalidates only the TARGET space key', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    svc.copyPage.mockResolvedValue(created() as never)
    const { result } = renderHook(() => useCopyKbPage(), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ page: 'page-1', space: 'uuid-of-other', spaceKey: 'OTHER' })
    })
    expect(svc.copyPage).toHaveBeenCalledWith('page-1', { space: 'uuid-of-other' })
    await waitFor(() => expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(true))
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('~me'))).toBe(false)
  })

  it('copy failure invalidates nothing', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client)
    svc.copyPage.mockRejectedValue(kbCodedError('nf', 404, 'KB_NOT_FOUND'))
    const { result } = renderHook(() => useCopyKbPage(), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ page: 'p', space: 's', spaceKey: 'OTHER' }).catch(() => undefined)
    })
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
  })
})

describe('cache coherence: useMoveKbNode and useDeleteKbNode keys', () => {
  const tree = () =>
    makeKbTree([
      makeKbTreeNode('a', { position: 'a0', has_children: true }),
      makeKbTreeNode('a1', { parent_id: 'a', position: 'a0' }),
      makeKbTreeNode('b', { position: 'a1' }),
    ])

  it('move writes the snapshot back on failure, then refetches the ROOT tree of its space only', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client, tree())
    svc.movePage.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    const { result } = renderHook(() => useMoveKbNode('ALY'), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ page: 'a', parent: null, after: 'b' }).catch(() => undefined)
    })
    expect((client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.map((n) => n.id)).toEqual(['a', 'a1', 'b'])
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(true)
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
    expect(svc.movePage).toHaveBeenCalledWith('a', { parent: null, after: 'b' })
  })

  it('move on success keeps the optimistic order and invalidates no tree (ALY-253 AC-15)', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client, tree())
    svc.movePage.mockResolvedValue({} as never)
    const { result } = renderHook(() => useMoveKbNode('ALY'), { wrapper: Wrapper })
    await act(async () => {
      await result.current.mutateAsync({ page: 'a', parent: null, after: 'b' })
    })
    const roots = (client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.filter((n) => n.parent_id === null).sort((x, y) => (x.position < y.position ? -1 : 1))
    expect(roots.map((n) => n.id)).toEqual(['b', 'a'])
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
  })

  it('delete drops the subtree optimistically, restores it on failure and invalidates tree AND trash of its space only', async () => {
    const { client, Wrapper } = wrap()
    seedTrees(client, tree())
    client.setQueryData(queryKeys.kb.trash('ALY'), { space_id: 's', items: [] })
    client.setQueryData(queryKeys.kb.trash('OTHER'), { space_id: 's', items: [] })
    let reject!: (error: unknown) => void
    svc.deletePage.mockImplementation(() => new Promise((_resolve, rej) => (reject = rej)))
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: Wrapper })
    act(() => {
      void result.current.mutateAsync('a').catch(() => undefined)
    })
    await waitFor(() => expect((client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.map((n) => n.id)).toEqual(['b']))
    await act(async () => reject(kbCodedError('boom', 500, null)))
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect((client.getQueryData(queryKeys.kb.tree('ALY')) as KbTree).nodes.map((n) => n.id)).toEqual(['a', 'a1', 'b'])
    await waitFor(() => expect(isInvalidated(client, queryKeys.kb.trash('ALY'))).toBe(true))
    expect(isInvalidated(client, queryKeys.kb.tree('ALY'))).toBe(true)
    expect(isInvalidated(client, queryKeys.kb.trash('OTHER'))).toBe(false)
    expect(isInvalidated(client, queryKeys.kb.tree('OTHER'))).toBe(false)
  })
})

// ALY-160.3 (AC-02, BR-01): QA-024 under the real mounted scenario, delete from another surface.
describe('QA-024: a trashed page leaves Continue, Pinned and Recent in the same session', () => {
  const SHORT = 'trashedxxx'
  const KEEP = 'keepmeyyyy'
  const FAV = 'allye:kb:favourites:t1:u1'
  const RECENT = 'allye:kb:recent:t1:u1'
  const pageOf = (shortId: string, id: string) =>
    makeKbPage({ id, short_id: shortId, title: `Title ${shortId}`, url_path: `/kb/ALY/p-${shortId}` })

  function DeleteButton({ page }: { page: string }) {
    const remove = useDeleteKbNode('ALY')
    return (
      <button type="button" onClick={() => void remove.mutateAsync(page).catch(() => undefined)}>
        trash-it
      </button>
    )
  }

  async function mountAndDelete(argument: string) {
    localStorage.setItem(RECENT, JSON.stringify([SHORT, KEEP]))
    localStorage.setItem(FAV, JSON.stringify([SHORT, KEEP]))
    svc.spaces.mockResolvedValue([])
    // The server still serves a trashed page to writers: nothing but the client can drop it.
    svc.getPage.mockImplementation((id: string) =>
      Promise.resolve(id === KEEP ? pageOf(KEEP, 'uuid-keep') : pageOf(SHORT, 'uuid-trashed')),
    )
    svc.deletePage.mockResolvedValue(undefined as never)
    const Wrapper = kbWrapper('/kb') // tree of the space is NOT cached
    render(
      <Wrapper>
        <KbPickUp />
        <KbPhoneShortcuts trashSpaceKey="~me" />
        <DeleteButton page={argument} />
      </Wrapper>,
    )
    // The phone list's Pinned and Recent (ALY-253.6) expand in place: open both so their entries render.
    await userEvent.click(screen.getByRole('button', { name: paneStrings.footer.pinned }))
    await userEvent.click(screen.getByRole('button', { name: paneStrings.footer.recent }))
    await waitFor(() => expect(screen.getAllByText(`Title ${SHORT}`).length).toBeGreaterThanOrEqual(3))
    await userEvent.click(screen.getByRole('button', { name: 'trash-it' }))
  }

  it('drops the page from Continue, favourites, Pinned and Recent when its tree is not cached and the delete passes the uuid', async () => {
    await mountAndDelete('uuid-trashed')
    await waitFor(() => expect(screen.queryAllByText(`Title ${SHORT}`)).toHaveLength(0))
    expect(screen.getAllByText(`Title ${KEEP}`).length).toBeGreaterThanOrEqual(3)
    expect(JSON.parse(localStorage.getItem(RECENT) ?? '[]')).toEqual([KEEP])
    expect(JSON.parse(localStorage.getItem(FAV) ?? '[]')).toEqual([KEEP])
  })
})

// ── Standard structure (kb-create: createKbStandardStructure) ───────────────────────────────────────

describe('standard structure of a project space (kb-create parity)', () => {
  const writableRoot = (...titles: string[]) =>
    makeKbTree(titles.map((title, i) => makeKbTreeNode(`t${i}`, { title, position: `a${i}` })))

  it('is idempotent: a complete tree creates nothing', async () => {
    const { Wrapper } = wrap()
    svc.tree.mockResolvedValue(writableRoot(...KB_STANDARD_STRUCTURE.map((t) => t.toUpperCase())))
    const { result } = renderHook(() => useKbStandardStructure(), { wrapper: Wrapper })
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
    await act(async () => {
      outcome = await result.current.mutateAsync('ALY')
    })
    expect(svc.createPage).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'done', created: [] })
    expect(outcome?.skipped).toHaveLength(KB_STANDARD_STRUCTURE.length)
  })

  it('re-checks write from the fresh tree and does nothing for a reader', async () => {
    const { Wrapper } = wrap()
    svc.tree.mockResolvedValue(makeKbTree([], { read: true, write: false, delete: false }))
    const { result } = renderHook(() => useKbStandardStructure(), { wrapper: Wrapper })
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
    await act(async () => {
      outcome = await result.current.mutateAsync('ALY')
    })
    expect(outcome?.status).toBe('denied')
    expect(svc.createPage).not.toHaveBeenCalled()
  })

  it('waits and retries on 429, then continues with the next title', async () => {
    vi.useFakeTimers()
    const { Wrapper } = wrap()
    svc.tree.mockResolvedValue(makeKbTree([], FULL_CAPS))
    svc.createPage.mockRejectedValueOnce(kbCodedError('slow down', 429, 'KB_LIMIT_EXCEEDED')).mockResolvedValue(created() as never)
    const { result } = renderHook(() => useKbStandardStructure(), { wrapper: Wrapper })
    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.mutateAsync('ALY')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(svc.createPage).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KB_DIALOG_BACKOFF_MS[0] - 1)
    })
    expect(svc.createPage).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    await expect(pending).resolves.toMatchObject({ status: 'done', created: [...KB_STANDARD_STRUCTURE] })
    expect(svc.createPage).toHaveBeenCalledTimes(KB_STANDARD_STRUCTURE.length + 1)
  })

  it('stops after the backoff is exhausted and reports what was created and what was not', async () => {
    vi.useFakeTimers()
    const { Wrapper } = wrap()
    svc.tree.mockResolvedValue(makeKbTree([], FULL_CAPS))
    const limit = kbCodedError('limit', 429, 'KB_LIMIT_EXCEEDED')
    svc.createPage.mockResolvedValueOnce(created() as never).mockRejectedValue(limit)
    const { result } = renderHook(() => useKbStandardStructure(), { wrapper: Wrapper })
    let pending!: Promise<{ status: string; created: string[]; failed: string[]; error: unknown }>
    act(() => {
      pending = result.current.mutateAsync('ALY')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KB_DIALOG_BACKOFF_MS.reduce((a, b) => a + b, 0) + 100)
    })
    const outcome = await pending
    expect(outcome.status).toBe('partial')
    expect(outcome.created).toEqual([KB_STANDARD_STRUCTURE[0]])
    expect(outcome.failed).toEqual(KB_STANDARD_STRUCTURE.slice(1))
    expect(outcome.error).toBe(limit)
    // First create + (1 try + one retry per backoff step) for the title that failed.
    expect(svc.createPage).toHaveBeenCalledTimes(1 + 1 + KB_DIALOG_BACKOFF_MS.length)
  })
})

// ── Capture (kb-personal: quick capture guards) ─────────────────────────────────────────────────────

describe('quick capture guards (kb-personal parity)', () => {
  function Host({ children }: { children?: ReactNode }) {
    const Router = kbWrapper('/kb/ALY', makeQueryClient())
    return (
      <Router>
        <ConfirmProvider>
          <KbDialogProvider>
            <Show />
            <KbDialogHost />
            {children}
          </KbDialogProvider>
        </ConfirmProvider>
      </Router>
    )
  }
  function Show() {
    const { show } = useKbDialogs()
    return <button onClick={() => show({ kind: 'capture' })}>capture-now</button>
  }

  beforeEach(() => {
    stubMediaMd(true)
    svc.capture.mockResolvedValue({ ...created(), space_kind: 'personal' } as never)
    svc.spaces.mockResolvedValue([])
  })

  it('waits one second between captures and runs one note at a time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    let resolve!: (value: unknown) => void
    svc.capture.mockImplementation(() => new Promise((r) => (resolve = r)))
    render(<Host />)
    await user.click(screen.getByRole('button', { name: 'capture-now' }))
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(1))
    // A second request while the first is running is refused (busy), not queued.
    await user.click(screen.getByRole('button', { name: 'capture-now' }))
    expect(svc.capture).toHaveBeenCalledTimes(1)
    await act(async () => resolve({ ...created(), space_kind: 'personal' }))
    // Inside the cooldown a further request is dropped.
    await user.click(screen.getByRole('button', { name: 'capture-now' }))
    expect(svc.capture).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    svc.capture.mockResolvedValue({ ...created(), space_kind: 'personal' } as never)
    await user.click(screen.getByRole('button', { name: 'capture-now' }))
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(2))
  })

  it('ignores the hotkey when composing, repeated, handled elsewhere, or with other modifiers; never hijacks Option+N typing', async () => {
    render(<Host />)
    const press = (init: KeyboardEventInit & { keyCode?: number }, target: EventTarget = document.body) => {
      const event = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true, cancelable: true, ...init })
      if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
      act(() => void target.dispatchEvent(event))
      return event
    }
    press({ isComposing: true })
    press({ repeat: true })
    press({ ctrlKey: true })
    press({ metaKey: true })
    press({ shiftKey: true })
    press({ keyCode: 229 })
    const handled = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true, cancelable: true })
    handled.preventDefault()
    act(() => void document.body.dispatchEvent(handled))
    // Option+N dead key inside a text field types a letter (key is not "n"): not a capture.
    const input = document.createElement('input')
    document.body.appendChild(input)
    press({ key: 'ñ' }, input)
    press({ key: 'Dead' }, input)
    input.remove()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(svc.capture).not.toHaveBeenCalled()
    const ok = press({})
    expect(ok.defaultPrevented).toBe(true)
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(1))
  })

  it('never navigates to a url_path outside /kb/', async () => {
    svc.capture.mockResolvedValue({ ...created({ url_path: 'https://evil.example/kb/x' }), space_kind: 'personal' } as never)
    render(<Host />)
    await userEvent.click(screen.getByRole('button', { name: 'capture-now' }))
    await waitFor(() => expect(svc.capture).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(window.location.href).not.toContain('evil')
  })
})

// ── KbDialogHost listener cleanup ────────────────────────────────────────────────────

describe('KbDialogHost document listeners', () => {
  function mountHost() {
    const Router = kbWrapper('/kb/ALY', makeQueryClient())
    return render(
      <Router>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbDialogHost />
          </KbDialogProvider>
        </ConfirmProvider>
      </Router>,
    )
  }
  const ctrlK = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', bubbles: true, cancelable: true, ...init })

  beforeEach(() => {
    stubMediaMd(true)
    svc.spaces.mockResolvedValue([])
  })

  it('removes every document listener it added on unmount (keydown and focusin), none left over', async () => {
    const added = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const track = (type: string, listener: EventListenerOrEventListenerObject, on: boolean) => {
      const set = added.get(type) ?? new Set()
      if (on) set.add(listener)
      else set.delete(listener)
      added.set(type, set)
    }
    const add = document.addEventListener.bind(document)
    const remove = document.removeEventListener.bind(document)
    vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      track(type, listener, true)
      add(type, listener, options)
    })
    vi.spyOn(document, 'removeEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      track(type, listener, false)
      remove(type, listener, options)
    })
    const view = mountHost()
    expect(added.get('keydown')?.size).toBe(1)
    expect(added.get('focusin')?.size).toBe(1)
    view.unmount()
    expect(added.get('keydown')?.size ?? 0).toBe(0)
    expect(added.get('focusin')?.size ?? 0).toBe(0)
  })

  it('after unmount the shortcut keys are inert (no dialog, nothing prevented)', async () => {
    const view = mountHost()
    view.unmount()
    const event = new KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true, cancelable: true })
    document.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(svc.capture).not.toHaveBeenCalled()
  })

  it('never handles Cmd/Ctrl+K: not prevented, no dialog, the palette owns it', () => {
    mountHost()
    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = ctrlK(init)
      act(() => void document.body.dispatchEvent(event))
      expect(event.defaultPrevented).toBe(false)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

// ── Local preferences cleared on logout ─────────────────────────────────────────────────────────────

describe('clearKbLocalPrefs (logout) clears recents, favourites, expansion and recovery entries', () => {
  it('empties what the v2 hooks and the tree expansion store read, and leaves other keys', async () => {
    const { Wrapper } = wrap()
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['klmnopqrst']))
    localStorage.setItem('allye:theme', 'dark')
    sessionStorage.setItem(`${KB_PREFS_PREFIX}recover:t1:u1:p1`, 'unsaved text')
    sessionStorage.setItem('other-session-key', 'kept')
    writeKbExpanded('ALY', new Set(['a', 'b']))
    expect([...readKbExpanded('ALY')]).toEqual(['a', 'b'])

    const favourites = renderHook(() => useKbFavourites(), { wrapper: Wrapper })
    const recents = renderHook(() => useKbRecents(), { wrapper: Wrapper })
    expect(favourites.result.current.ids).toEqual(['klmnopqrst'])
    expect(recents.result.current).toEqual(['abcdefghij'])

    act(() => clearKbLocalPrefs())

    await waitFor(() => expect(favourites.result.current.ids).toEqual([]))
    expect(recents.result.current).toEqual([])
    expect(readKbExpanded('ALY').size).toBe(0)
    expect(localStorage.getItem('allye:theme')).toBe('dark')
    expect(sessionStorage.getItem(`${KB_PREFS_PREFIX}recover:t1:u1:p1`)).toBeNull()
    expect(sessionStorage.getItem('other-session-key')).toBe('kept')
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
    expect(keys.filter((key) => key.startsWith(KB_PREFS_PREFIX))).toEqual([])
  })
})

describe('KB recents and favourites per team (ALY-156 BR-08, AC-07, D-05)', () => {
  it("a team switch shows only the new team's lists, never the un-suffixed ones, and logout clears every team's", async () => {
    const { Wrapper } = wrap()
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:recent:t1:u1:team-a', JSON.stringify(['teamarecnt']))
    localStorage.setItem('allye:kb:favourites:t1:u1:team-a', JSON.stringify(['teamafavou']))
    localStorage.setItem('allye:kb:favourites:t1:u1:team-b', JSON.stringify(['teambfavou']))
    teamScopeStore.setReady('team-a', true)

    const favourites = renderHook(() => useKbFavourites(), { wrapper: Wrapper })
    const recents = renderHook(() => useKbRecents(), { wrapper: Wrapper })
    expect(recents.result.current).toEqual(['teamarecnt'])
    expect(favourites.result.current.ids).toEqual(['teamafavou'])

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(favourites.result.current.ids).toEqual(['teambfavou']))
    // Team B has no recent list: empty, and the un-suffixed list is not read.
    expect(recents.result.current).toEqual([])

    act(() => teamScopeStore.setPending())
    await waitFor(() => expect(favourites.result.current.ids).toEqual([]))
    expect(recents.result.current).toEqual([])

    act(() => clearKbLocalPrefs())
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
    expect(keys.filter((key) => key.startsWith(KB_PREFS_PREFIX))).toEqual([])
    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(recents.result.current).toEqual([]))
    expect(favourites.result.current.ids).toEqual([])
  })
})

// ── Title store: identity change (characterization, KNOWN LOW) ─────────────────────────────────────

describe('page title store across an identity change (characterization of a KNOWN LOW gap)', () => {
  /*
   * KNOWN LOW (recorded here as behavior, NOT a failure): the pending-rename store of
   * kb-page-session.ts is module-level and keyed by page id only. It is not reset on logout or identity
   * change (clearKbLocalPrefs does not know it; `resetKbPageTitleState` is only called by tests). A rename
   * that never reached a session (typed, page left before a session existed) therefore stays pending, and
   * the NEXT user's session for the same page id receives it and saves it as the title. v1's KbTitleInput
   * had the same module-level store, so this is baseline parity, not a v2 regression. The two tests below
   * pin the current behavior and the remedy that exists (`resetKbPageTitleState`); when an identity reset is
   * wired into logout, the first test must be updated to expect `saveTitle` NOT to be called.
   */
  const page = makeKbPage({ id: 'page-1', title: 'Server title' })
  const sessionFor = (saveTitle = vi.fn()) => ({ pageId: 'page-1', saveTitle }) as never

  beforeEach(() => {
    vi.useFakeTimers()
    resetKbPageTitleState()
  })
  afterEach(() => resetKbPageTitleState())

  it('delivers a rename left pending by the previous identity to the next identity session of the same page', async () => {
    const first = renderHook(() => useKbPageTitle(page, null, 'idle'))
    act(() => first.result.current.onChange('Renamed by user A'))
    first.unmount() // no session ever took it: it stays pending for the next mount
    act(() => clearKbLocalPrefs()) // "logout": does not touch the title store

    const saveTitle = vi.fn()
    renderHook(() => useKbPageTitle(page, sessionFor(saveTitle), 'idle')) // user B opens the same page
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // The gap: user B's session receives user A's pending text.
    expect(saveTitle).toHaveBeenCalledWith('Renamed by user A')
  })

  it('the remedy exists: after resetKbPageTitleState nothing is delivered to a later session', async () => {
    const first = renderHook(() => useKbPageTitle(page, null, 'idle'))
    act(() => first.result.current.onChange('Renamed by user A'))
    first.unmount()
    act(() => resetKbPageTitleState())

    const saveTitle = vi.fn()
    renderHook(() => useKbPageTitle(page, sessionFor(saveTitle), 'idle'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KB_PAGE_TITLE_WAIT_MS)
    })
    expect(saveTitle).not.toHaveBeenCalled()
  })

  it('does not hand a rename to the session of another page', async () => {
    const first = renderHook(() => useKbPageTitle(page, null, 'idle'))
    act(() => first.result.current.onChange('Only for page 1'))
    first.unmount()
    const saveTitle = vi.fn()
    const other = makeKbPage({ id: 'page-2', title: 'Other' })
    renderHook(() => useKbPageTitle(other, { pageId: 'page-2', saveTitle } as never, 'idle'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KB_PAGE_TITLE_WAIT_MS)
    })
    expect(saveTitle).not.toHaveBeenCalled()
  })
})
const KB_PAGE_TITLE_WAIT_MS = 15_000

// ── URL helpers (kb-shell-url, shared lib/kb-url) ───────────────────────────────────────────────────

describe('URL helpers of the KB shell (ported from kb-shell-url.test.ts)', () => {
  it('extractShortId takes the text after the last hyphen, keeps case, and rejects malformed segments', () => {
    expect(extractShortId('deploy-guide-k7Xp3mQ9ab')).toBe('k7Xp3mQ9ab')
    expect(extractShortId('k7Xp3mQ9ab')).toBe('k7Xp3mQ9ab')
    expect(extractShortId('x-AbCdEfGhIj')).toBe('AbCdEfGhIj')
    for (const bad of ['', 'title-', 'title-short', 'title-k7Xp3mQ9a%2F', undefined]) expect(extractShortId(bad)).toBeNull()
  })

  it('isNotFoundShape treats unknown, unreadable and malformed answers alike and never hides server failures', () => {
    expect(isNotFoundShape(kbCodedError('x', 404, 'KB_NOT_FOUND'))).toBe(true)
    expect(isNotFoundShape(kbCodedError('x', 403, 'KB_FORBIDDEN'))).toBe(true)
    expect(isNotFoundShape(kbCodedError('x', 400))).toBe(true)
    expect(isNotFoundShape(kbCodedError('x', 422, 'KB_INVALID_CONTENT'))).toBe(true)
    expect(isNotFoundShape(kbCodedError('x', 500))).toBe(false)
    expect(isNotFoundShape(new Error('network'))).toBe(false)
    expect(isNotFoundShape(null)).toBe(false)
  })

  it('scrubKbPath reduces a page path to /kb/:space/:shortId, keeps reserved routes, matches /kb case-insensitively', () => {
    expect(scrubKbPath('/kb/ALY/deploy-guide-k7Xp3mQ9ab')).toBe('/kb/ALY/k7Xp3mQ9ab')
    expect(scrubKbPath('/kb/~me/secret-title-k7Xp3mQ9ab?q=secret#section')).toBe('/kb/~me/k7Xp3mQ9ab')
    expect(scrubKbPath('/projects/ALY/specs/ALY-1')).toBe('/projects/ALY/specs/ALY-1')
    expect(scrubKbPath('/kbx/a/b-c')).toBe('/kbx/a/b-c')
    expect(scrubKbPath('/kb/search?q=private')).toBe('/kb/search')
    expect(scrubKbPath('/kb/trash/ALY')).toBe('/kb/trash/ALY')
    expect(scrubKbPath('/KB/ALY/Secret-Title-k7Xp3mQ9ab')).toBe('/kb/ALY/k7Xp3mQ9ab')
    expect(scrubKbPath('/kb/ALY/some secret title')).toBe('/kb/ALY')
  })

  it('scrubKbText rewrites page paths inside free text, including uppercase and percent-encoded forms, and leaves /api/kb alone', () => {
    const out = scrubKbText('GET /kb/ALY/my-private-page-k7Xp3mQ9ab?x=1 failed at /kb/~me/other-AbCdEfGhIj')
    expect(out).toContain('/kb/ALY/k7Xp3mQ9ab')
    expect(out).not.toContain('private')
    expect(scrubKbText('/login?redirect=%2Fkb%2FALY%2Fleaky-title-k7Xp3mQ9ab%3Fq%3Dsecret')).toBe('/login?redirect=%2Fkb%2FALY%2Fk7Xp3mQ9ab')
    expect(scrubKbText('GET /api/kb/pages/abc failed')).toBe('GET /api/kb/pages/abc failed')
  })

  it('toCanonicalSuffix appends the fragment and refuses anything that is not an in-app /kb path', () => {
    expect(toCanonicalSuffix('/kb/ALY/deploy-guide-k7Xp3mQ9ab', '#install')).toBe('/kb/ALY/deploy-guide-k7Xp3mQ9ab#install')
    for (const bad of ['https://evil.example/kb/a/b', '//evil.example', '/projects', undefined]) expect(toCanonicalSuffix(bad)).toBeNull()
  })

  it('kbAbsoluteUrl joins the configured web origin and the canonical path', () => {
    vi.stubEnv('VITE_KB_WEB_ORIGIN', 'https://app.example.com/hq/')
    expect(kbAbsoluteUrl('/kb/ALY/x-k7Xp3mQ9ab')).toBe('https://app.example.com/hq/kb/ALY/x-k7Xp3mQ9ab')
    vi.unstubAllEnvs()
  })
})

// ── Tree helpers (kb-tree pure cases) the v2 sidebar and dialogs use ────────────────────────────────

describe('tree helpers shared with v2 (ported from kb-tree.test.tsx)', () => {
  const NODES = [
    makeKbTreeNode('A', { position: 'a', has_children: true }),
    makeKbTreeNode('A1', { position: 'a', parent_id: 'A' }),
    makeKbTreeNode('B', { position: 'b' }),
    makeKbTreeNode('C', { position: 'c' }),
  ]

  it('computeMove reorders as sibling before/after, nests inside, forbids itself and descendants, returns null for no-ops', () => {
    expect(computeMove(NODES, 'A', 'B', 'after')).toEqual({ page: 'A', parent: null, after: 'B' })
    expect(computeMove(NODES, 'C', 'A', 'before')).toEqual({ page: 'C', parent: null, before: 'A' })
    expect(computeMove(NODES, 'C', 'B', 'inside')).toEqual({ page: 'C', parent: 'B' })
    expect(computeMove(NODES, 'C', 'A', 'inside')).toEqual({ page: 'C', parent: 'A', after: 'A1' })
    expect(computeMove(NODES, 'A', 'A1', 'after')).toBeNull()
    expect(computeMove(NODES, 'A', 'A1', 'inside')).toBeNull()
    expect(computeMove(NODES, 'A', 'A', 'before')).toBeNull()
    expect(computeMove(NODES, 'B', 'C', 'before')).toBeNull()
    expect(computeMove(NODES, 'A1', 'A', 'inside')).toBeNull()
    expect(nestFromDelta(24)).toBe(false)
    expect(nestFromDelta(25)).toBe(true)
  })

  it('applyMoveLocal applies order and parent', () => {
    const next = applyMoveLocal(NODES, { page: 'A', parent: null, after: 'B' })
    const roots = next.filter((n) => n.parent_id === null).sort((x, y) => (x.position < y.position ? -1 : 1))
    expect(roots.map((n) => n.id)).toEqual(['B', 'A', 'C'])
  })

  it('surfaces self-parent and cyclic nodes as roots instead of dropping them', () => {
    const cyclic = [
      makeKbTreeNode('S', { position: 'a', parent_id: 'S' }),
      makeKbTreeNode('X', { position: 'b', parent_id: 'Y' }),
      makeKbTreeNode('Y', { position: 'c', parent_id: 'X' }),
      makeKbTreeNode('R', { position: 'd' }),
    ]
    const all = new Set(flattenVisible(cyclic, new Set(['S', 'X', 'Y', 'R'])).map((r) => r.node.id))
    expect([...all].sort()).toEqual(['R', 'S', 'X', 'Y'])
    const roots = (buildChildrenMap(cyclic).get(null) ?? []).map((n) => n.id)
    expect(roots).toContain('S')
    expect(roots).toContain('R')
    expect(descendantIds(cyclic, 'X').has('X')).toBe(false)
    expect(ancestorIds(cyclic, 'X').length).toBeLessThan(3)
  })

  it('handles a chain of 6000 nested pages without recursion', () => {
    const chain = Array.from({ length: 6000 }, (_, i) =>
      makeKbTreeNode(`n${i}`, { position: 'a', parent_id: i === 0 ? null : `n${i - 1}`, has_children: i < 5999 }),
    )
    const rows = flattenVisible(chain, new Set(chain.map((n) => n.id)))
    expect(rows).toHaveLength(6000)
    expect(rows[5999].level).toBe(6000)
    expect(descendantIds(chain, 'n0').size).toBe(5999)
    expect(ancestorIds(chain, 'n5999')).toHaveLength(5999)
    expect(computeMove(chain, 'n0', 'n5999', 'inside')).toBeNull()
  })

  it('safeKbPath accepts only same-origin /kb/ paths', () => {
    expect(safeKbPath('/kb/ALY/page-abc1234567')).toBe('/kb/ALY/page-abc1234567')
    for (const bad of ['https://x', '//x', 'javascript:alert(1)', '/\\x', '/kb/a\\b', '/kb/a\nb', '/other/x', '/kb', '', null, undefined]) {
      expect(safeKbPath(bad)).toBeNull()
    }
  })
})
