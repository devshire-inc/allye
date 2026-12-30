import { expect, test as base, type Browser, type BrowserContext } from '@playwright/test'
import { AppApi, appPath, seedRetiredSwitchKeys, signInThroughForm, storedValue } from './support/app.ts'
import { assertRecordingOff } from './support/artifacts.ts'
import { e2eEnv } from './support/env.ts'
import { loadV2Readiness, v2SkipReason, type FlowGroup } from './support/readiness.ts'

export { expect }

const env = e2eEnv()
/** Loaded once per process, only for E2E_UI=v2 (see support/readiness.ts). */
const readiness = env.ui === 'v2' ? await loadV2Readiness() : null

/**
 * Declares the route group a flow targets. With E2E_UI=v2 every test of the enclosing describe is
 * skipped, with the reason "route group <id> is not v2-ready", when the app's registry has no v2
 * screen for that group. Call it at the top of the flow's `test.describe`.
 */
export function flowTarget(group: FlowGroup): void {
  const reason = v2SkipReason(env.ui, readiness, group)
  base.skip(reason !== null, reason ?? undefined)
}

/** Title prefix of the records a test creates: `e2e-<runId>-<project>-` (call it inside a test). */
export function dataPrefix(): string {
  return `${env.prefix}${base.info().project.name}-`
}

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>

interface Session {
  /** In worker memory only: never written to disk, never printed. */
  storageState: StorageState
  /** API base URL of the build under test (VITE_API_URL, or the web origin), PROD-guarded. */
  apiBase: string
}

/** Registers a teardown step; steps run after the test, last registered first. */
export type Cleanup = (label: string, run: () => Promise<unknown>) => void

/**
 * One sign-in per worker, through the login form in a throwaway context (setup, not the
 * flow under test: the login flow covers the screen itself).
 */
async function signInOnce(browser: Browser): Promise<Session> {
  const context = await browser.newContext({ baseURL: env.baseUrl })
  try {
    const page = await context.newPage()
    await page.goto(appPath('/login'))
    const apiBase = await signInThroughForm(page)
    // The profile request stores the current team; flows and the API helper need it.
    await expect.poll(() => storedValue(page, 'allye_current_team_id'), { timeout: 15_000 }).not.toBeNull()
    return { storageState: await context.storageState(), apiBase }
  } finally {
    await context.close()
  }
}

/**
 * Every flow: refuses the worker when trace, video or screenshot recording is on (support/artifacts.ts),
 * before any test or sign-in runs.
 */
const guarded = base.extend<Record<never, never>, { recordingOff: void }>({
  recordingOff: [
    async ({ trace, video, screenshot }, provide) => {
      assertRecordingOff({ trace, video, screenshot })
      await provide()
    },
    { scope: 'worker', auto: true },
  ],
})

/** Signed-out visitor: stale classic-view keys are seeded before the app loads; the app must clear them (ALY-78, AC-02). */
export const guestTest = guarded.extend({
  context: async ({ context }, provide) => {
    await context.addInitScript(seedRetiredSwitchKeys)
    await provide(context)
  },
})

/** Signed-in flows: the worker's session, the in-page API helper and the teardown registry. */
export const test = guestTest.extend<{ api: AppApi; cleanup: Cleanup }, { session: Session }>({
  session: [
    // Depends on recordingOff so the recording guard has run before any credential is typed.
    async ({ browser, recordingOff: _guarded }, provide) => {
      await provide(await signInOnce(browser))
    },
    { scope: 'worker', timeout: 90_000 },
  ],
  storageState: async ({ session }, provide) => provide(session.storageState),
  api: async ({ page, session }, provide) => provide(new AppApi(page, session.apiBase)),
  cleanup: async ({ page }, provide) => {
    const steps: { label: string; run: () => Promise<unknown> }[] = []
    await provide((label, run) => {
      steps.push({ label, run })
    })
    const failures: string[] = []
    for (const step of steps.reverse()) {
      try {
        await step.run()
      } catch (error) {
        failures.push(`${step.label}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failures.length > 0) {
      const where = new URL(page.url()).pathname
      throw new Error(`Teardown failed (page ${where}); records of this run start with "${env.prefix}":\n- ${failures.join('\n- ')}`)
    }
  },
})
