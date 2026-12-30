/**
 * Synthetic data of the KB tree demo captures (ALY-253.8, AC-32, D-05, D-28): the option A `spaces_` board data
 * (KfA-Desk / KfA-Phone, page "Allye KB · folders") minus the Teams root, served to the real app by Playwright
 * route mocks in e2e/kb-tree-demo.spec.ts. Nothing here is real: a demo user, a demo team, fixed ids.
 * Pure module (no Playwright import): kb-tree-demo-fixtures.test.ts drives the router in vitest.
 */

type SpaceKind = 'company' | 'project' | 'personal'

interface Capabilities {
  read: boolean
  write: boolean
  delete: boolean
}

interface DemoSpace {
  id: string
  space_kind: SpaceKind
  key: string
  name: string | null
  project_id: string | null
  project_key: string | null
  archived: boolean
  capabilities: Capabilities
}

interface DemoNode {
  id: string
  short_id: string
  url_path: string
  space_kind: SpaceKind
  parent_id: string | null
  title: string
  position: string
  has_children: boolean
  version: number
  revision: number
  updated_at: string
}

interface DemoPage extends DemoNode {
  space_id: string
  content_md: string
  content_sha256: string
  canonical: boolean
  created_by: string
  updated_by: string
  created_at: string
  deleted_at: null
  capabilities: Capabilities
}

/** One board node: a title, its children (a folder) and its last editor and age. */
interface Seed {
  t: string
  by?: Author
  /** Age of the last edit, in hours. */
  ageH?: number
  kids?: Seed[]
  md?: string
}

type Author = 'bento' | 'ana' | 'navigator'

export const DEMO_TEAM_ID = '0b5e7a1c-0000-4000-8000-000000000253'
export const DEMO_USER_ID = '0b5e7a1c-0000-4000-8000-000000000001'
/** Stored as `access_token`: the app only checks that one exists, every `/api` answer comes from the router. */
export const DEMO_ACCESS_TOKEN = 'kb-tree-demo-token'

const MEMBERS: Record<Author, { id: string; name: string; email: string }> = {
  bento: { id: DEMO_USER_ID, name: 'Bento', email: 'bento@demo.invalid' },
  ana: { id: '0b5e7a1c-0000-4000-8000-000000000002', name: 'Ana Lima', email: 'ana@demo.invalid' },
  navigator: { id: '0b5e7a1c-0000-4000-8000-000000000003', name: 'Navigator', email: 'navigator@demo.invalid' },
}

const ALL: Capabilities = { read: true, write: true, delete: true }
const READ_ONLY: Capabilities = { read: true, write: false, delete: false }

const DAY = 24
const page = (t: string, ageH: number, by: Author, md?: string): Seed => ({ t, ageH, by, md })
const folder = (t: string, kids: Seed[]): Seed => ({ t, kids })

/** The selected page of the board (`n50`), with the board's body. */
export const DEMO_DECISION_TITLE = 'DEMO-24 [D-88] The profile cache never carries the acceptance flag'
const DEMO_DECISION_MD = [
  '> Decision record written by the Navigator from spec DEMO-24 (docs task). Linked from the spec page; edits keep the history.',
  '',
  '## Decision',
  '',
  'The Terms of Use and Privacy Policy text lives on the landing pages. The app links to the published version instead of rendering a copy.',
  '',
  '## Why',
  '',
  '- One source of truth for legal text, versioned with the landing.',
  '- No legal copy shipped inside the Electron bundle.',
  '',
  '## Consequences',
  '',
  'The accept-terms screen stores the accepted version id; a new version re-prompts on next sign-in.',
  '',
].join('\n')

const decision = (t: string, md?: string): Seed => page(t, DAY, 'navigator', md)

