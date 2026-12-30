import type { Locator, Page, Response } from '@playwright/test'
import { expect, flowTarget, test, type Cleanup } from './fixtures.ts'
import { appPath, field, list, storedValue, type AppApi } from './support/app.ts'
import { e2eEnv } from './support/env.ts'

// Desktop. Prerequisite: the E2E account belongs to two or more teams (with one team the switcher is
// static). Teardown: switches back to the original team through the same menu and waits for
// POST /api/auth/switch-team, so the server-side current team is restored as well.
//
// Team rows (ALY-156 AC-15; E2E_UI=v2, manual non-PROD evidence). Data prerequisite: two teams holding
// distinct data, i.e. on each checked screen rows that the other team does not have: active projects, my
// open or in-progress tasks (or a next ready task), my specs in review, project KB spaces, team skills
// and API Catalog entries; the palette searches the key of another team's active project. Read-only:
// nothing is created. The expected rows come from the API with an explicit `team_id` per team (never
// hard-coded); a screen where no other team has distinct rows is not checked and says so in a test
// annotation ("not checked").

const TEAM_KEY = 'allye_current_team_id'

interface TeamRef {
  id: string
  name: string
}

/** `setCache('profile_cache', …)` in auth.context.tsx: the profile the app renders the switcher from. */
const PROFILE_CACHE_KEY = 'allye_profile_cache'

const teamRefs = (teams: unknown[]): TeamRef[] =>
  teams.map((team) => ({ id: field(team, 'id', 'profile team'), name: field(team, 'name', 'profile team') }))

/**
 * The account's teams in the order the switcher menu lists them: read from the app's cached profile (the
 * same list the menu renders), falling back to GET /api/auth/profile when the cache is absent. The item
 * pick by index is still checked against the team name before the click.
 */
async function accountTeams(page: Page, api: AppApi): Promise<TeamRef[]> {
  const cached = await storedValue(page, PROFILE_CACHE_KEY)
  if (cached) {
    try {
      const entry: unknown = JSON.parse(cached)
      const data = typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'data') : undefined
      const teams = typeof data === 'object' && data !== null ? Reflect.get(data, 'teams') : undefined
      if (Array.isArray(teams)) return teamRefs(teams)
    } catch {
      // Unreadable cache: fall back to the API order below.
    }
  }
  const profile = await api.call('GET', '/api/auth/profile')
  return teamRefs(list(typeof profile === 'object' && profile !== null ? Reflect.get(profile, 'teams') : undefined))
}

/**
 * The team switcher: the sidebar's first menu button (aria-haspopup="menu"); it renders above the user
 * menu. Opening it must show the "Switch team" menu, which confirms the pick.
 */
const teamSwitcher = (page: Page): Locator =>
  page.getByRole('complementary').locator('button[aria-haspopup="menu"]').first()

async function currentTeam(page: Page, teams: TeamRef[]): Promise<TeamRef> {
  const id = await storedValue(page, TEAM_KEY)
  const team = teams.find((candidate) => candidate.id === id)
  if (!team) throw new Error('No current team in this session')
  return team
}

/**
 * Picks `target` in the switcher and waits until the app and the API both switched. The menu lists the
 * teams in the profile's order, so the item is picked by its index (no name matching).
 */
async function switchTo(page: Page, teams: TeamRef[], target: TeamRef): Promise<void> {
  const trigger = teamSwitcher(page)
  await expect(trigger, 'E2E account prerequisite: 2+ teams (the sidebar has no team switcher menu)').toBeVisible()
  await expect(trigger).toContainText((await currentTeam(page, teams)).name)
  await trigger.click()
  const menu = page.getByRole('menu')
  await expect(menu.getByText('Switch team', { exact: true }), 'the first sidebar menu is not the team switcher').toBeVisible()
  const items = menu.getByRole('menuitem')
  await expect(items).toHaveCount(teams.length)

  const notified = page.waitForResponse(
    (response) => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/api/auth/switch-team'),
  )
  const item = items.nth(teams.indexOf(target))
  await expect(item).toContainText(target.name)
  await item.click()
  const response = await notified
  expect(response.ok(), `POST /api/auth/switch-team answered HTTP ${response.status()}`).toBe(true)
  await expect.poll(() => storedValue(page, TEAM_KEY)).toBe(target.id)
  await expect(trigger).toContainText(target.name)
}

