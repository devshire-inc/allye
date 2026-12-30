import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { makeLiveRun, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'
import { makePermissionRequest } from '@/test/fixtures/live-requests'
import type { LiveRequest, LiveRun, LiveSpec } from '@/types/live.types'
import { AnswerProvider } from '../answer/answer-context'
import { AnswerSlot } from '../answer/AnswerSlot'
import { SessionCard } from '../components/SessionCard'
import { cardStats, type CardStats } from '../model/derive'
import { clockTime } from '../model/format'
import type { OpenKey } from '../model/peek'

// Session card of the selected session (ALY-259 AC-03, BR-02, D-40, D-53; LtDesk boards.py:162-173, LtPhone 214-220).
// Replaces the former mission header: its gate chips and PR chip move here (MissionHeader tests adapted).

const requestList = vi.hoisted(() => ({ available: false, requests: [] as unknown[] }))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/hooks/use-live-requests', () => ({
  useLiveRequests: () => ({ ...requestList, secretOf: () => undefined, dropSecret: () => undefined }),
}))

afterEach(cleanup)

const chip = (name: string) => screen.queryByTestId(`gate-${name}`)
const noop: OpenKey = () => {}
/** No crew call and no known count: "0 crew calls · <duration>". */
const S0: CardStats = cardStats([])

function card(
  run: LiveRun,
  specs: readonly LiveSpec[] = [makeLiveSpec()],
  opts: { compact?: boolean; onOpenKey?: OpenKey; stats?: CardStats } = {},
) {
  return render(<SessionCard run={run} specs={specs} stats={opts.stats ?? S0} compact={opts.compact ?? false} onOpenKey={opts.onOpenKey ?? noop} />)
}

const region = () => screen.getByRole('region', { name: 'Selected session' })

