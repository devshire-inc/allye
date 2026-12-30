import type { Page } from '@playwright/test'
import { expect, flowTarget, test } from './fixtures.ts'
import { appPath, appUrl, storedValue } from './support/app.ts'

// Desktop. The v1 desktop app has no theme control on the Settings page itself: the theme lives in the
// main area's context menu (Theme → Light / Dark / System), so this flow uses that menu while on
// Settings. The v2 Settings spec switches the flow to its own control.
// The theme id is stored in localStorage (Light -> allyelight, Dark -> allye) and the same id is
// saved to /api/user-settings (ALY-90). Teardown: restores the theme
// the account had before through that API with the test's session; an account that had no saved
// theme gets "system" back (the app's default).

type ThemeChoice = 'Light' | 'Dark'

async function chooseTheme(page: Page, choice: ThemeChoice): Promise<void> {
  await page.getByRole('main').click({ button: 'right', position: { x: 12, y: 12 } })
  await page.getByRole('menuitem', { name: 'Theme', exact: true }).click()
  await page.getByRole('menuitem', { name: new RegExp(`^${choice}`) }).click()
}

const themeId = (choice: ThemeChoice): string => (choice === 'Dark' ? 'allye' : 'allyelight')

const themeClass = (choice: ThemeChoice): RegExp => (choice === 'Dark' ? /(^|\s)dark(\s|$)/ : /(^|\s)light(\s|$)/)

const savedTheme = (settings: unknown): unknown =>
  typeof settings === 'object' && settings !== null ? Reflect.get(settings, 'theme') : undefined

test.describe('settings theme change', () => {
  flowTarget('settings')

  test('changes the theme from the main context menu while on Settings', async ({ page, api, cleanup }) => {
    // The app reads the saved theme once on mount (GET /api/user-settings) and may apply it: wait for
    // that before reading or changing the theme, so it cannot revert the choice.
    const synced = page.waitForResponse(
      (response) => response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/api/user-settings'),
    )
    await page.goto(appPath('/settings'))
    await synced
    await expect(page).toHaveURL(appUrl('/settings'))

    const before = savedTheme(await api.call('GET', '/api/user-settings'))
    const original = typeof before === 'string' && before !== '' ? before : 'system'
    cleanup(`restore theme "${original}"`, () => api.call('PATCH', '/api/user-settings', { theme: original }))

    const html = page.locator('html')
    const choice: ThemeChoice = (await html.evaluate((element) => element.classList.contains('dark'))) ? 'Light' : 'Dark'
    await chooseTheme(page, choice)

    await expect(html).toHaveClass(themeClass(choice))
    await expect(html).toHaveAttribute('data-theme', themeId(choice))
    expect(await storedValue(page, 'allye-ui-theme')).toBe(themeId(choice))
    await expect.poll(async () => savedTheme(await api.call('GET', '/api/user-settings'))).toBe(themeId(choice))

    await page.reload()
    await expect(html).toHaveClass(themeClass(choice))
    await expect(html).toHaveAttribute('data-theme', themeId(choice))
  })
})
