import type { PlaywrightTestConfig } from '@playwright/test'

/**
 * Live phone and desktop captures of a real mission's shape: manual evidence, never a verify command and never CI.
 *
 *   bunx playwright test -c playwright.live-phone-demo.config.ts --workers=1        (apps/web, port 3277 free)
 *
 * Credential-free by construction, as playwright.kb-tree-demo.config.ts: its own Vite dev server, an empty
 * `VITE_API_URL`, the dev auth bypass off, the system Chrome; the spec answers every `/api` request from the scrubbed
 * fixture and aborts every request that leaves localhost, so no HML or PROD host is ever contacted.
 */
export const LIVE_PHONE_DEMO_PORT = 3277
export const LIVE_PHONE_DEMO_BASE_URL = `http://localhost:${LIVE_PHONE_DEMO_PORT}/hq/`
export const LIVE_PHONE_DEMO_OUTPUT_DIR = './test-results/live-phone-demo'

const config: PlaywrightTestConfig = {
  testDir: './e2e',
  testMatch: 'live-phone-demo.spec.ts',
  outputDir: LIVE_PHONE_DEMO_OUTPUT_DIR,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  webServer: {
    command: `npx vite --port ${LIVE_PHONE_DEMO_PORT} --strictPort`,
    url: LIVE_PHONE_DEMO_BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { NODE_ENV: 'development', VITE_API_URL: '', VITE_DEV_NO_AUTH: 'false' },
  },
  use: {
    baseURL: LIVE_PHONE_DEMO_BASE_URL,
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
