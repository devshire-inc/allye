import { beforeEach, describe, expect, it } from 'vitest'
import {
  addKbRecent,
  clearKbLocalPrefs,
  getKbIds,
  getKbRailVisible,
  isKbFavourite,
  kbPrefsTeamId,
  removeKbId,
  setKbRailVisible,
  setKbSidebarCollapsed,
  setKbSidebarWidth,
  toggleKbFavourite,
  type KbPrefsScope,
} from '@/lib/kb-local-prefs'
import { UNSET_TEAM_SCOPE, type TeamScope } from '@/lib/team-scope-store'

/** KB recents and favourites per team (ALY-156 BR-08, AC-07, D-05). */
const ID_A = 'aaaaaaaaaa'
const ID_B = 'bbbbbbbbbb'
const legacy = { tenantId: 't1', userId: 'u1' }
const teamA: KbPrefsScope = { ...legacy, teamId: 'team-a' }
const teamB: KbPrefsScope = { ...legacy, teamId: 'team-b' }
const pending: KbPrefsScope = { ...legacy, teamId: null }

const storedKeys = (): string[] => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) as string).sort()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('kb-local-prefs: recents and favourites per team (ALY-156 AC-07)', () => {
  it('stores recent and favourites under a key suffixed with the team', () => {
    addKbRecent(teamA, ID_A)
    toggleKbFavourite(teamA, ID_B)
    expect(storedKeys()).toEqual(['allye:kb:favourites:t1:u1:team-a', 'allye:kb:recent:t1:u1:team-a'])
    expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1:team-a') ?? 'null')).toEqual([ID_A])
    expect(getKbIds(teamA, 'favourites')).toEqual([ID_B])
    expect(isKbFavourite(teamA, ID_B)).toBe(true)
  })

  it('keeps the rail, sidebar width and collapsed keys without a team suffix', () => {
    setKbRailVisible(teamA, false)
    setKbSidebarWidth(300)
    setKbSidebarCollapsed(true)
    expect(storedKeys()).toEqual(['allye:kb:rail:t1:u1', 'allye:kb:sidebar-collapsed', 'allye:kb:sidebar-width'])
    // The rail reads the same key whatever the team, pending included.
    expect(getKbRailVisible(teamB)).toBe(false)
    expect(getKbRailVisible(pending)).toBe(false)
    expect(getKbRailVisible(legacy)).toBe(false)
  })

  it('without a team field keeps the un-suffixed key (team scope unset)', () => {
    addKbRecent(legacy, ID_A)
    expect(storedKeys()).toEqual(['allye:kb:recent:t1:u1'])
    expect(getKbIds({ ...legacy, teamId: undefined }, 'recent')).toEqual([ID_A])
  })

  it('while the team is pending reads nothing and writes nothing', () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify([ID_A]))
    localStorage.setItem('allye:kb:favourites:t1:u1:team-a', JSON.stringify([ID_B]))
    const before = storedKeys().map((k) => [k, localStorage.getItem(k)])
    expect(getKbIds(pending, 'recent')).toEqual([])
    expect(getKbIds(pending, 'favourites')).toEqual([])
    expect(isKbFavourite(pending, ID_B)).toBe(false)
    addKbRecent(pending, ID_B)
    toggleKbFavourite(pending, ID_A)
    removeKbId(pending, 'recent', ID_A)
    expect(storedKeys().map((k) => [k, localStorage.getItem(k)])).toEqual(before)
  })

  it('never reads the un-suffixed list once a team is ready, and does not migrate it', () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify([ID_A]))
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify([ID_B]))
    expect(getKbIds(teamA, 'recent')).toEqual([])
    expect(getKbIds(teamA, 'favourites')).toEqual([])
    addKbRecent(teamA, ID_B)
    expect(getKbIds(teamA, 'recent')).toEqual([ID_B])
    expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1') ?? 'null')).toEqual([ID_A])
  })

  it("switching team switches the lists: A's entries never show under B and come back under A", () => {
    addKbRecent(teamA, ID_A)
    toggleKbFavourite(teamA, ID_A)
    expect(getKbIds(teamB, 'recent')).toEqual([])
    expect(getKbIds(teamB, 'favourites')).toEqual([])
    addKbRecent(teamB, ID_B)
    expect(getKbIds(teamB, 'recent')).toEqual([ID_B])
    expect(getKbIds(teamA, 'recent')).toEqual([ID_A])
    expect(getKbIds(teamA, 'favourites')).toEqual([ID_A])
  })

  it('a team without a stored list shows empty lists', () => {
    addKbRecent(teamA, ID_A)
    const fresh = { ...legacy, teamId: 'team-new' }
    expect(getKbIds(fresh, 'recent')).toEqual([])
    expect(getKbIds(fresh, 'favourites')).toEqual([])
  })

  it('clearKbLocalPrefs removes the suffixed lists with every other KB key (logout)', () => {
    addKbRecent(teamA, ID_A)
    toggleKbFavourite(teamB, ID_B)
    addKbRecent(legacy, ID_A)
    setKbRailVisible(teamA, false)
    localStorage.setItem('access_token', 'keep')
    clearKbLocalPrefs()
    expect(storedKeys()).toEqual(['access_token'])
  })
})

describe('kbPrefsTeamId (team-scope store → prefs scope)', () => {
  it.each<[string, TeamScope, string | null | undefined]>([
    ['unset → undefined (un-suffixed key)', UNSET_TEAM_SCOPE, undefined],
    ['pending → null (nothing read or stored)', { status: 'pending', teamId: null, hasTeams: true }, null],
    ['ready with a team → the team', { status: 'ready', teamId: 'team-a', hasTeams: true }, 'team-a'],
    ['ready without a team → undefined', { status: 'ready', teamId: null, hasTeams: false }, undefined],
  ])('%s', (_label, scope, expected) => {
    expect(kbPrefsTeamId(scope)).toBe(expected)
  })
})
