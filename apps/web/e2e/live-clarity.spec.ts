import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import { LIVE_CLARITY_BASE_URL, resolveEvidenceDir } from '../playwright.live-clarity-demo.config.ts'

// Live clarity captures (ALY-284 AC-48; harness rules of ALY-215 BR-11, D-20). Manual evidence only: run through
// playwright.live-clarity-demo.config.ts on the local dev server it starts, never as a verify command,
// never against HML or PROD.
//
// Implementation: the dev-only harness live-demo.html in its clarity scenes (`?clarity=<session>&stage=<stage>`): the real LiveScreen,
// the tree, seeded from the replay of the pinned golden (dev/clarity-replay.ts), inside the box tree of the shell
// (dev/ShipDemoShell.tsx), with no login, no credential, every /api request aborted and asserted absent, Detailed Live stubbed on and
// Date fixed. Every
// browser proof reads the page's real geometry and carries a viewport check in the same test, because a DOM check alone proved nothing
// in ALY-270. The checks stay soft: a failed one is a finding, the run still finishes its shots, and each is listed in the JSON
// summary. The recording is numbered PNG frames; video stays off and the frames are assembled by hand outside the repository.

// The credentialed playwright.config.ts has no reason to reach this spec: on any other base URL it refuses before any page opens.
test.beforeEach(({ baseURL }) => {
  if (baseURL !== LIVE_CLARITY_BASE_URL) throw new Error('local evidence: run through playwright.live-clarity-demo.config.ts')
})

const EVIDENCE = path.resolve(resolveEvidenceDir(process.env.LIVE_CLARITY_EVIDENCE_DIR))
const ASSERTS = path.join(EVIDENCE, 'asserts')

/** AC-48, in the allye theme. */
const STAGES = ['planning', 'building', 'between', 'gates', 'finishing', 'pr', 'ended'] as const
/** AC-48, in the other two themes. */
const OTHER_THEMES = ['allyelight', 'retro82'] as const
const OTHER_STAGES = ['building', 'between'] as const
type Stage = (typeof STAGES)[number]
type Theme = 'allye' | (typeof OTHER_THEMES)[number]

interface Size {
  width: number
  height: number
}
const DESK: Size = { width: 1440, height: 900 }
const TABLET: Size = { width: 768, height: 1024 }
const PHONE: Size = { width: 390, height: 844 }
const slug = ({ width, height }: Size) => `${width}x${height}`
const isDesk = (size: Size) => size.width >= 1024

/** What the stage reads in the Captain card, and the event of the same moment on the boards. */
const WORD: Record<Stage, string> = {
  planning: 'planning',
  building: 'building',
  between: 'between tasks',
  gates: 'final gates',
  finishing: 'finishing',
  pr: 'PR #18 open',
  ended: 'ended',
}

const MIN_TARGET = 44

/** Anything before the board day's events: the harness clock follows the frame's server time. */
const FIXED_NOW = Date.UTC(2026, 9, 29, 23, 0, 0)
const BOARD_DAY = Date.UTC(2026, 9, 29)
/** The question of the board's a3ff (dev/answer-scenes.ts): its `q` event, plus a few. */
const ASK_AT = BOARD_DAY + 64_235_000
const ARM_WAIT_MS = 800

const APP_ORIGIN = new URL(LIVE_CLARITY_BASE_URL).origin
const FLIGHT_LOG = 'section[data-flight-log]'
const LIST = '.live-tl-list'
const CAPTAIN = '[aria-label="Commander"]'
const JUMP = '[data-jump-pill]'
const FOLD = '[data-captain-fold]'
const SLOT = '[data-testid="answer-slot"]'
const NEEDS_ROW = 'li[data-kind="state"][data-state="waiting_input"]'

const isApiUrl = (url: URL) => /^\/(?:hq\/)?api(?:\/|$)/.test(url.pathname)
const isForeign = (url: URL) => /^https?:$/.test(url.protocol) && url.origin !== APP_ORIGIN

// ---------------------------------------------------------------------------
// Evidence

type Check = { name: string; ok: boolean; detail?: unknown; known?: { id: string; holds: boolean } }

/** One test's entry of the JSON summary: every check, passed or not, with what it saw. */
class Ledger {
  readonly checks: Check[] = []
  readonly shots: string[] = []
  constructor(readonly id: string) {}

  check(name: string, ok: boolean, detail?: unknown) {
    this.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) })
    expect.soft(ok, `${name}: ${JSON.stringify(detail) ?? ''}`).toBe(true)
  }

  /**
   * A finding already routed outside this slice: the same measurement as a check, kept in the
   * summary and not failing the run, and `holds` says when it stops being one.
   */
  known(id: string, name: string, holds: boolean, detail?: unknown) {
    this.checks.push({ name: `known ${id}: ${name}`, ok: true, known: { id, holds }, ...(detail === undefined ? {} : { detail }) })
  }

  /** A number the review asked for, with no pass or fail of its own. */
  note(name: string, detail: unknown) {
    this.checks.push({ name: `note: ${name}`, ok: true, detail })
  }

  write() {
    mkdirSync(ASSERTS, { recursive: true })
    writeFileSync(path.join(ASSERTS, `${this.id}.json`), `${JSON.stringify({ id: this.id, shots: this.shots, checks: this.checks }, null, 1)}\n`)
  }
}

/**
 * Where `el` is at this moment: the part a clipping ancestor and the viewport leave of it, and what a hit test finds there. A clip box is
 * only a box that clips: `overflow: clip` counts. The shell's fixed boxes leave the body with no height, so the walk stops under it.
 */
