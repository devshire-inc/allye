import { expect, flowTarget, guestTest as test } from './fixtures.ts'
import { appPath, appUrl, hasSession, signInThroughForm, storedValue, UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from './support/app.ts'

// Desktop and mobile. No data is created: nothing to tear down (the context is discarded).
test.describe('login', () => {
  flowTarget('login')

  test('signs in with the E2E account and lands on the dashboard', async ({ page }) => {
    await page.goto(appPath('/login'))
    await signInThroughForm(page)

    await expect(page).toHaveURL(appUrl('/'))
    await expect(page.getByRole('main')).toBeVisible()
    expect(await hasSession(page)).toBe(true)
    // The stale switch keys seeded before load were cleared (ALY-78, AC-02).
    expect(await storedValue(page, UI_VERSION_KEY)).toBeNull()
    expect(await storedValue(page, UI_ROUTE_OVERRIDES_KEY)).toBeNull()
  })
})