/**
 * Switches from the session's team to another team of the account, from the Dashboard, and registers the
 * teardown that switches back to the original team.
 */
async function switchAway(page: Page, api: AppApi, cleanup: Cleanup): Promise<{ teams: TeamRef[]; target: TeamRef }> {
  await page.goto(appPath('/'))
  const teams = await accountTeams(page, api)
  if (teams.length < 2) throw new Error(`E2E account prerequisite: 2+ teams (the account has ${teams.length}).`)

  const original = await currentTeam(page, teams)
  const target = teams.find((team) => team.id !== original.id)
  if (!target) throw new Error('E2E account prerequisite: 2+ teams')
  cleanup(`switch back to team "${original.name}"`, async () => {
    if ((await storedValue(page, TEAM_KEY)) !== original.id) await switchTo(page, teams, original)
  })

  await switchTo(page, teams, target)
  return { teams, target }
}

/** Page sizes of the list reads, as the app sends them: board pages, the skills default, the catalog list. */
const BOARD_PAGE = 200
const SKILLS_PAGE = 50
const CATALOG_PAGE = 20
/** KB search hits per palette search (`KB_SEARCH_LIMIT` of the palette extension). */
const PALETTE_KB_LIMIT = '10'
/** Same hard stop as the app's `fetchAllPages`. */
const MAX_PAGES = 50
/** My open tasks (`mine=true`, the open statuses): the filter of the Me view's MY TASKS NOW request. */
const MY_OPEN_TASKS = { mine: 'true', status: 'todo,in_progress,in_review' }
/** Shown by the KB sidebar even before the personal space has a page. */
const PERSONAL_SPACE = '~me'
/** Rows count as rendered once they have not changed for this long. */
const SETTLE_MS = 1_000
const NOT_CHECKED = 'not checked'
/** Base for reading in-app link targets (`/hq/...`). */
const LINK_BASE = 'http://app.invalid'

/** The first task key (`ALY-156.18`) of a My Today row: its "Now" / "Up Next" label comes before it. */
const TASK_KEY = /(?<![A-Z0-9])[A-Z][A-Z0-9]{1,9}-\d+\.\d+(?!\d)/

interface ProjectRow {
  id: string
  key: string
  active: boolean
}

/** One team's rows on the checked screens, read through the API with an explicit `team_id`. */
interface TeamRows {
  team: TeamRef
  projects: ProjectRow[]
  /** Keys of my open tasks, and of those in progress (the only ones My Today lists). */
  myTasks: string[]
  inProgress: string[]
  /** My next ready task (assigned to me or unassigned), when there is one. */
  nextTask: string | null
  specsInReview: string[]
  /** KB space keys: the team's project spaces plus company and personal. */
  kbSpaces: string[]
  /** Skill ids: the team's skills plus personal and organization ones. */
  skills: string[]
  /** API Catalog slugs. */
  apis: string[]
}

const prop = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined

/** The rows of a list answer: an array, `{ items }` or `{ data }`, at any depth. */
function rowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  for (const key of ['items', 'data']) {
    const inner = prop(value, key)
    if (inner !== undefined) return rowsOf(inner)
  }
  return []
}

const read = (api: AppApi, path: string, params: Record<string, string>): Promise<unknown> =>
  api.call('GET', `${path}?${new URLSearchParams(params)}`)

/** Every page of a list read (`limit` / `offset`). */
async function readAll(api: AppApi, path: string, params: Record<string, string>, limit: number): Promise<unknown[]> {
  const rows: unknown[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = rowsOf(await read(api, path, { ...params, limit: String(limit), offset: String(rows.length) }))
    rows.push(...batch)
    if (batch.length < limit) return rows
  }
  throw new Error(`${path}: more than ${MAX_PAGES} pages of ${limit} rows`)
}

