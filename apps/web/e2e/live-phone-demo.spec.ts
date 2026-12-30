import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { LIVE_PHONE_DEMO_BASE_URL, LIVE_PHONE_DEMO_OUTPUT_DIR } from '../playwright.live-phone-demo.config.ts'
import { missionEventsPage, missionSnapshot, MISSION_RUN_ID } from '../src/v2/screens/live/model/__tests__/session-mission.fixture.ts'
import { DEMO_ACCESS_TOKEN, DEMO_TEAM_ID, buildKbTreeDemo, routeDemoApi } from './support/kb-tree-demo-fixtures.ts'

// Manual evidence only (playwright.live-phone-demo.config.ts), never against HML or PROD. The real app and shell on
// the config's own dev server; every `/api` request is answered from the scrubbed mission fixture or the synthetic
// session of the KB demo, every request that leaves localhost is aborted. Set LIVE_DEMO_SHOTS to name the capture set.

const SET = process.env.LIVE_DEMO_SHOTS ?? 'after'
const SHOTS_DIR = path.join(LIVE_PHONE_DEMO_OUTPUT_DIR, SET)
const APP_ORIGIN = new URL(LIVE_PHONE_DEMO_BASE_URL).origin
const WIDTHS = [
  { name: 'phone-390', width: 390, height: 844 },
  { name: 'tablet-760', width: 760, height: 900 },
  { name: 'tablet-900', width: 900, height: 900 },
  { name: 'tablet-1100', width: 1100, height: 900 },
  { name: 'desktop-1440', width: 1440, height: 900 },
]

/** Console errors, page errors and requests per path, printed with each width. */
const traffic = { errors: [] as string[], requests: new Map<string, number>() }

async function install(page: Page): Promise<void> {
  traffic.errors.length = 0
  traffic.requests.clear()
  page.on('pageerror', (error) => traffic.errors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') traffic.errors.push(message.text().slice(0, 200))
  })
  const demo = buildKbTreeDemo(Date.now())
  await page.addInitScript(
    ([token, teamId]) => {
      window.localStorage.setItem('access_token', token)
      window.localStorage.setItem('refresh_token', token)
      window.localStorage.setItem('allye_current_team_id', teamId)
    },
    [DEMO_ACCESS_TOKEN, DEMO_TEAM_ID] as const,
  )
  await page.context().route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (/^https?:$/.test(url.protocol) && url.origin !== APP_ORIGIN) return route.abort('blockedbyclient')
    const api = /^\/(?:hq\/)?(api\/.*)$/.exec(url.pathname)
    if (!api) return route.continue()
    const pathname = `/${api[1]}`
    traffic.requests.set(pathname, (traffic.requests.get(pathname) ?? 0) + 1)
    if (pathname === '/api/events/stream') return route.abort('blockedbyclient')
    const json = (data: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) })
    if (pathname === '/api/live') return json(missionSnapshot())
    if (pathname === `/api/live/runs/${MISSION_RUN_ID}/events`) return json(missionEventsPage())
    if (pathname === '/api/hook-credentials') return json([{ id: 'device', device_name: 'omarchy' }])
    const answer = routeDemoApi(demo, request.method(), pathname, url.searchParams, 'allye')
    return route.fulfill({ status: answer?.status ?? 200, contentType: 'application/json', body: JSON.stringify(answer?.body ?? { data: [] }) })
  })
}

