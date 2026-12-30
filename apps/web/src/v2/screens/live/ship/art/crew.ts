import { OUTLINE, createBrush, createCanvas, darker, lighter } from './brush'
import type { ShipPalette } from './palette'
import type { CrewLook } from '../model/teams'

// The astronauts of the ship (ALY-325 BR-02, BR-03): the hat's shape is the job, its colour the team. One sprite per role, team,
// face, pose and frame, drawn once and kept until the theme changes.

export type CrewPose = 'idle' | 'work' | 'walk' | 'call' | 'cheer'

export const SPRITE_W = 48
export const SPRITE_H = 62
/** Where the feet stand inside the sprite. */
export const FEET = { x: 24, y: 50 } as const

const SUITS: Record<CrewLook, string> = {
  commander: '#33488f',
  pathfinder: '#3f7fa6',
  engineer: '#8d6a52',
  inspector: '#67588f',
  shield: '#5672a3',
  archivist: '#8a7350',
  scout: '#4b8763',
  astronaut: '#5d6b7a',
}
const SKINS = ['#ffd0a8', '#c98a5c', '#8a5636', '#f0b88c']
const HAIRS = ['#4a2c20', '#d9a441', '#241a16', '#a4502c']
/** How high the right hand is while working, per frame. */
const REACH: Record<CrewLook, readonly number[]> = {
  engineer: [0, 3, 7, 3],
  inspector: [0, 1, 2, 1],
  pathfinder: [1, 1, 2, 2],
  shield: [0, 0, 1, 1],
  scout: [2, 3, 4, 3],
  archivist: [0, 0, 0, 0],
  commander: [0, 4, 6, 4],
  astronaut: [0, 2, 3, 2],
}

const BLACK = '#0b1016'
const WHITE = '#f4f7f4'
const BRASS = '#ffcd55'
const BRASS_DARK = '#c98f2a'
const STEEL = '#9fb2c2'
const STEEL_LIGHT = '#dbe6ee'
const STEEL_DARK = '#5d7184'

/** The drawing's own origin inside the sprite: hats and raised hands reach over it. */
const ORIGIN = { x: 11, y: 15 } as const

/** Pixels of one sprite, later ones over earlier ones, so the outline can follow the final shape. */
class Pixels {
  readonly cells: (string | undefined)[] = new Array(SPRITE_W * SPRITE_H)
  offset = 0

  private fill(x: number, y: number, w: number, h: number, c: string | undefined) {
    for (let j = 0; j < h; j += 1) for (let i = 0; i < w; i += 1) this.cells[(ORIGIN.y + y + j + this.offset) * SPRITE_W + ORIGIN.x + x + i] = c
  }

  set(x: number, y: number, w: number, h: number, c: string) {
    this.fill(x, y, w, h, c)
  }

  clear(x: number, y: number, w = 1, h = 1) {
    this.fill(x, y, w, h, undefined)
  }
}

interface Drawing {
  p: Pixels
  look: CrewLook
  /** Frame 0 to 3. */
  f: number
  working: boolean
  /** A hand is in the air, so no tool is held. */
  armsUp: boolean
  /** How far the tool is lifted. */
  lift: number
  arm: number
  cap: { main: string; dark: string; light: string }
  accent: string
}

