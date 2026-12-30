import { defineConfig, devices } from '@playwright/test'
import { e2eEnv } from './e2e/support/env.ts'

/**
 * Smoke flows, run by hand (ALY-67). TESTING.md of the repository lists the variables.
 *
 *   E2E_BASE_URL=http://localhost:3000/hq E2E_EMAIL=… E2E_PASSWORD=… E2E_PROJECT_KEY=<sandbox KEY> bun run test:e2e
 *
 * - Hosts: localhost, 127.0.0.1 and those of E2E_ALLOWED_HOSTS, never production (e2e/support/prod-guard.ts). The check
 *   runs here, before any browser starts, and again before anything with the credentials is sent.
 * - Prerequisites: the account and rights that the flows name when one is missing, a sandbox project, and Chromium
 *   (`bunx playwright install chromium`). With E2E_UI=v2 the checked-out commit is the one on the target host.
 * - Records of a run are titled `e2e-<runId>-<project>-…`; the teardown touches only those.
 * - Credentials never appear in step titles. Trace, video and screenshot are off, and a worker fixture refuses a run
 *   that turns one of them on.
 *
 * Projects: `desktop` runs every flow, `mobile` (phone viewport) login, move task and KB. One worker: the flows share
 * one account and its settings.
 */
const env = e2eEnv()

const MOBILE_FLOWS = ['login.spec.ts', 'move-task.spec.ts', 'kb-page.spec.ts']

export default defineConfig({
  testDir: './e2e',
  // Flows only: the e2e/support unit tests (*.test.ts) run in vitest.
  testMatch: '*.spec.ts',
  // The credential-free local checks have their own configs (playwright.live-answers-demo.config.ts and others).
  testIgnore: ['live-answers.spec.ts', 'live-clarity.spec.ts'],
  outputDir: './test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: env.baseUrl,
    locale: 'en-US',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: MOBILE_FLOWS },
  ],
})