const COMPANY: Seed[] = [
  folder('Handbook', [page('How we work', 7 * DAY, 'bento'), page('Code review', 7 * DAY, 'bento'), page('Branching and releases', 7 * DAY, 'bento')]),
  folder('Policies', [page('Security policy', 7 * DAY, 'bento'), page('Privacy and LGPD', 7 * DAY, 'bento'), page('Holidays 2026', 7 * DAY, 'bento')]),
  folder('Onboarding', [page('First week', 7 * DAY, 'bento'), page('Accounts and access', 7 * DAY, 'bento')]),
  folder('Brand', [page('Invader logo', 7 * DAY, 'bento'), page('Voice and tone', 7 * DAY, 'bento')]),
]

const ALLYE: Seed[] = [
  page('README · conventions', 3 * DAY, 'bento'),
  page('Overview', 14 * DAY, 'bento'),
  folder('Architecture', ['allye-api', 'allye-app', 'allye-mcp', 'Desktop · Electron'].map((t) => page(t, 7 * DAY, 'ana'))),
  folder(
    'Domains',
    ['Knowledge base API', 'Sign-in contract v1', 'Sign-up contract', 'Attachments', 'Search', 'Privacy rights in Settings: export and deletion'].map(
      (t) => page(t, 2 * DAY, 'navigator'),
    ),
  ),
  folder('Decisions', [
    decision('DEMO-77 [D-87] Links open in a new tab'),
    decision(DEMO_DECISION_TITLE, DEMO_DECISION_MD),
    decision('DEMO-79 [D-89] Empty states always offer one action'),
    decision('DEMO-42 [D-52] The access page has its own route'),
    decision('DEMO-44 [D-54] One link type for every mail'),
    decision('DEMO-42 [D-02] A small tool for the operator'),
    decision('DEMO-43 [D-03] Mail goes out through one provider'),
    decision('DEMO-44 [D-04] Links are stored hashed'),
    decision('DEMO-41 [D-01] Tickets hold no personal data'),
    decision('DEMO-47 [D-07] Confirmation before risky actions'),
    decision('DEMO-48 [D-08] Tokens are typed'),
    decision('DEMO-41 [D-01] A key of its own for signing'),
    decision('DEMO-42 [D-02] The new look is visual only'),
    decision('DEMO-52 [D-12] One epic for each phase'),
  ]),
  folder(
    'Runbooks',
    ['Restart the service', 'Restore a backup', 'Rotate a key', 'Runbook: a new version of the terms and of the privacy text', 'Change the search model', 'Plan limits'].map((t) =>
      page(t, 3 * DAY, 'navigator'),
    ),
  ),
  page('Changelog', 2, 'navigator'),
  folder('Research', ['Notes 1: navigation', 'Notes 2: agents', 'Notes 3: performance'].map((t) => page(t, 11 * DAY, 'bento'))),
  page('Release checklist', 6 * DAY, 'bento'),
]

const SHOP_SPACE: Seed[] = [
  folder('Visão do Produto', [page('Conceito e Proposta de Valor', 12 * DAY, 'bento')]),
  folder('Arquitetura', ['Multi-tenancy e Hierarquia', 'RBAC — Roles e Permissões', 'Stack Técnica'].map((t) => page(t, 12 * DAY, 'bento'))),
  folder('Funcionalidades', ['Catálogo', 'Pedidos e Entregas'].map((t) => page(t, 12 * DAY, 'bento'))),
  folder('UX e Telas', ['Mapa de Navegação', 'Figma — Arquivos'].map((t) => page(t, 12 * DAY, 'bento'))),
]

const PERSONAL: Seed[] = [
  folder('Inbox', [page('Idea: quick capture from the tray', DAY, 'bento'), page('Read about CRDT merges', DAY, 'bento')]),
  folder('Drafts', [page('Draft: KB folders proposal', DAY, 'bento')]),
  folder('1:1 notes', [page('1:1 · Ana · Oct', DAY, 'bento')]),
  page('Reading list', 4 * DAY, 'bento'),
]

interface SpaceSeed {
  space: DemoSpace
  seeds: Seed[]
}

