// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { clockSeconds, clockTime, withoutRoleWord } from '../format'

// ALY-264.8 (OPT-03 of ALY-264.7): the flight-log tree's time and START helpers are model functions, so the
// components do no date math. `clockSeconds` shares the local clock of `clockTime` with the seconds added.

describe('clockSeconds (the tree time column, LtTreeDesk `hms`)', () => {
  it('formats an ISO instant or epoch ms as local HH:MM:SS, null when missing or not a date', () => {
    const local = new Date(2026, 0, 5, 9, 4, 7)
    expect(clockSeconds(local.toISOString())).toBe('09:04:07')
    expect(clockSeconds(local.getTime())).toBe('09:04:07')
    expect(clockSeconds(new Date(2026, 0, 5, 14, 32, 59).getTime())).toBe('14:32:59')
    for (const bad of [null, undefined, '', 'nope', Number.NaN]) expect(clockSeconds(bad)).toBeNull()
  })

  it('agrees with clockTime on the hours and minutes', () => {
    const iso = new Date(2026, 0, 5, 23, 59, 1).toISOString()
    expect(clockSeconds(iso)?.slice(0, 5)).toBe(clockTime(iso))
  })
})

describe('withoutRoleWord (START without its leading role word, ALY-264 AC-20)', () => {
  it.each([
    ['Engineer implement the parser', 'Engineer', 'implement the parser'],
    ['Engineer: implement the parser', 'Engineer', 'implement the parser'],
    ['Pilot implement the parser', 'Engineer', 'implement the parser'],
    ['Bridge: plan the work', 'Commander', 'plan the work'],
    ['Recon: map the hooks', 'Scout', 'map the hooks'],
    ['Watcher final review', 'Inspector', 'final review'],
    ['Copilot check slice 2.1', 'Inspector', 'check slice 2.1'],
    ['Medic: check slice 2.1', 'Inspector', 'check slice 2.1'],
    ['Strategist: split it', 'Pathfinder', 'split it'],
    ['Armorer look around', 'Scout', 'look around'],
  ])('drops the role word of %j', (text, role, out) => {
    expect(withoutRoleWord(text, role)).toBe(out)
  })

  it.each([
    ['check slice 2.1', 'Copilot'],
    ['Pilots implement', 'Engineer'],
    ['Pilot', 'Engineer'],
    ['Engineer: ', 'Engineer'],
    ['Pilot: rebuild', 'Copilot'],
    ['anything', ''],
  ])('keeps %j whole when no role word and separator lead it or nothing would be left', (text, role) => {
    expect(withoutRoleWord(text, role)).toBe(text)
  })
})
