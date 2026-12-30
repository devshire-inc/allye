import { QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GATES, useCan, type ProjectGateId } from '@v2/access'
import {
  GATE_MATRIX,
  MATRIX_ROLES,
  caseAuth,
  roleAuth,
  runRoleMatrix,
  type GateMatrixCase,
  type MatrixRole,
} from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import KbScreen from '../KbScreen'
import {
  KB_CAPABILITY_SETS,
  V1_KB_GATES,
  FULL_CAPS,
  kbCodedError,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  makeQueryClient,
  stubMediaLg,
  v1Passes,
} from './harness'

// ALY-73.2 (AC-11, BR-01, BR-04): the capability matrix, gate side. Every KB gate of the inventory has a matrix row
// and a v1 outcome, the gates answer per capability set exactly as the hand-derived v1 table says, KB routes are
// never wrapped in a role-permission gate, and a user without access sees the non-revealing views (never a
// no-permission state). The rendered controls per set live in capability-matrix-entries/-page.test.tsx.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: { spaces: vi.fn(), tree: vi.fn(), resolvePage: vi.fn(), getPage: vi.fn(), trash: vi.fn(), search: vi.fn() },
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="viewer">{content}</div>,
  Editor: () => <div data-testid="editor" />,
}))

const svc = vi.mocked(kbService)
const KB_GATES = GATES.filter((g) => g.id.startsWith('kb.'))
const KB_IDS = KB_GATES.map((g) => g.id as string)

describe('KB gate inventory', () => {
  it('every KB gate is a capability gate on the kb scope, with a matrix row', () => {
    expect(KB_IDS.length).toBe(17)
    for (const gate of KB_GATES) {
      expect(gate.expression, gate.id).toMatchObject({ type: 'capability', scope: 'kb' })
      expect(
        GATE_MATRIX.filter((c) => c.gate === gate.id).length,
        `${gate.id} has a GATE_MATRIX row`,
      ).toBeGreaterThan(0)
    }
  })

  it('every KB gate is covered by a set of the hand-derived v1 table, and the table names no unknown gate', () => {
    const named = new Set(Object.values(V1_KB_GATES).flat())
    for (const id of KB_IDS) {
      if (id === 'kb.spec-pages') continue // SpecPage panel: ALY-72 owns it, fed by the list's forbidden flag
      expect(named.has(id) || id === 'kb.page.delete', id).toBe(true)
    }
    for (const id of named) expect(KB_IDS, id).toContain(id)
  })

  it('the KB capability expressions never read role permissions (BR-04, BR-06)', () => {
    for (const gate of KB_GATES) expect(JSON.stringify(gate.expression), gate.id).not.toMatch(/permission/)
  })
})

function probe(c: GateMatrixCase, role: MatrixRole): string {
  auth.current = { ...caseAuth(c, role), user: { id: 'matrix-user' } }
  const { result, unmount } = renderHook(() =>
    useCan(c.gate as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, ...c.context }),
  )
  unmount()
  return result.current ? 'render' : 'denied'
}

describe('KB gates through the role matrix helper (the capability decides for every role, admin included)', () => {
  it('runs every KB GATE_MATRIX case for the four roles with the v1 outcome', () => {
    const cases = GATE_MATRIX.filter((c) => c.gate.startsWith('kb.'))
    expect(cases.length).toBeGreaterThan(KB_IDS.length)
    const results = runRoleMatrix(cases, probe)
    expect(results.filter((r) => r.actual !== (r.expected === 'render' ? 'render' : 'denied')).map((r) => `${r.gate} ${r.scenario} ${r.role}`)).toEqual([])
  })
})

describe('KB gates per capability set', () => {
  it.each(KB_CAPABILITY_SETS.map((s) => [s.name, s] as const))('%s passes exactly the gates v1 passes', (name, set) => {
    const passed: string[] = []
    for (const id of KB_IDS) {
      auth.current = { ...roleAuth('viewer'), user: { id: 'u1' } }
      const { result, unmount } = renderHook(() => useCan(id as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, kbCapabilities: set.caps }))
      unmount()
      if (result.current) passed.push(id)
    }
    // kb.spec-pages reads `read` like kb.page.read (the list's own forbidden flag is the input in the SpecPage)
    const expected = [...(V1_KB_GATES[name] ?? []), ...(set.caps.read ? ['kb.spec-pages'] : [])]
    expect(passed.sort()).toEqual(expected.sort())
  })

  it('the role never changes the answer: a viewer with delete passes the delete gate, an admin without it does not', () => {
    for (const [role, caps, expected] of [
      ['viewer', FULL_CAPS, true],
      ['admin', { read: true, write: true, delete: false }, false],
    ] as const) {
      auth.current = { ...roleAuth(role), user: { id: 'u1' } }
      const { result, unmount } = renderHook(() => useCan('kb.page.delete' as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, kbCapabilities: caps }))
      unmount()
      expect(result.current, role).toBe(expected)
    }
  })

  it('a space with unknown capabilities is still listed (v1 lists a space unless read is false), a page is not readable', () => {
    auth.current = { ...roleAuth('viewer'), user: { id: 'u1' } }
    const listed = renderHook(() => useCan('kb.space.listed' as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, kbCapabilities: null }))
    const read = renderHook(() => useCan('kb.page.read' as ProjectGateId, { projectTeamId: undefined, projectStatus: undefined, kbCapabilities: null }))
    expect([listed.result.current, read.result.current]).toEqual([true, false])
    expect(v1Passes('no access', 'kb.space.listed')).toBe(false)
  })
})