function drawHat({ p, look, f, working, armsUp, lift, arm, cap: { main, dark, light }, accent }: Drawing) {
  switch (look) {
    case 'commander':
      p.set(3, 0, 20, 4, main)
      p.set(5, -2, 16, 2, main)
      p.set(6, -2, 7, 1, light)
      p.set(20, 0, 3, 4, dark)
      p.set(5, 4, 16, 2, BRASS)
      p.set(5, 5, 16, 1, BRASS_DARK)
      p.set(5, 6, 16, 1, BLACK)
      p.set(11, -1, 4, 4, BRASS)
      p.set(12, 0, 2, 2, WHITE)
      p.set(5, 19, 4, 1, BRASS)
      p.set(17, 19, 4, 1, BRASS)
      return
    case 'pathfinder':
      p.set(5, 2, 16, 5, main)
      p.set(7, 0, 12, 2, main)
      p.set(8, 0, 5, 1, light)
      p.set(19, 2, 2, 5, dark)
      p.set(12, -2, 2, 2, light)
      p.set(5, 6, 16, 1, BLACK)
      for (const x of [6, 14]) {
        p.set(x, 4, 6, 5, BRASS_DARK)
        p.set(x + 1, 5, 4, 3, '#9ff3ff')
        p.set(x + 1, 5, 2, 1, WHITE)
      }
      p.set(8, 18, 10, 2, main)
      p.set(8, 19, 10, 1, dark)
      if (armsUp) return
      p.set(15, 22 - lift, 10, 7, '#0b2740')
      p.set(16, 23 - lift, 8, 5, '#1f6f8f')
      p.set(17 + f, 24 - lift, 2, 1, BRASS)
      p.set(21, 26 - lift, 2, 1, accent)
      p.set(18 + ((f * 3) % 5), 25 - lift, 1, 1, WHITE)
      return
    case 'engineer':
      p.set(5, 2, 16, 5, main)
      p.set(7, 0, 12, 2, main)
      p.set(7, 1, 4, 2, light)
      p.set(18, 2, 3, 4, dark)
      p.set(3, 7, 20, 1, dark)
      p.set(3, 6, 20, 1, main)
      p.set(12, -1, 2, 5, light)
      p.set(10, 3, 6, 3, STEEL_DARK)
      p.set(11, 3, 4, 2, WHITE)
      p.set(7, 26, 3, 3, '#7a4a26')
      if (armsUp) return
      p.set(20, 17 - arm, 2, 10, STEEL_LIGHT)
      p.set(21, 17 - arm, 1, 10, STEEL_DARK)
      p.set(18, 14 - arm, 2, 4, STEEL_LIGHT)
      p.set(22, 14 - arm, 2, 4, STEEL_LIGHT)
      p.set(19, 17 - arm, 4, 2, STEEL)
      if (!working || f !== 0) return
      p.set(24, 25, 1, 1, BRASS)
      p.set(26, 23, 1, 1, '#fff3b0')
      p.set(25, 28, 1, 1, BRASS)
      p.set(27, 27, 1, 1, '#ff9f45')
      return
    case 'inspector': {
      p.set(2, 5, 22, 2, main)
      p.set(2, 6, 22, 1, dark)
      p.set(7, 0, 12, 5, main)
      p.set(8, -1, 4, 1, main)
      p.set(14, -1, 4, 1, main)
      p.set(8, 0, 4, 1, light)
      p.set(17, 0, 2, 4, dark)
      p.set(7, 3, 12, 2, BLACK)
      p.set(7, 19, 12, 1, main)
      if (armsUp) return
      const swing = working ? [0, -1, -2, -1][f]! : 0
      p.set(20 + swing, 24 - lift, 2, 5, '#7a4a26')
      p.set(18 + swing, 17 - lift, 6, 7, BRASS)
      p.set(19 + swing, 18 - lift, 4, 5, '#bfefff')
      p.set(19 + swing + (f % 3), 18 - lift, 1, 3, WHITE)
      return
    }
    case 'shield': {
      p.set(5, 2, 16, 6, main)
      p.set(7, 0, 12, 2, main)
      p.set(7, 1, 5, 2, light)
      p.set(19, 2, 2, 6, dark)
      p.set(5, 8, 16, 1, dark)
      p.set(12, -4, 2, 7, WHITE)
      p.set(11, -3, 1, 4, STEEL)
      p.set(4, 8, 3, 7, main)
      p.set(19, 8, 3, 7, dark)
      p.set(18, 19, 4, 3, STEEL)
      const y = working ? [0, -1, -2, -1][f]! : 0
      p.set(-1, 19 + y, 10, 8, working && f === 2 ? WHITE : dark)
      p.set(0, 27 + y, 8, 2, dark)
      p.set(2, 29 + y, 4, 2, dark)
      p.set(0, 20 + y, 8, 6, main)
      p.set(1, 26 + y, 6, 2, main)
      p.set(3, 28 + y, 2, 1, main)
      p.set(3, 21 + y, 2, 6, WHITE)
      p.set(1, 23 + y, 6, 2, WHITE)
      return
    }
    case 'archivist':
      p.set(5, 1, 16, 5, main)
      p.set(7, 0, 12, 1, main)
      p.set(9, -1, 8, 1, main)
      p.set(8, 0, 5, 1, light)
      p.set(3, 4, 4, 12, main)
      p.set(19, 4, 4, 12, dark)
      p.set(7, 5, 12, 1, dark)
      p.set(5, 16, 3, 3, main)
      p.set(18, 16, 3, 3, dark)
      for (const x of [7, 14]) {
        p.set(x, 9, 5, 1, BRASS)
        p.set(x, 14, 5, 1, BRASS)
      }
      p.set(12, 11, 2, 1, BRASS)
      if (armsUp) return
      p.set(7, 21, 12, 7, '#c0405a')
      p.set(8, 21, 4, 5, WHITE)
      p.set(14, 21, 4, 5, '#d9e0d6')
      p.set(12, 21, 2, 6, '#8f2c42')
      for (const x of [9, 15]) for (const y of [22, 24]) p.set(x, y, 2, 1, STEEL)
      if (working && f === 1) p.set(14, 18, 2, 7, WHITE)
      if (working && f === 2) p.set(11, 18, 2, 7, WHITE)
      p.set(5, 24, 3, 3, WHITE)
      p.set(18, 24, 3, 3, WHITE)
      return
    case 'scout':
      p.set(5, 2, 16, 5, main)
      p.set(7, 0, 12, 2, main)
      p.set(8, 1, 4, 1, light)
      p.set(19, 2, 2, 5, dark)
      p.set(3, 7, 4, 7, main)
      p.set(19, 7, 4, 7, dark)
      p.set(4, 9, 2, 3, WHITE)
      p.set(20, 9, 2, 3, STEEL)
      p.set(5, 6, 16, 1, dark)
      p.set(20, -5, 1, 7, STEEL)
      p.set(19, -7, 3, 3, f % 2 ? accent : lighter(accent, 0.7))
      p.set(7, 17, 12, 2, main)
      if (armsUp) return
      p.set(17, 24 - lift, 7, 5, '#26313c')
      p.set(18, 25 - lift, 4, 2, accent)
      p.set(18 + f, 25 - lift, 1, 2, WHITE)
      return
    case 'astronaut':
      // No hat: a headband and a scarf in the team's colour.
      p.set(5, 5, 16, 2, main)
      p.set(5, 6, 16, 1, dark)
      p.set(7, 18, 12, 2, main)
      p.set(7, 19, 12, 1, dark)
  }
}

