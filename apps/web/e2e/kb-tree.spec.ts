import type { Locator, Page } from '@playwright/test'
import { expect, flowTarget, test } from './fixtures.ts'
import { appPath } from './support/app.ts'
import { e2eEnv } from './support/env.ts'
import { cleanupKbDrill, planKbDrill, seedKbDrill, type KbDrillContext, type KbDrillSeed } from './support/kb-drill.ts'

// KB folder tree flows (ALY-253.8, spec ALY-253, replaces the drill-down flows of ALY-162): manual evidence on a
// NON-PROD host, never a verify command and never against PROD (the PROD guard refuses before a browser starts).
// Run on HML or locally with
//   E2E_BASE_URL=http://localhost:3000/hq E2E_EMAIL=… E2E_PASSWORD=… \
//     bun run test:e2e -- kb-tree.spec.ts --project=desktop
// Setup through the API (support/kb-drill.ts, unchanged): a six-level path with a 150-row folder in the account's
// personal space (`~me`), every title carrying the run prefix; teardown trashes the subtree and purges it when the
// purge route exists. Recording is off (support/artifacts.ts). The fidelity screenshots come from the mocked local
// harness instead (kb-tree-demo.spec.ts). A flaky step is recorded with its retry count,
// never retried into green.

const PERSONAL = 'Personal'
const TITLE = (key: string): string => {
  const title = planKbDrill(e2eEnv().prefix).find((page) => page.key === key)?.title
  if (title === undefined) throw new Error(`unknown KB plan key "${key}"`)
  return title
}

function seedContext(page: Page): KbDrillContext {
  const { baseUrl, prefix, runId } = e2eEnv()
  return { baseUrl, prefix, runId, liveUrl: () => page.url(), allowedHosts: process.env.E2E_ALLOWED_HOSTS }
}

/** Seeds the fixture and registers its cleanup; a half-built tree is cleaned by the seed itself. */
async function seedFixture(page: Page, api: Parameters<typeof seedKbDrill>[0], cleanup: (label: string, run: () => Promise<unknown>) => void): Promise<KbDrillSeed> {
  const ctx = seedContext(page)
  const seed = await seedKbDrill(api, ctx)
  cleanup(`trash and purge KB tree subtree ${seed.rootId}`, () => cleanupKbDrill(api, seed, ctx))
  return seed
}

const row = (page: Page, title: string): Locator => page.getByRole('treeitem', { name: title, exact: true })

/** Brings a row of the (virtualized above 100 rows) list into the DOM by wheel-scrolling the pane. */
async function scrollToRow(page: Page, title: string): Promise<Locator> {
  const target = row(page, title)
  await page.getByRole('tree').first().hover()
  for (let attempt = 0; attempt < 40 && (await target.count()) === 0; attempt += 1) {
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(80)
  }
  await expect(target).toBeVisible()
  return target
}

/** Expands a space or folder row by its title when it is collapsed (a title click only toggles: BR-03). */
async function expand(page: Page, title: string, tap = false): Promise<void> {
  const target = row(page, title)
  if ((await target.getAttribute('aria-expanded')) === 'true') return
  if (tap) await target.tap()
  else await target.click()
  await expect(target).toHaveAttribute('aria-expanded', 'true')
}

/** The URL's node: `aria-selected`, or `aria-current="page"` while the tree is in multi-select mode. */
async function expectSelected(page: Page, title: string): Promise<void> {
  await expect
    .poll(() => row(page, title).evaluate((el) => el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page'), {
      message: `${title} is the selected row`,
    })
    .toBe(true)
}

/** Counts the whole-space tree requests the page sends from now on (AC-03, NFR-01). */
function countTreeRequests(page: Page): () => number {
  let count = 0
  page.on('request', (request) => {
    if (/\/api\/kb\/spaces\/[^/]+\/tree$/.test(new URL(request.url()).pathname)) count += 1
  })
  return () => count
}

