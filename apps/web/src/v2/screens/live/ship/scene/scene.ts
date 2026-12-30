import { COMMAND_CAP_MS, commandElapsed } from '../../model/command-state'
import { commandDuration } from '../../model/timeline'
import type { Point } from '../art/brush'
import { iso } from '../art/cruiser'
import type { ShipPalette } from '../art/palette'
import { SHUTTLE_SIGN } from '../art/shuttle'
import { createCrewSim, type Actor, type SimUpdate } from '../model/crew-sim'
import { ROOMS, middleOf, type RoomId } from '../model/places'
import type { Team } from '../model/teams'
import { AT_HAND, headBox, hourglassBox, placeLabels, type LabelBox, type LabelRect } from './labels'
import { createPainter, paintStars } from './painter'
import { clampZoom, middle, toArt, viewOf, ZOOM_STEP, type SceneSize, type ShipView } from './view'

// The living ship outside React (ALY-325 AC-01, AC-03, AC-04, AC-12): it takes teams, a theme and a size, and runs its own frames. The
// host tells it what changed; no frame renders a component. While stopped it schedules nothing, and the way back puts everybody in place.

/** Time between two frames: with somebody on the way, and with everybody at work. */
const BUSY_MS = 32
const CALM_MS = 80
/** A step after a long frame does not jump further than this. */
const MAX_STEP_S = 0.25
/** The still picture of reduced motion stands at this moment. */
const STILL_T = 2
/** With more people in view than this, only the names that matter now are written out; the others are the letter of their team. */
const NAMED = { from: 1.1, large: 6, small: 3 } as const
const BADGE = 'badge:'
/** A pull request that was just opened: the flight of the shuttle, and how long its words stay. */
const FLIGHT_MS = 2600
const OPENED_MS = 10_000
/** How long the final time of a command stays over its member; the details keep it. */
const COMMAND_FINAL_MS = 10_000
/** At least this close when a room is asked for. */
const ROOM_ZOOM = 2.2
const HEAD = { default: 52, antenna: 60 } as const
/** A person on the art, for a click. */
const PERSON = { w: 26, h: 46 } as const

export interface SceneParts {
  canvas: HTMLCanvasElement
  stars: HTMLCanvasElement
  /** Holds the names; the scene owns what is in it. */
  labels: HTMLElement
}

export type PeekBy = 'mouse' | 'keyboard'

export interface SceneFocus {
  highlight: string | null
  /** The session of the open card: its team has its names. */
  selected: string | null
  /** An actor id. */
  picked: string | null
}

export interface Scene {
  /** False when there is nothing to draw with. */
  setPalette(palette: ShipPalette): boolean
  /** `known` are all sessions, also those not aboard. */
  setTeams(teams: readonly Team[], how: Omit<SimUpdate, 'front'>, known?: readonly Team[]): void
  setFocus(focus: SceneFocus): void
  /** Shows the whole name of who is pointed at; the mouse goes before the keyboard, and each ends its own. */
  peek(id: string | null, by: PeekBy): void
  setReduced(reduced: boolean): void
  /** The speed of a replay. */
  setRate(rate: number): void
  resize(size: SceneSize, taken?: readonly LabelRect[]): void
  zoomBy(direction: 1 | -1): void
  fit(): void
  panBy(dx: number, dy: number): void
  /** The live time of the data, once a second: the commands count against it. */
  setNow(nowMs: number): void
  /** Goes to a room, close enough to see it. */
  showRoom(room: RoomId): void
  /** Brings an actor into view. */
  show(id: string): void
  /** Who is at this point of the scene, names included. */
  hit(x: number, y: number): Actor | null
  settle(): void
  start(): void
  stop(): void
  destroy(): void
}

/** The fixed words under a name (BR-05). */
export function wordsOf(actor: Actor): string | null {
  switch (actor.doing) {
    case 'waiting':
      return 'needs you'
    case 'arriving':
      return 'on the way to work'
    case 'reporting':
      return 'going to report'
    case 'telling':
      return 'reporting'
    case 'going-back':
      return 'reported, going back'
    case 'resting':
      return 'done'
    default:
      return actor.job
  }
}