/** In `GET /api/kb/spaces` order: Company, the projects, Personal (the board's Demo is the read-only project). */
const SPACES: SpaceSeed[] = [
  { space: space('company', '_company', null, ALL, 1), seeds: COMPANY },
  { space: space('project', 'ALY', 'Allye', ALL, 2), seeds: ALLYE },
  { space: space('project', 'SHOP', 'ShopApp', ALL, 3), seeds: SHOP_SPACE },
  { space: space('project', 'DEMO', 'Demo', READ_ONLY, 4), seeds: [] },
  { space: space('personal', '~me', null, ALL, 5), seeds: PERSONAL },
]

function space(kind: SpaceKind, key: string, name: string | null, capabilities: Capabilities, n: number): DemoSpace {
  const project = kind === 'project'
  return {
    id: uuid(0x5000 + n),
    space_kind: kind,
    key,
    name,
    project_id: project ? uuid(0x7000 + n) : null,
    project_key: project ? key : null,
    archived: false,
    capabilities,
  }
}

function uuid(n: number): string {
  return `0b5e7a1c-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

/** A URL slug: lowercase ASCII words joined by hyphens (accents dropped), at most 60 characters. */
export function demoSlug(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
}

export interface KbTreeDemo {
  spaces: DemoSpace[]
  trees: Map<string, DemoNode[]>
  pages: DemoPage[]
}

/** Builds the demo KB; every age is relative to `now` (ms) so the cards and the meta line read as on the board. */
export function buildKbTreeDemo(now: number): KbTreeDemo {
  const trees = new Map<string, DemoNode[]>()
  const pages: DemoPage[] = []
  let serial = 0
  for (const { space: sp, seeds } of SPACES) {
    const nodes: DemoNode[] = []
    const walk = (list: Seed[], parent: string | null): void => {
      list.forEach((seed, index) => {
        serial += 1
        const shortId = `kbDemo${String(serial).padStart(4, '0')}`
        const id = uuid(0x9000 + serial)
        const updatedAt = new Date(now - (seed.ageH ?? 7 * DAY) * 3_600_000).toISOString()
        const node: DemoNode = {
          id,
          short_id: shortId,
          url_path: `/kb/${sp.key}/${demoSlug(seed.t)}-${shortId}`,
          space_kind: sp.space_kind,
          parent_id: parent,
          title: seed.t,
          position: `a${String(index).padStart(4, '0')}`,
          has_children: (seed.kids?.length ?? 0) > 0,
          version: 1,
          revision: 1,
          updated_at: updatedAt,
        }
        nodes.push(node)
        const by = MEMBERS[seed.by ?? 'bento'].id
        pages.push({
          ...node,
          space_id: sp.id,
          content_md: seed.md ?? `${seed.t}.\n`,
          content_sha256: '0'.repeat(64),
          canonical: true,
          created_by: by,
          updated_by: by,
          created_at: updatedAt,
          deleted_at: null,
          capabilities: sp.capabilities,
        })
        if (seed.kids) walk(seed.kids, id)
      })
    }
    walk(seeds, null)
    trees.set(sp.key, nodes)
  }
  return { spaces: SPACES.map((s) => s.space), trees, pages }
}

/** The demo page with this exact title (throws when absent, so a fixture drift fails loudly). */
export function demoPage(demo: KbTreeDemo, title: string): DemoPage {
  const found = demo.pages.find((p) => p.title === title)
  if (!found) throw new Error(`no demo page titled "${title}"`)
  return found
}

export interface DemoAnswer {
  status: number
  body: unknown
}

const ok = (data: unknown): DemoAnswer => ({ status: 200, body: { data } })
const notFound = (): DemoAnswer => ({ status: 404, body: { statusCode: 404, code: 'KB_NOT_FOUND', message: 'Not found' } })

const PERMISSIONS = ['access_management', 'api_catalog', 'documentation_items', 'organization', 'projects', 'skills'].flatMap((module) =>
  ['select', 'insert', 'update', 'delete', 'manage', 'export', 'import'].map((action) => `${module}:${action}`),
)

/**
 * The answer to one `/api` request of the app, or `null` when the demo has none (the spec answers those with an
 * empty list and records the path). `pathname` starts with `/api/`; `theme` is what the user settings return.
 */
export function routeDemoApi(demo: KbTreeDemo, method: string, pathname: string, search: URLSearchParams, theme: string): DemoAnswer | null {
  const get = method === 'GET'
  const team = { id: DEMO_TEAM_ID, name: 'Allye', prefix: 'ALLY', role: 'owner' as const }
  if (get && pathname === '/api/auth/profile') {
    return ok({
      user: { id: DEMO_USER_ID, email: MEMBERS.bento.email, name: 'Bento' },
      tenant: { id: uuid(0x100), name: 'Acme Dev', type: 'org' },
      teams: [team],
      team: { id: team.id, name: team.name },
      permissions: PERMISSIONS,
      termsAcceptanceRequired: false,
      hasPassword: true,
    })
  }
  // The SSE stream is aborted by the spec; its reconnect asks for a new token: refuse it so the stream stops retrying.
  if (method === 'POST' && pathname === '/api/auth/refresh-token') return { status: 401, body: { statusCode: 401, message: 'Demo session' } }
  if (get && pathname === '/api/user-settings') return ok({ theme })
  if (get && pathname === '/api/members') return ok(Object.values(MEMBERS).map((m) => ({ ...m, role: 'member' })))
  if (get && pathname === '/api/kb/spaces') return ok({ items: demo.spaces })

  const tree = /^\/api\/kb\/spaces\/([^/]+)\/tree$/.exec(pathname)
  if (get && tree) {
    const key = decodeURIComponent(tree[1])
    const sp = demo.spaces.find((s) => s.key === key)
    if (!sp) return notFound()
    return ok({ space_id: sp.id, parent_id: null, depth: 8, capabilities: sp.capabilities, nodes: demo.trees.get(key) ?? [] })
  }
  const activity = /^\/api\/kb\/spaces\/([^/]+)\/(activity|trash)$/.exec(pathname)
  if (get && activity) {
    const sp = demo.spaces.find((s) => s.key === decodeURIComponent(activity[1]))
    if (!sp) return notFound()
    return activity[2] === 'trash' ? ok({ space_id: sp.id, items: [] }) : ok({ space_id: sp.id, agent_updates_24h: 0, items: [] })
  }
  if (get && pathname === '/api/kb/pages/resolve') {
    const match = /^\/kb\/[^/]+\/([A-Za-z0-9]{10})$/.exec(search.get('path') ?? '')
    const found = match ? demo.pages.find((p) => p.short_id === match[1]) : undefined
    return found ? ok(found) : notFound()
  }
  const pageRoute = /^\/api\/kb\/pages\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname)
  if (pageRoute) {
    const found = demo.pages.find((p) => p.id === pageRoute[1])
    if (!found) return notFound()
    const identity = { id: found.id, short_id: found.short_id, url_path: found.url_path, space_kind: found.space_kind }
    switch (get ? (pageRoute[2] ?? 'page') : `${method} ${pageRoute[2] ?? ''}`) {
      case 'page':
        return ok(found)
      case 'outline':
        return ok({ ...identity, revision: found.revision, headings: [] })
      case 'backlinks':
        return ok({ page_id: found.id, items: [], next_cursor: null })
      case 'versions':
        return ok({
          ...identity,
          items: [
            {
              version: 1,
              title: found.title,
              actor_id: found.updated_by,
              source: 'human',
              actor_client: null,
              mission_ref: null,
              started_at: found.updated_at,
              last_save_at: found.updated_at,
              closed_at: found.updated_at,
              restored_from: null,
              redacted_at: null,
            },
          ],
          next_cursor: null,
        })
      case 'POST presence':
        return ok({ page_id: found.id, editors: [], ttl_seconds: 60 })
      case 'POST session':
        return ok({ id: found.id, closed: true, version: found.version })
      default:
        return null
    }
  }
  if (get && pathname === '/api/kb/search') return ok({ items: [] })
  return null
}