/** The same reads the scoped screens send, with this team's `team_id`. */
async function teamRows(api: AppApi, team: TeamRef): Promise<TeamRows> {
  const scope = { team_id: team.id }
  const of = (what: string) => `${what} of team "${team.name}"`
  const ids = (rows: unknown[], key: string, what: string) => rows.map((row) => field(row, key, of(what)))

  const projects = await readAll(api, '/api/projects', scope, BOARD_PAGE)
  const tasks = await readAll(api, '/api/tasks', { ...MY_OPEN_TASKS, ...scope }, BOARD_PAGE)
  const next = prop(await read(api, '/api/tasks/next', { assignee_id: 'me', ...scope }), 'task')
  const specs = await readAll(api, '/api/specs', { owner_id: 'me', status: 'in_review', ...scope }, BOARD_PAGE)
  const spaces = rowsOf(await read(api, '/api/kb/spaces', scope))
  const skills = await readAll(api, '/api/skills', { officialOnly: 'false', orderBy: 'updated_at', ...scope }, SKILLS_PAGE)
  const apis = await readAll(api, '/api/api-catalog', scope, CATALOG_PAGE)
  return {
    team,
    projects: projects.map((project) => ({
      id: field(project, 'id', of('project')),
      key: field(project, 'key', of('project')),
      active: field(project, 'status', of('project')) === 'active',
    })),
    myTasks: ids(tasks, 'key', 'my task'),
    inProgress: ids(tasks.filter((task) => prop(task, 'status') === 'in_progress'), 'key', 'my task'),
    nextTask: next === null || next === undefined ? null : field(next, 'key', of('next task')),
    specsInReview: ids(specs, 'key', 'my spec in review'),
    kbSpaces: ids(spaces, 'key', 'KB space'),
    skills: ids(skills, 'id', 'skill'),
    apis: ids(apis, 'slug', 'API'),
  }
}

const nextTaskOf = (rows: TeamRows): string[] => (rows.nextTask === null ? [] : [rows.nextTask])

/** What a screen may list for the selected team, and the rows of other teams it must never list. */
interface SurfaceRows {
  /** Ids of the selected team's reads (company and personal rows included). */
  own: ReadonlySet<string>
  /** Ids only another team has, with that team's name. */
  foreign: ReadonlyMap<string, string>
}

function surfaceRows(own: string[], others: { team: TeamRef; ids: string[] }[]): SurfaceRows {
  const ownIds = new Set(own)
  const foreign = new Map<string, string>()
  for (const other of others) {
    for (const id of other.ids) if (!ownIds.has(id) && !foreign.has(id)) foreign.set(id, other.team.name)
  }
  return { own: ownIds, foreign }
}

/** A screen that accepts `own(rows)` of the selected team and would list `listed(rows)` of another team. */
const byTeam = (
  selected: TeamRows,
  others: TeamRows[],
  own: (rows: TeamRows) => string[],
  listed: (rows: TeamRows) => string[] = own,
): SurfaceRows => surfaceRows(own(selected), others.map((rows) => ({ team: rows.team, ids: listed(rows) })))

interface Surface {
  name: string
  /** Opens the screen; omitted for the screen already on display (checked in place after the switch). */
  open?: () => Promise<void>
  /** Visible once the rows have loaded: the list when the selected team has rows there, else the empty state. */
  ready: Locator
  /** Ids of the rows on screen. */
  ids: () => Promise<string[]>
}

const notChecked = (description: string): void => {
  test.info().annotations.push({ type: NOT_CHECKED, description })
}

/** `href` of every element `links` matches. */
const hrefs = (links: Locator): Promise<string[]> =>
  links.evaluateAll((elements) => elements.map((element) => element.getAttribute('href') ?? ''))

/** The path segment after `/<prefix>/` in an in-app link (`/hq/skills/<id>` gives `<id>`). */
function segmentAfter(href: string, prefix: string): string {
  const match = new RegExp(`/${prefix}/([^/?#]+)`).exec(new URL(href, LINK_BASE).pathname)
  return match ? decodeURIComponent(match[1]) : `unreadable link "${href}"`
}

/**
 * The ids on screen once `ready` is visible and they have not changed for SETTLE_MS, so a refetch or a late
 * response after the switch is part of what gets checked. A hidden `ready` (loading again) restarts the wait.
 */
async function settledIds(surface: Surface): Promise<string[]> {
  let ids: string[] = []
  let signature: string | null = null
  let since = Date.now()
  await expect
    .poll(
      async () => {
        if (!(await surface.ready.isVisible())) {
          signature = null
          return false
        }
        ids = await surface.ids()
        const current = [...ids].sort().join('\n')
        if (current !== signature) {
          signature = current
          since = Date.now()
        }
        return Date.now() - since >= SETTLE_MS
      },
      { message: `${surface.name} never showed a stable list (or its empty state)`, timeout: 30_000, intervals: [250] },
    )
    .toBe(true)
  return ids
}

