import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { iso } from '../art/cruiser'
import { shipPalette } from '../art/palette'
import type { CrewSim } from '../model/crew-sim'
import type { CrewLook, Team, TeamMember } from '../model/teams'
import { headBox, type LabelRect } from '../scene/labels'
import { createScene, type Scene } from '../scene/scene'
import { viewOf, type SceneSize } from '../scene/view'
import { fakeCanvas } from './helpers/fake-canvas'

// ALY-325 AC-04: on a busy ship the hats stay in sight. The scene is the real one with its own crew; only the sizes of the names, which
// jsdom does not know, are given.

const h = vi.hoisted(() => ({ sims: [] as CrewSim[] }))
vi.mock('../model/crew-sim', async (importActual) => {
  const actual = await importActual<typeof import('../model/crew-sim')>()
  return {
    ...actual,
    createCrewSim: () => {
      const sim = actual.createCrewSim()
      h.sims.push(sim)
      return sim
    },
  }
})

const NOW = 1_800_000_000_000
const LOOKS: CrewLook[] = ['engineer', 'scout', 'inspector', 'shield', 'pathfinder', 'archivist', 'astronaut']
const DESKTOP: SceneSize = { w: 876, h: 818, dpr: 1, top: 148 }
const PHONE: SceneSize = { w: 390, h: 222, dpr: 2 }

const member = (look: CrewLook, i: number, over: Partial<TeamMember> = {}): TeamMember => ({
  agent: `a${i}`, look, face: i % 4, name: look === 'pathfinder' ? 'Pathfinder' : look, job: 'works', taskKey: null, state: 'running', startedAt: NOW, endedAt: null, line: null, ...over,
})
const team = (i: number, crew: TeamMember[], over: Partial<Team> = {}): Team => ({
  runId: `r${i}`, colour: i, letter: 'ABCDEF'[i]!, label: `r${i}`, leader: 'commander', leaderName: 'Commander', leaderFace: 0, state: 'working', needsYou: false, ended: false,
  startedAt: NOW - 60_000 + i, crew, progress: null, clarity: null, pr: null, ...over,
})
/** Six sessions with four people each, and the fourth needs the owner. */
const crowd = (over: (i: number, j: number) => Partial<TeamMember> = () => ({}), sessions = 6, crew = 4) =>
  Array.from({ length: sessions }, (_, i) => team(i, Array.from({ length: crew }, (_, j) => member(LOOKS[(i * 2 + j) % LOOKS.length]!, j, over(i, j))), i === 3 ? { needsYou: true } : {}))

let labels: HTMLElement
let scene: Scene
let frame: FrameRequestCallback | null
let clock: number

function open(size: SceneSize, teams: readonly Team[], selected: string | null = 'r0') {
  labels = document.createElement('div')
  scene = createScene({ canvas: document.createElement('canvas'), stars: document.createElement('canvas'), labels })!
  scene.setPalette(shipPalette('allye'))
  scene.resize(size)
  scene.setFocus({ highlight: null, selected, picked: null })
  scene.setTeams(teams, { place: true, nowMs: NOW })
}
const run = (ms: number, each: () => void = () => {}) => {
  for (const end = clock + ms; clock < end; ) {
    clock += 32
    const next = frame
    frame = null
    next?.(clock)
    each()
  }
}

interface Shown extends LabelRect {
  text: string
  badge: boolean
}
const shown = (): Shown[] =>
  [...labels.querySelectorAll<HTMLElement>('.live-ship-tag[data-shown="true"]')].map((el) => {
    const [left, top] = [...el.style.transform.matchAll(/-?\d+/g)].map(Number) as [number, number]
    return { text: el.textContent, badge: el.dataset.badge !== undefined, left, top, w: el.offsetWidth, h: el.offsetHeight }
  })
const people = () => h.sims.at(-1)!.actors()
const heads = (size: SceneSize) => people().map((actor) => headBox(iso(actor.x, actor.y), actor.look, viewOf(size, { zoom: 1, centre: null })))
const over = (a: LabelRect, b: LabelRect) => a.left < b.left + b.w && b.left < a.left + a.w && a.top < b.top + b.h && b.top < a.top + a.h
function expectClear(size: SceneSize) {
  const all = shown()
  const hats = heads(size)
  expect(all.filter((label) => hats.some((head) => over(label, head))).map((label) => label.text)).toEqual([])
  expect(all.filter((label, i) => all.slice(i + 1).some((other) => over(label, other))).map((label) => label.text)).toEqual([])
}
const named = () => shown().filter((label) => !label.badge).map((label) => label.text).sort()