const raw = import.meta.glob('../*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

describe('KB routes are never wrapped in a role-permission gate (BR-04)', () => {
  it('no production KB source uses RequirePermission, the permission hooks or permissions.includes', () => {
    const files = Object.entries(raw)
    expect(files.length).toBeGreaterThan(20)
    for (const [file, source] of files) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(code, file).not.toMatch(/RequirePermission|usePermissions|useProjectPermissions|permissions\.includes|useAuth\(\)\.permissions/)
    }
  })

  it('routes.ts only registers the screen and KbScreen renders no RequirePermission wrapper', () => {
    const routes = raw['../routes.ts']!
    expect(routes).toContain('registerV2Screen(ROUTE_IDS.kb')
    expect(routes.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain('RequirePermission')
    expect(raw['../KbScreen.tsx']!.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain('RequirePermission')
  })

  it('no route gate of the inventory covers the KB paths', () => {
    expect(GATES.filter((g) => g.kind === 'route' && /\/kb/.test(g.routeOrAction)).map((g) => g.id)).toEqual([])
  })
})

let restore: () => void
beforeAll(() => {
  restore = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
})
const originalMatchMedia = window.matchMedia
beforeEach(() => {
  localStorage.clear()
  stubMediaLg(true)
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a')])))
  svc.resolvePage.mockReset()
  svc.getPage.mockReset()
  svc.trash.mockReset()
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  vi.clearAllMocks()
})

/** The DOM with sorted attributes and without the generated ids (Radix row menus, dnd-kit live regions of the tree pane). */
function canonical(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof Element)) return ''
  const attrs = Array.from(node.attributes)
    .map((a) => `${a.name}="${a.value}"`)
    .sort()
    .join(' ')
  return `<${node.tagName} ${attrs}>${Array.from(node.childNodes).map(canonical).join('')}</${node.tagName}>`
}
const withoutGeneratedIds = (html: string) =>
  html.replace(/radix-_r_[a-z0-9]+_/g, 'radix-id').replace(/(DndDescribedBy|DndLiveRegion)-\d+/g, '$1-id')

function mount(path: string) {
  return render(
    <QueryClientProvider client={makeQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Routes>
            <Route path="*" element={<KbScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('a user without access sees the non-revealing views, never a no-permission state (BR-04, BR-05)', () => {
  it.each(MATRIX_ROLES.map((role) => [role] as const))('%s: a forbidden page is the not-found view, identical to a missing one', async (role) => {
    auth.current = { ...roleAuth(role), user: { id: 'u1' }, tenant: { id: 't1' } }
    svc.resolvePage.mockRejectedValue(kbCodedError('SECRET no access', 403, 'KB_FORBIDDEN'))
    const forbidden = mount('/kb/ALY/intro-abcdefghij')
    await screen.findByText(kbStrings.shell.notFoundTitle)
    const forbiddenHtml = document.querySelector('main')?.innerHTML ?? ''
    forbidden.unmount()
    svc.resolvePage.mockRejectedValue(kbCodedError('SECRET missing', 404, 'KB_NOT_FOUND'))
    mount('/kb/ALY/intro-abcdefghij')
    await screen.findByText(kbStrings.shell.notFoundTitle)
    expect(document.querySelector('main')?.innerHTML ?? '').toBe(forbiddenHtml)
    expect(document.body.textContent).not.toMatch(/SECRET|permission|not allowed|access denied/i)
  })

  it('an unreadable space (read false) is the same not-found view as an unknown one', async () => {
    auth.current = { ...roleAuth('viewer'), user: { id: 'u1' }, tenant: { id: 't1' } }
    const hidden = makeKbSpaceSet().map((s) => (s.key === 'ALY' ? { ...s, capabilities: { read: false, write: false, delete: false } } : s))
    svc.spaces.mockResolvedValue(hidden)
    // Both lists hold the same readable spaces: wait until the pane shows them, then compare the whole frame.
    const settled = async () => {
      await screen.findAllByText(kbStrings.shell.notFoundTitle)
      await waitFor(() => expect(screen.getAllByRole('treeitem').filter((el) => el.getAttribute('aria-level') === '1')).toHaveLength(2))
      await waitFor(() => expect(screen.getByRole('treeitem', { name: kbStrings.sidebar.personal })).toHaveAccessibleDescription(/1 page/))
    }
    const view = mount('/kb/ALY')
    await settled()
    const hiddenHtml = withoutGeneratedIds(canonical(view.container))
    view.unmount()
    const unknown = mount('/kb/NOPE')
    await settled()
    expect(withoutGeneratedIds(canonical(unknown.container))).toBe(hiddenHtml)
    expect(document.body.textContent).not.toMatch(/permission/i)
    expect(hiddenHtml).not.toMatch(/permission/i)
  })
})