/** Every row the screen lists is one of the selected team's; none is another team's. */
async function expectOnlyTeamRows(surface: Surface, team: TeamRef, rows: SurfaceRows): Promise<void> {
  if (rows.foreign.size === 0) {
    notChecked(`${surface.name}: no other team has rows here that team "${team.name}" lacks.`)
    return
  }
  await surface.open?.()
  const shown = await settledIds(surface)
  const outside = shown
    .filter((id) => !rows.own.has(id))
    .map((id) => `${id} (${rows.foreign.has(id) ? `team "${rows.foreign.get(id)}"` : `not a row of team "${team.name}"`})`)
  expect(outside, `${surface.name} lists rows that are not team "${team.name}"'s`).toEqual([])
}

/** `kind:id` of a palette option (`v2-palette-<kind>-<id>`); navigation and recent rows are not team data. */
function paletteRow(optionId: string): string[] {
  const match = /^v2-palette-(project|spec|kb)-(.+)$/.exec(optionId)
  if (!match) return []
  const [, kind, id] = match
  // KB options end with the hit's index: `kb-<hit id>-<index>`.
  return [`${kind}:${kind === 'kb' ? id.replace(/-\d+$/, '') : id}`]
}

/** A team's palette rows for `term`: its active projects, the spec search and the KB search (notes). */
async function paletteRows(api: AppApi, rows: TeamRows, term: string): Promise<string[]> {
  const scope = { team_id: rows.team.id }
  const of = (what: string) => `${what} of team "${rows.team.name}"`
  const specs = await readAll(api, '/api/specs', { q: term, ...scope }, BOARD_PAGE)
  const notes = rowsOf(await read(api, '/api/kb/search', { q: term, include_personal: 'true', limit: PALETTE_KB_LIMIT, ...scope }))
  return [
    ...rows.projects.filter((project) => project.active).map((project) => `project:${project.id}`),
    ...specs.map((spec) => `spec:${field(spec, 'id', of('spec'))}`),
    ...notes.map((note) => `kb:${field(note, 'id', of('KB search hit'))}`),
  ]
}

/** The palette's search request for `term` with the selected team (`q` and `team_id`). */
const scopedSearch =
  (path: string, term: string, teamId: string) =>
  (response: Response): boolean => {
    const url = new URL(response.url())
    return url.pathname.endsWith(path) && url.searchParams.get('q') === term && url.searchParams.get('team_id') === teamId
  }

/**
 * Command palette, on the screen already open: searches the key of another team's active project and must
 * list none of that team's projects, specs or notes, only the selected team's; then the key of one of the
 * selected team's projects lists that project. Always closes the palette (a modal would block the teardown).
 */
async function expectPaletteTeamRows(page: Page, api: AppApi, selected: TeamRows, others: TeamRows[]): Promise<void> {
  const name = 'Command palette search'
  const probe = others.flatMap((rows) => rows.projects).find((project) => project.active)
  if (!probe) {
    notChecked(`${name}: no other team has an active project to search for.`)
    return
  }
  const term = probe.key
  const otherRows: { team: TeamRef; ids: string[] }[] = []
  for (const rows of others) otherRows.push({ team: rows.team, ids: await paletteRows(api, rows, term) })
  const expected = surfaceRows(await paletteRows(api, selected, term), otherRows)

  const search = page.getByRole('combobox', { name: 'Search Allye', exact: true })
  const results = page.getByRole('listbox', { name: 'Results', exact: true })
  try {
    await expectOnlyTeamRows(
      {
        name: `${name} "${term}"`,
        open: async () => {
          await page.keyboard.press('ControlOrMeta+k')
          await expect(search, 'the command palette did not open').toBeVisible()
          const [answers] = await Promise.all([
            Promise.all([
              page.waitForResponse(scopedSearch('/api/specs', term, selected.team.id), { timeout: 15_000 }),
              page.waitForResponse(scopedSearch('/api/kb/search', term, selected.team.id), { timeout: 15_000 }),
            ]),
            search.fill(term),
          ])
          for (const answer of answers) {
            expect(answer.ok(), `${new URL(answer.url()).pathname} answered HTTP ${answer.status()}`).toBe(true)
          }
        },
        ready: results,
        ids: async () =>
          (await results.getByRole('option').evaluateAll((options) => options.map((option) => option.id))).flatMap(paletteRow),
      },
      selected.team,
      expected,
    )

    const own = selected.projects.find((project) => project.active)
    if (!own) {
      notChecked(`${name}: team "${selected.team.name}" has no active project to search for.`)
      return
    }
    await search.fill(own.key)
    await expect(results.locator(`[id="v2-palette-project-${own.id}"]`), `the palette does not list project ${own.key}`).toBeVisible()
  } finally {
    if (await search.isVisible()) await page.keyboard.press('Escape')
  }
}

