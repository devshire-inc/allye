import { dataPrefix, expect, flowTarget, test } from './fixtures.ts'
import { apiData, appPath, field } from './support/app.ts'
import { cancelSpec, resolveProject } from './support/projects.ts'

// Desktop. Needs E2E_PROJECT_KEY (sandbox project). Creates one draft spec titled
// `e2e-<runId>-desktop-spec`. Teardown: cancels it through the API (specs cannot be deleted, D-21);
// the cancelled spec stays in the project, findable by its prefix. The key comes from the create
// response, or from the spec page URL when the response cannot be read, so the cleanup is always
// registered once the spec exists; teardown cancels it only if its title carries the run prefix
// (support/safety.ts), so a wrong key never cancels a real spec.
test.describe('create spec', () => {
  flowTarget('project')

  test('creates a draft spec from the project specs tab', async ({ page, api, cleanup }) => {
    const project = await resolveProject(api)
    const title = `${dataPrefix()}spec`

    await page.goto(appPath(`/projects/${project.key}/specs`))
    await page.getByRole('button', { name: 'New spec', exact: true }).click()
    const drawer = page.getByRole('dialog', { name: 'New spec' })
    await drawer.getByLabel('Title', { exact: true }).fill(title)

    const created = page.waitForResponse(
      (response) => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/api/specs'),
    )
    await drawer.getByRole('button', { name: 'Create spec', exact: true }).click()
    const response = await created
    expect(response.ok(), `create spec failed with HTTP ${response.status()}`).toBe(true)

    let specKey: string | null = null
    try {
      specKey = field(apiData(await response.json()), 'key', 'create spec')
    } catch {
      specKey = null
    }
    if (specKey !== null) {
      const key = specKey
      cleanup(`cancel spec ${key}`, () => cancelSpec(api, key))
    }

    const specPage = new RegExp(`/projects/${project.key}/specs/([^/?#]+)(?:[?#].*)?$`)
    await expect(page).toHaveURL(specPage)
    const keyInUrl = decodeURIComponent(specPage.exec(page.url())?.[1] ?? '')
    if (specKey === null) {
      cleanup(`cancel spec ${keyInUrl}`, () => cancelSpec(api, keyInUrl))
      specKey = keyInUrl
    }
    expect(keyInUrl).toBe(specKey)
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
  })
})