function onScreen(el: Element) {
  const r = el.getBoundingClientRect()
  const clip = { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
  // Nothing above a fixed box clips it, unless it is its containing block, which none of these is.
  for (let at = getComputedStyle(el).position === 'fixed' ? null : el.parentElement; at !== null && at !== document.body && at !== document.documentElement; at = getComputedStyle(at).position === 'fixed' ? null : at.parentElement) {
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
  return { inView: whole && hit !== null && (hit === el || el.contains(hit)), box: { top: r.top, bottom: r.bottom, left: r.left, right: r.right }, clip, shownH, hit: hit?.tagName ?? null }
}

/** A shot names what it is of: a shot of a page with that thing scrolled away fails here, whatever the DOM holds. */
async function shoot(page: Page, ledger: Ledger, folder: string, name: string, subject?: Locator) {
  if (subject !== undefined) {
    const seen = await subject.first().evaluate(onScreen)
    ledger.check(`${name}: its subject is on screen at the shot`, seen.inView, seen)
  }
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

interface OpenOptions {
  session?: '5a9b' | '91f2'
  stage: string
  theme?: Theme
  frame?: number
  /** The recording runs on the real clock. */
  fixed?: boolean
}

async function openScene(page: Page, size: Size, { session = '5a9b', stage, theme = 'allye', frame, fixed = true }: OpenOptions) {
  await page.setViewportSize(size)
  if (fixed) await page.clock.setFixedTime(FIXED_NOW)
  const params = new URLSearchParams({ clarity: session, stage, theme, view: 'tree', ...(frame === undefined ? {} : { frame: String(frame) }) })
  await page.goto(`live-demo.html?${params.toString()}`)
  await expect(page.locator(CAPTAIN)).toBeVisible()
  await fontsReady(page)
  await page.waitForTimeout(150)
}

interface DemoHandle {
  seek: (n: number, at?: number) => Promise<void>
  play: () => void
  pause: () => void
  frame: () => number
}
const handle = () => (window as unknown as { __liveDemo: DemoHandle }).__liveDemo
const demo = {
  seek: (page: Page, n: number, at?: number) => page.evaluate(`(${handle})().seek(${n}, ${at ?? 'undefined'})`),
  play: (page: Page) => page.evaluate(`(${handle})().play()`),
  pause: (page: Page) => page.evaluate(`(${handle})().pause()`),
}

// ---------------------------------------------------------------------------
// Geometry read in the page

/** The tree's boxes as they stand: the card, the list and the page. */
function pinState() {
  const box = (el: Element | null) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, w: r.width }
  }
  const card = document.querySelector<HTMLElement>('[aria-label="Commander"]')!
  const list = document.querySelector<HTMLElement>('.live-tl-list')!
  const main = document.querySelector<HTMLElement>('#main-content')!
  const section = document.querySelector<HTMLElement>('section[data-flight-log]')!
  const root = list.querySelector<HTMLElement>('li[data-kind="root"]')!
  return {
    card: box(card)!,
    list: box(list)!,
    main: box(main)!,
    section: box(section)!,
    root: box(root)!,
    listTop: list.scrollTop,
    listMax: list.scrollHeight - list.clientHeight,
    mainTop: main.scrollTop,
    mainMax: main.scrollHeight - main.clientHeight,
    ceilH: Math.ceil(card.getBoundingClientRect().height),
    heightVar: list.style.getPropertyValue('--ay-live-captain-h'),
  }
}
type PinState = ReturnType<typeof pinState>

/** An element's box against the card: fully below it, and on top at its centre. */
function belowCard(el: Element) {
  const card = document.querySelector('[aria-label="Commander"]')!.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  const cx = r.left + r.width / 2
  const cy = r.top + Math.min(r.height / 2, 10)
  const hit = document.elementFromPoint(cx, cy)
  return { top: r.top, bottom: r.bottom, cardBottom: card.bottom, below: r.top >= card.bottom - 0.5, onTop: hit !== null && (hit === el || el.contains(hit) || hit.contains(el)), hit: hit?.tagName ?? null, viewH: window.innerHeight }
}

const scrollMain = (page: Page, top: number) => page.locator('#main-content').evaluate((el, value) => {
  el.scrollTop = value
}, top)
const scrollList = (page: Page, top: number) => page.locator(LIST).evaluate((el, value) => {
  el.scrollTop = value
}, top)

/** Pauses follow by the one input that always does: a manual fold of a node (see `proof-4b`, the wheel on a first load does not). */
async function pauseFollow(page: Page) {
  await page.locator(`${LIST} button[data-node-head]`).first().click()
  await expect(page.locator(JUMP)).toBeVisible()
}

function checkPinned(ledger: Ledger, tag: string, s: PinState, scroller: 'list' | 'main') {
  const top = scroller === 'list' ? s.list.top : s.main.top
  ledger.check(`${tag}: the card stands at the top of what scrolls`, Math.abs(s.card.top - top) <= 1, { cardTop: s.card.top, scrollerTop: top, list: s.listTop, main: s.mainTop })
  ledger.check(`${tag}: the card is inside the viewport`, s.card.top >= 0 && s.card.bottom <= s.main.bottom, s.card)
}

// ---------------------------------------------------------------------------
// AC-48: the capture set

/** The word of the stage, and the card on screen at the shot. */
async function checkWord(ledger: Ledger, tag: string, subject: Locator, stage: Stage) {
  const text = (await subject.textContent()) ?? ''
  ledger.check(`${tag}: reads the stage`, text.includes(WORD[stage]), text.slice(0, 120))
}

async function captureTree(page: Page, ledger: Ledger, size: Size, stage: Stage, theme: Theme) {
  await openScene(page, size, { stage, theme })
  await checkWord(ledger, 'tree', page.locator(CAPTAIN), stage)
  await shoot(page, ledger, 'tree', `tree-${slug(size)}-${stage}-${theme}`, page.locator(CAPTAIN))
}

test.describe('tree', () => {
  for (const size of [DESK]) {
    for (const stage of STAGES) {
      const id = `tree-${slug(size)}-${stage}-allye`
      test(id, async ({ page }) => {
        const ledger = new Ledger(id)
        const guard = await guardPage(page)
        await captureTree(page, ledger, size, stage, 'allye')
        finish(ledger, guard)
      })
    }
  }
})

test.describe('tree phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const stage of STAGES) {
    const id = `tree-${slug(PHONE)}-${stage}-allye`
    test(id, async ({ page }) => {
      const ledger = new Ledger(id)
      const guard = await guardPage(page)
      await captureTree(page, ledger, PHONE, stage, 'allye')
      finish(ledger, guard)
    })
  }
})

test.describe('themes', () => {
  for (const theme of OTHER_THEMES) {
    for (const stage of OTHER_STAGES) {
      const id = `theme-${slug(DESK)}-${stage}-${theme}`
      test(id, async ({ page }) => {
        const ledger = new Ledger(id)
        const guard = await guardPage(page)
        await captureTree(page, ledger, DESK, stage, theme)
        finish(ledger, guard)
      })
    }
  }
})

test.describe('themes phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const theme of OTHER_THEMES) {
    for (const stage of OTHER_STAGES) {
      const id = `theme-${slug(PHONE)}-${stage}-${theme}`
      test(id, async ({ page }) => {
        const ledger = new Ledger(id)
        const guard = await guardPage(page)
        await captureTree(page, ledger, PHONE, stage, theme)
        finish(ledger, guard)
      })
    }
  }
})

// ---------------------------------------------------------------------------
// Proofs 1, 2, 3: sticky and the overflow of every ancestor (handoffs .16, 1-3)

/** Every box from the list up to `main`: overflow and position. */
function ancestors() {
  const list = document.querySelector<HTMLElement>('.live-tl-list')!
  const chain: { el: string; x: string; y: string; position: string }[] = []
  for (let at: HTMLElement | null = list; at !== null; at = at.parentElement) {
    const style = getComputedStyle(at)
    const name = at.id !== '' ? `#${at.id}` : (at.getAttribute('data-testid') ?? at.getAttribute('role') ?? at.tagName.toLowerCase())
    chain.push({ el: at === list ? 'list' : at.matches('section[data-flight-log]') ? 'flight-log' : name, x: style.overflowX, y: style.overflowY, position: style.position })
    if (at.id === 'main-content') break
  }
  return chain
}

