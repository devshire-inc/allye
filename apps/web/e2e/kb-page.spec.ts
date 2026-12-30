import { dataPrefix, expect, flowTarget, test } from './fixtures.ts'
import { appPath, field } from './support/app.ts'
import { e2eEnv } from './support/env.ts'
import { trashKbPage } from './support/projects.ts'

// Desktop and mobile. Setup through the API: a page `e2e-<runId>-<project>-kb-page` in the account's
// personal space (`~me`), so no shared space is touched. Teardown: moves it to the trash through the
// API, after checking the page still carries the run prefix (the KB has no purge; the trashed page
// keeps its prefix).

const enc = encodeURIComponent

/** End of the document in a contenteditable: Cmd+ArrowDown on macOS, Ctrl+End elsewhere. */
const END_OF_DOCUMENT = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'

test.describe('KB page', () => {
  flowTarget('kb')

  test('opens a page and edits its title and content', async ({ page, api, cleanup }) => {
    const { runId } = e2eEnv()
    const title = `${dataPrefix()}kb-page`
    const created = await api.call('POST', '/api/kb/pages', {
      space: '~me',
      title,
      content_md: `Created by the e2e smoke run ${runId}.`,
    })
    const pageId = field(created, 'id', 'create KB page')
    cleanup(`move KB page ${pageId} to the trash`, () => trashKbPage(api, pageId))

    const urlPath = field(created, 'url_path', 'create KB page')
    expect(urlPath.startsWith('/') && !urlPath.startsWith('//'), 'the KB url_path must be app-relative').toBe(true)
    await page.goto(appPath(urlPath))
    const titleInput = page.getByRole('textbox', { name: 'Page title', exact: true })
    await expect(titleInput).toHaveValue(title)

    const editedTitle = `${title}-edited`
    const line = `Edited by the e2e smoke run ${runId}.`
    await titleInput.fill(editedTitle)
    await titleInput.press('Enter')
    const body = page.getByRole('group', { name: 'Page content', exact: true }).getByRole('textbox')
    await body.click()
    await page.keyboard.press(END_OF_DOCUMENT)
    await page.keyboard.press('Enter')
    await page.keyboard.type(line)

    await expect
      .poll(
        async () => {
          const saved = await api.call('GET', `/api/kb/pages/${enc(pageId)}`)
          return { title: field(saved, 'title', 'KB page'), edited: field(saved, 'content_md', 'KB page').includes(line) }
        },
        { timeout: 20_000 },
      )
      .toEqual({ title: editedTitle, edited: true })

    await page.reload()
    await expect(titleInput).toHaveValue(editedTitle)
    await expect(body).toContainText(line)
  })
})