test.describe('switch team', () => {
  flowTarget('dashboard')

  test('switches to another team from the sidebar', async ({ page, api, cleanup }) => {
    await switchAway(page, api, cleanup)
  })

  test("shows only the selected team's rows on each scoped screen", async ({ page, api, cleanup }) => {
    if (e2eEnv().ui !== 'v2') {
      notChecked('E2E_UI=v1: the team rows are checked on the v2 screens only.')
      return
    }
    test.slow()
    const { teams, target } = await switchAway(page, api, cleanup)
    const selected = await teamRows(api, target)
    const others: TeamRows[] = []
    for (const team of teams) if (team.id !== target.id) others.push(await teamRows(api, team))

    // Dashboard, in place: no reload after the switch.
    const activeProjects = page.getByRole('region', { name: 'Active projects', exact: true })
    await expectOnlyTeamRows(
      {
        name: 'Dashboard Active projects',
        ready: selected.projects.some((project) => project.active)
          ? activeProjects.getByRole('list')
          : activeProjects.getByText('No active projects', { exact: true }),
        ids: async () =>
          (await hrefs(activeProjects.getByRole('listitem').getByRole('link'))).map((href) => segmentAfter(href, 'projects')),
      },
      target,
      byTeam(
        selected,
        others,
        (rows) => rows.projects.map((project) => project.key),
        (rows) => rows.projects.filter((project) => project.active).map((project) => project.key),
      ),
    )

    const myToday = page.getByRole('region', { name: 'My Today', exact: true })
    await expectOnlyTeamRows(
      {
        name: 'Dashboard My Today',
        ready:
          selected.inProgress.length > 0 || selected.nextTask !== null
            ? myToday.getByRole('button').first()
            : myToday.getByText('All clear here', { exact: true }),
        ids: async () =>
          (await myToday.getByRole('button').allTextContents()).map(
            (text) => TASK_KEY.exec(text)?.[0] ?? `unreadable row "${text.trim()}"`,
          ),
      },
      target,
      byTeam(
        selected,
        others,
        (rows) => [...rows.myTasks, ...nextTaskOf(rows)],
        (rows) => [...rows.inProgress, ...nextTaskOf(rows)],
      ),
    )

    await expectPaletteTeamRows(page, api, selected, others)

    // The My Work page is retired (ALY-187): `/my-work` redirects to Home `?view=me`, which the lanes' team
    // scoping covers in unit tests. A Playwright scenario for the Me view is owed (see the PR).

    const spaces = page.getByRole('navigation', { name: 'Switch space', exact: true })
    await expectOnlyTeamRows(
      {
        name: 'Knowledge Base sidebar spaces',
        open: async () => {
          await page.goto(appPath('/kb'))
        },
        ready: spaces,
        ids: async () =>
          (await hrefs(spaces.getByRole('link'))).map(
            (href) => new URL(href, LINK_BASE).searchParams.get('space') ?? `unreadable link "${href}"`,
          ),
      },
      target,
      byTeam(selected, others, (rows) => [...rows.kbSpaces, PERSONAL_SPACE], (rows) => rows.kbSpaces),
    )

    const skills = page.getByRole('list', { name: 'Skills', exact: true })
    await expectOnlyTeamRows(
      {
        name: 'Skills library',
        open: async () => {
          await page.goto(appPath('/skills'))
        },
        ready: selected.skills.length > 0 ? skills : page.getByText('Your skill library is empty', { exact: true }),
        ids: async () => (await hrefs(skills.getByRole('link'))).map((href) => segmentAfter(href, 'skills')),
      },
      target,
      byTeam(selected, others, (rows) => rows.skills),
    )

    const apis = page.getByRole('list', { name: 'APIs', exact: true })
    await expectOnlyTeamRows(
      {
        name: 'API Catalog list',
        open: async () => {
          await page.goto(appPath('/api-catalog'))
        },
        ready: selected.apis.length > 0 ? apis : page.getByText('No APIs yet', { exact: true }),
        ids: async () => (await hrefs(apis.getByRole('link'))).map((href) => segmentAfter(href, 'api-catalog')),
      },
      target,
      byTeam(selected, others, (rows) => rows.apis),
    )
  })
})