/** The nearest box that makes the card stick: `clip` does not, anything else but `visible` does. */
function stickyScroller() {
  for (let at = document.querySelector('[aria-label="Commander"]')!.parentElement; at !== null; at = at.parentElement) {
    const { overflowY, overflowX } = getComputedStyle(at)
    const scrolls = (v: string) => v !== 'visible' && v !== 'clip'
    if (scrolls(overflowY) || scrolls(overflowX)) return at.id !== '' ? `#${at.id}` : at.classList.contains('live-tl-list') ? 'list' : at.tagName
  }
  return null
}

async function checkAncestors(page: Page, ledger: Ledger, tag: string, size: Size) {
  const chain = await page.evaluate(ancestors)
  const desk = isDesk(size)
  ledger.note(`${tag}: computed overflow`, chain)
  const of = (name: string) => chain.find((c) => c.el === name)
  ledger.check(`${tag}: main scrolls`, of('#main-content')?.y === 'auto', of('#main-content'))
  ledger.check(`${tag}: the flight log ${desk ? 'hides' : 'clips'}`, of('flight-log')?.y === (desk ? 'hidden' : 'clip'), of('flight-log'))
  ledger.check(`${tag}: the list ${desk ? 'scrolls itself' : 'stays visible'}`, of('list')?.y === (desk ? 'auto' : 'visible'), of('list'))
  const between = chain.filter((c) => c.el !== 'list' && c.el !== 'flight-log' && c.el !== '#main-content')
  ledger.check(`${tag}: nothing else between them clips or scrolls`, between.every((c) => c.x === 'visible' && c.y === 'visible'), between)
  const scroller = await page.evaluate(stickyScroller)
  ledger.check(`${tag}: the card sticks to ${desk ? 'the list' : 'main'}`, scroller === (desk ? 'list' : '#main-content'), scroller)
}

/** Hit tests along the card's row: no row of the tree answers anywhere over it. */
function bleed() {
  const pinned = document.querySelector('[aria-label="Commander"]')!
  const list = document.querySelector('.live-tl-list')!
  const r = pinned.getBoundingClientRect()
  const l = list.getBoundingClientRect()
  const under = Array.from(list.querySelectorAll('li[data-node-id]')).filter((n) => {
    const b = n.getBoundingClientRect()
    return b.top < r.bottom && b.bottom > r.top
  }).length
  const xs = [l.left + 4, r.left + 2, r.left + 30, r.left + 58, (r.left + r.right) / 2, r.right - 2]
  const ys = [r.top + 1, r.top + r.height / 2, r.bottom - 1]
  const rows: string[] = []
  for (const x of xs) {
    for (const y of ys) {
      const hit = document.elementFromPoint(x, y)
      if (hit?.closest('li[data-node-id]')) rows.push(`${Math.round(x)},${Math.round(y)}`)
    }
  }
  // What shows between the top of the list and the card, when the card does not reach the top.
  const above = r.top - l.top >= 2 ? document.elementFromPoint((r.left + r.right) / 2, (l.top + r.top) / 2) : null
  const style = getComputedStyle(pinned)
  return { under, rows, background: style.backgroundColor, gap: r.top - l.top, above: above?.closest('li[data-depth="1"], [data-kind="call"]')?.textContent?.slice(0, 40) ?? null }
}

