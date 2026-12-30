import path from 'node:path'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { KB_TREE_DEMO_BASE_URL, KB_TREE_DEMO_OUTPUT_DIR } from '../playwright.kb-tree-demo.config.ts'
import {
  buildKbTreeDemo,
  DEMO_ACCESS_TOKEN,
  DEMO_DECISION_TITLE,
  DEMO_TEAM_ID,
  demoPage,
  routeDemoApi,
  type KbTreeDemo,
} from './support/kb-tree-demo-fixtures.ts'

// KB tree fidelity captures (ALY-253.8: AC-32, D-05, D-28). Manual evidence only: run through
// playwright.kb-tree-demo.config.ts, never as a verify command, never against HML or PROD.
// The real app runs on the config's own local dev server; every `/api` request is answered from the synthetic
// option A board data (support/kb-tree-demo-fixtures.ts) and every request that leaves localhost is aborted and
// fails the test. The "session" is a placeholder token in localStorage that only the mocked profile ever sees.
//
// Shots per theme (allye, allyelight), into <outputDir>/shots/<theme>-<state>.png:
//   desktop 1440×900: tree-default (Allye › Decisions expanded, the D-88 page open), folder-overview (Decisions,
//   through its row menu "Open overview"), collapse-all (back on the page, then Collapse all);
//   phone 390×844: phone-list (Allye › Decisions expanded by taps), phone-page (the D-88 page, full screen).

const THEMES = ['allye', 'allyelight'] as const
type Theme = (typeof THEMES)[number]

const SHOTS_DIR = path.join(KB_TREE_DEMO_OUTPUT_DIR, 'shots')
const APP_ORIGIN = new URL(KB_TREE_DEMO_BASE_URL).origin

interface Traffic {
  /** Origins of requests that tried to leave localhost (all aborted). */
  foreign: Set<string>
  /** `METHOD /api/path` the fixtures have no answer for (answered with an empty list). */
  unmocked: Set<string>
  /** Page errors and console errors, reported when a capture fails. */
  errors: string[]
}

/** Seeds the demo session and theme before the app loads, and answers or aborts every request. */
/** The running test's traffic, reported by the afterEach hook when the test fails. */
let current: Traffic | null = null

async function installDemo(context: BrowserContext, theme: Theme, demo: KbTreeDemo): Promise<Traffic> {
  const traffic: Traffic = { foreign: new Set(), unmocked: new Set(), errors: [] }
  current = traffic
  await context.addInitScript(
    ([token, teamId, themeId]) => {
      try {
        window.localStorage.setItem('access_token', token)
        window.localStorage.setItem('refresh_token', token)
        window.localStorage.setItem('allye_current_team_id', teamId)
        window.localStorage.setItem('allye-ui-theme', themeId)
      } catch {
        // about:blank has no localStorage.
      }
    },
    [DEMO_ACCESS_TOKEN, DEMO_TEAM_ID, theme] as const,
  )
  const listen = (page: Page): void => {
    page.on('pageerror', (error) => traffic.errors.push(`pageerror: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') traffic.errors.push(`console: ${message.text().slice(0, 300)}`)
    })
  }
  context.pages().forEach(listen)
  context.on('page', listen)
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (/^https?:$/.test(url.protocol) && url.origin !== APP_ORIGIN) {
      traffic.foreign.add(url.origin)
      return route.abort('blockedbyclient')
    }
    const api = /^\/(?:hq\/)?(api\/.*)$/.exec(url.pathname)
    if (!api) return route.continue()
    const pathname = `/${api[1]}`
    if (pathname === '/api/events/stream') return route.abort('blockedbyclient')
    const answer = routeDemoApi(demo, request.method(), pathname, url.searchParams, theme)
    if (answer === null) traffic.unmocked.add(`${request.method()} ${pathname}`)
    return route.fulfill({ status: answer?.status ?? 200, contentType: 'application/json', body: JSON.stringify(answer?.body ?? { data: [] }) })
  })
  return traffic
}

async function shoot(page: Page, theme: Theme, state: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  // No focus ring and no hover state in the shot: blur the focused control, park the pointer on an empty corner.
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
  await page.mouse.move(1, (page.viewportSize()?.height ?? 900) - 1)
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${state}.png`), animations: 'disabled', caret: 'hide' })
}

function reportTraffic(traffic: Traffic): void {
  if (traffic.unmocked.size > 0) test.info().annotations.push({ type: 'unmocked', description: [...traffic.unmocked].sort().join(', ') })
  expect([...traffic.foreign], 'requests that tried to leave localhost (aborted)').toEqual([])
}