test.describe('KB folder tree (desktop)', () => {
  flowTarget('kb')
  test.skip(({ isMobile }) => isMobile, 'desktop flow; the phone flow is below')

  test('expands and collapses in place, opens overviews and pages from the row menu, collapses all', async ({ page, api, cleanup }) => {
    test.setTimeout(240_000)
    await seedFixture(page, api, cleanup)

    await page.goto(appPath('kb/~me'))
    await expect(row(page, PERSONAL)).toBeVisible()
    await expand(page, PERSONAL)
    const url = page.url()
    const treeRequests = countTreeRequests(page)

    // AC-05, AC-06: a folder title toggles in place; the route, the main region and the selection stay.
    await expand(page, TITLE('architecture'))
    await expand(page, TITLE('domains'))
    const billing = await scrollToRow(page, TITLE('billing'))
    await expect(billing).toHaveAttribute('aria-expanded', 'false')
    await row(page, TITLE('architecture')).scrollIntoViewIfNeeded()
    await row(page, TITLE('architecture')).click()
    await expect(row(page, TITLE('architecture'))).toHaveAttribute('aria-expanded', 'false')
    await expect(row(page, TITLE('domains'))).toHaveCount(0)
    await row(page, TITLE('architecture')).click()
    // Expansion below is kept: `domains` comes back expanded.
    await expect(row(page, TITLE('domains'))).toHaveAttribute('aria-expanded', 'true')
    expect(page.url(), 'a folder title never navigates').toBe(url)
    expect(treeRequests(), 'expand and collapse issue no tree request').toBe(0)

    // AC-09: Open overview (row menu) is the way to a folder overview.
    await row(page, TITLE('domains')).hover()
    await page.getByRole('button', { name: `Actions for ${TITLE('domains')}` }).click()
    await page.getByRole('menuitem', { name: 'Open overview' }).click()
    await expect(page).toHaveURL(/\/kb\/~me\?level=/)
    await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: TITLE('domains') })).toBeVisible()
    await expectSelected(page, TITLE('domains'))

    // AC-09: Open page (row menu) opens the folder's own page.
    await row(page, TITLE('architecture')).hover()
    await page.getByRole('button', { name: `Actions for ${TITLE('architecture')}` }).click()
    await page.getByRole('menuitem', { name: 'Open page' }).click()
    await expect(page).toHaveURL(/\/kb\/~me\/[^/?#]+$/)
    await expectSelected(page, TITLE('architecture'))

    // AC-08: a page row opens the page and selects it (six levels deep).
    await scrollToRow(page, TITLE('billing'))
    for (const key of ['billing', 'runbooks', 'incident']) await expand(page, TITLE(key))
    await row(page, TITLE('postmortem')).click()
    await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: TITLE('postmortem') })).toBeVisible()
    await expectSelected(page, TITLE('postmortem'))
    const pageUrl = page.url()

    // AC-11: Collapse all closes every space and folder, keeps the route and the open page; AC-12: kept on reload.
    await page.getByRole('button', { name: 'Collapse all' }).click()
    await expect(row(page, PERSONAL)).toHaveAttribute('aria-expanded', 'false')
    await expect(row(page, TITLE('architecture'))).toHaveCount(0)
    expect(page.url()).toBe(pageUrl)
    await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: TITLE('postmortem') })).toBeVisible()
    expect(treeRequests(), 'collapse-all and selection issue no tree request').toBe(0)
  })
})

test.describe('KB folder tree (phone, 390 px)', () => {
  flowTarget('kb')
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('taps expand in place, a page opens full screen and back keeps the expansion', async ({ page, api, cleanup }) => {
    test.setTimeout(240_000)
    await seedFixture(page, api, cleanup)

    await page.goto(appPath('kb'))
    await expand(page, PERSONAL, true)
    await expand(page, TITLE('architecture'), true)
    await expand(page, TITLE('domains'), true)
    const billing = await scrollToRow(page, TITLE('billing'))
    expect((await billing.boundingBox())?.height ?? 0, 'touch rows are at least 44 px tall (NFR-04)').toBeGreaterThanOrEqual(44)
    await billing.tap()
    await expect(billing).toHaveAttribute('aria-expanded', 'true')
    expect(page.url(), 'a folder tap never navigates').not.toMatch(/[?&]level=/)
    for (const key of ['runbooks', 'incident']) await expand(page, TITLE(key), true)

    // AC-28: a page tap opens it full screen with the "‹ <parent>" top bar; back returns to the list as it was.
    await row(page, TITLE('postmortem')).tap()
    await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: TITLE('postmortem') })).toBeVisible()
    await expect(page.getByRole('tree')).toHaveCount(0)
    await page.getByRole('link', { name: `Back to ${TITLE('incident')}` }).tap()
    await expect(row(page, TITLE('postmortem'))).toBeVisible()
    await expect(row(page, TITLE('incident'))).toHaveAttribute('aria-expanded', 'true')

    // Open overview from the phone row menu: the list with that folder revealed and expanded.
    await page.getByRole('button', { name: `Actions for ${TITLE('runbooks')}` }).tap()
    await page.getByRole('menuitem', { name: 'Open overview' }).tap()
    await expect(page).toHaveURL(/[?&]level=/)
    await expect(row(page, TITLE('runbooks'))).toHaveAttribute('aria-expanded', 'true')
  })
})