beforeEach(() => {
  h.sims.length = 0
  frame = null
  clock = 0
  fakeCanvas()
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (next: FrameRequestCallback) => ((frame = next), 1))
  vi.stubGlobal('cancelAnimationFrame', () => (frame = null))
  // About what the font gives: 8 pixels a letter, 14 a line, and the frame.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function width(this: HTMLElement) {
    return Math.max(...[...this.children].map((line) => (line.textContent ?? '').length)) * 8 + (this.dataset.badge === undefined ? 16 : this.dataset.badge === 'large' ? 7 : 3)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function height(this: HTMLElement) {
    if (this.dataset.badge !== undefined) return this.dataset.badge === 'large' ? 18 : 13
    return [...this.children].filter((line) => line.textContent !== '').length * 14 + 9
  })
})
afterEach(() => {
  scene.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each([
  ['desktop', DESKTOP, 6, 3],
  ['phone', PHONE, 5, 3],
])('a busy ship on the %s', (_, size, sessions, crew) => {
  it('covers no head, and everybody has the letter of the team or the name', () => {
    open(size, crowd(undefined, sessions, crew))
    expect(people()).toHaveLength(sessions * (crew + 1))
    expectClear(size)
    const marked = shown()
    for (const team of 'ABCDEF'.slice(0, sessions)) expect(`${team} ${marked.filter(({ text }) => text[0] === team).length >= crew + 1}`).toBe(`${team} true`)
    expect(named().filter((text) => !text.startsWith('A ') && !text.startsWith('D '))).toEqual([])
    expect(named()).toContain('D Commanderneeds you')
    expect(named().filter((text) => text.startsWith('A ')).length).toBeGreaterThanOrEqual(size === DESKTOP ? crew + 1 : 2)
  })

  it('covers no head with 30 people either', () => {
    open(size, crowd())
    expect(people()).toHaveLength(30)
    expectClear(size)
    expect(shown().length).toBeGreaterThan(24)
  })

  it('covers no head while people come, report and go back', () => {
    open(size, crowd((i, j) => (j === 3 ? { state: 'returned', endedAt: NOW } : {})))
    scene.start()
    scene.setTeams(crowd(), { place: false, nowMs: NOW })
    run(4000, () => expectClear(size))
    scene.setTeams(crowd((i, j) => (j === 0 ? { state: 'returned', endedAt: NOW } : {})), { place: false, nowMs: NOW })
    run(26_000, () => expectClear(size))
  })

  it('writes out who is pointed at, until the pointer goes, and leaves the others as they were', () => {
    open(size, crowd(undefined, sessions, crew))
    const before = shown()
    expect(named()).not.toContain('F Commander')
    for (const { id } of people()) {
      scene.peek(id, 'mouse')
      expectClear(size)
      const { letter, word } = people().find((actor) => actor.id === id)!
      expect(named().some((text) => text.startsWith(`${letter} ${word}`))).toBe(true)
    }
    scene.peek(null, 'mouse')
    expect(shown()).toEqual(before)
  })

  it('keeps who is under the mouse while it stays there', () => {
    open(size, crowd(undefined, sessions, crew))
    for (let x = 0; x < size.w; x += 12) {
      for (let y = 0; y < size.h; y += 12) {
        const first = scene.hit(x, y)?.id ?? null
        if (first === null) continue
        scene.peek(first, 'mouse')
        expect(`${x} ${y} ${scene.hit(x, y)?.id}`).toBe(`${x} ${y} ${first}`)
        scene.peek(null, 'mouse')
      }
    }
  })
})

it('keeps every name while only a few are aboard', () => {
  open(DESKTOP, [team(0, [member('engineer', 0)]), team(1, [member('scout', 0), member('shield', 1)])], 'r0')
  expect(named()).toEqual(['A Commander', 'A engineer', 'B Commander', 'B scout', 'B shield'])
  expect(shown().some((label) => label.badge)).toBe(false)
  expectClear(DESKTOP)
})

it('puts every name back over its person once nobody walks', () => {
  const crew = [member('engineer', 0), member('scout', 1)]
  open(DESKTOP, [team(0, crew.slice(0, 1))])
  scene.start()
  scene.setTeams([team(0, crew)], { place: false, nowMs: NOW })
  run(20_000, () => expectClear(DESKTOP))
  const view = viewOf(DESKTOP, { zoom: 1, centre: null })
  const middles = people().map((actor) => Math.round(view.ox + iso(actor.x, actor.y)[0] * view.scale)).sort()
  expect(shown().map(({ left, w }) => left + w / 2).sort()).toEqual(middles)
})

it('gives the name back to the row with the keyboard when the mouse leaves', () => {
  open(DESKTOP, crowd())
  scene.peek('r5/', 'keyboard')
  scene.peek('r4/', 'mouse')
  expect(named()).toContain('E Commander')
  scene.peek(null, 'mouse')
  expect(named()).toContain('F Commander')
})

it('finds the person from the badge too', () => {
  open(DESKTOP, crowd())
  const badge = shown().find((label) => label.badge && label.text === 'F')!
  expect(scene.hit(badge.left + badge.w / 2, badge.top + badge.h / 2)?.runId).toBe('r5')
})