/** What its command shows at `now`: the time it runs, its final time for a moment, else nothing. */
export function commandWords(command: Actor['command'], now: number | null): string | null {
  if (command === null || now === null) return null
  if (command.state === 'ended') {
    const { ms } = commandElapsed(command, now)
    return ms !== null && command.endMs !== null && now - command.endMs < COMMAND_FINAL_MS ? `done ${commandDuration(ms)}` : null
  }
  const { ms, noEndReported } = commandElapsed(command, now)
  return noEndReported || ms === null || ms >= COMMAND_CAP_MS ? 'no end reported' : `wait ${commandDuration(ms)}`
}

interface Opened {
  pr: number
  colour: number
  letter: string
  /** Of the page's own clock. */
  at: number
}

interface Tag {
  el: HTMLElement
  name: HTMLElement
  words: HTMLElement
  key: string
  /** Where it stands now; null is hidden. */
  at: string | null
  w: number
  h: number
}

export function createScene({ canvas, stars, labels }: SceneParts): Scene | null {
  const painter = createPainter(canvas)
  if (painter === null) return null
  const sim = createCrewSim()
  const tags = new Map<string, Tag>()
  let boxes = new Map<string, LabelRect>()
  let slots = new Map<string, number>()
  let palette: ShipPalette | null = null
  let teams: readonly Team[] = []
  let focus: SceneFocus = { highlight: null, selected: null, picked: null }
  const pointedAt: Record<PeekBy, string | null> = { mouse: null, keyboard: null }
  let peeked: string | null = null
  /** Where the names stood before somebody was pointed at. */
  let before: Map<string, number> | null = null
  let size: SceneSize = { w: 0, h: 0, dpr: 1 }
  let taken: readonly LabelRect[] = []
  let zoom = 1
  let centre: Point | null = null
  let view: ShipView = viewOf(size, { zoom, centre })
  let reduced = false
  let rate = 1
  let running = false
  let raf = 0
  let last = 0
  let wasBusy = false
  let t = 0
  let nowMs: number | null = null
  const prs = new Map<string, number | null>()
  /** One after the other; a later one waits until the shuttle before it is gone. */
  let openings: Opened[] = []

  /** The one team the scene is about: in front, or alone aboard. */
  const only = () => teams.find((team) => team.runId === focus.highlight) ?? (teams.length === 1 ? teams[0] : undefined)
  /** The newest one that has started. */
  const current = () => openings.findLast((one) => one.at <= performance.now() && performance.now() - one.at < OPENED_MS)
  const waiting = () => openings.some((one) => one.at > performance.now())
  const flying = () => !reduced && openings.some((one) => performance.now() - one.at < FLIGHT_MS)

  /** The shuttle leaves when a session opens a pull request while the screen is on. The one team's is gone for good, else a next one stands ready. */
  function shuttle() {
    const opened = current()
    if (opened !== undefined) {
      const age = performance.now() - opened.at
      return !reduced && age < FLIGHT_MS ? { k: age / FLIGHT_MS, colour: opened.colour } : null
    }
    return only()?.pr == null ? { k: 0, colour: null } : null
  }

  function sign(): { text: string; colour: number } | null {
    const opened = current()
    if (opened !== undefined) return { text: `${opened.letter} PR #${opened.pr} opened`, colour: opened.colour }
    const team = only()
    return team === undefined || team.pr === null ? null : { text: `${team.letter} PR #${team.pr} opened`, colour: team.colour }
  }

  function notePullRequests(known: readonly Team[], place: boolean) {
    if (place) openings = []
    const present = new Set(known.map((team) => team.runId))
    for (const { runId, pr, colour, letter } of known) {
      if (!place && pr !== null && prs.get(runId) === null) openings.push({ pr, colour, letter, at: Math.max(performance.now(), (openings.at(-1)?.at ?? -Infinity) + FLIGHT_MS) })
      prs.set(runId, pr)
    }
    for (const id of [...prs.keys()]) if (!present.has(id)) prs.delete(id)
  }

  function tagOf(id: string): Tag {
    const held = tags.get(id)
    if (held !== undefined) return held
    const el = document.createElement('div')
    const name = document.createElement('span')
    const words = document.createElement('span')
    el.className = 'live-ship-tag'
    name.className = 'live-ship-tag-name font-ay-hud'
    words.className = 'live-ship-tag-words font-mono'
    el.append(name, words)
    labels.append(el)
    const tag = { el, name, words, key: '', at: null, w: 0, h: 0 }
    tags.set(id, tag)
    return tag
  }

  function write(id: string, name: string, words: string, colour: string, need: boolean): Tag {
    const tag = tagOf(id)
    const key = `${name}|${words}|${colour}|${need}|${view.scale >= NAMED.from}`
    if (tag.key !== key) {
      tag.key = key
      tag.name.textContent = name
      tag.words.textContent = words
      tag.words.hidden = words === ''
      tag.el.dataset.need = String(need)
      if (id.startsWith(BADGE)) tag.el.dataset.badge = view.scale >= NAMED.from ? 'large' : 'small'
      tag.el.style.setProperty('--ship-team', colour)
      tag.w = tag.el.offsetWidth
      tag.h = tag.el.offsetHeight
    }
    return tag
  }

  /** Who has the whole name; null is only the letter of the team. */
  function rankOf(actor: Actor, crowded: boolean): number | null {
    if (actor.doing === 'waiting') return 0
    if (focus.picked === actor.id || peeked === actor.id) return 1
    if ((focus.highlight ?? focus.selected) === actor.runId) return actor.agent === null ? 2 : 3
    if (crowded || focus.highlight !== null) return null
    return actor.agent === null ? 4 : 5
  }

  function drawLabels() {
    if (palette === null) return
    const age = new Map(teams.map((team) => [team.runId, team.startedAt]))
    const shown = focus.highlight ?? focus.selected
    const wanted: LabelBox[] = []
    const feet = new Map(sim.actors().map((actor) => [actor.id, iso(actor.x, actor.y)]))
    const heads = sim.actors().map((actor) => headBox(feet.get(actor.id)!, actor.look, view))
    const inView = heads.filter(({ left, top, w, h }) => left + w > 0 && left < size.w && top + h > 0 && top < size.h).length
    const crowded = inView > (view.scale >= NAMED.from ? NAMED.large : NAMED.small)
    const actors = sim.actors().filter((actor) => actor.doing !== 'leaving').sort((a, b) => (age.get(a.runId) ?? 0) - (age.get(b.runId) ?? 0))
    for (const actor of actors) {
      const rank = rankOf(actor, crowded)
      if (rank === null) continue
      const need = actor.doing === 'waiting'
      const command = actor.doing === 'working' && (focus.picked === actor.id || only()?.runId === actor.runId) ? commandWords(actor.command, nowMs) : null
      const words = command ?? (need || focus.picked === actor.id ? (wordsOf(actor) ?? '') : '')
      const tag = write(actor.id, `${actor.letter} ${actor.word}`, words, need ? palette.warn : palette.teams[actor.colour].text, need)
      const [ax, ay] = feet.get(actor.id)!
      const head = actor.look === 'scout' || focus.picked === actor.id ? HEAD.antenna : HEAD.default
      wanted.push({ id: actor.id, rank, must: rank < 2, x: view.ox + ax * view.scale, y: view.oy + (ay - head) * view.scale, w: tag.w, h: tag.h })
    }
    for (const [room, n] of sim.more()) {
      const id = `more:${room}`
      const tag = write(id, `+${n}`, '', palette.hull[6], false)
      const [ax, ay] = iso(...ROOMS[room as RoomId].more)
      wanted.push({ id, rank: 2, must: false, x: view.ox + ax * view.scale, y: view.oy + ay * view.scale, w: tag.w, h: tag.h })
    }
    const board = sign()
    if (board !== null) {
      const tag = write('pr', board.text, '', palette.teams[board.colour].text, false)
      wanted.push({ id: 'pr', rank: 1, must: false, x: view.ox + SHUTTLE_SIGN[0] * view.scale, y: view.oy + SHUTTLE_SIGN[1] * view.scale, w: tag.w, h: tag.h })
    }
    const letter = (actor: Actor): LabelBox => {
      const tag = write(BADGE + actor.id, actor.letter, '', palette!.teams[actor.colour].text, false)
      const [ax, ay] = feet.get(actor.id)!
      return { id: BADGE + actor.id, rank: actor.runId === shown ? 0 : 1, must: false, x: view.ox + ax * view.scale, y: view.oy + ay * view.scale, w: tag.w, h: tag.h, badge: view.scale }
    }
    const glasses = actors.filter((actor) => actor.command?.state === 'running' && actor.doing === 'working').map((actor) => hourglassBox(feet.get(actor.id)!, view))
    let covered = [...taken, ...heads, ...glasses]
    const place = (some: readonly LabelBox[]) => {
      const found = placeLabels(some, { ...size, taken: covered }, slots)
      covered = [...covered, ...found.map(({ id, left, top }) => ({ left, top, w: tagOf(id).w, h: tagOf(id).h }))]
      return found
    }
    // Who is pointed at by the letter keeps it where it is: the mouse can be on it. Then the names, and the letter for who got none, or one further off.
    const pointed = place(actors.filter(({ id }) => peeked === id && before?.has(BADGE + id)).map(letter))
    const names = place(wanted)
    const known = new Set([...pointed.map(({ id }) => id.slice(BADGE.length)), ...names.flatMap(({ id, slot }) => (slot < AT_HAND ? [id] : []))])
    const placed = [...pointed, ...names, ...place(actors.filter(({ id }) => !known.has(id)).map(letter))]
    slots = new Map(placed.map(({ id, slot }) => [id, slot]))
    boxes = new Map()
    for (const { id, left, top } of placed) {
      const tag = tagOf(id)
      boxes.set(id, { left, top, w: tag.w, h: tag.h })
      const at = `translate(${left}px, ${top}px)`
      if (tag.at === at) continue
      if (tag.at === null) tag.el.dataset.shown = 'true'
      tag.at = at
      tag.el.style.transform = at
    }
    const alive = new Set([...sim.actors().flatMap(({ id }) => [id, BADGE + id]), ...[...sim.more().keys()].map((room) => `more:${room}`), ...(board === null ? [] : ['pr'])])
    for (const [id, tag] of tags) {
      if (!alive.has(id)) {
        tag.el.remove()
        tags.delete(id)
      } else if (tag.at !== null && !boxes.has(id)) {
        tag.at = null
        tag.el.dataset.shown = 'false'
      }
    }
  }

  /** The names look for their places anew. */
  function restart() {
    slots = new Map()
    before = null
  }

  function draw() {
    painter?.paint({ actors: sim.actors(), t: reduced ? STILL_T : t, still: reduced, ...focus, shuttle: shuttle() })
  }

  function look() {
    view = viewOf(size, { zoom, centre })
    canvas.style.width = `${canvas.width * view.scale}px`
    canvas.style.height = `${canvas.height * view.scale}px`
    canvas.style.transform = `translate(${view.ox}px, ${view.oy}px)`
  }

  /** What the host changed shows at once, also while no frame runs. */
  function refresh() {
    draw()
    drawLabels()
  }

  function frame(now: number) {
    if (!running) return
    raf = requestAnimationFrame(frame)
    const busy = sim.busy() || flying()
    if (now - last < (busy ? BUSY_MS : CALM_MS) - 2) return
    const seconds = Math.min(MAX_STEP_S, (now - last) / 1000)
    last = now
    t += seconds
    const from = import.meta.env.DEV ? performance.now() : 0
    sim.step(seconds * rate)
    draw()
    // Once everybody stands again, the names go back to their nearest places.
    if (wasBusy && !busy) restart()
    if (busy || wasBusy || waiting()) drawLabels()
    wasBusy = busy
    if (import.meta.env.DEV) {
      canvas.dataset.frames = String(Number(canvas.dataset.frames ?? 0) + 1)
      canvas.dataset.cost = String(Number(canvas.dataset.cost ?? 0) + performance.now() - from)
    }
  }

  function stop() {
    running = false
    cancelAnimationFrame(raf)
  }

  function start() {
    if (running || reduced) return
    running = true
    last = performance.now()
    raf = requestAnimationFrame(frame)
  }

  // The names are measured once per text: again when their font arrives.
  let gone = false
  void document.fonts?.ready.then(() => {
    if (gone) return
    for (const tag of tags.values()) tag.key = ''
    drawLabels()
  })

  /** The wanted state of the loop, kept over a change of the motion setting. */
  let wanted = false

  return {
    setPalette(next) {
      palette = next
      const ok = painter.setPalette(next)
      if (size.w > 0) paintStars(stars, size.w, size.h, next)
      refresh()
      return ok
    },
    setTeams(next, how, known = next) {
      teams = next
      nowMs = how.nowMs ?? nowMs
      notePullRequests(known, how.place)
      sim.update(next, { ...how, place: how.place || reduced, front: focus.highlight })
      refresh()
    },
    setFocus(next) {
      const front = next.highlight !== focus.highlight
      focus = next
      // Nothing happened in a session: who gets a place now is simply there.
      if (front) sim.update(teams, { place: reduced, nowMs: Infinity, front: next.highlight })
      refresh()
    },
    peek(id, by) {
      pointedAt[by] = id
      const next = pointedAt.mouse ?? pointedAt.keyboard
      if (next === peeked) return
      if (peeked === null) before = slots
      peeked = next
      if (next === null) {
        slots = before ?? slots
        before = null
      }
      drawLabels()
    },
    setReduced(next) {
      if (next === reduced) return
      reduced = next
      if (reduced) {
        stop()
        sim.settle()
        restart()
        refresh()
      } else if (wanted) start()
    },
    setRate(next) {
      rate = next
    },
    resize(next, controls = []) {
      size = next
      taken = controls
      look()
      if (palette !== null) paintStars(stars, size.w, size.h, palette)
      refresh()
    },
    zoomBy(direction) {
      const from = view.scale
      // The pixels stay whole, so a small step can change nothing: go on until one does.
      for (let i = 0; i < 6 && view.scale === from; i += 1) {
        const next = clampZoom(zoom * (direction === 1 ? ZOOM_STEP : 1 / ZOOM_STEP))
        if (next === zoom) break
        if (centre === null && next > 1) centre = toArt(view, ...middle(size))
        zoom = next
        look()
      }
      if (zoom === 1) centre = null
      look()
      drawLabels()
    },
    fit() {
      zoom = 1
      centre = null
      look()
      drawLabels()
    },
    panBy(dx, dy) {
      const next = { ...view, ox: view.ox + dx, oy: view.oy + dy }
      centre = toArt(next, ...middle(size))
      look()
      centre = toArt(view, ...middle(size))
      drawLabels()
    },
    setNow(next) {
      const signed = openings.length > 0
      nowMs = next
      openings = openings.filter((one) => performance.now() - one.at < OPENED_MS)
      if (signed || sim.actors().some((actor) => actor.command !== null)) refresh()
    },
    showRoom(room) {
      zoom = Math.max(zoom, ROOM_ZOOM)
      const [x, y] = iso(...middleOf(room))
      centre = [x, y - PERSON.h / 2]
      look()
      drawLabels()
    },
    show(id) {
      const actor = sim.actors().find((one) => one.id === id)
      if (actor === undefined || zoom === 1) return
      const [x, y] = iso(actor.x, actor.y)
      centre = [x, y - PERSON.h / 2]
      look()
      drawLabels()
    },
    hit(x, y) {
      const actors = sim.actors()
      for (const [id, box] of boxes) {
        if (x < box.left || x > box.left + box.w || y < box.top || y > box.top + box.h) continue
        const actor = actors.find((one) => one.id === id || BADGE + one.id === id)
        if (actor !== undefined) return actor
      }
      const [ax, ay] = toArt(view, x, y)
      const front = [...actors].sort((a, b) => b.x + b.y - a.x - a.y)
      return (
        front.find((actor) => {
          const [px, py] = iso(actor.x, actor.y)
          return Math.abs(ax - px) <= PERSON.w / 2 && ay <= py + 6 && ay >= py - PERSON.h
        }) ?? null
      )
    },
    settle() {
      sim.settle()
      restart()
      refresh()
    },
    start() {
      wanted = true
      start()
    },
    stop() {
      wanted = false
      stop()
    },
    destroy() {
      gone = true
      stop()
      labels.replaceChildren()
      tags.clear()
    },
  }
}
