import type { PlaywrightTestConfig } from '@playwright/test'

/**
 * KB tree fidelity captures (ALY-253.8: AC-32, D-05, D-28): manual evidence, never a verify command and never CI.
 *
 *
 *   bunx playwright test -c playwright.kb-tree-demo.config.ts --workers=1        (apps/web, port 3253 free)
 *
 * Credential-free by construction: the config starts its own Vite dev server on localhost:3253 with an empty
 * `VITE_API_URL` (every `/api` call stays on that origin) and the dev auth bypass off; the spec answers EVERY `/api`
 * request from synthetic fixtures (e2e/support/kb-tree-demo-fixtures.ts) and aborts every request that leaves
 * localhost, so no HML or PROD host is ever contacted. The system Chrome (`channel: 'chrome'`, no browser download),
 * a fresh context per test, no storage state. This file reads no environment and imports nothing at runtime.
 */

/** The demo dev server (Vite base `/hq/`); its own port so a running `bun run dev:web` on 3000 is left alone. */
export const KB_TREE_DEMO_PORT = 3253
export const KB_TREE_DEMO_BASE_URL = `http://localhost:${KB_TREE_DEMO_PORT}/hq/`

/** Playwright output; the screenshots land here. Never committed (test-results is ignored). */
export const KB_TREE_DEMO_OUTPUT_DIR = './test-results/kb-tree-demo'

const config: PlaywrightTestConfig = {
  testDir: './e2e',
  testMatch: 'kb-tree-demo.spec.ts',
  outputDir: KB_TREE_DEMO_OUTPUT_DIR,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  webServer: {
    command: `npx vite --port ${KB_TREE_DEMO_PORT} --strictPort`,
    url: KB_TREE_DEMO_BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    // Process values win over the .env files in Vite: no API host and no dev auth bypass in this run. A dev server
    // started from a shell with NODE_ENV=production would load React's production JSX runtime: pin development.
    env: { NODE_ENV: 'development', VITE_API_URL: '', VITE_DEV_NO_AUTH: 'false' },
  },
  use: {
    baseURL: KB_TREE_DEMO_BASE_URL,
    channel: 'chrome',
    headless: true,
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
}

export default config