test.describe('pin desktop', () => {
  test('proof-1-pin-desk', async ({ page }) => {
    const ledger = new Ledger('proof-1-pin-desk')
    const guard = await guardPage(page)
    await openScene(page, DESK, { session: '91f2', stage: 'crew' })
    await pauseFollow(page)
    const start = await page.evaluate(pinState)
    ledger.check('the tree is longer than the list box', start.listMax > 0, { max: start.listMax, list: start.list.h })
    await scrollList(page, Math.min(420, start.listMax))
    await page.waitForTimeout(120)
    const s = await page.evaluate(pinState)
    ledger.check('the list really scrolled', s.listTop > 0, s.listTop)
    checkPinned(ledger, 'scrolled', s, 'list')
    const seen = await page.locator(CAPTAIN).evaluate(onScreen)
    ledger.check('the card is whole on screen', seen.inView, seen)
    const under = await page.evaluate(bleed)
    ledger.check('rows pass under the card', under.under > 0, under)
    ledger.check('no row answers through the card, the gutter or the time column', under.rows.length === 0, under)
    ledger.check('the card stands on an opaque page background', /^rgb\(/.test(under.background), under.background)
    ledger.check('no row shows above the card', under.gap < 2 || under.above === null, under)
    await shoot(page, ledger, 'probes', 'proof-1-pin-desk', page.locator(CAPTAIN))
    finish(ledger, guard)
  })

  test('proof-3-overflow-desk', async ({ page }) => {
    const ledger = new Ledger('proof-3-overflow-desk')
    const guard = await guardPage(page)
    await openScene(page, DESK, { session: '91f2', stage: 'crew' })
    ledger.check('with tabs: the tabs show', (await page.getByRole('tablist', { name: 'Filter by task' }).count()) === 1)
    await checkAncestors(page, ledger, 'with tabs', DESK)
    await openScene(page, DESK, { stage: 'no-tabs' })
    ledger.check('no tabs: none show', (await page.getByRole('tablist', { name: 'Filter by task' }).count()) === 0)
    await checkAncestors(page, ledger, 'no tabs', DESK)
    const seen = await page.locator(CAPTAIN).evaluate(onScreen)
    ledger.check('no tabs: the card is whole on screen', seen.inView, seen)
    finish(ledger, guard)
  })
})

test.describe('pin phone', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('proof-2-pin-phone', async ({ page }) => {
    const ledger = new Ledger('proof-2-pin-phone')
    const guard = await guardPage(page)
    await openScene(page, PHONE, { session: '91f2', stage: 'crew' })
    const start = await page.evaluate(pinState)
    ledger.check('main is what scrolls', start.mainMax > 0 && start.listMax <= 0, { main: start.mainMax, list: start.listMax })
    await scrollMain(page, start.mainTop + start.card.top + 300)
    await page.waitForTimeout(120)
    const s = await page.evaluate(pinState)
    checkPinned(ledger, 'scrolled', s, 'main')
    ledger.check('the section went past the top: the card is not stuck to it', s.section.top < s.main.top - 1, { section: s.section.top, card: s.card.top })
    const seen = await page.locator(CAPTAIN).evaluate(onScreen)
    ledger.check('the card is whole on screen', seen.inView, seen)
    await shoot(page, ledger, 'probes', 'proof-2-pin-phone', page.locator(CAPTAIN))
    await scrollMain(page, s.mainMax)
    await page.waitForTimeout(120)
    const end = await page.evaluate(pinState)
    ledger.check('the card stays inside the root item to the end', end.card.bottom <= end.root.bottom + 0.5, { card: end.card, root: end.root, top: end.mainTop })
    ledger.note('at the end of the page', { cardTop: end.card.top, mainTop: end.main.top, rootBottom: end.root.bottom, sectionBottom: end.section.bottom })
    await shoot(page, ledger, 'probes', 'proof-2-pin-phone-end')
    finish(ledger, guard)
  })

  test('proof-3-overflow-phone', async ({ page }) => {
    const ledger = new Ledger('proof-3-overflow-phone')
    const guard = await guardPage(page)
    await openScene(page, PHONE, { session: '91f2', stage: 'crew' })
    ledger.check('with tabs: the tabs show', (await page.getByRole('tablist', { name: 'Filter by task' }).count()) === 1)
    await checkAncestors(page, ledger, 'with tabs', PHONE)
    await openScene(page, PHONE, { stage: 'no-tabs' })
    ledger.check('no tabs: none show', (await page.getByRole('tablist', { name: 'Filter by task' }).count()) === 0)
    await checkAncestors(page, ledger, 'no tabs', PHONE)
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 4: follow, pick and jump land below the card

async function followLanding(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { session: '91f2', stage: 'solo' })
  await expect(page.locator('[data-following]')).toBeVisible()
  // The list is taller than what the window leaves it under the page's header: the page is where the reader put it.
  await page.locator(LIST).scrollIntoViewIfNeeded()
  const before = await page.evaluate(pinState)
  await demo.seek(page, 300)
  await page.waitForTimeout(250)
  await expect(page.locator('[data-following]')).toBeVisible()
  const after = await page.evaluate(pinState)
  ledger.note('follow moved', { list: [before.listTop, after.listTop], main: [before.mainTop, after.mainTop] })
  const head = page.locator('.live-tl-list li[data-node-id][data-status="running"] [data-node-head]').last()
  const kept = await head.evaluate(belowCard)
  ledger.check('follow: the active node sits fully below the card', kept.below && kept.onTop, kept)
  const seen = await head.evaluate(onScreen)
  ledger.check('follow: and on screen', seen.inView, seen)
  await shoot(page, ledger, 'probes', `proof-4-follow-${slug(size)}`, head)

  const tablist = page.getByRole('tablist', { name: 'Filter by task' })
  // A pick up the list, past the card, then one down it.
  for (const key of ['DEM-117.1', 'DEM-117.17']) {
    const tab = tablist.getByRole('tab', { name: key, exact: true })
    await tab.focus()
    const from = await page.evaluate(pinState)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(250)
    const to = await page.evaluate(pinState)
    const moved = { list: [from.listTop, to.listTop], main: [from.mainTop, to.mainTop] }
    if (isDesk(size)) {
      ledger.check(`pick ${key}: the list moves`, to.listTop !== from.listTop, moved)
      ledger.check(`pick ${key}: main stays`, to.mainTop === from.mainTop, moved)
      const held = await tab.evaluate(onScreen)
      ledger.check(`pick ${key}: the tab keeping the keyboard stays on screen`, held.inView, held)
    } else {
      ledger.note(`pick ${key}: the page moves, the list has no scroll of its own`, moved)
    }
    const node = page.locator(`.live-tl-list li[data-node-id$="${key}"] [data-node-head]`)
    const landed = await node.evaluate(belowCard)
    ledger.check(`pick ${key}: lands fully below the card`, landed.below && landed.onTop, landed)
    const shown = await node.evaluate(onScreen)
    ledger.check(`pick ${key}: on screen`, shown.inView, shown)
    await shoot(page, ledger, 'probes', `proof-4-pick-${key}-${slug(size)}`, node)
  }

  await page.locator(JUMP).click()
  await page.waitForTimeout(250)
  await expect(page.locator('[data-following]')).toBeVisible()
  const jumped = await head.evaluate(belowCard)
  ledger.check('jump to active: the node sits fully below the card', jumped.below && jumped.onTop, jumped)
  const focused = await page.evaluate(() => document.activeElement?.hasAttribute('data-node-head') === true)
  ledger.check('jump to active: the keyboard is on its head', focused)
  await shoot(page, ledger, 'probes', `proof-4-jump-${slug(size)}`, head)
}

/** AC-22 of ALY-264: a reader's scroll stops following. The session's story loads after the view mounts, as it always does on a first open. */
async function wheelPauses(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { session: '91f2', stage: 'crew' })
  await page.locator(LIST).scrollIntoViewIfNeeded()
  const box = (await page.locator(LIST).boundingBox())!
  const before = await page.evaluate(pinState)
  await page.mouse.move(box.x + box.width / 2, Math.min(box.y + box.height / 2, size.height - 120))
  await page.mouse.wheel(0, 200)
  await page.waitForTimeout(300)
  const after = await page.evaluate(pinState)
  ledger.note('the scroll', { list: [before.listTop, after.listTop], main: [before.mainTop, after.mainTop] })
  ledger.check('the tree really moved', after.listTop !== before.listTop || after.mainTop !== before.mainTop)
  ledger.known('F-1', 'a wheel stops following on a first load', (await page.locator('[data-following]').count()) === 0, { following: await page.locator('[data-following]').count(), pill: await page.locator(JUMP).count() })
  ledger.known('F-1', 'and the jump pill shows', (await page.locator(JUMP).count()) === 1)
  await shoot(page, ledger, 'probes', `proof-4b-wheel-${slug(size)}`)
}

test.describe('landing desktop', () => {
  test('proof-4b-wheel-desk', async ({ page }) => {
    const ledger = new Ledger('proof-4b-wheel-desk')
    const guard = await guardPage(page)
    await wheelPauses(page, ledger, DESK)
    finish(ledger, guard)
  })


  test('proof-4-landing-desk', async ({ page }) => {
    const ledger = new Ledger('proof-4-landing-desk')
    const guard = await guardPage(page)
    await followLanding(page, ledger, DESK)
    finish(ledger, guard)
  })
})

test.describe('landing phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('proof-4b-wheel-phone', async ({ page }) => {
    const ledger = new Ledger('proof-4b-wheel-phone')
    const guard = await guardPage(page)
    await wheelPauses(page, ledger, PHONE)
    finish(ledger, guard)
  })

  test('proof-4-landing-phone', async ({ page }) => {
    const ledger = new Ledger('proof-4-landing-phone')
    const guard = await guardPage(page)
    await followLanding(page, ledger, PHONE)
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 5: the keyboard

/**
 * With the card pinned, the tabbable `select` matches and lies under the card; the next tabbable after it takes the focus with no
 * scroll, so one Shift+Tab is what brings it back. Returns its index among the tabbables, or null.
 */
function hideUnderCard(selector: string) {
  const list = document.querySelector<HTMLElement>('.live-tl-list')!
  const main = document.querySelector<HTMLElement>('#main-content')!
  const own = list.scrollHeight > list.clientHeight
  const scroller = own ? list : main
  const card = document.querySelector('[aria-label="Commander"]')!
  const all = Array.from(main.querySelectorAll<HTMLElement>('button, a[href], input, textarea')).filter((el) => el.getClientRects().length > 0 && !el.hasAttribute('disabled') && el.tabIndex >= 0 && !card.contains(el))
  const targets = all.filter((el) => list.contains(el) && el.matches(selector))
  const target = targets[Math.min(1, targets.length - 1)]
  if (target === undefined) return null
  // The target's own top under the middle of the card, the card pinned by the same scroll.
  for (let i = 0; i < 3; i += 1) {
    const c = card.getBoundingClientRect()
    scroller.scrollTop += target.getBoundingClientRect().top - (c.top + c.height / 2)
  }
  const index = all.indexOf(target)
  const next = all[index + 1]
  if (next === undefined) return null
  next.focus({ preventScroll: true })
  const r = target.getBoundingClientRect()
  const c = card.getBoundingClientRect()
  return { name: target.getAttribute('aria-label') ?? target.textContent?.slice(0, 30) ?? target.tagName, hidden: r.top < c.bottom, targetTop: r.top, cardBottom: c.bottom }
}

const focusBelowCard = () => {
  const active = document.activeElement
  if (active === null || active === document.body) return null
  const card = document.querySelector('[aria-label="Commander"]')!.getBoundingClientRect()
  const r = active.getBoundingClientRect()
  return { tag: active.tagName, name: (active.getAttribute('aria-label') ?? active.textContent ?? '').slice(0, 30), top: r.top, bottom: r.bottom, cardBottom: card.bottom, below: r.top >= card.bottom - 0.5, inside: r.bottom <= window.innerHeight }
}

async function keyboardCase(page: Page, ledger: Ledger, tag: string, selector: string) {
  const hidden = await page.evaluate(hideUnderCard, selector)
  ledger.check(`${tag}: the target is under the card before the key`, hidden?.hidden === true, hidden)
  await page.keyboard.press('Shift+Tab')
  await page.waitForTimeout(250)
  const landed = await page.evaluate(focusBelowCard)
  ledger.check(`${tag}: Shift+Tab leaves it visible below the card`, landed?.below === true && landed.inside, landed)
}

async function keyboardProof(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { session: '91f2', stage: 'crew' })
  await page.waitForTimeout(200)
  await keyboardCase(page, ledger, 'node head', 'button[data-node-head]')
  await shoot(page, ledger, 'probes', `proof-5-node-head-${slug(size)}`)
  // A key button sits in an open node's rows: the running node has them.
  ledger.note('key buttons in the list', await page.locator(`${LIST} [data-key-link]`).count())
  await keyboardCase(page, ledger, 'key button', '[data-key-link]')
  await shoot(page, ledger, 'probes', `proof-5-key-button-${slug(size)}`)

  // The answer input: the question of the a3ff board, the panel on the tree's needs-you row.
  await page.clock.setFixedTime(ASK_AT)
  await page.goto(`live-demo.html?${new URLSearchParams({ answer: 'question', theme: 'allye' }).toString()}`)
  await expect(page.locator(CAPTAIN)).toBeVisible()
  await fontsReady(page)
  const row = page.locator(`${NEEDS_ROW}:has(${SLOT}), ${NEEDS_ROW}:has(button:text-is("answer"))`).first()
  await row.scrollIntoViewIfNeeded()
  if (!isDesk(size)) {
    await row.getByRole('button', { name: 'answer', exact: true }).click()
    ledger.note('on the phone the panel is a sheet, which has no card over it', await page.locator('[role="dialog"]').count())
    await expect(page.locator(SLOT)).toBeVisible()
    await page.waitForTimeout(ARM_WAIT_MS)
    await shoot(page, ledger, 'probes', `proof-5-answer-input-${slug(size)}`, page.locator(`${SLOT} input`).first())
    return
  }
  await expect(page.locator(SLOT)).toBeVisible()
  await page.waitForTimeout(ARM_WAIT_MS)
  await keyboardCase(page, ledger, 'answer input', `${SLOT} input`)
  await shoot(page, ledger, 'probes', `proof-5-answer-input-${slug(size)}`)
}

/** Tab onto the fold of an ended card from the row before it: the number the review asked to record. */
async function foldTab(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { stage: 'ended' })
  const before = await page.evaluate(pinState)
  await page.getByRole('tablist', { name: 'Filter by task' }).getByRole('tab', { selected: true }).focus()
  let on = false
  for (let i = 0; i < 6 && !on; i += 1) {
    await page.keyboard.press('Tab')
    on = await page.evaluate(() => document.activeElement?.hasAttribute('data-captain-fold') === true)
  }
  await page.waitForTimeout(250)
  const after = await page.evaluate(pinState)
  ledger.check('Tab reaches the fold', on)
  ledger.note('Tab to the fold, did the list jump', { list: [before.listTop, after.listTop], main: [before.mainTop, after.mainTop], jumped: before.listTop !== after.listTop || before.mainTop !== after.mainTop })
  const seen = await page.locator(FOLD).evaluate(onScreen)
  ledger.check('the fold is on screen', seen.inView, seen)
}

test.describe('keyboard desktop', () => {
  test('proof-5-keyboard-desk', async ({ page }) => {
    const ledger = new Ledger('proof-5-keyboard-desk')
    const guard = await guardPage(page)
    await keyboardProof(page, ledger, DESK)
    await page.goto('about:blank')
    await foldTab(page, ledger, DESK)
    finish(ledger, guard)
  })
})

test.describe('keyboard phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('proof-5-keyboard-phone', async ({ page }) => {
    const ledger = new Ledger('proof-5-keyboard-phone')
    const guard = await guardPage(page)
    await keyboardProof(page, ledger, PHONE)
    await page.goto('about:blank')
    await foldTab(page, ledger, PHONE)
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 6: the ended card

async function endedCard(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { stage: 'ended' })
  await page.locator(FOLD).click()
  await expect(page.locator(`${FOLD}[aria-expanded="true"]`)).toBeVisible()
  await page.waitForTimeout(150)
  const list = page.locator('.live-captain-list')
  const open = await list.evaluate((el) => ({ h: el.clientHeight, sh: el.scrollHeight, overflow: getComputedStyle(el).overflowY, items: el.children.length }))
  ledger.check('the list has its own scroll', open.sh > open.h && open.overflow === 'auto', open)
  ledger.note('list height against the 240 cap', open)
  const before = await page.evaluate(pinState)
  await list.evaluate((el) => {
    el.scrollTop = 200
  })
  await page.waitForTimeout(120)
  const after = await page.evaluate(pinState)
  ledger.check('it scrolls on its own, the page stays', (await list.evaluate((el) => el.scrollTop)) > 0 && after.mainTop === before.mainTop && after.listTop === before.listTop, { before: before.mainTop, after: after.mainTop })
  await page.locator(CAPTAIN).scrollIntoViewIfNeeded()
  const fold = await page.locator(FOLD).evaluate(onScreen)
  ledger.check('the fold is reachable on screen', fold.inView, fold)
  const whole = await page.locator('[data-captain-card]').evaluate(onScreen)
  ledger.check('no clip cuts the card', whole.inView, whole)
  await shoot(page, ledger, 'probes', `proof-6-ended-card-${slug(size)}`, page.locator(FOLD))
}

test.describe('ended desktop', () => {
  test('proof-6-ended-desk', async ({ page }) => {
    const ledger = new Ledger('proof-6-ended-desk')
    const guard = await guardPage(page)
    await endedCard(page, ledger, DESK)
    finish(ledger, guard)
  })
})

test.describe('ended phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('proof-6-ended-phone', async ({ page }) => {
    const ledger = new Ledger('proof-6-ended-phone')
    const guard = await guardPage(page)
    await endedCard(page, ledger, PHONE)
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 7: a resize updates the height variable, with no scroll fight

test.describe('resize', () => {
  test('proof-7-resize', async ({ page }) => {
    const ledger = new Ledger('proof-7-resize')
    const guard = await guardPage(page)
    await openScene(page, DESK, { session: '91f2', stage: 'crew' })
    await pauseFollow(page)
    const wide = await page.evaluate(pinState)
    ledger.check('wide: the variable is the card, rounded up', wide.heightVar === `${wide.ceilH}px`, { heightVar: wide.heightVar, ceilH: wide.ceilH, rect: wide.card.h })
    // Narrower than the list's text wraps: the column gets narrow, and the phone's density does not apply until 760.
    await page.setViewportSize({ width: 1060, height: 900 })
    await page.waitForTimeout(250)
    const narrow = await page.evaluate(pinState)
    ledger.check('narrow: the variable is the card, rounded up', narrow.heightVar === `${narrow.ceilH}px`, { heightVar: narrow.heightVar, ceilH: narrow.ceilH, rect: narrow.card.h })
    ledger.note('heights', { wide: wide.card.h, narrow: narrow.card.h })
    const samples = await page.evaluate(async () => {
      const list = document.querySelector('.live-tl-list')!
      const main = document.querySelector('#main-content')!
      const out: [number, number][] = []
      for (let i = 0; i < 30; i += 1) {
        await new Promise(requestAnimationFrame)
        out.push([list.scrollTop, main.scrollTop])
      }
      return out
    })
    ledger.check('no scroll fight over 30 frames', new Set(samples.map((s) => s.join())).size === 1, samples.slice(0, 3))
    // Over the 760 of the phone's density the card changes height: the same element, so the same observer has to catch it.
    await page.setViewportSize({ width: 700, height: 900 })
    await page.waitForTimeout(250)
    const compact = await page.evaluate(pinState)
    ledger.check('at 700: the card changed height', compact.card.h !== narrow.card.h, { narrow: narrow.card.h, compact: compact.card.h })
    ledger.check('at 700: the variable is the card, rounded up', compact.heightVar === `${compact.ceilH}px`, { heightVar: compact.heightVar, ceilH: compact.ceilH, rect: compact.card.h })
    await page.setViewportSize(DESK)
    await page.waitForTimeout(250)
    await page.locator(LIST).scrollIntoViewIfNeeded()
    await scrollList(page, 300)
    await page.waitForTimeout(120)
    const back = await page.evaluate(pinState)
    ledger.check('back at 1440: the variable is the card, rounded up', back.heightVar === `${back.ceilH}px`, { heightVar: back.heightVar, ceilH: back.ceilH, rect: back.card.h })
    const seen = await page.locator(CAPTAIN).evaluate(onScreen)
    ledger.check('the card is on screen after the resize', seen.inView, seen)
    await shoot(page, ledger, 'probes', 'proof-7-resize', page.locator(CAPTAIN))
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 8: the jump to the captain, and proof 8b: the strip chip

async function jumpCase(page: Page, ledger: Ledger, tag: string, place: () => Promise<void>, keyboard: boolean) {
  await place()
  await page.waitForTimeout(150)
  const pill = page.locator(JUMP)
  await expect(pill).toHaveText(/↑ jump to Commander/)
  const reach = await pill.evaluate(onScreen)
  // The short window puts the section, and the pill in it, off screen on purpose.
  if (tag.includes('short window')) ledger.note(`${tag}: the pill before the jump`, reach)
  else ledger.known('F-10', `${tag}: the pill is on screen before the jump`, reach.inView, reach)
  if (keyboard) {
    await pill.focus()
    await page.keyboard.press('Enter')
  } else {
    await pill.evaluate((el) => (el as HTMLElement).click())
  }
  await page.waitForTimeout(100)
  const first = await page.evaluate(pinState)
  await page.waitForTimeout(350)
  const s = await page.evaluate(pinState)
  ledger.check(`${tag}: the card is in view at the top of the flight log`, s.card.top >= s.main.top - 0.5 && s.card.bottom <= s.main.bottom + 0.5, { card: s.card, main: s.main, section: s.section })
  const seen = await page.locator(CAPTAIN).evaluate(onScreen)
  ledger.check(`${tag}: and whole on screen`, seen.inView, seen)
  const focus = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement
    const style = getComputedStyle(active)
    return { card: active.getAttribute('aria-label') === 'Commander', visible: active.matches(':focus-visible'), outline: style.outlineStyle, ring: style.boxShadow }
  })
  ledger.check(`${tag}: the focus is on the card`, focus.card, focus)
  if (keyboard) ledger.check(`${tag}: focus ring after the keyboard`, focus.visible && (focus.outline !== 'none' || focus.ring !== 'none'), focus)
  ledger.check(`${tag}: no second scroll`, first.listTop === s.listTop && first.mainTop === s.mainTop, { first: [first.listTop, first.mainTop], then: [s.listTop, s.mainTop] })
  ledger.check(`${tag}: follow resumes`, (await page.locator('[data-following]').count()) === 1)
  const kept = await page.locator(`${LIST} li[data-node-id]:has(ul) [data-node-head]`).last().evaluate(belowCard)
  // The short window holds the card and little else: the node stays below it, and off screen.
  if (tag.includes('short window')) ledger.note(`${tag}: the kept node`, kept)
  else ledger.check(`${tag}: the kept node sits fully below the card`, kept.below && kept.onTop, kept)
}

async function jumpProof(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { session: '91f2', stage: 'solo' })
  const pause = () => pauseFollow(page)
  await jumpCase(
    page,
    ledger,
    'tree scrolled',
    async () => {
      await pause()
      const s = await page.evaluate(pinState)
      if (isDesk(size)) await scrollList(page, Math.min(500, s.listMax))
      else await scrollMain(page, s.mainMax - 40)
    },
    false,
  )
  await shoot(page, ledger, 'probes', `proof-8-jump-${slug(size)}`, page.locator(CAPTAIN))
  await jumpCase(
    page,
    ledger,
    isDesk(size) ? 'page scrolled so the section is off screen' : 'main well past the section',
    async () => {
      await pause()
      const s = await page.evaluate(pinState)
      await scrollMain(page, s.mainMax)
      if (isDesk(size)) await scrollList(page, s.listMax)
      const moved = await page.evaluate(pinState)
      ledger.note('the section before the jump', { section: moved.section, main: moved.main, offScreen: moved.section.bottom <= moved.main.top || moved.section.top >= moved.main.bottom })
    },
    true,
  )
  if (!isDesk(size)) return
  // 1440x900 cannot put the section off screen (the note above), so a short window does: the pill is off screen too, and only a click reaches it.
  await page.setViewportSize({ width: 1440, height: 380 })
  await jumpCase(
    page,
    ledger,
    'section below the fold of a short window',
    async () => {
      await pause()
      await scrollMain(page, 0)
      const moved = await page.evaluate(pinState)
      ledger.check('the section is off screen before the jump', moved.section.top >= moved.main.bottom, { section: moved.section, main: moved.main })
    },
    false,
  )
}

/** The chip of the selected strip card, in its card, and the mono line beside it. */
function stripChip() {
  const card = document.querySelector<HTMLElement>('[data-short-id="5a9b"]')!
  const chip = card.querySelector<HTMLElement>('[data-state="captain"]')
  const line = card.querySelector<HTMLElement>('[data-line]')!
  const box = card.getBoundingClientRect()
  const c = chip?.getBoundingClientRect()
  const glyph = chip?.querySelector('[aria-hidden]')?.getBoundingClientRect()
  const hit = c === undefined ? null : document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)
  return {
    chip: c === undefined ? null : { left: c.left, right: c.right, w: c.width, sw: chip?.scrollWidth, cw: chip?.clientWidth, text: chip?.textContent },
    card: { left: box.left, right: box.right, w: box.width },
    line: { sw: line.scrollWidth, cw: line.clientWidth, overflow: getComputedStyle(line).textOverflow, text: line.textContent },
    glyphW: glyph?.width ?? null,
    onTop: hit !== null && chip != null && chip.contains(hit),
    viewW: window.innerWidth,
  }
}

test.describe('jump desktop', () => {
  test('proof-8-jump-desk', async ({ page }) => {
    const ledger = new Ledger('proof-8-jump-desk')
    const guard = await guardPage(page)
    await jumpProof(page, ledger, DESK)
    finish(ledger, guard)
  })
})

test.describe('jump phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('proof-8-jump-phone', async ({ page }) => {
    const ledger = new Ledger('proof-8-jump-phone')
    const guard = await guardPage(page)
    await jumpProof(page, ledger, PHONE)
    finish(ledger, guard)
  })

  test('proof-8b-strip-chip', async ({ page }) => {
    const ledger = new Ledger('proof-8b-strip-chip')
    const guard = await guardPage(page)
    await openScene(page, PHONE, { stage: 'between' })
    const arrival = (await page.evaluate(stripChip)).card
    ledger.known('F-8', 'the selected card is on screen on arrival', arrival.right <= PHONE.width, arrival)
    await page.locator('[data-short-id="5a9b"]').scrollIntoViewIfNeeded()
    await page.waitForTimeout(150)
    const s = await page.evaluate(stripChip)
    ledger.check('the chip reads the stage', s.chip?.text?.includes('commander · between tasks') === true, s.chip)
    ledger.check('the whole chip is inside the card', s.chip !== null && s.chip.left >= s.card.left && s.chip.right <= s.card.right && s.chip.right <= s.viewW, s)
    ledger.check('nothing of the chip is cut', s.chip !== null && (s.chip.sw ?? 0) <= (s.chip.cw ?? 0), s.chip)
    ledger.check('the chip is on top on screen', s.onTop, s)
    ledger.check('the mono line ellipsizes', s.line.overflow === 'ellipsis' && s.line.sw > s.line.cw, s.line)
    ledger.known('F-8', 'the mono line keeps a readable width', s.line.cw >= 60, s.line)
    ledger.note('glyph width', s.glyphW)
    await shoot(page, ledger, 'probes', 'proof-8b-strip-chip', page.locator('[data-short-id="5a9b"]'))
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Proof 9: what jsdom cannot read (selectors, padding, the float and the 60% box)

function selectorParsed() {
  const found: string[] = []
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule && rule.selectorText.includes(':is(') && rule.selectorText.includes('data-captain-fold')) found.push(rule.selectorText)
      if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules)
    }
  }
  for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules)
  return found
}

