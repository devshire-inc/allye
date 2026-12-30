import { dataPrefix, expect, flowTarget, test } from './fixtures.ts'
import { appPath, field } from './support/app.ts'
import { cancelSpec, cancelTask, resolveProject, smokeSpecContent } from './support/projects.ts'

// Desktop and mobile. Needs E2E_PROJECT_KEY (sandbox project) where the account can create, submit,
// self-approve and start. Setup through the API with the test's session: an approved spec
// `e2e-<runId>-<project>-move-task-spec` with one todo task `e2e-<runId>-<project>-move-task` (a task
// can start only when its spec is approved). Teardown: cancels the task, then the spec (nothing can be
// deleted, D-21). The proof of the move is the task status read back from the API.

const enc = encodeURIComponent

test.describe('move task on board', () => {
  flowTarget('project')

  test('moves a todo task to In progress', async ({ page, api, cleanup, isMobile }) => {
    const prefix = dataPrefix()
    const project = await resolveProject(api)

    const spec = await api.call('POST', '/api/specs', {
      project_id: project.id,
      title: `${prefix}move-task-spec`,
      type: 'technical',
      priority: 'low',
      content: smokeSpecContent(),
    })
    const specKey = field(spec, 'key', 'create spec')
    cleanup(`cancel spec ${specKey}`, () => cancelSpec(api, specKey))

    const taskTitle = `${prefix}move-task`
    const task = await api.call('POST', '/api/tasks', { spec_id: field(spec, 'id', 'create spec'), title: taskTitle })
    const taskKey = field(task, 'key', 'create task')
    cleanup(`cancel task ${taskKey}`, () => cancelTask(api, taskKey))

    await api.call('POST', `/api/specs/${enc(specKey)}/submit`, {})
    const version = field(await api.call('GET', `/api/specs/${enc(specKey)}`), 'current_version', `spec ${specKey}`)
    await api.call('POST', `/api/specs/${enc(specKey)}/approve`, { version: Number(version) })

    await page.goto(appPath(`/projects/${project.key}/tasks`))
    // While dragging, the drag overlay is a second card with the same name.
    const card = page.getByRole('button', { name: `${taskKey} ${taskTitle}`, exact: true })

    if (isMobile) {
      // The phone board has no drag and drop: one column at a time, transitions in the card menu. Keep
      // the menu button clear of the fixed bottom bar (section pills) before tapping it.
      const actions = card.getByRole('button', { name: `Actions for ${taskKey}`, exact: true })
      await expect
        .poll(
          () =>
            actions.evaluate((element) => {
              element.scrollIntoView({ block: 'center' })
              const box = element.getBoundingClientRect()
              const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
              return hit !== null && (hit === element || element.contains(hit))
            }),
          { message: `"Actions for ${taskKey}" stays covered (fixed bottom bar)` },
        )
        .toBe(true)
      await actions.click()
      await page.getByRole('menuitem', { name: 'Start', exact: true }).click()
    } else {
      // Keyboard drag and drop (Space, ArrowRight, Space). The screen-reader announcement (exact
      // sentence of lib/projects/dnd-announcements.ts, so "In progress (not allowed)" does not match)
      // only guides the drop; the API status below is the proof.
      await card.focus()
      await page.keyboard.press('Space')
      await expect(card, 'the card was not picked up').toHaveCount(2)
      await page.keyboard.press('ArrowRight')
      const announcement = page.getByRole('status').filter({ hasText: taskKey })
      await expect(announcement).toHaveText(/ is over In progress\.$/)
      await page.keyboard.press('Space')
    }

    await expect
      .poll(async () => field(await api.call('GET', `/api/tasks/${enc(taskKey)}`), 'status', `task ${taskKey}`), {
        timeout: 15_000,
      })
      .toBe('in_progress')
  })
})
