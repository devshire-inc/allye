import type { PlaywrightTestConfig } from '@playwright/test'

/**
 * Live answer captures (ALY-270 AC-16, AC-17, NFR-03): manual evidence, the eight answer states on desktop and phone in allye and
 * allyelight, in the ship and the tree, with a JSON summary of the browser checks (placement, touch targets, contrast); never a
 * verify command, never CI, never HML or PROD.
 *
 *   LIVE_ANSWERS_EVIDENCE_DIR=<absolute folder> ../../node_modules/.bin/playwright test -c playwright.live-answers-demo.config.ts --workers=2   (apps/web)
 *
 * Credential-free by construction: the only app page is the dev-only harness `live-demo.html` on a Vite dev server this config
 * starts on its own port (`env -u NODE_ENV` makes it a dev build whatever the shell holds) and refuses to reuse, the system Chrome,
 * a fresh context per test, every `/api` request aborted by the spec. Chrome's own scrollbar hiding is off, so a capture shows what
 * a user gets. The config reads no environment and imports nothing at runtime.
 */

/** The port of this config alone: a Live tree or Ship capture can run beside it. */
export const LIVE_ANSWERS_PORT = 3270

/** The harness's web base (vite.config.ts: base `/hq/`). */
export const LIVE_ANSWERS_BASE_URL = `http://localhost:${LIVE_ANSWERS_PORT}/hq/`

/** The dev server this config starts. */
export const LIVE_ANSWERS_SERVER = `env -u NODE_ENV ../../node_modules/.bin/vite --port ${LIVE_ANSWERS_PORT} --strictPort`

/** Playwright's own folder; it empties it on every run, so the captures never live here. Git-ignored. */
export const LIVE_ANSWERS_OUTPUT_DIR = './test-results/live-answers'

/**
 * Where the shots and the summary go: an absolute folder, default `<outputDir>-evidence` (next to the Playwright folder, which a
 * run empties). Refuses anything that could climb out of the folder it names.
 */
export function resolveEvidenceDir(raw: string | undefined): string {
  if (raw === undefined) return './test-results/live-answers-evidence'
  if (!/^\/[A-Za-z0-9._/-]{1,240}$/.test(raw) || raw.split('/').includes('..')) {
    throw new Error('LIVE_ANSWERS_EVIDENCE_DIR must be an absolute path without ".." (letters, digits, ., _, -, /)')
  }
  return raw
}

const config: PlaywrightTestConfig = {
  testDir: './e2e',
  testMatch: 'live-answers.spec.ts',
  outputDir: LIVE_ANSWERS_OUTPUT_DIR,
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  webServer: {
    command: LIVE_ANSWERS_SERVER,
    url: `${LIVE_ANSWERS_BASE_URL}live-demo.html`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
  use: {
    baseURL: LIVE_ANSWERS_BASE_URL,
    channel: 'chrome',
    headless: true,
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
  },
}

export default config
