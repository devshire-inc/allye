import { expect, flowTarget, test } from './fixtures.ts'
import { appPath, appUrl } from './support/app.ts'

// Desktop project, plus one phone-sized flow (`test.use` viewport below 768px). Read-only: nothing to tear
// down. `/memories` is the reader (ALY-127): top bar, 400px list and the memory; the lens is a panel of the
// desktop reader (ALY-128) and the full-library graph lives at `/memories/graph`, opened by "Open full graph"
// (the reader's More menu or the lens) and left through its "← memories" link (ALY-128.3). The graph canvas
// is sized from layout measurements, so the graph flows check that the graph region is in the page and that
// the filter bar (stable chrome) is visible. The account needs at least one memory (desktop autoselect).
//
// MANUAL, HUMAN-GATED (AC-23): this file is only compiled in CI (`playwright test --list`). The run itself is a
// manual pass on HML (never PROD) after the allye-api list contract (ALY-126) is deployed there, together with
// the Electron checklist on a sandboxed non-PROD environment.
const MEMORY_PARAM = /[?&]memory=[0-9a-f-]{36}(?:&|$)/

const param = (url: string, key: string): string | null => new URL(url).searchParams.get(key)

test.describe('memory reader and graph', () => {
  flowTarget('memories')

  test('opens the memory reader', async ({ page }) => {
    await page.goto(appPath('/memories'))

    await expect(page).toHaveURL(appUrl('/memories'))
    await expect(page.getByRole('searchbox', { name: 'search memories', exact: true })).toBeVisible()
    await expect(page.getByRole('complementary', { name: 'Memories list' })).toBeVisible()
  })

  test('opens the full memory graph', async ({ page }) => {
    await page.goto(appPath('/memories/graph'))

    await expect(page).toHaveURL(appUrl('/memories/graph'))
    await expect(page.getByRole('searchbox', { name: 'Search memories', exact: true })).toBeVisible()
    await expect(page.getByRole('img', { name: /^Memory graph: / })).toBeAttached()
    await expect(page.getByRole('link', { name: 'Back to memories', exact: true })).toBeVisible()
  })

  test('opens the full graph from the More menu and comes back with ← memories', async ({ page }) => {
    await page.goto(appPath('/memories'))
    await expect(page).toHaveURL(MEMORY_PARAM)
    const memory = param(page.url(), 'memory')

    await page.getByRole('button', { name: 'More actions', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Open full graph', exact: true }).click()
    await expect(page).toHaveURL(appUrl('/memories/graph'))
    expect(param(page.url(), 'root')).toBe(memory)
    await expect(page.getByRole('searchbox', { name: 'Search memories', exact: true })).toBeVisible()

    await page.getByRole('link', { name: 'Back to memories', exact: true }).click()
    await expect(page).toHaveURL(appUrl('/memories'))
    expect(param(page.url(), 'memory')).toBe(memory)
    await expect(page.getByRole('complementary', { name: 'Memories list' })).toBeVisible()
  })

  test('opens the full graph from the lens', async ({ page }) => {
    await page.goto(appPath('/memories'))
    await expect(page).toHaveURL(MEMORY_PARAM)
    const memory = param(page.url(), 'memory')

    await page.getByRole('button', { name: 'Open in lens', exact: true }).click()
    const lens = page.getByRole('region', { name: 'Memory lens', exact: true })
    await expect(lens).toBeVisible()
    await expect(lens.getByText('click a node to read it · esc to close')).toBeVisible()

    await lens.getByRole('button', { name: /^open full graph/ }).click()
    await expect(page).toHaveURL(appUrl('/memories/graph'))
    expect(param(page.url(), 'root')).toBe(memory)
    await expect(page.getByRole('link', { name: 'Back to memories', exact: true })).toBeVisible()
  })

  test.describe('phone viewport', () => {
    test.use({ viewport: { width: 390, height: 844 } })

    test('opens a memory page from the list and goes back with ← memories', async ({ page }) => {
      await page.goto(appPath('/memories'))
      const list = page.getByRole('list', { name: 'Memories', exact: true })
      await expect(list).toBeVisible()

      await list.getByRole('button').first().click()
      await expect(page).toHaveURL(MEMORY_PARAM)
      await expect(page.getByRole('button', { name: 'Open in lens', exact: true })).toHaveCount(0)

      await page.getByRole('button', { name: 'Back to memories', exact: true }).click()
      await expect(page).toHaveURL(appUrl('/memories'))
      expect(param(page.url(), 'memory')).toBeNull()
      await expect(list).toBeVisible()
    })
  })
})
