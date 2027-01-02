import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { LIVE_ANSWERS_BASE_URL, resolveEvidenceDir } from '../playwright.live-answers-demo.config.ts'

// Live answer captures (ALY-270 AC-16, AC-17, NFR-03; harness rules of ALY-215 BR-11, D-20). Manual evidence only: run through
// playwright.live-answers-demo.config.ts on the local dev server it starts, never as a verify command,
// never against HML or PROD.
//
// The dev-only harness live-demo.html in its answer scenes (`?answer=<scene>`): the real LiveScreen, panels, slot and hooks, inside the
// box tree of the shell (dev/ShipDemoShell.tsx), with stubbed `getRunRequests` and `decide` and emitted `request` events
// (dev/answer-scenes.ts), no login, no credential, every /api request aborted and asserted absent, and Date fixed at the board's ask.
// The states are reached as an owner reaches them: a click on the real button, or the server moving a row this tab saw pending. The
// checks run in the browser and stay soft: a failed one is a finding for its owning slice, the run still finishes its shots, and each
// is listed in the JSON summary. Every test rewrites summary.json, so a run needs no last step.

const EVIDENCE = path.resolve(resolveEvidenceDir(process.env.LIVE_ANSWERS_EVIDENCE_DIR))
const ASSERTS = path.join(EVIDENCE, 'asserts')

const STATES = ['question', 'permission', 'high-risk', 'sent', 'delivered', 'not-delivered', 'expired', 'terminal'] as const
const THEMES = ['allye', 'allyelight'] as const
type State = (typeof STATES)[number]
type Theme = (typeof THEMES)[number]
type Surface = 'ship' | 'tree'
type Layout = 'desk' | 'phone'
type Scene =
  | 'question'
  | 'question-long'
  | 'question-multi'
  | 'permission'
  | 'high-risk'
  | 'command'
  | 'command-capped'
  | 'write-set'
  | 'mcp'
  | 'partial'
  | 'deny-only'
  | 'option-long'
  | 'reauth'
  | 'reauth-social'

const SIZES = { desk: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const

const MIN_TARGET = 44
const MIN_CONTRAST = 4.5
/** Past the 600 ms arm delay of AC-18. */
const ARM_WAIT_MS = 800
/** Past the 300 ms coalescing of the `request` event, its refetch and a sheet's own motion. */
const SETTLE_MS = 700

/** The board day at the ask's own time (dev/answer-scenes.ts): the seconds of its `q` event, plus a few. */
const BOARD_DAY = Date.UTC(2026, 9, 29)
const ASK_AT: Record<Scene, number> = {
  question: BOARD_DAY + 64_235_000,
  'question-long': BOARD_DAY + 64_235_000,
  'question-multi': BOARD_DAY + 64_235_000,
  permission: BOARD_DAY + 77_995_000,
  'high-risk': BOARD_DAY + 77_995_000,
  command: BOARD_DAY + 77_000_000,
  'command-capped': BOARD_DAY + 77_000_000,
  'write-set': BOARD_DAY + 77_995_000,
  mcp: BOARD_DAY + 77_995_000,
  partial: BOARD_DAY + 77_995_000,
  'deny-only': BOARD_DAY + 77_995_000,
  'option-long': BOARD_DAY + 77_995_000,
  reauth: BOARD_DAY + 77_995_000,
  'reauth-social': BOARD_DAY + 77_995_000,
}
/** Past the 300 s the scene gives a request. */
const PAST_EXPIRY_MS = 310_000
/** The board event after the permission: the session moves on, the needs-you state clears. */
const AFTER_PERMISSION = 621
/** The board's second ask, to stand on while the first request still shows. */
const LATER_ASK = 620

const SENT = 'Sent, waiting for the session'
/** The label of `allow_once` as the demo's wire serves it (ALY-291 D-02): the app authors none. */
const ALLOW_ONCE = 'Yes'
const APP_ORIGIN = new URL(LIVE_ANSWERS_BASE_URL).origin
const SLOT = '[data-testid="answer-slot"]'
const DIALOG = '[role="dialog"]'
const SHIP = '[data-testid="live-ship"]'
const FLIGHT_LOG = 'section[data-flight-log]'
const NEEDS_ROW = 'li[data-kind="state"][data-state="waiting_input"]'

const isApiUrl = (url: URL) => /^\/(?:hq\/)?api(?:\/|$)/.test(url.pathname)
const isForeign = (url: URL) => /^https?:$/.test(url.protocol) && url.origin !== APP_ORIGIN

// ---------------------------------------------------------------------------
// Evidence

type Check = { name: string; ok: boolean; detail?: unknown }
interface Entry {
  id: string
  shots: string[]
  checks: Check[]
}

function writeAtomic(file: string, text: string) {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, file)
}