function marginOf() {
  const list = document.querySelector<HTMLElement>('.live-tl-list')!
  const margin = (el: Element | null) => (el === null ? null : getComputedStyle(el).scrollMarginTop)
  return {
    heightVar: list.style.getPropertyValue('--ay-live-captain-h'),
    head: margin(list.querySelector('button[data-node-head]')),
    node: margin(list.querySelector('li[data-node-id]')),
    fold: margin(list.querySelector('[data-captain-fold]')),
    card: margin(list.querySelector('[aria-label="Commander"]')),
  }
}

test.describe('proof 9 desktop', () => {
  test('proof-9-selector-and-margin', async ({ page }) => {
    const ledger = new Ledger('proof-9-selector-and-margin')
    const guard = await guardPage(page)
    await openScene(page, DESK, { stage: 'ended' })
    const parsed = await page.evaluate(selectorParsed)
    ledger.check('the :is(...) selector parsed: the rule is in the sheet', parsed.length > 0, parsed)
    const m = await page.evaluate(marginOf)
    ledger.check('a node head and a node take the card height as margin', m.head === m.heightVar && m.node === m.heightVar && m.heightVar !== '', m)
    ledger.check('the fold and the card take none', m.fold === '0px' && m.card === '0px', m)
    const seen = await page.locator(CAPTAIN).evaluate(onScreen)
    ledger.check('the card is on screen', seen.inView, seen)
    finish(ledger, guard)
  })

  test('proof-9-starting-node-desk', async ({ page }) => {
    await startingNode(page, DESK)
  })
})