const LEGS = [[0, -2], [0, 0], [-2, 0], [0, 0]] as const

function drawSprite(look: CrewLook, main: string, accent: string, face: number, pose: CrewPose, f: number, blink: boolean): HTMLCanvasElement {
  const p = new Pixels()
  const cap = { main, dark: darker(main, 0.32), light: lighter(main, 0.45) }
  const suit = SUITS[look]
  const suitDark = darker(suit, 0.38)
  const skin = SKINS[face]!
  const skinDark = darker(skin, 0.25)
  const walking = pose === 'walk'
  const working = pose === 'work'
  const armsUp = pose === 'call' || pose === 'cheer'
  const jump = pose === 'cheer' && f % 2 ? -3 : 0
  const bob = walking ? (f % 2 ? -1 : 0) : working ? (f === 2 ? 1 : 0) : f > 1 ? 1 : 0

  p.offset = jump
  const step = walking ? LEGS[f]! : LEGS[1]
  if (look === 'commander') {
    const sway = walking ? f % 2 : 0
    const cape = darker(main, 0.25)
    p.set(5 - sway, 20, 16 + sway, 12, cape)
    p.set(4 - sway, 24, 2, 8, cape)
    p.set(20, 24, 2, 8, cape)
    p.set(4 - sway, 30, 3, 2, main)
    p.set(19, 30, 3, 2, main)
  }
  if (look !== 'archivist') {
    for (const x of [8, 14]) {
      p.set(x, 28, 4, 4, suitDark)
      p.set(x, 28, 1, 4, suit)
    }
  }
  ;([7, 14] as const).forEach((x, i) => {
    p.set(x, 32 + step[i]!, 5, 3, BLACK)
    p.set(x, 32 + step[i]!, 5, 1, STEEL_DARK)
  })

  p.offset = jump + bob
  if (look === 'scout') {
    p.set(4, 20, 3, 9, STEEL_DARK)
    p.set(19, 20, 3, 9, STEEL_DARK)
    p.set(4, 20, 1, 9, STEEL)
  }
  p.set(8, 19, 10, 10, suit)
  p.set(16, 20, 2, 9, suitDark)
  p.set(8, 19, 2, 8, lighter(suit, 0.3))
  p.set(8, 27, 10, 2, BLACK)
  p.set(12, 27, 2, 2, BRASS)
  p.set(12, 19, 2, 7, WHITE)
  p.set(15, 21, 2, 2, main)
  if (look === 'archivist') {
    p.set(7, 27, 12, 6 - bob, '#6e5a3e')
    p.set(7, 27, 2, 6 - bob, '#8a7350')
    p.set(17, 27, 2, 6 - bob, '#4d3f2b')
  }

  const swing = walking ? [1, 0, -1, 0][f]! : 0
  const arm = armsUp ? (f % 2 ? 12 : 10) : working ? REACH[look][f]! : 0
  p.set(5, 20, 3, 6, suit)
  p.set(5, 20, 1, 5, lighter(suit, 0.3))
  p.set(5, 26 + swing, 3, 3, WHITE)
  if (pose === 'cheer') {
    p.clear(5, 21, 3, 8)
    p.set(3, 19, 5, 3, suit)
    p.set(1, 8, 3, 12, suit)
    p.set(0, 3, 4, 5, WHITE)
  }
  if (armsUp) {
    const wave = pose === 'call' ? [0, 1, 2, 1][f]! : 0
    p.set(18, 19, 6, 3, suit)
    p.set(22, 8, 3, 12, suit)
    p.set(24, 8, 1, 12, suitDark)
    p.set(22 + wave, 3, 4, 5, WHITE)
    p.set(22 + wave, 3, 1, 3, '#cfd8d2')
  } else if (arm > 5) {
    p.set(18, 24 - arm, 3, arm + 1, suitDark)
    p.set(18, 21 - arm, 3, 3, WHITE)
  } else {
    p.set(18, 20, 3, 6 - arm, suitDark)
    p.set(18, 26 - arm - swing, 3, 3, WHITE)
  }

  const glance = working && look === 'scout' ? [0, 1, 0, -1][f]! : 0
  p.set(6, 5, 14, 12, skin)
  p.set(7, 17, 12, 1, skinDark)
  p.set(18, 7, 2, 10, skinDark)
  p.clear(6, 16)
  p.clear(19, 16)
  p.set(5, 5, 2, 7, HAIRS[face]!)
  p.set(19, 5, 2, 7, HAIRS[face]!)
  p.set(6, 3, 14, 4, HAIRS[face]!)
  if (look === 'astronaut') p.set(7, 1, 12, 2, HAIRS[face]!)
  for (const x of [8, 15]) {
    if (blink) p.set(x, 12, 3, 1, skinDark)
    else {
      p.set(x + glance, 10, 3, 4, BLACK)
      p.set(x + glance, 10, 1, 2, WHITE)
    }
  }
  p.set(7, 14, 2, 1, '#ff8f80')
  p.set(17, 14, 2, 1, '#ff8f80')
  if (armsUp) {
    p.set(11, 14, 4, 3, '#8a3c34')
    p.set(12, 16, 2, 1, '#e0707a')
  } else p.set(11, 15, 4, 1, '#8a3c34')
  drawHat({ p, look, f, working, armsUp, lift: arm > 5 ? arm - 5 : arm, arm, cap, accent })
  return outlined(p)
}