/** Both workers do this after writing their own entry, so the last to finish has seen every entry. */
function writeSummary() {
  const files = readdirSync(ASSERTS).filter((name) => name.endsWith('.json'))
  const entries = files.map((name) => JSON.parse(readFileSync(path.join(ASSERTS, name), 'utf8')) as Entry)
  const failures = entries.flatMap((e) => e.checks.filter((c) => !c.ok).map((c) => ({ id: e.id, ...c })))
  const summary = { tests: entries.length, shots: entries.reduce((n, e) => n + e.shots.length, 0), checks: entries.reduce((n, e) => n + e.checks.length, 0), failed: failures.length, failures, entries }
  writeAtomic(path.join(EVIDENCE, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`)
}

/** One test's entry of the JSON summary: every check, passed or not, with what it saw. */
class Ledger {
  readonly checks: Check[] = []
  readonly shots: string[] = []
  constructor(readonly id: string) {}

  check(name: string, ok: boolean, detail?: unknown) {
    this.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) })
    expect.soft(ok, `${name}: ${JSON.stringify(detail) ?? ''}`).toBe(true)
  }

  write() {
    mkdirSync(ASSERTS, { recursive: true })
    writeAtomic(path.join(ASSERTS, `${this.id}.json`), `${JSON.stringify({ id: this.id, shots: this.shots, checks: this.checks }, null, 1)}\n`)
    writeSummary()
  }
}

// A test that dies before `finish` wrote no entry, and the summary would read one failure short of Playwright's own count.
test.afterEach(({ browserName: _browser }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || existsSync(path.join(ASSERTS, `${testInfo.title}.json`))) return
  const ledger = new Ledger(testInfo.title)
  ledger.checks.push({ name: 'the test ran to its end', ok: false, detail: testInfo.error?.message })
  ledger.write()
})

/**
 * Where `el` is at this moment, in the page: the part a clipping ancestor and the viewport leave of it, and what a hit test finds there.
 * In view means all of it, or as much of it as the box that clips it can show, and on top at the centre of that part.
 */
function onScreen(el: Element) {
  const r = el.getBoundingClientRect()
  const clip = { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
  // Not the body or the root: their overflow belongs to the viewport, and a shell of fixed boxes leaves the body with no height.
  for (let at = el.parentElement; at !== null && at !== document.body && at !== document.documentElement; at = at.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(at)
    if (overflowX === 'visible' && overflowY === 'visible') continue
    const box = at.getBoundingClientRect()
    clip.top = Math.max(clip.top, box.top)
    clip.bottom = Math.min(clip.bottom, box.bottom)
    clip.left = Math.max(clip.left, box.left)
    clip.right = Math.min(clip.right, box.right)
  }
  const top = Math.max(r.top, clip.top)
  const bottom = Math.min(r.bottom, clip.bottom)
  const left = Math.max(r.left, clip.left)
  const right = Math.min(r.right, clip.right)
  const shownH = bottom - top
  const shownW = right - left
  const hit = shownH > 0 && shownW > 0 ? document.elementFromPoint(left + shownW / 2, top + shownH / 2) : null
  const whole = shownH >= r.height - 1 && shownW >= r.width - 1
  const fillsClip = shownH >= clip.bottom - clip.top - 1 && shownW >= r.width - 1
  return { inView: (whole || fillsClip) && hit !== null && (hit === el || el.contains(hit)), box: { top: r.top, bottom: r.bottom, left: r.left, right: r.right }, clip, shownH }
}

/** A shot names what it is of: a shot of a page with that thing scrolled away fails here, whatever the DOM holds. */
async function shoot(page: Page, ledger: Ledger, folder: string, name: string, subject: Locator) {
  const seen = await subject.evaluate(onScreen)
  ledger.check(`${name}: its subject is on screen at the shot`, seen.inView, seen)
  await page.screenshot({ path: path.join(EVIDENCE, folder, `${name}.png`), animations: 'disabled', caret: 'hide' })
  ledger.shots.push(path.join(folder, `${name}.png`))
}

// ---------------------------------------------------------------------------
// Harness

interface Guard {
  apiAttempts: string[]
  foreignAttempts: string[]
  pageErrors: string[]
}

async function guardPage(page: Page): Promise<Guard> {
  const guard: Guard = { apiAttempts: [], foreignAttempts: [], pageErrors: [] }
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (isApiUrl(url)) guard.apiAttempts.push(url.pathname)
    else if (isForeign(url)) guard.foreignAttempts.push(url.origin)
  })
  page.on('pageerror', (error) => guard.pageErrors.push(error.message))
  await page.route(isApiUrl, (route) => route.abort())
  await page.route(isForeign, (route) => route.abort())
  return guard
}

function finish(ledger: Ledger, guard: Guard) {
  ledger.check('no /api attempt', guard.apiAttempts.length === 0, guard.apiAttempts)
  ledger.check('no foreign request', guard.foreignAttempts.length === 0, guard.foreignAttempts)
  ledger.check('no uncaught page error', guard.pageErrors.length === 0, guard.pageErrors)
  ledger.write()
}

async function fontsReady(page: Page) {
  await page.evaluate(async () => {
    await Promise.all(['400 16px Inter', '700 16px "JetBrains Mono"', '400 16px Silkscreen'].map((font) => document.fonts.load(font)))
    await document.fonts.ready
  })
}

async function openScene(page: Page, layout: Layout, surface: Surface, scene: Scene, theme: Theme) {
  await page.setViewportSize(SIZES[layout])
  await page.clock.setFixedTime(ASK_AT[scene])
  const params = new URLSearchParams({ answer: scene, theme, ...(surface === 'tree' ? { view: 'tree' } : {}) })
  await page.goto(`live-demo.html?${params.toString()}`)
  await expect(page.locator(surface === 'ship' ? `${SHIP} canvas` : FLIGHT_LOG)).toBeVisible()
  await fontsReady(page)
}

type ServerMove = 'delivered' | 'undelivered' | 'terminal' | 'expired'

interface DemoHandle {
  seek: (n: number) => Promise<void>
  answers: { move: (state: ServerMove) => void; decisions: () => number }
}
const handle = () => (window as unknown as { __liveDemo: DemoHandle }).__liveDemo

const demo = {
  move: (page: Page, state: ServerMove) => page.evaluate(`(${handle})().answers.move(${JSON.stringify(state)})`),
  seek: (page: Page, n: number) => page.evaluate(`(${handle})().seek(${n})`),
}

/** The panel where an owner gets it: the open card of the ship; on the tree the row, or a sheet the owner opens on a phone. */
async function openAnswer(page: Page, layout: Layout, surface: Surface) {
  if (surface === 'tree') {
    const row = page.locator(`${NEEDS_ROW}:has(${SLOT}), ${NEEDS_ROW}:has(button:text-is("answer"))`).first()
    await row.scrollIntoViewIfNeeded()
    if (layout === 'phone') await row.getByRole('button', { name: 'answer', exact: true }).click()
  }
  await expect(page.locator(SLOT)).toBeVisible()
  await page.locator(SLOT).scrollIntoViewIfNeeded()
  await page.waitForTimeout(ARM_WAIT_MS)
}

const slot = (page: Page) => page.locator(SLOT)
const slotButton = (page: Page, name: string) => slot(page).getByRole('button', { name, exact: true })

/** The expected `data-view` and words of each state. */
const VIEW: Record<State, { view: string; words: string | null }> = {
  question: { view: 'answerable', words: 'Send' },
  permission: { view: 'answerable', words: 'Allye does not send the command or path' },
  'high-risk': { view: 'answerable', words: 'high risk' },
  sent: { view: 'sent', words: SENT },
  delivered: { view: 'delivered', words: 'Delivered' },
  'not-delivered': { view: 'not_delivered', words: 'Not delivered: answer in the terminal' },
  expired: { view: 'expired', words: 'expired — answer in the terminal' },
  terminal: { view: 'terminal', words: 'answered in the terminal' },
}

const sceneOf = (state: State): Scene => (state === 'question' || state === 'high-risk' ? state : 'permission')

async function send(page: Page) {
  await slotButton(page, ALLOW_ONCE).click()
  await expect(slot(page).getByText(SENT, { exact: true })).toBeVisible()
}

/** From the pending panel to the state, by the owner's click, the server or the clock. */
async function reach(page: Page, state: State) {
  switch (state) {
    case 'question':
    case 'permission':
    case 'high-risk':
      return
    case 'sent':
      await send(page)
      return
    case 'delivered':
      await send(page)
      await demo.move(page, 'delivered')
      await expect(slot(page).getByText('Delivered', { exact: true })).toBeVisible()
      await demo.seek(page, AFTER_PERMISSION)
      break
    case 'not-delivered':
      await send(page)
      await demo.move(page, 'undelivered')
      break
    case 'expired':
      await page.clock.setFixedTime(ASK_AT[sceneOf(state)] + PAST_EXPIRY_MS)
      // The shared clock ticks once a second.
      await expect(slot(page)).toHaveAttribute('data-view', VIEW.expired.view)
      break
    case 'terminal':
      await demo.move(page, 'terminal')
      await expect(slot(page).getByText(VIEW.terminal.words ?? '', { exact: true })).toBeVisible()
      await demo.seek(page, AFTER_PERMISSION)
      break
  }
  await page.waitForTimeout(SETTLE_MS)
}

// ---------------------------------------------------------------------------
// In the page

/** Where the slot is against the shell: nothing here reads a product hook, only the boxes and what a hit test finds on the menu. */
function placement(selector: string) {
  const box = (el: Element | null) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }
  }
  const el = document.querySelector(selector)
  const nav = document.querySelector('[data-demo-shell="nav"]')
  const main = document.querySelector('#main-content')
  const card = document.querySelector('section[data-run-id][data-open]')
  const navBox = nav?.getBoundingClientRect() ?? null
  const menuOnTop =
    nav !== null && navBox !== null && [0.1, 0.5, 0.9].every((f) => document.elementFromPoint(navBox.x + navBox.width / 2, navBox.y + navBox.height * f) === nav)
  return {
    slot: box(el),
    nav: box(nav),
    card: box(card),
    inMain: main !== null && el !== null && main.contains(el),
    inCard: card !== null && el !== null && card.contains(el),
    dialogs: document.querySelectorAll('[role="dialog"]').length,
    menuOnTop,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }
}

/** The open sheet: a bottom sheet to the edges of the screen, and what scrolls in it. */
function sheetBox() {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'))
  const sheet = dialogs[dialogs.length - 1]
  const box = sheet.getBoundingClientRect()
  const slotEl = sheet.querySelector('[data-testid="answer-slot"]')
  const style = getComputedStyle(sheet)
  return {
    dialogs: dialogs.length,
    box: { x: box.x, y: box.y, w: box.width, h: box.height, bottom: box.bottom },
    viewport: { w: window.innerWidth, h: window.innerHeight },
    holdsSlot: slotEl !== null,
    background: style.backgroundColor,
    pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
}

/** Every control of the top dialog, else the page: its box, its label's, or the area a finger reaches around its centre, must span `min` px. */
function smallTargets(min: number) {
  const dialogs = document.querySelectorAll('[role="dialog"]')
  const seen = dialogs[dialogs.length - 1] ?? document.querySelector('[data-testid="live-screen"]')!
  const controls = Array.from(seen.querySelectorAll<HTMLElement>('button, a[href], [role="tab"], [role="button"], [role="checkbox"], input, select, textarea, summary'))
  const small: { name: string; w: number; h: number }[] = []
  const seenBoxes: { name: string; w: number; h: number }[] = []
  for (const el of controls) {
    if (el.getClientRects().length === 0 || getComputedStyle(el).visibility === 'hidden') continue
    el.scrollIntoView({ block: 'center' })
    const r = (el.closest('label') ?? el).getBoundingClientRect()
    const name = (el.getAttribute('aria-label') ?? el.textContent ?? el.getAttribute('placeholder') ?? el.tagName).trim().slice(0, 40)
    seenBoxes.push({ name, w: Math.round(r.width), h: Math.round(r.height) })
    if (r.width >= min && r.height >= min) continue
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const reach = min / 2 - 0.5
    const inside = [[-reach, 0], [reach, 0], [0, -reach], [0, reach]].every(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + dx, cy + dy)
      return hit !== null && (hit === el || el.contains(hit))
    })
    if (!inside) small.push({ name, w: Math.round(r.width), h: Math.round(r.height) })
  }
  return { controls: seenBoxes, small }
}

interface TextSample {
  text: string
  ratio: number
  size: string
  disabled: boolean
}

/**
 * WCAG contrast of every visible text under `selector`, by the browser's own computed colours: a 1 px canvas resolves any colour
 * syntax to sRGB, the backgrounds of the ancestors are composed from the first opaque one up, and ancestor opacity counts against
 * the text. A text on a gradient or image is listed as unmeasured, never as a pass. Placeholders count; disabled text is apart.
 */
function contrastReport(selector: string) {
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const rgba = (css: string) => {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = css
    ctx.fillRect(0, 0, 1, 1)
    const d = ctx.getImageData(0, 0, 1, 1).data
    return [d[0], d[1], d[2], d[3] / 255] as const
  }
  const over = (top: readonly number[], under: readonly number[]) => {
    const a = top[3]
    return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1)
  }
  const luminance = (c: readonly number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const backgroundOf = (el: Element) => {
    const layers: (readonly number[])[] = []
    let image = false
    for (let at: Element | null = el; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at)
      if (style.backgroundImage !== 'none') image = true
      const color = rgba(style.backgroundColor)
      if (color[3] > 0) layers.push(color)
      if (color[3] === 1) break
    }
    const base = layers.pop() ?? [255, 255, 255, 1]
    return { color: layers.reduceRight((under, top) => over(top, under), [...base]), image }
  }
  const opacityOf = (el: Element) => {
    let opacity = 1
    for (let at: Element | null = el; at !== null; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity)
    return opacity
  }
  const samples: TextSample[] = []
  const unmeasured: string[] = []
  const add = (el: Element, text: string, color: string) => {
    const { color: bg, image } = backgroundOf(el)
    if (image) {
      unmeasured.push(text)
      return
    }
    const fg = rgba(color)
    const shown = over([fg[0], fg[1], fg[2], fg[3] * opacityOf(el)], bg)
    const [hi, lo] = [luminance(shown), luminance(bg)].sort((a, b) => b - a)
    samples.push({ text: text.slice(0, 48), ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100, size: getComputedStyle(el).fontSize, disabled: el.closest(':disabled, [aria-disabled="true"], [data-disabled]') !== null })
  }
  for (const root of Array.from(document.querySelectorAll(selector))) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent?.trim() ?? ''
      const el = node.parentElement
      if (text === '' || el === null || el.getClientRects().length === 0 || getComputedStyle(el).visibility === 'hidden') continue
      add(el, text, getComputedStyle(el).color)
    }
    for (const input of Array.from(root.querySelectorAll<HTMLInputElement>('input[placeholder]'))) add(input, input.placeholder, getComputedStyle(input, '::placeholder').color)
  }
  return { samples, unmeasured }
}

async function checkContrast(page: Page, ledger: Ledger, tag: string, selector: string) {
  const { samples, unmeasured } = await page.evaluate(contrastReport, selector)
  const active = samples.filter((s) => !s.disabled)
  const low = active.filter((s) => s.ratio < MIN_CONTRAST)
  ledger.check(`${tag}: answer text of at least ${MIN_CONTRAST}:1 (${active.length} texts)`, active.length > 0 && low.length === 0, { low, min: Math.min(...active.map((s) => s.ratio)) })
  ledger.check(`${tag}: no answer text left unmeasured`, unmeasured.length === 0, unmeasured)
  const disabled = samples.filter((s) => s.disabled)
  if (disabled.length > 0) ledger.checks.push({ name: `${tag}: disabled text, reported only (WCAG exempts it)`, ok: true, detail: { min: Math.min(...disabled.map((s) => s.ratio)), texts: disabled.length } })
}

async function checkTouch(page: Page, ledger: Ledger, tag: string) {
  const { controls, small } = await page.evaluate(smallTargets, MIN_TARGET)
  ledger.check(`${tag}: touch targets of at least ${MIN_TARGET} px (${controls.length} controls)`, small.length === 0, { small, controls })
}

// ---------------------------------------------------------------------------
// AC-17: the matrix. AC-16: placement and targets. NFR-03: contrast.

async function checkCard(page: Page, ledger: Ledger) {
  const p = await page.evaluate(placement, SLOT)
  const inside = p.slot !== null && p.card !== null && p.slot.x >= p.card.x && p.slot.right <= p.card.right
  ledger.check('the panel is inside the open card', p.inCard && inside, p)
}

async function checkDesk(page: Page, ledger: Ledger) {
  const p = await page.evaluate(placement, SLOT)
  ledger.check('the panel is inside the content area, not a portal', p.inMain && p.dialogs === 0, p)
  ledger.check('the panel starts right of the left menu', p.slot !== null && p.nav !== null && p.slot.x >= p.nav.right, p)
  ledger.check('the left menu stays on top of its own area', p.menuOnTop, p)
}

async function checkSheet(page: Page, ledger: Ledger) {
  const s = await page.evaluate(sheetBox)
  const edgeToEdge = s.box.x === 0 && s.box.w === s.viewport.w && Math.round(s.box.bottom) === s.viewport.h
  ledger.check('the panel is in one bottom sheet', s.dialogs === 1 && s.holdsSlot && edgeToEdge, s)
  ledger.check('no sideways scroll behind the sheet', s.pageOverflowX <= 0, s)
}

function matrixTest(surface: Surface, layout: Layout, state: State, theme: Theme) {
  const id = `${surface}-${layout}-${state}-${theme}`
  test(id, async ({ page }) => {
    const ledger = new Ledger(id)
    const guard = await guardPage(page)
    await openScene(page, layout, surface, sceneOf(state), theme)
    await openAnswer(page, layout, surface)
    await reach(page, state)
    // The tree's follow mode scrolls to the node head when the session moves on, and that can leave the slot under the fold. A scroll
    // restarts the arm delay of a pending panel, so the wait comes after it.
    await slot(page).scrollIntoViewIfNeeded()
    await page.waitForTimeout(ARM_WAIT_MS)
    const { view, words } = VIEW[state]
    ledger.check('the slot shows the state', (await slot(page).getAttribute('data-view')) === view, await slot(page).getAttribute('data-view'))
    if (words !== null) ledger.check(`it reads "${words}"`, (await slot(page).textContent())?.includes(words) === true, await slot(page).textContent())
    if (state === 'expired') ledger.check('every control is disabled at zero', (await slot(page).locator('button:enabled, input:enabled').count()) === 0)
    // ALY-291 BR-02: the panel never filters an option by risk, so a high-risk request still offers every option the session sent.
    if (state === 'high-risk') {
      const names = await slot(page).getByRole('button').allInnerTexts()
      ledger.check('every offered option shows on a high-risk request (Deny and four allow options)', names.length === 5 && names.some((n) => n.startsWith('Yes, always allow')), names)
    }
    await shoot(page, ledger, 'matrix', id, slot(page))
    await checkContrast(page, ledger, state, SLOT)
    // The ship has the same card on the phone, with no sheet.
    if (surface === 'ship') await checkCard(page, ledger)
    if (layout === 'desk') await checkDesk(page, ledger)
    else {
      if (surface === 'tree') await checkSheet(page, ledger)
      await checkTouch(page, ledger, state)
    }
    finish(ledger, guard)
  })
}

for (const surface of ['ship', 'tree'] as const) {
  test.describe(`${surface} desktop`, () => {
    for (const state of STATES) for (const theme of THEMES) matrixTest(surface, 'desk', state, theme)
  })
  test.describe(`${surface} phone`, () => {
    test.use({ hasTouch: true, isMobile: true })
    for (const state of STATES) for (const theme of THEMES) matrixTest(surface, 'phone', state, theme)
  })
}

// ---------------------------------------------------------------------------
// What the matrix does not reach

/** The server's own expiry, on top of the clock's: the form leaves and the words stay. */
async function expiredByServer(page: Page, ledger: Ledger, layout: Layout, theme: Theme) {
  await openScene(page, layout, 'ship', 'permission', theme)
  await openAnswer(page, layout, 'ship')
  await demo.move(page, 'expired')
  await expect(slot(page).getByText(VIEW.expired.words ?? '', { exact: true })).toBeVisible()
  await page.waitForTimeout(SETTLE_MS)
  ledger.check('the form is gone', (await slot(page).getByRole('button').count()) === 0)
  await checkContrast(page, ledger, 'expired by the server', SLOT)
  await shoot(page, ledger, 'extras', `${layout}-expired-by-server-${theme}`, slot(page))
}

test.describe('extras desktop', () => {
  for (const theme of THEMES) {
    test(`extra-desk-expired-by-server-${theme}`, async ({ page }) => {
      const ledger = new Ledger(`extra-desk-expired-by-server-${theme}`)
      const guard = await guardPage(page)
      await expiredByServer(page, ledger, 'desk', theme)
      finish(ledger, guard)
    })

    test(`extra-desk-older-row-${theme}`, async ({ page }) => {
      const ledger = new Ledger(`extra-desk-older-row-${theme}`)
      const guard = await guardPage(page)
      await olderRow(page, ledger, 'desk', theme)
      finish(ledger, guard)
    })

    test(`extra-desk-audit-${theme}`, async ({ page }) => {
      const id = `extra-desk-audit-${theme}`
      const ledger = new Ledger(id)
      const guard = await guardPage(page)
      await openScene(page, 'desk', 'ship', 'permission', theme)
      await openAnswer(page, 'desk', 'ship')
      await send(page)
      await page.getByRole('button', { name: 'Audit', exact: true }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.waitForTimeout(SETTLE_MS)
      await checkContrast(page, ledger, 'audit', DIALOG)
      await shoot(page, ledger, 'extras', `desk-audit-${theme}`, page.locator(DIALOG).last())
      finish(ledger, guard)
    })
  }
})

/**
 * The panel under an older dimmed row (AC-19): a request still pending while a later ask lands. The row of the request keeps the slot
 * (it is pinned), so it sits under "answered · resumed" with the newer needs-you row after it.
 */
async function olderRow(page: Page, ledger: Ledger, layout: Layout, theme: Theme) {
  await openScene(page, layout, 'tree', 'question-long', theme)
  await openAnswer(page, layout, 'tree')
  if (layout === 'phone') {
    await page.getByRole('button', { name: 'Close answer' }).click()
    await expect(page.locator(DIALOG)).toHaveCount(0)
  }
  await demo.seek(page, LATER_ASK)
  await page.waitForTimeout(SETTLE_MS)
  // The later ask sits in a done node, folded by default: only the slot's node opens by itself.
  await page.locator('li[data-node-id] button[data-node-head]', { hasText: 'Final gates' }).click()
  await page.waitForTimeout(SETTLE_MS)
  const count = await page.locator(NEEDS_ROW).count()
  const held = page.locator(`${NEEDS_ROW}:has(${SLOT}), ${NEEDS_ROW}:has(button:text-is("answer"))`)
  ledger.check('two needs-you rows', count === 2, { count })
  ledger.check('one row holds the slot', (await held.count()) === 1, { held: await held.count() })
  ledger.check('it is the older one, dimmed', (await held.first().getByText('answered · resumed', { exact: true }).count()) === 1)
  await held.first().scrollIntoViewIfNeeded()
  await page.waitForTimeout(ARM_WAIT_MS)
  await checkContrast(page, ledger, 'older row', `${NEEDS_ROW} ${layout === 'desk' ? SLOT : 'button'}`)
  await shoot(page, ledger, 'extras', `${layout}-older-row-${theme}`, layout === 'desk' ? slot(page) : held.first().getByRole('button', { name: 'answer', exact: true }))
  if (layout === 'desk') {
    ledger.check('the panel there is still answerable', (await slot(page).getAttribute('data-view')) === 'answerable', await slot(page).getAttribute('data-view'))
  } else {
    await held.first().getByRole('button', { name: 'answer', exact: true }).click()
    await expect(slot(page)).toBeVisible()
    await page.waitForTimeout(ARM_WAIT_MS)
    ledger.check('the panel there is still answerable', (await slot(page).getAttribute('data-view')) === 'answerable', await slot(page).getAttribute('data-view'))
    await checkTouch(page, ledger, 'older row sheet')
    await shoot(page, ledger, 'extras', `phone-older-row-sheet-${theme}`, slot(page))
  }
}

/** The tree's phone sheet closes: the focus comes back, nothing stays locked, and the row carries on. */
async function sheetExit(page: Page, ledger: Ledger, theme: Theme) {
  const page_locked = () => page.evaluate(() => ({ pointerEvents: getComputedStyle(document.body).pointerEvents, overflow: getComputedStyle(document.body).overflow, inert: document.querySelectorAll('[inert]').length, hidden: document.querySelectorAll('#root[aria-hidden="true"]').length }))
  const free = (lock: Awaited<ReturnType<typeof page_locked>>) => lock.pointerEvents !== 'none' && lock.inert === 0 && lock.hidden === 0
  await openScene(page, 'phone', 'tree', 'permission', theme)
  await openAnswer(page, 'phone', 'tree')
  const open = await page.screenshot({ caret: 'hide' })
  await page.getByRole('button', { name: 'Close answer' }).click()
  // Animations on, or the shot jumps to the end of the exit and is the closed one.
  const midway = await page.screenshot({ path: path.join(EVIDENCE, 'extras', `phone-tree-sheet-exit-midway-${theme}.png`), animations: 'allow', caret: 'hide' })
  ledger.shots.push(path.join('extras', `phone-tree-sheet-exit-midway-${theme}.png`))
  await expect(page.locator(DIALOG)).toHaveCount(0)
  await page.waitForTimeout(SETTLE_MS)
  const closed = await page.screenshot({ caret: 'hide' })
  ledger.check('the midway shot is neither the open sheet nor the closed page', !midway.equals(open) && !midway.equals(closed))
  const focused = await page.evaluate(() => document.activeElement?.textContent?.trim())
  ledger.check('closed by its button: the focus is back on "answer"', focused === 'answer', focused)
  let lock = await page_locked()
  ledger.check('closed by its button: the page is free', free(lock), lock)
  const opener = await page.getByRole('button', { name: 'answer', exact: true }).boundingBox()
  ledger.check(`the row's "answer" button is at least ${MIN_TARGET} px`, opener !== null && opener.width >= MIN_TARGET && opener.height >= MIN_TARGET, opener)
  await shoot(page, ledger, 'extras', `phone-tree-sheet-exit-closed-${theme}`, page.getByRole('button', { name: 'answer', exact: true }))

  await page.getByRole('button', { name: 'answer', exact: true }).click()
  await expect(slot(page)).toBeVisible()
  await page.waitForTimeout(ARM_WAIT_MS)
  await send(page)
  await page.getByRole('button', { name: 'Close answer' }).click()
  await expect(page.locator(DIALOG)).toHaveCount(0)
  await page.waitForTimeout(SETTLE_MS)
  ledger.check('after the answer: the state is inline, no "answer" button', (await page.getByRole('button', { name: 'answer', exact: true }).count()) === 0 && (await page.locator(`${NEEDS_ROW} ${SLOT}`).getByText(SENT, { exact: true }).count()) === 1)
  const inBox = await page.evaluate((row) => document.activeElement?.closest(row) !== null, NEEDS_ROW)
  ledger.check('after the answer: the focus stays on the row, not the page body', inBox)
  lock = await page_locked()
  ledger.check('after the answer: the page is free', free(lock), lock)
  await shoot(page, ledger, 'extras', `phone-tree-sheet-exit-sent-${theme}`, slot(page))
}

/** The lines each short call name takes in its row: a text cut mid-word by the times beside it shows as more than one. */
function brokenNames(rows: Element[]) {
  return rows.flatMap((row) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    const found: { text: string; lines: number }[] = []
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent?.trim() ?? ''
      if (text !== 'DEM-112' && text !== 'mission') continue
      const range = document.createRange()
      range.selectNodeContents(node)
      found.push({ text, lines: new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size })
    }
    return found
  })
}