async function startingNode(page: Page, size: Size) {
  const id = `proof-9-starting-node-${slug(size)}`
  const ledger = new Ledger(id)
  const guard = await guardPage(page)
  await openScene(page, size, { stage: 'starting' })
  const head = page.locator(`${LIST} li[data-node-id$="DEM-129.2"] [data-node-head]`)
  const read = await head.evaluate((el) => {
    const style = getComputedStyle(el)
    return { opacity: style.opacity, border: style.borderTopStyle, text: el.textContent, rows: el.closest('li')?.querySelectorAll('ul li').length ?? 0 }
  })
  ledger.check('the node reads ▶ starting', read.text?.includes('▶ starting') === true, read)
  ledger.check('it is the 60% dashed box', read.opacity === '0.6' && read.border === 'dashed', read)
  ledger.check('it has no rows', read.rows === 0, read)
  await head.scrollIntoViewIfNeeded()
  await shoot(page, ledger, 'probes', id, head)
  finish(ledger, guard)
}

test.describe('proof 9 phone', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('proof-9-starting-node-phone', async ({ page }) => {
    await startingNode(page, PHONE)
  })

})

// ---------------------------------------------------------------------------
// The fleet row at its real width, the panel scrolling vertically (from ALY-284.14)

// ---------------------------------------------------------------------------
// The Finish node while finishing: what the captain does then is listed there

