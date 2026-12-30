// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DEFAULT_DARK, DEFAULT_LIGHT, THEME_IDS, THEMES, modeOf, resolveTheme } from '@v2/tokens'

describe('modeOf', () => {
  it('follows the light flag of every theme', () => {
    for (const id of THEME_IDS) expect(modeOf(id)).toBe(THEMES[id].light ? 'light' : 'dark')
  })
})

describe('resolveTheme', () => {
  it('returns a valid id unchanged with its mode', () => {
    expect(resolveTheme('dracula', false)).toEqual({ id: 'dracula', mode: 'dark' })
    expect(resolveTheme('nord', true)).toEqual({ id: 'nord', mode: 'dark' })
    expect(resolveTheme('githublight', true)).toEqual({ id: 'githublight', mode: 'light' })
  })

  it('maps legacy light/dark to the default themes', () => {
    expect(resolveTheme('light', true)).toEqual({ id: DEFAULT_LIGHT, mode: 'light' })
    expect(resolveTheme('dark', false)).toEqual({ id: DEFAULT_DARK, mode: 'dark' })
  })

  it('resolves system through the OS preference', () => {
    expect(resolveTheme('system', true)).toEqual({ id: DEFAULT_DARK, mode: 'dark' })
    expect(resolveTheme('system', false)).toEqual({ id: DEFAULT_LIGHT, mode: 'light' })
  })

  it.each([['__proto__'], ['constructor'], ['toString'], [''], [' dark'], ['DARK'], ['Dracula'], ['<script>']])(
    'maps %j to allye',
    (raw) => {
      expect(resolveTheme(raw, false)).toEqual({ id: 'allye', mode: 'dark' })
      expect(resolveTheme(raw, true)).toEqual({ id: 'allye', mode: 'dark' })
    },
  )

  it('maps null and undefined to allye', () => {
    expect(resolveTheme(null, false).id).toBe('allye')
    expect(resolveTheme(undefined, false).id).toBe('allye')
  })
})