/** The longest double time of a call row: nothing may leave the row or push the page sideways (AC-08). */
async function longTime(page: Page, ledger: Ledger, scene: 'command' | 'command-capped', theme: Theme) {
  await openScene(page, 'phone', 'tree', scene, theme)
  const row = page.locator('li:has([data-command="running"])').first()
  await expect(row).toBeVisible()
  await row.scrollIntoViewIfNeeded()
  await page.waitForTimeout(SETTLE_MS)
  const fit = await page.locator('[data-command="running"]').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      const line = el.parentElement?.getBoundingClientRect()
      return { text: el.lastChild?.textContent ?? '', running: el.parentElement?.textContent ?? '', right: r.right, height: r.height, lineHeight: line?.height ?? 0, inner: window.innerWidth, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }
    }),
  )
  ledger.check('both times stay on screen', fit.length > 0 && fit.every((f) => f.right <= f.inner), fit)
  ledger.check('no sideways scroll', fit.every((f) => f.overflowX <= 0), fit)
  ledger.check('the time reads as expected', fit.every((f) => (scene === 'command' ? f.text === '23h 59m 59s' : f.text === 'no end reported')), fit)
  const names = await page.locator('li:has([data-command="running"])').evaluateAll(brokenNames)
  ledger.check("the call's name keeps one line beside both times", names.every((n) => n.lines === 1), names)
  await shoot(page, ledger, 'extras', `phone-tree-${scene}-${theme}`, page.locator('[data-command="running"]').first())
}