async function finishInView(page: Page, ledger: Ledger, size: Size) {
  await openScene(page, size, { stage: 'finishing' })
  await expect(page.locator('[data-following]')).toBeVisible()
  const head = page.locator('[data-finish-head]')
  if (isDesk(size)) {
    ledger.note('on arrival, before any scroll', await head.evaluate(onScreen))
    await page.locator(LIST).scrollIntoViewIfNeeded()
  }
  await page.waitForTimeout(200)
  const seen = await head.evaluate(onScreen)
  if (isDesk(size)) ledger.check('following, with the page scrolled to the list by this test, the Finish node is on screen', seen.inView, seen)
  else ledger.check('following, the Finish node is on screen', seen.inView, seen)
  await shoot(page, ledger, 'probes', `proof-12-finish-${slug(size)}`)
  if (isDesk(size)) return
  // The board's framing, which follow does not take: it keeps the Finish node and its list in view, not right below the card.
  await head.evaluate((el) => {
    const card = document.querySelector('[aria-label="Commander"]')!.getBoundingClientRect()
    document.querySelector('#main-content')!.scrollTop += el.getBoundingClientRect().top - card.bottom - 8
  })
  await page.waitForTimeout(150)
  await shoot(page, ledger, 'probes', `proof-12-finish-after-a-manual-scroll-${slug(size)}`, head)
}