const row = (page: Page, title: string) => page.getByRole('treeitem', { name: title, exact: true })

/** The URL's node: `aria-selected`, or `aria-current="page"` while the tree is in multi-select mode (writable space). */
async function expectSelected(page: Page, title: string): Promise<void> {
  await expect
    .poll(() => row(page, title).evaluate((el) => el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page'), {
      message: `${title} is the selected row`,
    })
    .toBe(true)
}

test.describe('KB tree fidelity captures', () => {
  test.skip(({ baseURL }) => baseURL !== KB_TREE_DEMO_BASE_URL, 'only through playwright.kb-tree-demo.config.ts (local, mocked API)')

  // A failed capture keeps what the page showed and the requests the fixtures did not answer.
  test.afterEach(async ({ page }, testInfo) => {
    const traffic = current
    current = null
    if (testInfo.status === testInfo.expectedStatus) return
    if (traffic) {
      testInfo.annotations.push({ type: 'unmocked', description: [...traffic.unmocked].sort().join(', ') || 'none' })
      testInfo.annotations.push({ type: 'foreign', description: [...traffic.foreign].sort().join(', ') || 'none' })
      testInfo.annotations.push({ type: 'errors', description: traffic.errors.slice(0, 20).join(' | ') || 'none' })
    }
    await page.screenshot({ path: testInfo.outputPath('failure.png') }).catch(() => undefined)
  })

  for (const theme of THEMES) {
    test.describe(`desktop 1440×900, ${theme}`, () => {
      test.use({ viewport: { width: 1440, height: 900 } })

      test('tree default, folder overview, collapse-all', async ({ context, page }) => {
        const demo = buildKbTreeDemo(Date.now())
        const traffic = await installDemo(context, theme, demo)
        const target = demoPage(demo, DEMO_DECISION_TITLE)

        // (a) The D-88 page URL: its space and ancestors expand and it is the selected row.
        await page.goto(target.url_path.slice(1))
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        await expectSelected(page, DEMO_DECISION_TITLE)
        await expect(row(page, 'Decisions')).toHaveAttribute('aria-expanded', 'true')
        await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: 'The profile cache never carries' })).toBeVisible()
        await shoot(page, theme, 'tree-default')

        // (b) Decisions › Open overview (row menu): the folder overview, the tree untouched.
        await row(page, 'Decisions').hover()
        await page.getByRole('button', { name: 'Actions for Decisions' }).click()
        await page.getByRole('menuitem', { name: 'Open overview' }).click()
        await expect(page).toHaveURL(/\/kb\/ALY\?level=/)
        await expect(page.getByText(/^inside · 14$/i)).toBeVisible()
        await shoot(page, theme, 'folder-overview')

        // (c) Back on the page, Collapse all: every space and folder closes, the page stays selected and open.
        await page.goBack()
        await expectSelected(page, DEMO_DECISION_TITLE)
        await page.getByRole('button', { name: 'Collapse all' }).click()
        await expect(row(page, 'Allye')).toHaveAttribute('aria-expanded', 'false')
        await expect(row(page, DEMO_DECISION_TITLE)).toHaveCount(0)
        await shoot(page, theme, 'collapse-all')

        reportTraffic(traffic)
      })
    })

    test.describe(`phone 390×844, ${theme}`, () => {
      test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

      test('phone list and phone page', async ({ context, page }) => {
        const demo = buildKbTreeDemo(Date.now())
        const traffic = await installDemo(context, theme, demo)

        // (d) The list: tap Allye, then Decisions; both expand in place.
        await page.goto('kb')
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        await row(page, 'Allye').tap()
        await expect(row(page, 'Allye')).toHaveAttribute('aria-expanded', 'true')
        await row(page, 'Decisions').tap()
        await expect(row(page, 'Decisions')).toHaveAttribute('aria-expanded', 'true')
        await expect(row(page, DEMO_DECISION_TITLE)).toBeAttached()
        await shoot(page, theme, 'phone-list')

        // (e) Tap the D-88 page: full screen with the "‹ Decisions" top bar.
        await row(page, DEMO_DECISION_TITLE).scrollIntoViewIfNeeded()
        await row(page, DEMO_DECISION_TITLE).tap()
        await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: 'The profile cache never carries' })).toBeVisible()
        await expect(page.getByRole('tree')).toHaveCount(0)
        await page.evaluate(() => window.scrollTo(0, 0))
        await shoot(page, theme, 'phone-page')

        reportTraffic(traffic)
      })
    })
  }
})