test.describe('extras phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const theme of THEMES) {

    for (const scene of ['command', 'command-capped'] as const) {
      test(`extra-phone-${scene}-${theme}`, async ({ page }) => {
        const ledger = new Ledger(`extra-phone-${scene}-${theme}`)
        const guard = await guardPage(page)
        await longTime(page, ledger, scene, theme)
        finish(ledger, guard)
      })
    }

    test(`extra-phone-sheet-exit-${theme}`, async ({ page }) => {
      const ledger = new Ledger(`extra-phone-sheet-exit-${theme}`)
      const guard = await guardPage(page)
      await sheetExit(page, ledger, theme)
      finish(ledger, guard)
    })

    test(`extra-phone-older-row-${theme}`, async ({ page }) => {
      const ledger = new Ledger(`extra-phone-older-row-${theme}`)
      const guard = await guardPage(page)
      await olderRow(page, ledger, 'phone', theme)
      finish(ledger, guard)
    })

    test(`extra-phone-expired-by-server-${theme}`, async ({ page }) => {
      const ledger = new Ledger(`extra-phone-expired-by-server-${theme}`)
      const guard = await guardPage(page)
      await expiredByServer(page, ledger, 'phone', theme)
      finish(ledger, guard)
    })

    for (const surface of ['ship', 'tree'] as const) {
      test(`extra-phone-multi-${surface}-${theme}`, async ({ page }) => {
        const id = `extra-phone-multi-${surface}-${theme}`
        const ledger = new Ledger(id)
        const guard = await guardPage(page)
        await openScene(page, 'phone', surface, 'question-multi', theme)
        await openAnswer(page, 'phone', surface)
        await shoot(page, ledger, 'extras', `phone-multi-${surface}-${theme}`, slot(page))
        await checkContrast(page, ledger, 'multiple choice', SLOT)
        if (surface === 'tree') await checkSheet(page, ledger)
        await checkTouch(page, ledger, 'multiple choice')
        await tapFirstBox(slot(page), ledger)
        finish(ledger, guard)
      })
    }
  }
})