test.describe('finish desktop', () => {
  test('proof-12-finish-desk', async ({ page }) => {
    const ledger = new Ledger('proof-12-finish-desk')
    const guard = await guardPage(page)
    await finishInView(page, ledger, DESK)
    finish(ledger, guard)
  })
})

test.describe('finish phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('proof-12-finish-phone', async ({ page }) => {
    const ledger = new Ledger('proof-12-finish-phone')
    const guard = await guardPage(page)
    await finishInView(page, ledger, PHONE)
    finish(ledger, guard)
  })
})

// ---------------------------------------------------------------------------
// Touch targets of at least 44 px on the phone (the ALY-267 capture failed 12)

/** Every control on top: its box, or the area a finger reaches around its centre, must span 44 px. */
function smallTargets(min: number) {
  const seen = document.querySelector('[data-testid="live-screen"]')!
  const controls = Array.from(seen.querySelectorAll<HTMLElement>('button, a[href], [role="tab"], [role="button"], input, select, textarea, summary'))
  const small: { name: string; kind: string; w: number; h: number }[] = []
  const kindOf = (el: Element) =>
    el.hasAttribute('data-key-link') ? 'key link' : el.closest('[aria-label="Filter by task"]') !== null ? 'filter tab' : el.hasAttribute('data-node-head') ? 'node row' : el.hasAttribute('data-jump-pill') ? 'jump pill' : 'other'
  // What the shell leaves on screen: under `main` is the tab bar, and a control behind it is out of a finger's reach until it scrolls in.
  const view = { w: window.innerWidth, h: document.querySelector('#main-content')!.getBoundingClientRect().bottom }
  for (const el of controls) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden') continue
    if (r.bottom <= 0 || r.top >= view.h || r.right <= 0 || r.left >= view.w) continue
    if (r.width >= min && r.height >= min) continue
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const reach = min / 2 - 0.5
    const inside = [[-reach, 0], [reach, 0], [0, -reach], [0, reach]].every(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + dx, cy + dy)
      return hit !== null && (hit === el || el.contains(hit))
    })
    if (!inside) small.push({ name: (el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 40), kind: kindOf(el), w: Math.round(r.width), h: Math.round(r.height) })
  }
  return { controls: controls.length, small }
}

/** Only the three kinds of the tree's older rows are F-9, by name: any other control under 44 px, fails here. */
const OLDER_KINDS = new Set(['key link', 'filter tab', 'node row'])

function checkTargets(ledger: Ledger, tag: string, { controls, small }: ReturnType<typeof smallTargets>) {
  const older = small.filter((t) => OLDER_KINDS.has(t.kind))
  const owed = small.filter((t) => !older.includes(t))
  ledger.check(`${tag}: touch targets of at least ${MIN_TARGET} px (${controls} controls)`, owed.length === 0, owed)
  ledger.known('F-9', `${tag}: the tree's older rows at ${MIN_TARGET} px`, older.length === 0, older)
}

test.describe('touch', () => {
  test.use({ hasTouch: true, isMobile: true })
  const cases: { id: string; size: Size; stage: Stage }[] = [
    { id: 'tree-building', size: PHONE, stage: 'building' },
    { id: 'tree-ended', size: PHONE, stage: 'ended' },
  ]
  for (const { id, size, stage } of cases) {
    const name = `proof-11-touch-${id}`
    test(name, async ({ page }) => {
      const ledger = new Ledger(name)
      const guard = await guardPage(page)
      await openScene(page, size, { stage })
      ledger.check('the pointer is coarse', await page.evaluate(() => matchMedia('(pointer: coarse)').matches))
      const first = await page.evaluate(smallTargets, MIN_TARGET)
      checkTargets(ledger, 'on arrival', first)
      await shoot(page, ledger, 'probes', name)
      if (stage === 'ended') {
        // Finish's own fold sits behind the tab bar on arrival, where a hit test finds the bar.
        const fold = page.locator('li[data-kind="finish"] button', { hasText: 'Commander actions' })
        await fold.scrollIntoViewIfNeeded()
        await page.waitForTimeout(150)
        const seen = await fold.evaluate(onScreen)
        ledger.check('the Finish fold is on screen', seen.inView, seen)
        checkTargets(ledger, 'at the Finish fold', await page.evaluate(smallTargets, MIN_TARGET))
        await shoot(page, ledger, 'probes', `${name}-finish-fold`, fold)
      }
      await pauseFollow(page)
      const pill = (await page.locator(JUMP).boundingBox())!
      const scan = await page.evaluate(smallTargets, MIN_TARGET)
      const short = scan.small.filter((t) => t.kind === 'jump pill')
      ledger.known('F-9', `the jump pill at ${MIN_TARGET} px`, short.length === 0, { pill, short })
      finish(ledger, guard)
    })
  }
})

// ---------------------------------------------------------------------------
// Recording: typing, popcorn and the collapse tween

// ---------------------------------------------------------------------------
// The summary: run it last, on its own

test('summary', () => {
  const files = readdirSync(ASSERTS).filter((name) => name.endsWith('.json'))
  const entries = files.map((name) => JSON.parse(readFileSync(path.join(ASSERTS, name), 'utf8')) as { id: string; shots: string[]; checks: Check[] })
  const failed = entries.flatMap((e) => e.checks.filter((c) => !c.ok).map((c) => ({ id: e.id, ...c })))
  const summary = {
    tests: entries.length,
    shots: entries.reduce((n, e) => n + e.shots.length, 0),
    checks: entries.reduce((n, e) => n + e.checks.length, 0),
    failed: failed.length,
    failures: failed,
    known: entries.flatMap((e) => e.checks.filter((c) => c.known !== undefined).map((c) => ({ id: e.id, ...c }))),
    entries,
  }
  writeFileSync(path.join(EVIDENCE, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`)
})