function outlined({ cells }: Pixels): HTMLCanvasElement {
  const canvas = createCanvas(SPRITE_W, SPRITE_H)
  const ctx = canvas.getContext('2d')
  if (ctx === null) return canvas
  const { rect } = createBrush(ctx)
  for (let y = 0; y < SPRITE_H; y += 1) {
    for (let x = 0; x < SPRITE_W; x += 1) {
      const i = y * SPRITE_W + x
      const c = cells[i] ?? (cells[i - 1] ?? cells[i + 1] ?? cells[i - SPRITE_W] ?? cells[i + SPRITE_W] ? OUTLINE : undefined)
      if (c !== undefined) rect(x, y, 1, 1, c)
    }
  }
  return canvas
}

export interface SpriteRequest {
  look: CrewLook
  /** Index of the team's colour. */
  colour: number
  /** 0 to 3: who it is, so two of a role do not look the same. */
  face: number
  pose: CrewPose
  frame: number
  blink: boolean
}

export type SpriteSource = (request: SpriteRequest) => HTMLCanvasElement

export const RING_W = 30
export const RING_H = 14

/** The floor ring of a team, under everybody of it: one drawing per colour. */
export function createRings(palette: ShipPalette): HTMLCanvasElement[] {
  return palette.teams.map(({ main }) => {
    const canvas = createCanvas(RING_W, RING_H)
    const ctx = canvas.getContext('2d')
    if (ctx === null) return canvas
    const { rect } = createBrush(ctx)
    for (let a = 0; a < 48; a += 1) rect(RING_W / 2 + Math.cos((a * Math.PI) / 24) * 13 - 1, RING_H / 2 - 1 + Math.sin((a * Math.PI) / 24) * 5, 2, 2, main)
    return canvas
  })
}

export function createSprites(palette: ShipPalette): SpriteSource {
  const known = new Map<string, HTMLCanvasElement>()
  return ({ look, colour, face, pose, frame, blink }) => {
    const f = ((frame % 4) + 4) % 4
    const key = `${look},${colour},${face},${pose},${f},${blink}`
    let sprite = known.get(key)
    if (sprite === undefined) {
      sprite = drawSprite(look, palette.teams[colour]!.main, palette.accent, face, pose, f, blink)
      known.set(key, sprite)
    }
    return sprite
  }
}

export const FACE_W = 26
export const FACE_H = 24

/** The top of the art taken for a face, so the hat shows. */
export const faceTop = (look: CrewLook): number => (look === 'commander' ? 11 : look === 'shield' || look === 'scout' ? 10 : 12)