/** The label, not the box, is the target of a multiple choice: a tap on its text must tick it. */
async function tapFirstBox(root: Locator, ledger: Ledger) {
  const box = root.getByRole('checkbox').first()
  await root.getByText('Unit tests', { exact: true }).tap()
  ledger.check('a tap on the option text ticks its box', (await box.getAttribute('aria-checked')) === 'true')
}

// ---------------------------------------------------------------------------
// ALY-291: every option of a permission request (AC-11, AC-14, AC-23). The wire sets are the demo's (dev/answer-scenes.ts); the
// words of each button come from there, never from the app.

/** Stacked, full width, wrapped: nothing leaves its box or pushes the page sideways (AC-11). Soft, and it records the widths it saw. */
function stackBoxes(selector: string) {
  const root = document.querySelector<HTMLElement>(selector)!
  const group = root.querySelector<HTMLElement>('[role="group"][aria-label="Permission request"]') ?? root
  const panel = root.closest<HTMLElement>('section[data-run-id], [role="dialog"], li') ?? root
  const buttons = Array.from(group.querySelectorAll<HTMLElement>('button'))
  const rows = buttons.map((b) => {
    const r = b.getBoundingClientRect()
    return { name: (b.textContent ?? '').trim().slice(0, 36), top: r.top, bottom: r.bottom, w: Math.round(r.width), h: Math.round(r.height), over: b.scrollWidth - b.clientWidth }
  })
  return {
    panelWidth: Math.round(panel.getBoundingClientRect().width),
    panelOver: panel.scrollWidth - panel.clientWidth,
    slotOver: root.scrollWidth - root.clientWidth,
    groupWidth: Math.round(group.getBoundingClientRect().width),
    groupOver: group.scrollWidth - group.clientWidth,
    pageOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    rows,
  }
}

