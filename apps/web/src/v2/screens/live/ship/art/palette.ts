import { DEFAULT_DARK, THEME_TOKENS, THEMES, isThemeId } from '@v2/tokens'

import { mix } from './brush'

// The colours of the ship (ALY-325 AC-13, BR-02): the hull comes from the theme's tokens; the teams' colours are fixed, one set per
// kind of theme. No team is yellow (needs you) or green (Allye).

export interface TeamColour {
  /** Hat, ring and card. */
  readonly main: string
  /** Text on the dark plate of a name label, readable in every theme. */
  readonly text: string
}

const TEAMS: readonly { dark: string; light: string }[] = [
  { dark: '#67e8f9', light: '#0fa3c7' },
  { dark: '#ff7ac6', light: '#c04fb0' },
  { dark: '#ff9f45', light: '#d9731a' },
  { dark: '#b39bff', light: '#7a5be0' },
  { dark: '#e8edf2', light: '#8393a1' },
  { dark: '#5c9dff', light: '#2f6fe0' },
]
export const TEAM_COLOURS = TEAMS.length

export interface ShipPalette {
  readonly key: string
  readonly accent: string
  readonly warn: string
  /** Dim and bright. */
  readonly star: readonly [string, string]
  /** Hull greys, dark to light. */
  readonly hull: readonly string[]
  readonly teams: readonly TeamColour[]
}

export function shipPalette(themeId: string): ShipPalette {
  const id = isThemeId(themeId) ? themeId : DEFAULT_DARK
  const t = THEME_TOKENS[id]
  const { light } = THEMES[id]
  const base = light ? '#141c18' : t.bg
  const edge = light ? '#6f8578' : t.b2
  return {
    key: id,
    accent: t.a,
    warn: light ? '#ffcd55' : t.warn,
    star: [t.b2, t.m],
    hull: [
      mix(base, '#000000', 0.35),
      mix(base, t.b2, 0.25),
      mix(base, t.b2, 0.6),
      mix(base, edge, light ? 0.6 : 1),
      mix(edge, light ? '#c9d6cd' : t.m, 0.45),
      light ? '#a9bbb0' : t.m,
      light ? '#dfe9e3' : t.t2,
      '#f4faf4',
    ],
    teams: TEAMS.map((team) => ({ main: light ? team.light : team.dark, text: team.dark })),
  }
}
