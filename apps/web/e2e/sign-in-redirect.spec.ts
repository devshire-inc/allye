import { expect, flowTarget, guestTest as test } from './fixtures.ts'
import { appPath, appUrl, signInThroughForm } from './support/app.ts'

// Desktop. No data is created: nothing to tear down.
test.describe('sign-in redirect', () => {
  flowTarget('login')

  test('a signed-out visitor of a protected route signs in and returns to it', async ({ page }) => {
    await page.goto(appPath('/settings'))

    await expect(page).toHaveURL(appUrl('/login'))
    expect(new URL(page.url()).searchParams.get('redirect')).toBe('/settings')

    await signInThroughForm(page)
    await expect(page).toHaveURL(appUrl('/settings'))
  })
})