async function checkStack(page: Page, ledger: Ledger, tag: string) {
  const m = await page.evaluate(stackBoxes, SLOT)
  ledger.check(`${tag}: no horizontal overflow in the panel (scrollWidth)`, m.panelOver <= 0 && m.slotOver <= 0 && m.groupOver <= 0 && m.pageOver <= 0, m)
  ledger.check(`${tag}: every option button keeps its text inside (scrollWidth)`, m.rows.every((r) => r.over <= 0), m.rows)
  ledger.check(`${tag}: the buttons are stacked one under the other`, m.rows.every((r, i) => i === 0 || r.top >= m.rows[i - 1].bottom - 1), m.rows)
  ledger.check(`${tag}: the buttons are full width`, m.rows.every((r) => Math.abs(r.w - m.groupWidth) <= 2), { group: m.groupWidth, rows: m.rows })
}

/** The texts of the buttons in render order: Deny first, then the allow options in wire order. */
const buttonTexts = (page: Page) => slot(page).getByRole('button').allInnerTexts()

interface Capture {
  id: string
  scene: Scene
  /** Button labels in render order. */
  labels: string[]
  words?: string
  /** Pick this option and let the server deliver it. */
  deliver?: RegExp
}

const BASH_LABELS = ['No', 'Yes', 'Yes, allow for this session', 'Yes, allow this folder', 'Yes, always allow']
const CAPTURES: Capture[] = [
  { id: 'write-set', scene: 'write-set', labels: ['No', 'Yes', 'Yes, allow all edits this session'], words: 'changes mode' },
  { id: 'bash-set', scene: 'permission', labels: BASH_LABELS, words: 'persists' },
  { id: 'mcp', scene: 'mcp', labels: ['No', 'Yes', 'Yes, allow for this session', 'Yes, always allow'] },
  { id: 'partial', scene: 'partial', labels: ['No', 'Yes'], words: 'The terminal may offer more options.' },
  { id: 'deny-only', scene: 'deny-only', labels: ['No'], words: 'answer in the terminal' },
  { id: 'persistent-delivered', scene: 'permission', labels: BASH_LABELS, deliver: /^Yes, always allow/, words: 'Delivered to the session, not confirmed as saved' },
]