describe('SessionCard identity column (AC-03)', () => {
  it('shows the session HUD, the label with the short id small beside it, the state chip and the agent · bridge mode · device line', () => {
    card(makeLiveRun({ mode: 'mission', deviceName: 'laptop' }))
    const r = region()
    expect(within(r).getByText('session')).toHaveClass('font-ay-hud', 'text-ay-xs', 'text-ay-a')
    // LtTreeDesk card: label 21 semibold (text-ay-2xl), short id mono 11 muted beside it.
    const label = within(r).getByText('ALY-2 · Spec')
    expect(label).toHaveClass('truncate', 'text-ay-2xl', 'font-semibold', 'text-ay-t')
    expect(label).toHaveAttribute('data-label-source', 'spec')
    const id = within(r).getByText('a1b2')
    expect(id).toHaveClass('font-mono', 'text-ay-xs', 'text-ay-m', 'shrink-0')
    expect(id).not.toHaveClass('text-ay-2xl')
    expect(label.nextElementSibling).toBe(id)
    const state = r.querySelector('[data-state="working"]')!
    expect(state).toHaveTextContent('▶ working')
    // ALY-264 AC-28: agent · bridge <mode> · device · KEY · label from <source>.
    expect(within(r).getByText('claude-code · bridge mission · laptop · ALY-2 · label from spec')).toHaveClass('font-mono', 'text-ay-xs', 'text-ay-m')
  })

  // LtTreeDesk/LtTreePhone card `sub`: "plain session" in place of "bridge <mode>", "no spec" in place of the key.
  it('says "bridge" without a mode, "plain session" for a plain session and "no spec" without a working-on key', () => {
    const { rerender } = card(makeLiveRun({ mode: null }))
    expect(screen.getByText('claude-code · bridge · laptop · ALY-2 · label from spec')).toBeInTheDocument()
    rerender(<SessionCard run={makeLiveRun({ role: 'session', mode: 'mission', specKeys: ['ALY-3', 'ALY-2'] })} specs={[]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(screen.getByText('claude-code · plain session · laptop · ALY-2 · label from spec')).toBeInTheDocument()
    rerender(<SessionCard run={makeLiveRun({ role: 'session', binding: null, label: 'Fix it', labelSource: 'ai' })} specs={[]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(screen.getByText('claude-code · plain session · laptop · no spec · label from auto title')).toBeInTheDocument()
    rerender(<SessionCard run={makeLiveRun({ binding: null, label: 'Mine', labelSource: 'explicit', mode: 'repair' })} specs={[]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(screen.getByText('claude-code · bridge repair · laptop · no spec · label from name')).toBeInTheDocument()
    rerender(<SessionCard run={makeLiveRun({ binding: null })} specs={[]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(screen.getByText('claude-code · bridge · laptop · no spec · label from fallback')).toBeInTheDocument()
  })

  it('shows the state chip per state, ended included, never by color alone', () => {
    const { rerender } = card(makeLiveRun({ state: 'waiting_input' }))
    expect(region().querySelector('[data-state="needs_you"]')).toHaveTextContent('? needs you')
    expect(region().querySelector('[data-state="needs_you"]')).toHaveClass('text-ay-warn')
    rerender(<SessionCard run={makeLiveRun({ state: 'ended', endedAt: '2026-10-20T13:00:00.000Z' })} specs={[]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(region().querySelector('[data-state="ended"]')).toHaveTextContent('✓ ended')
    expect(region().querySelector('[data-state="ended"]')).toHaveClass('text-ay-m')
  })

  // ALY-264 AC-27, BR-01, D-11 (Q-01, Q-03): the chip table; idle and working never show while a crew step runs.
  it('follows the AC-27 chip table on desktop and phone: crew out N, needs you over crew out, never idle, ended over an orphan', () => {
    const crew = [makeLiveSubagent({ id: 'a', state: 'running' }), makeLiveSubagent({ id: 'c', state: 'running' })]
    const at = (run: LiveRun, compact: boolean) => (
      <SessionCard run={run} specs={[]} stats={S0} compact={compact} onOpenKey={noop} />
    )
    const chipText = () => region().querySelectorAll('[data-state]')
    for (const compact of [false, true]) {
      const { rerender, unmount } = render(at(makeLiveRun({ state: 'working', subagents: crew }), compact))
      expect(chipText()).toHaveLength(1)
      expect(region().querySelector('[data-state="crew_out"]')).toHaveTextContent('▶ crew out 2')
      rerender(at(makeLiveRun({ state: 'idle', subagents: crew }), compact))
      expect(region().querySelector('[data-state="crew_out"]')).toHaveTextContent('▶ crew out 2')
      rerender(at(makeLiveRun({ state: 'waiting_input', subagents: crew }), compact))
      expect(region().querySelector('[data-state="needs_you"]')).toHaveTextContent('? needs you')
      rerender(at(makeLiveRun({ state: 'error', subagents: crew }), compact))
      expect(region().querySelector('[data-state="error"]')).toHaveTextContent('✕ error')
      // No crew out (an ended step does not count): an idle session reads working, never idle.
      rerender(at(makeLiveRun({ state: 'idle', subagents: [makeLiveSubagent({ id: 'b', state: 'ended' })] }), compact))
      expect(region().querySelector('[data-state="working"]')).toHaveTextContent('▶ working')
      expect(region().textContent).not.toMatch(/idle(?!\/working)/)
      // An orphan running step in an ended run never keeps it looking active.
      rerender(at(makeLiveRun({ state: 'idle', subagents: crew, endedAt: '2026-10-20T13:00:00.000Z' }), compact))
      expect(region().querySelector('[data-state="ended"]')).toHaveTextContent('✓ ended')
      unmount()
    }
  })

  it('normalizes the device name and cuts it to 32 characters (BR-11)', () => {
    card(makeLiveRun({ deviceName: `Desk\u202Etop\u200B ${'x'.repeat(60)}` }))
    const line = region().querySelector('[data-sub]')!
    const device = line.textContent!.split(' · ')[2]!
    expect([...device.replace(/…$/, '')].length).toBe(32)
    expect(device.endsWith('…')).toBe(true)
    expect(line.textContent).not.toMatch(/[\u202E\u200B]/)
  })

  it('shows the label by the D-04/D-18 precedence (ALY-264 AC-12)', () => {
    const { rerender } = card(makeLiveRun({ label: 'Refactor auth', labelSource: 'explicit' }))
    expect(within(region()).getByText('Refactor auth')).toHaveAttribute('data-label-source', 'name')
    const at = (run: LiveRun) => <SessionCard run={run} specs={[]} stats={S0} compact={false} onOpenKey={noop} />
    rerender(at(makeLiveRun({ binding: null, label: 'Fix the parser', labelSource: 'ai' })))
    expect(within(region()).getByText('Fix the parser')).toHaveAttribute('data-label-source', 'auto title')
    rerender(at(makeLiveRun({ binding: null, cwdBase: 'allye-app' })))
    expect(within(region()).getByText(`claude-code · allye-app · ${clockTime(makeLiveRun().startedAt)}`)).toHaveAttribute(
      'data-label-source',
      'fallback',
    )
  })

  it('renders a hostile label as one plain text node: no markup, link or title, stripped and capped', () => {
    for (const compact of [false, true]) {
      const { container, unmount } = card(
        makeLiveRun({ label: `<img src=x onerror=1><a href="javascript:alert(1)">ALY-2</a>\u{202E}${'x'.repeat(80)}`, labelSource: 'explicit' }),
        [makeLiveSpec()],
        { compact },
      )
      const label = container.querySelector('[data-label-source]')!
      expect(label.children).toHaveLength(0)
      expect(label).not.toHaveAttribute('title')
      expect(container.querySelector('img, script, a')).toBeNull()
      expect(label.textContent).not.toMatch(/\u{202E}/u)
      expect([...label.textContent!]).toHaveLength(60)
      unmount()
    }
  })

  it('shows the placeholder for a run without a short id', () => {
    card(makeLiveRun({ shortId: null }))
    expect(within(region()).getByText('—')).toBeInTheDocument()
  })
})

describe('SessionCard "working on" (AC-03, BR-08)', () => {
  const s2 = makeLiveSpec({ key: 'ALY-2', title: 'Timeline spec' })
  const s3 = makeLiveSpec({ key: 'ALY-3', title: 'Peek spec' })

  // ALY-264 AC-06 (amended 2026-10-30): "working on" is the bound spec, else specKeys[0], with its title.
  it('shows specKeys[0] with its snapshot title when the session has no bound spec', () => {
    card(makeLiveRun({ binding: null, specKeys: ['ALY-3', 'ALY-2'] }), [s2, s3])
    expect(within(region()).getByText('working on')).toHaveClass('font-ay-hud', 'text-ay-2xs', 'text-ay-m')
    const links = within(region()).getAllByRole('button')
    expect(links.map((b) => b.textContent)).toEqual(['ALY-3'])
    expect(region().querySelectorAll('[data-working-on]')).toHaveLength(1)
    expect(within(region()).getByText('Peek spec')).toBeInTheDocument()
    expect(within(region()).queryByText('Timeline spec')).toBeNull()
  })

  it('shows the bound spec when specKeys is empty, and says "no spec" only when both are empty', () => {
    const { rerender } = card(makeLiveRun({ specKeys: [] }), [s2])
    expect(within(region()).getByRole('button', { name: 'ALY-2' })).toBeInTheDocument()
    rerender(<SessionCard run={makeLiveRun({ binding: null, specKeys: [] })} specs={[s2]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(within(region()).getByText('no spec')).toHaveClass('font-mono', 'text-ay-sm', 'text-ay-m')
    expect(region().querySelector('[data-working-on]')).toBeNull()
    expect(within(region()).queryByRole('button')).toBeNull()
    rerender(<SessionCard run={makeLiveRun({ role: 'session', binding: null, specKeys: [] })} specs={[s2]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(within(region()).getByText('no spec · plain session')).toBeInTheDocument()
  })

  it('falls back to the bound spec without specKeys', () => {
    card(makeLiveRun(), [s2])
    expect(within(region()).getByRole('button', { name: 'ALY-2' })).toBeInTheDocument()
    expect(within(region()).getByText('Timeline spec')).toBeInTheDocument()
  })

  // ALY-264 AC-06 (amended): the API sends specKeys by last touch, so a spec the session only read
  // comes first; "working on" stays the strong binding's spec.
  it("a read of ALY-263 mid ALY-264 mission keeps ALY-264 as working on", () => {
    const s263 = makeLiveSpec({ key: 'ALY-263', title: 'API spec' })
    const s264 = makeLiveSpec({ key: 'ALY-264', title: 'App spec' })
    const binding = { epic: null, spec: { key: 'ALY-264', title: 'App spec' }, taskKey: 'ALY-264.21', source: 'task_start' }
    card(makeLiveRun({ binding, specKeys: ['ALY-263', 'ALY-264'] }), [s263, s264])
    const rows = [...region().querySelectorAll<HTMLElement>('[data-working-on]')]
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByRole('button', { name: 'ALY-264' })).toBeInTheDocument()
    expect(within(rows[0]).getByText('App spec')).toBeInTheDocument()
    expect(within(region()).queryByText('API spec')).toBeNull()
    expect(within(region()).getByText(/ · ALY-264 · label from spec$/)).toBeInTheDocument()
  })

  it('opens the peek target with the clicked link as opener', async () => {
    const onOpenKey = vi.fn()
    card(makeLiveRun({ specKeys: ['ALY-2'] }), [s2], { onOpenKey })
    const link = within(region()).getByRole('button', { name: 'ALY-2' })
    await userEvent.setup().click(link)
    expect(onOpenKey).toHaveBeenCalledTimes(1)
    expect(onOpenKey).toHaveBeenCalledWith({ kind: 'spec', specKey: 'ALY-2' }, link)
  })

  it('renders a key missing from the snapshot as plain text with the bound title', () => {
    card(makeLiveRun(), [])
    expect(within(region()).queryByRole('button')).toBeNull()
    expect(within(region()).getByText('ALY-2')).toBeInTheDocument()
    expect(within(region()).getByText('Spec')).toBeInTheDocument()
  })

  it('drops keys that are not spec keys and never renders them', () => {
    card(makeLiveRun({ specKeys: ['<b>x</b>', 'ALY-2', 'aly-9', 'ALY-2.1'] }), [s2])
    expect(within(region()).getAllByRole('button').map((b) => b.textContent)).toEqual(['ALY-2'])
    expect(region().textContent).not.toContain('<b>')
    expect(region().textContent).not.toContain('aly-9')
  })

  it('says "no spec · plain session" without a spec', () => {
    card(makeLiveRun({ role: 'session', binding: null }), [])
    expect(within(region()).getByText('no spec · plain session')).toHaveClass('font-mono', 'text-ay-sm', 'text-ay-m')
    expect(within(region()).queryByRole('button')).toBeNull()
  })

  it('says "bound to a spec you cannot see" for a hidden binding and shows no spec data', () => {
    card(makeLiveRun({ binding: { hidden: true } }), [s2])
    expect(within(region()).getByText('bound to a spec you cannot see')).toBeInTheDocument()
    expect(within(region()).queryByText('Timeline spec')).toBeNull()
    expect(chip('pr')).toBeNull()
  })

  it('escapes markup-like titles', () => {
    const { container } = card(makeLiveRun(), [makeLiveSpec({ title: '<img src=x onerror=1>' })])
    expect(container.querySelector('img, script')).toBeNull()
    expect(within(region()).getByText('<img src=x onerror=1>')).toBeInTheDocument()
  })
})

describe('SessionCard gate and PR chips (AC-03, D-53; former MissionHeader)', () => {
  it.each([
    ['shield', 'SHIELD_CLEAR', 'shield'],
    ['watcher', 'WATCHER_APPROVED', 'inspector'],
    ['mission', 'MISSION_COMPLETE', 'mission'],
  ])('%s chip: check when met, circle when pending', (name, marker, word) => {
    const { rerender } = card(makeLiveRun({ gates: [marker.toLowerCase()] }))
    expect(chip(name)).toHaveTextContent(new RegExp(`✓\\s*${word}`))
    expect(chip(name)).toHaveAttribute('data-met', 'true')
    rerender(<SessionCard run={makeLiveRun({ gates: [] })} specs={[makeLiveSpec()]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(chip(name)).toHaveTextContent(new RegExp(`○\\s*${word}`))
    expect(chip(name)).toHaveAttribute('data-met', 'false')
  })

  it('accepts objects with a string name or gate field', () => {
    card(makeLiveRun({ gates: [{ name: 'SHIELD_CLEAR' }, { gate: 'WATCHER_APPROVED' }] }))
    expect(chip('shield')).toHaveAttribute('data-met', 'true')
    expect(chip('watcher')).toHaveAttribute('data-met', 'true')
    expect(chip('mission')).toHaveAttribute('data-met', 'false')
  })

  it('CI_PENDING shows a circle with "ci pending" and never a check; no ci chip without it', () => {
    const { rerender } = card(makeLiveRun({ gates: ['CI_PENDING', 'SHIELD_CLEAR'] }))
    const ci = chip('ci')!
    expect(ci).toHaveTextContent(/○\s*ci pending/)
    expect(ci.textContent).not.toContain('✓')
    rerender(<SessionCard run={makeLiveRun({ gates: ['SHIELD_CLEAR'] })} specs={[makeLiveSpec()]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(chip('ci')).toBeNull()
  })

  it('pr chip follows prLinked of the working-on spec', () => {
    const { rerender } = card(makeLiveRun(), [makeLiveSpec({ prLinked: true })])
    expect(chip('pr')).toHaveTextContent(/✓\s*pr/)
    rerender(<SessionCard run={makeLiveRun()} specs={[makeLiveSpec({ prLinked: false })]} stats={S0} compact={false} onOpenKey={noop} />)
    expect(chip('pr')).toHaveTextContent(/○\s*pr/)
    const pair = [makeLiveSpec({ prLinked: true }), makeLiveSpec({ key: 'ALY-3', prLinked: false })]
    rerender(<SessionCard run={makeLiveRun({ specKeys: ['ALY-3', 'ALY-2'] })} specs={pair} stats={S0} compact={false} onOpenKey={noop} />)
    expect(chip('pr')).toHaveAttribute('data-met', 'true')
    rerender(
      <SessionCard
        run={makeLiveRun({ binding: null, specKeys: ['ALY-3', 'ALY-2'] })}
        specs={pair}
        stats={S0}
        compact={false}
        onOpenKey={noop}
      />,
    )
    expect(chip('pr')).toHaveAttribute('data-met', 'false')
  })

  it('has no pr chip without a readable spec', () => {
    card(makeLiveRun(), [])
    expect(chip('pr')).toBeNull()
  })

  it('shows the gate chips for bridge sessions only, the pr chip for any session with a spec', () => {
    card(makeLiveRun({ role: 'session', gates: ['SHIELD_CLEAR'] }), [makeLiveSpec({ prLinked: true })])
    for (const n of ['shield', 'watcher', 'mission', 'ci']) expect(chip(n)).toBeNull()
    expect(chip('pr')).toHaveAttribute('data-met', 'true')
  })

  it('renders no gates group for a plain session without a spec', () => {
    card(makeLiveRun({ role: 'session', binding: null }), [])
    expect(screen.queryByRole('group', { name: 'Gates, reported by session' })).toBeNull()
  })

  it('garbage gate elements add nothing and are never rendered', () => {
    const gates = [1, null, {}, { name: 5 }, '<b>x</b>', '__proto__', 'constructor', 'toString', ['SHIELD_CLEAR']]
    const { container } = card(makeLiveRun({ gates }))
    expect(container.querySelectorAll('[data-testid^="gate-"]')).toHaveLength(4)
    for (const n of ['shield', 'watcher', 'mission', 'pr']) expect(chip(n)).toHaveAttribute('data-met', 'false')
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).not.toContain('constructor')
  })

  it('chips expose met/pending as words for assistive tech, in the labelled group at the right of the card', () => {
    card(makeLiveRun({ gates: ['SHIELD_CLEAR', 'CI_PENDING'] }), [makeLiveSpec({ prLinked: true })])
    const group = screen.getByRole('group', { name: 'Gates, reported by session' })
    expect(within(chip('shield')!).getByText('met')).toHaveClass('sr-only')
    expect(within(chip('watcher')!).getByText('pending')).toHaveClass('sr-only')
    expect(within(chip('pr')!).getByText('met')).toBeInTheDocument()
    expect(within(chip('ci')!).queryByText('met')).toBeNull()
    expect(region().lastElementChild).toBe(group.parentElement)
  })

})

describe('SessionCard phone block (LtPhone 214-220; AC-03 at every width)', () => {
  const s2 = makeLiveSpec({ key: 'ALY-2', title: 'Timeline spec' })

  it('drops the card chrome and the "session" HUD', () => {
    card(makeLiveRun({ specKeys: ['ALY-2'] }), [s2], { compact: true })
    const r = region()
    expect(r).not.toHaveClass('rounded-ay-16')
    expect(r).not.toHaveClass('border')
    expect(r).not.toHaveClass('bg-ay-p')
    expect(within(r).queryByText('session')).toBeNull()
  })

  it('shows id, the "crew out N" chip (ALY-264 AC-27), the sub line and opens a key link', async () => {
    const onOpenKey = vi.fn()
    const subs = [makeLiveSubagent({ id: 'a', state: 'running' }), makeLiveSubagent({ id: 'b', state: 'running' }), makeLiveSubagent({ id: 'c', state: 'ended' })]
    card(makeLiveRun({ specKeys: ['ALY-2'], subagents: subs, mode: 'mission' }), [s2], { compact: true, onOpenKey })
    const r = region()
    expect(within(r).getByText('ALY-2 · Timeline spec')).toHaveClass('truncate', 'text-ay-lg', 'font-semibold')
    expect(within(r).getByText('a1b2')).toHaveClass('font-mono', 'text-ay-2xs', 'text-ay-m', 'shrink-0')
    expect(r.querySelector('[data-state="crew_out"]')).toHaveTextContent('▶ crew out 2')
    expect(within(r).getAllByText(/crew out 2/)).toHaveLength(1)
    expect(within(r).getByText('claude-code · bridge mission · laptop · ALY-2 · label from spec')).toBeInTheDocument()
    await userEvent.setup().click(within(r).getByRole('button', { name: 'ALY-2' }))
    expect(onOpenKey).toHaveBeenCalledWith({ kind: 'spec', specKey: 'ALY-2' }, expect.any(HTMLElement))
  })

  it('shows the "working on" label and the working-on line with its key link and an ellipsized title', () => {
    const s3 = makeLiveSpec({ key: 'ALY-3', title: 'Peek spec' })
    card(makeLiveRun({ binding: null, specKeys: ['ALY-3', 'ALY-2'] }), [s2, s3], { compact: true })
    const r = region()
    expect(within(r).getByText('working on')).toHaveClass('font-ay-hud', 'text-ay-2xs', 'text-ay-m')
    const rows = [...r.querySelectorAll<HTMLElement>('[data-working-on]')]
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByRole('button', { name: 'ALY-3' })).toBeInTheDocument()
    expect(within(rows[0]).getByText('Peek spec')).toHaveClass('truncate')
    expect(rows[0].parentElement).toHaveClass('flex-col')
  })

  it('shows the gate and PR chips of a bridge session in a wrapping row', () => {
    card(makeLiveRun({ gates: ['SHIELD_CLEAR', 'CI_PENDING'] }), [makeLiveSpec({ prLinked: true })], { compact: true })
    const group = screen.getByRole('group', { name: 'Gates, reported by session' })
    expect(group).toHaveClass('flex-wrap')
    expect(chip('shield')).toHaveAttribute('data-met', 'true')
    expect(chip('watcher')).toHaveAttribute('data-met', 'false')
    expect(chip('mission')).toHaveAttribute('data-met', 'false')
    expect(chip('ci')).toHaveTextContent(/○\s*ci pending/)
    expect(chip('pr')).toHaveAttribute('data-met', 'true')
    expect(region().lastElementChild).toBe(group)
  })

  it('shows only the PR chip for a plain session with a spec, and no chips group without a spec', () => {
    const { rerender } = card(makeLiveRun({ role: 'session', gates: ['SHIELD_CLEAR'] }), [makeLiveSpec({ prLinked: false })], { compact: true })
    for (const n of ['shield', 'watcher', 'mission', 'ci']) expect(chip(n)).toBeNull()
    expect(chip('pr')).toHaveAttribute('data-met', 'false')
    rerender(<SessionCard run={makeLiveRun({ role: 'session', binding: null, gates: ['SHIELD_CLEAR'] })} specs={[]} stats={S0} compact onOpenKey={noop} />)
    expect(screen.queryByRole('group', { name: 'Gates, reported by session' })).toBeNull()
  })

  it('says "no spec · plain session" and "▶ working" for an idle plain session (ALY-264 Q-03)', () => {
    card(makeLiveRun({ role: 'session', binding: null, state: 'idle' }), [], { compact: true })
    expect(within(region()).getByText('no spec · plain session')).toBeInTheDocument()
    expect(region().querySelector('[data-state="working"]')).toHaveTextContent('▶ working')
    expect(within(region()).queryByText(/crew out/)).toBeNull()
  })
})

// ALY-264 AC-28, D-11, D-17: the stats line and the flips counter, on desktop and on the phone.
describe('SessionCard stats and hidden flips (ALY-264 AC-28)', () => {
  const T0 = '2026-10-20T12:00:00.000Z'
  const stats = (calls: number, actions: number | null): CardStats => ({ calls, actions })
  const statsLine = () => region().querySelector<HTMLElement>('[data-card-stats]')
  const flips = () => region().querySelector<HTMLElement>('[data-card-flips]')

  it.each([false, true])('shows "<calls> crew calls · <actions> actions · <duration>" of an ended run (compact %s)', (compact) => {
    card(makeLiveRun({ startedAt: T0, endedAt: '2026-10-20T12:05:07.000Z', state: 'ended' }), [], { compact, stats: stats(14, 212) })
    expect(statsLine()).toHaveTextContent('14 crew calls · 212 actions · 5m 07s')
    expect(statsLine()).toHaveClass('font-mono')
  })

  it.each([false, true])('drops "· N actions" when no count is known (compact %s)', (compact) => {
    card(makeLiveRun({ startedAt: T0, endedAt: '2026-10-20T12:00:42.000Z', state: 'ended' }), [], { compact, stats: stats(3, null) })
    expect(statsLine()).toHaveTextContent('3 crew calls · 42s')
    expect(statsLine()?.textContent).not.toContain('actions')
  })

  it('keeps counting a live run up to now (the shared clock)', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-20T12:01:30.000Z'))
      resetLiveClock()
      card(makeLiveRun({ startedAt: T0, endedAt: null }), [], { stats: stats(0, 0) })
      expect(statsLine()).toHaveTextContent('0 crew calls · 0 actions · 1m 30s')
    } finally {
      cleanup()
      resetLiveClock()
      vi.useRealTimers()
    }
  })

  it.each([false, true])('shows "<n> idle/working flips hidden" only when stateFlips > 0 (compact %s)', (compact) => {
    const { rerender } = card(makeLiveRun({ stateFlips: 7 }), [], { compact })
    expect(flips()).toHaveTextContent('7 idle/working flips hidden')
    expect(flips()).toHaveClass('font-mono', 'text-ay-m')
    for (const stateFlips of [0, null, undefined]) {
      rerender(<SessionCard run={makeLiveRun({ stateFlips })} specs={[]} stats={S0} compact={compact} onOpenKey={noop} />)
      expect(flips()).toBeNull()
      expect(region().textContent).not.toContain('flips hidden')
    }
  })

  it('puts the gates, the stats and the flips in the right column on desktop, like LtTreeDesk', () => {
    card(makeLiveRun({ stateFlips: 2, gates: ['SHIELD_CLEAR'] }), [makeLiveSpec()], { stats: stats(1, 2) })
    const column = statsLine()!.parentElement!
    expect(column).toBe(region().lastElementChild)
    expect(column).toHaveClass('items-end')
    expect(column.contains(screen.getByRole('group', { name: 'Gates, reported by session' }))).toBe(true)
    expect(column.contains(flips())).toBe(true)
  })

  it('puts the stats and the flips right under the label row on the phone, like LtTreePhone', () => {
    card(makeLiveRun({ stateFlips: 2 }), [makeLiveSpec()], { compact: true, stats: stats(1, 2) })
    const head = within(region()).getByText('ALY-2 · Spec').parentElement!
    expect(head.nextElementSibling).toBe(statsLine())
    expect(statsLine()!.nextElementSibling).toBe(flips())
  })
})

describe('SessionCard request audit (ALY-270 AC-06, BR-04)', () => {
  const held: LiveRequest[] = [makePermissionRequest({ tool: 'Edit' })]
  const audit = () => screen.queryByRole('button', { name: 'Audit' })

  function provided(available: boolean, compact: boolean) {
    requestList.available = available
    requestList.requests = held
    return render(
      <AnswerProvider runId="run-1" needsYou>
        <SessionCard run={makeLiveRun()} specs={[]} stats={S0} compact={compact} onOpenKey={noop} />
      </AnswerProvider>,
    )
  }

  it.each([
    ['desktop', false],
    ['phone', true],
  ])('offers the audit on the %s card for the owner, listing the requests', async (_layout, compact) => {
    const user = userEvent.setup()
    provided(true, compact)
    expect(within(region()).getByRole('button', { name: 'Audit' })).toBeInTheDocument()
    await user.click(within(region()).getByRole('button', { name: 'Audit' }))
    expect(within(screen.getByRole('dialog')).getByText('Request audit')).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByText('Edit')).toBeInTheDocument()
  })

  it.each([
    ['desktop', false],
    ['phone', true],
  ])('renders nothing on the %s card when the list is not available, as for a non-owner', (_layout, compact) => {
    provided(false, compact)
    expect(audit()).toBeNull()
  })

  it('renders nothing outside a provider', () => {
    card(makeLiveRun())
    expect(audit()).toBeNull()
  })
})

// ALY-353 AC-06: a tool that opens no request still shows as waiting, under its own kind, with nothing to answer.
describe('SessionCard of a Codex run that waits without a request (ALY-353 AC-06)', () => {
  it('names codex, says it needs you and offers no answer control', () => {
    requestList.available = true
    requestList.requests = []
    const run = makeLiveRun({ agentKind: 'codex', role: 'session', state: 'waiting_input', attention: 'needs_you', binding: null })
    render(
      <AnswerProvider runId={run.id} needsYou>
        <SessionCard run={run} specs={[]} stats={S0} compact={false} onOpenKey={noop} />
        <AnswerSlot />
      </AnswerProvider>,
    )
    expect(region().querySelector('[data-sub]')).toHaveTextContent(/^codex · plain session · laptop · /)
    expect(region().querySelector('[data-state="needs_you"]')).toHaveTextContent('? needs you')
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    for (const role of ['button', 'textbox', 'radio', 'checkbox']) {
      expect(screen.queryAllByRole(role).filter((el) => el.textContent !== 'Audit')).toEqual([])
    }
  })
})