/** Everything that reaches past the viewport, and every box that scrolls on the y axis. */
function measure(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector('main') as HTMLElement
    const width = document.documentElement.clientWidth
    const clippedBy = (el: Element) => {
      // A clipping box only clips what it contains: an absolute child escapes one that is not positioned.
      let absolute = getComputedStyle(el).position === 'absolute'
      for (let p = el.parentElement; p !== null && p !== main; p = p.parentElement) {
        const style = getComputedStyle(p)
        if (style.overflowX !== 'visible' && (!absolute || style.position !== 'static')) return true
        if (absolute && style.position !== 'static') absolute = style.position === 'absolute'
      }
      return false
    }
    const wide = Array.from(main.querySelectorAll('*'))
      .filter((el) => el.getBoundingClientRect().right > main.getBoundingClientRect().left + main.clientWidth + 0.5 && !clippedBy(el))
      .slice(0, 8)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') ?? '').slice(0, 60)} right=${Math.round(el.getBoundingClientRect().right)}`)
    const scrollers = Array.from(document.querySelectorAll('main, main *'))
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') ?? '').slice(0, 40)} ${el.clientHeight}/${el.scrollHeight}`)
    return { width, mainClient: main.clientWidth, mainScroll: main.scrollWidth, wide, scrollers }
  })
}

for (const size of WIDTHS) {
  test(`Live at ${size.name}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height })
    await install(page)
    await page.goto('live')
    await expect(page.getByTestId('live-screen').locator('[data-flight-log]')).toBeVisible()
    await page.getByRole('button', { name: /Planning|Other/ }).first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(300)
    await page.screenshot({ path: path.join(SHOTS_DIR, `${size.name}.png`) })
    const scrolledOnLoad = await page.locator('main').evaluate((main) => main.scrollTop)
    await page.locator('main').evaluate((main) => main.scrollTo({ top: 520 }))
    await page.screenshot({ path: path.join(SHOTS_DIR, `${size.name}-tree.png`) })
    const cards = await page.locator('.live-strip-card').evaluateAll((items) => items.map((el) => Math.round(el.getBoundingClientRect().width)))
    await page.waitForTimeout(12_000)
    const result = { ...(await measure(page)), scrolledOnLoad, cards, errors: traffic.errors, requests: Object.fromEntries(traffic.requests) }
    console.log(size.name, JSON.stringify(result, null, 1))
    // A phone lands on the running node by moving the page; a wider screen moves only the list.
    if (size.width < 760) expect(scrolledOnLoad).toBeGreaterThan(0)
    else expect(scrolledOnLoad).toBe(0)
    expect(result.mainScroll).toBeLessThanOrEqual(result.mainClient)
    if (size.width < 760) expect(result.scrollers.length).toBe(1)
  })
}

test('a finger reaches the last task of the key peek sheet at 390', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  await install(page)
  await page.goto('live')
  await page.getByRole('button', { name: /Planning/ }).first().waitFor()
  await page.locator('main').evaluate((main) => main.scrollTo({ top: 0 }))
  await page.getByRole('region', { name: 'Selected session' }).getByRole('button', { name: 'ALY-267' }).tap()
  const sheet = page.getByRole('dialog', { name: 'Details' })
  await sheet.waitFor()
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(SHOTS_DIR, 'sheet-390-open.png') })
  const cdp = await context.newCDPSession(page)
  const box = (await sheet.boundingBox())!
  // A real touch path (touch-action, passive listeners, the scroll locks), one finger up the sheet.
  const swipe = async () => {
    const x = box.x + box.width / 2
    const from = box.y + box.height - 40
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] })
    for (let i = 1; i <= 24; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: from - i * 18 }] })
      await page.waitForTimeout(16)
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(250)
  }
  for (let i = 0; i < 5; i += 1) await swipe()
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(SHOTS_DIR, 'sheet-390-scrolled.png') })
  const open = page.getByRole('button', { name: /Open in Projects/ })
  await expect(open).toBeInViewport()
  const state = await sheet.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }))
  console.log('sheet', JSON.stringify(state))
  await expect(page.getByRole('button', { name: 'Close details' })).toBeInViewport()
  // The end of the content sits at the bottom of the sheet: no blank end, and no row left below the screen.
  expect((await open.boundingBox())!.y).toBeGreaterThan(700)
  expect(state.max).toBeGreaterThan(0)
  expect(state.top).toBeGreaterThanOrEqual(state.max - 1)
  await context.close()
})