function captureTest(layout: Layout, theme: Theme, capture: Capture) {
  const id = `ay291-${capture.id}-${layout}-${theme}`
  test(id, async ({ page }) => {
    const ledger = new Ledger(id)
    const guard = await guardPage(page)
    await openScene(page, layout, 'ship', capture.scene, theme)
    await openAnswer(page, layout, 'ship')
    const texts = await buttonTexts(page)
    ledger.check('the buttons are the wire options, Deny first', texts.length === capture.labels.length && capture.labels.every((label, i) => texts[i]?.startsWith(label)), texts)
    ledger.check('every button is enabled once armed', (await slot(page).locator('button:disabled').count()) === 0)
    if (capture.deliver === undefined) {
      await checkStack(page, ledger, capture.id)
    } else {
      await slot(page).getByRole('button', { name: capture.deliver }).click()
      await expect(slot(page).getByText(SENT, { exact: true })).toBeVisible()
      await demo.move(page, 'delivered')
      await expect(slot(page).getByText('Delivered', { exact: false }).first()).toBeVisible()
      await page.waitForTimeout(SETTLE_MS)
      ledger.check('the chosen option reads by its wire label', ((await slot(page).textContent()) ?? '').includes('Yes, always allow'), await slot(page).textContent())
    }
    if (capture.words !== undefined) ledger.check(`it reads "${capture.words}"`, ((await slot(page).textContent()) ?? '').includes(capture.words), await slot(page).textContent())
    await checkContrast(page, ledger, capture.id, SLOT)
    await shoot(page, ledger, 'ay291', id, slot(page))
    if (layout === 'desk') await checkDesk(page, ledger)
    else {
      await checkTouch(page, ledger, capture.id)
    }
    finish(ledger, guard)
  })
}

const PROMPT_TITLE = 'Confirm it is you'
const REAUTH_COPY = 'Confirm your password or MFA code again to continue.'
const FAKE_FIELD = 'fake-demo-value'

/**
 * AC-17 to AC-23: the owner picks the persistent option, the server answers REAUTH_REQUIRED and the prompt opens (a portal Dialog,
 * D-39) over the card; Cancel closes it and leaves the card and the request in place.
 */
function promptTest(layout: Layout, theme: Theme, social: boolean) {
  const id = `ay291-prompt${social ? '-social' : ''}-${layout}-${theme}`
  test(id, async ({ page }) => {
    const ledger = new Ledger(id)
    const guard = await guardPage(page)
    await openScene(page, layout, 'ship', social ? 'reauth-social' : 'reauth', theme)
    await openAnswer(page, layout, 'ship')
    const before = await page.locator(DIALOG).count()
    await slot(page).getByRole('button', { name: /^Yes, always allow/ }).click()
    const prompt = page.getByRole('dialog', { name: PROMPT_TITLE })
    await expect(prompt).toBeVisible()
    await page.waitForTimeout(SETTLE_MS)

    const hit = await prompt.evaluate((el, sheetOpen) => {
      const r = el.getBoundingClientRect()
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const dialogs = document.querySelectorAll('[role="dialog"]').length
      return { onTop: top !== null && el.contains(top), dialogs, sheetOpen, box: { x: r.x, y: r.y, w: r.width, h: r.height }, viewport: { w: window.innerWidth, h: window.innerHeight } }
    }, before > 0)
    ledger.check('the prompt is on top of the page, and of the sheet on a phone', hit.onTop && hit.dialogs === before + 1, hit)
    ledger.check('the prompt stays inside the screen', hit.box.x >= 0 && hit.box.y >= 0 && hit.box.x + hit.box.w <= hit.viewport.w && hit.box.y + hit.box.h <= hit.viewport.h, hit)

    if (social) {
      const text = (await prompt.textContent()) ?? ''
      ledger.check('the social-only account is offered a code by e-mail and no password field', text.includes('code by e-mail') && (await prompt.locator('input').count()) === 0, text)
      const buttons = await prompt.getByRole('button').allInnerTexts()
      ledger.check('with the code and Cancel only: no Confirm and no provider button', buttons.join() === 'E-mail me a code,Cancel', buttons)
    } else {
      const field = prompt.getByLabel('Password')
      await expect(field).toBeVisible()
      const focused = await field.evaluate((el) => document.activeElement === el)
      ledger.check('the password field takes the focus (the prompt keeps its own autofocus, D-39)', focused)
      const reach = await field.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return at === el
      })
      ledger.check('the field is reachable by a hit test, not covered by the sheet', reach)
      await field.fill(FAKE_FIELD)
      ledger.check('the field takes input', (await field.inputValue()) === FAKE_FIELD)
      ledger.check('Confirm is enabled with a value', await prompt.getByRole('button', { name: 'Confirm' }).isEnabled())
    }
    if (layout === 'phone') {
      const { small, controls } = await page.evaluate(smallTargets, MIN_TARGET)
      // Reported, not asserted: AC-11 names the answer panel, and the prompt is the shared Dialog.
      ledger.checks.push({ name: 'prompt controls under 44 px, reported only', ok: true, detail: { small, controls } })
    }
    await shoot(page, ledger, 'ay291', id, prompt)

    // Cancel: the prompt closes and nothing else does.
    await prompt.getByRole('button', { name: 'Cancel' }).click()
    await expect(prompt).toHaveCount(0)
    await page.waitForTimeout(ARM_WAIT_MS)
    ledger.check(layout === 'phone' ? 'closing the prompt leaves the sheet in place' : 'closing the prompt leaves no dialog', (await page.locator(DIALOG).count()) === before, await page.locator(DIALOG).count())
    await expect(slot(page)).toBeVisible()
    // AC-18: the request stays pending, the slot reads the REAUTH_REQUIRED copy (its `error` view) and the options can be picked again.
    const view = await slot(page).getAttribute('data-view')
    ledger.check('the request stays pending: the error view with its options', view === 'error' && (await slot(page).getByRole('button').count()) > 1, view)
    ledger.check(`the slot shows "${REAUTH_COPY}"`, ((await slot(page).textContent()) ?? '').includes(REAUTH_COPY), await slot(page).textContent())
    ledger.check('the controls are enabled again after the arm delay', (await slot(page).locator('button:disabled').count()) === 0, await slot(page).locator('button:disabled').count())
    await shoot(page, ledger, 'ay291', `ay291-prompt-${social ? 'social-' : ''}cancelled-${layout}-${theme}`, slot(page))
    finish(ledger, guard)
  })
}

test.describe('ALY-291 captures desktop', () => {
  for (const theme of THEMES) {
    for (const capture of CAPTURES) captureTest('desk', theme, capture)
    promptTest('desk', theme, false)
    promptTest('desk', theme, true)
  }
})

test.describe('ALY-291 captures phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const theme of THEMES) {
    for (const capture of CAPTURES) captureTest('phone', theme, capture)
    promptTest('phone', theme, false)
    promptTest('phone', theme, true)
  }
})

// AC-11: a long wire label wraps in each place the panel lives: the open card of the ship, the phone sheet of the tree (358 px at 390)
// and the tree row, with no horizontal overflow and 44 px targets on a phone.
function overflowTest(surface: Surface, layout: Layout) {
  const id = `ay291-overflow-${surface}-${layout}-allye`
  test(id, async ({ page }) => {
    const ledger = new Ledger(id)
    const guard = await guardPage(page)
    await openScene(page, layout, surface, 'option-long', 'allye')
    await openAnswer(page, layout, surface)
    const widths = await page.evaluate(stackBoxes, SLOT)
    ledger.checks.push({ name: 'width of the panel that holds the options, reported', ok: true, detail: widths.panelWidth })
    ledger.check('the long label is on screen', ((await slot(page).textContent()) ?? '').includes('every command of this kind'))
    await checkStack(page, ledger, `${surface} ${layout}`)
    if (layout === 'desk') await checkDesk(page, ledger)
    else {
      if (surface === 'tree') await checkSheet(page, ledger)
      await checkTouch(page, ledger, `${surface} ${layout}`)
    }
    await shoot(page, ledger, 'ay291', id, slot(page))
    finish(ledger, guard)
  })
}

test.describe('ALY-291 overflow desktop', () => {
  for (const surface of ['ship', 'tree'] as const) overflowTest(surface, 'desk')
})
test.describe('ALY-291 overflow phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const surface of ['ship', 'tree'] as const) overflowTest(surface, 'phone')
})

// AC-03: the arm delay restarts on a scroll of any ancestor of the panel.
test('ay291-rearm-on-scroll-desk-allye', async ({ page }) => {
  const id = 'ay291-rearm-on-scroll-desk-allye'
  const ledger = new Ledger(id)
  const guard = await guardPage(page)
  await openScene(page, 'desk', 'ship', 'permission', 'allye')
  await openAnswer(page, 'desk', 'ship')
  ledger.check('armed: no button is disabled', (await slot(page).locator('button:disabled').count()) === 0)
  // A scroll event on an ancestor that carries the panel; a real scroll offset when one scrolls, else the event alone.
  const how = await slot(page).evaluate((el) => {
    let at: HTMLElement | null = el.parentElement
    while (at !== null && at.scrollHeight <= at.clientHeight) at = at.parentElement
    if (at !== null) {
      at.scrollTop += at.scrollTop > 0 ? -1 : 1
      return 'scrolled'
    }
    el.parentElement?.dispatchEvent(new Event('scroll'))
    return 'event'
  })
  await page.waitForTimeout(100)
  const disarmed = await slot(page).locator('button:disabled').count()
  ledger.check(`a scroll of an ancestor (${how}) disables every button again`, disarmed > 0, { disarmed, how })
  await page.waitForTimeout(ARM_WAIT_MS)
  ledger.check('and they arm again after the delay', (await slot(page).locator('button:disabled').count()) === 0)
  finish(ledger, guard)
})
