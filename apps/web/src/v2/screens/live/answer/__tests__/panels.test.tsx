import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  LIVE_REQUEST_UUID,
  LIVE_REQUEST_UUID_2,
  OPENCODE_OPTIONS,
  WRITE_OPTIONS,
  makeBashOptionsRequest,
  makeDenyOnlyOptionsRequest,
  makeHighRiskRequest,
  makeOpenCodeOptionsRequest,
  makePartialOptionsRequest,
  makePermissionRequest,
  makeQuestionRequest,
  makeWriteOptionsRequest,
} from '@/test/fixtures/live-requests'
import type { LiveRequest } from '@/types/live.types'

import { PermissionPanel } from '../PermissionPanel'
import { QuestionPanel } from '../QuestionPanel'
import { ARM_DELAY_MS, useArmDelay } from '../use-arm-delay'

// The answer panels (ALY-270 AC-01, AC-02, AC-18, BR-02, BR-03): props in, a decision out, under the safety rules.
// Timers are fake: arming is proven by the clock the hook reads, never by waiting.

const PERMISSION_NOTE = 'Allye does not send the command or path. The description comes from the agent. The terminal can still answer first.'
const PARTIAL_NOTE = 'The terminal may offer more options.'
const OPENCODE_ALWAYS =
  'In OpenCode, “always” is saved for this project, for later sessions too. It covers more than this one call and can release other requests that wait. Only OpenCode shows the exact rule.'
const OPENCODE_NO = 'In OpenCode, “No” also refuses the requests asked together with this one. Without a message it also ends the turn.'
const DENY = { id: 'deny', label: 'No', scope: 'once' }
const ONE_TIME_NOTE = 'Your answer goes back to the session as a signed one-time request; the terminal can still answer first.'

const arm = (ms = ARM_DELAY_MS) => act(() => vi.advanceTimersByTime(ms))
const button = (name: string) => screen.getByRole('button', { name })

function setHidden(hidden: boolean) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

/** A controlled IntersectionObserver: `report` is the browser telling every live observer where its element is. */
function stubObserver() {
  const live = new Set<{ cb: IntersectionObserverCallback; el: Element }>()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private entry?: { cb: IntersectionObserverCallback; el: Element }
      constructor(private cb: IntersectionObserverCallback) {}
      observe(el: Element) {
        this.entry = { cb: this.cb, el }
        live.add(this.entry)
      }
      disconnect() {
        if (this.entry) live.delete(this.entry)
      }
      unobserve() {}
      takeRecords() {
        return []
      }
    },
  )
  return {
    live,
    report(isIntersecting: boolean) {
      act(() => live.forEach(({ cb }) => cb([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)))
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useArmDelay (AC-18)', () => {
  const panel = { current: document.createElement('div') }

  it('holds exactly 600 ms', () => {
    expect(ARM_DELAY_MS).toBe(600)
    const { result } = renderHook(() => useArmDelay('a', panel))
    expect(result.current).toBe(false)
    arm(599)
    expect(result.current).toBe(false)
    arm(1)
    expect(result.current).toBe(true)
  })

  it('is disarmed in the first render of a new id, and does not remember an id it left', () => {
    const seen: [string, boolean][] = []
    const { rerender } = renderHook(
      ({ id }) => {
        const armed = useArmDelay(id, panel)
        seen.push([id, armed])
        return armed
      },
      { initialProps: { id: 'a' } },
    )
    arm()
    expect(seen.at(-1)).toEqual(['a', true])
    rerender({ id: 'b' })
    expect(seen.filter(([id, armed]) => id === 'b' && armed)).toEqual([])
    rerender({ id: 'a' })
    arm(ARM_DELAY_MS - 1)
    expect(seen.at(-1)).toEqual(['a', false])
    arm(1)
    expect(seen.at(-1)).toEqual(['a', true])
  })

})

describe('on screen (AC-18, stable and visible)', () => {
  const allow = () => button('Yes')

  function renderInScroller() {
    const observer = stubObserver()
    render(
      <div data-testid="scroller">
        <div data-testid="sibling" />
        <PermissionPanel request={makeWriteOptionsRequest()} onDecide={vi.fn()} />
      </div>,
    )
    return observer
  }

  it('never arms off screen, before or after the first report', () => {
    const { report } = renderInScroller()
    arm(ARM_DELAY_MS * 3)
    expect(allow()).toBeDisabled()
    report(false)
    arm(ARM_DELAY_MS * 3)
    expect(allow()).toBeDisabled()
  })

  it('disarms when the panel leaves, and counts from zero when it comes back', () => {
    const { report } = renderInScroller()
    report(true)
    arm()
    expect(allow()).toBeEnabled()
    report(false)
    expect(allow()).toBeDisabled()
    report(true)
    expect(allow()).toBeDisabled()
    arm(ARM_DELAY_MS - 1)
    expect(allow()).toBeDisabled()
    arm(1)
    expect(allow()).toBeEnabled()
  })

  it.each([
    ['an ancestor', () => screen.getByTestId('scroller')],
    ['the page', () => document],
  ])('disarms and restarts on a scroll of %s', (_, target) => {
    const { report } = renderInScroller()
    report(true)
    arm()
    expect(allow()).toBeEnabled()
    fireEvent.scroll(target())
    expect(allow()).toBeDisabled()
    arm(ARM_DELAY_MS - 1)
    fireEvent.scroll(target())
    arm(ARM_DELAY_MS - 1)
    expect(allow()).toBeDisabled()
    arm(1)
    expect(allow()).toBeEnabled()
  })

  it('ignores a scroll of anything that does not carry the panel', () => {
    const { report } = renderInScroller()
    report(true)
    arm()
    fireEvent.scroll(screen.getByTestId('sibling'))
    fireEvent.scroll(allow())
    expect(allow()).toBeEnabled()
  })

  it('keeps the hidden-page rule while on screen', () => {
    const { report } = renderInScroller()
    report(true)
    setHidden(true)
    arm(ARM_DELAY_MS * 3)
    expect(allow()).toBeDisabled()
    setHidden(false)
    arm(ARM_DELAY_MS - 1)
    expect(allow()).toBeDisabled()
    arm(1)
    expect(allow()).toBeEnabled()
  })

})

describe('PermissionPanel', () => {
  function renderPanel(request: LiveRequest = makeWriteOptionsRequest(), disabled?: boolean, restartKey?: number) {
    const onDecide = vi.fn()
    const view = render(<PermissionPanel request={request} onDecide={onDecide} disabled={disabled} restartKey={restartKey} />)
    return { onDecide, ...view }
  }
  const labels = () => screen.getAllByRole('button').map((b) => b.textContent)

  describe('content (AC-01, AC-02, AC-06, BR-02)', () => {
    it('shows the tool, the phrase and the risk with the permission note', () => {
      renderPanel(makeWriteOptionsRequest({ tool: 'Edit', phrase: 'Edit src/app.ts' }))
      expect(screen.getByText('permission · Edit')).toBeInTheDocument()
      expect(screen.getByText('Edit src/app.ts')).toBeInTheDocument()
      expect(screen.getByText('normal risk')).toBeInTheDocument()
      expect(screen.getByText(PERMISSION_NOTE)).toBeInTheDocument()
      expect(screen.queryByText(PARTIAL_NOTE)).not.toBeInTheDocument()
    })

    it('renders Deny first, then every other option in wire order, with its mark', () => {
      renderPanel(makeBashOptionsRequest())
      expect(labels()).toEqual(['No', 'Yes', 'Yes, and do not ask again for this commandchanges mode'])
      const group = screen.getByRole('group', { name: 'Permission request' })
      expect(within(group).getByRole('button', { name: /^Yes, and do not ask again for this command\s*changes mode$/ })).toBeInTheDocument()
    })

    it.each([
      ['session', 'this session'],
      ['folder', 'whole folder'],
      ['persistent', 'persists'],
      ['mode', 'changes mode'],
      ['something-new', 'changes mode'],
    ])('marks scope %s as "%s"', (scope, mark) => {
      renderPanel(makeWriteOptionsRequest({ options: [{ id: 'x', label: 'Do it', scope }, DENY] }))
      expect(button(`Do it ${mark}`)).toBeInTheDocument()
      expect(screen.getByText(mark)).toBeInTheDocument()
    })

    it('puts the optional message at any risk, with Deny first and a gap before the allow options', () => {
      renderPanel(makeWriteOptionsRequest())
      expect(screen.getByRole('textbox', { name: 'Message (optional)' })).toHaveAttribute('maxlength', '200')
      const [deny, allow] = [button('No'), button('Yes')]
      expect(deny.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(deny).toHaveClass('bg-ay-red')
      expect(allow).toHaveClass('border-ay-b2')
      expect(allow).not.toHaveClass('bg-ay-a')
      expect(allow).toHaveClass('w-full', 'min-h-ay-40')
      expect(allow).toHaveAttribute('type', 'button')
    })

    it('shows a high risk for what it is, and still lists the options it was served', () => {
      renderPanel(makeHighRiskRequest({ options: WRITE_OPTIONS }))
      expect(screen.getByText('high risk')).toBeInTheDocument()
      expect(button('Yes')).toBeInTheDocument()
    })

    it('treats a risk it does not know as high in the label', () => {
      renderPanel(makeWriteOptionsRequest({ risk: 'critical' as LiveRequest['risk'] }))
      expect(screen.getByText('high risk')).toBeInTheDocument()
    })

    it.each([[undefined], [null], [[]]])('offers no option without a list (%j): the terminal hint alone', (options) => {
      renderPanel(makePermissionRequest({ options }))
      expect(screen.queryAllByRole('button')).toHaveLength(0)
      expect(screen.getByText('answer in the terminal')).toBeInTheDocument()
    })

    it('offers only Deny and the terminal hint when Deny is the only option', () => {
      renderPanel(makeDenyOnlyOptionsRequest())
      expect(labels()).toEqual(['No'])
      expect(screen.getByRole('textbox', { name: 'Message (optional)' })).toBeInTheDocument()
      expect(screen.getByText('answer in the terminal')).toBeInTheDocument()
    })

    it.each([
      ['null', null],
      ['empty', ''],
      ['only invisible characters', '\u200b \u202e\n'],
    ])('offers no allow option without a readable phrase (%s), and keeps Deny', (_, phrase) => {
      renderPanel(makeWriteOptionsRequest({ phrase }))
      expect(labels()).toEqual(['No'])
      expect(screen.getByText('answer in the terminal')).toBeInTheDocument()
      expect(screen.getByText('No details available')).toBeInTheDocument()
      expect(screen.getByText('permission · Edit')).toBeInTheDocument()
    })

    it('does not render an option whose label cleans to nothing', () => {
      renderPanel(makeWriteOptionsRequest({ options: [{ id: 'blank', label: '\u200b  ', scope: 'once' }, ...WRITE_OPTIONS] }))
      expect(labels()).toEqual(['No', 'Yes', 'Yes, during this sessionthis session'])
    })

    it('adds the partial note only when the list is partial', () => {
      renderPanel(makePartialOptionsRequest())
      expect(screen.getByText(PERMISSION_NOTE)).toBeInTheDocument()
      expect(screen.getByText(PARTIAL_NOTE)).toBeInTheDocument()
    })

  })

  describe('the OpenCode words (ALY-358 AC-01, AC-02, BR-02)', () => {
    const [ONCE, ALWAYS] = OPENCODE_OPTIONS
    const renderKind = (agentKind: string | null | undefined, over: Partial<LiveRequest> = {}) =>
      render(<PermissionPanel request={makeOpenCodeOptionsRequest(over)} agentKind={agentKind} onDecide={vi.fn()} />)
    const shown = () => [OPENCODE_ALWAYS, OPENCODE_NO].filter((words) => screen.queryByText(words) !== null)

    it.each<[string, Partial<LiveRequest>, string[]]>([
      ['both options', {}, [OPENCODE_ALWAYS, OPENCODE_NO]],
      ['no allow_always, whatever the label and scope say', { options: [{ ...ALWAYS, id: 'allow_session', scope: 'always' }, DENY] }, [OPENCODE_NO]],
      ['no deny, whatever the label says', { options: [{ ...ONCE, label: 'No' }, ALWAYS] }, [OPENCODE_ALWAYS]],
      ['an unreadable phrase, which hides every allow option', { phrase: '\u200b' }, [OPENCODE_NO]],
      ['options with blank labels, which are not drawn', { options: [ONCE, { ...ALWAYS, label: ' ' }, { ...DENY, label: '' }] }, []],
    ])('follow the options drawn: %s', (_, over, expected) => {
      renderKind('opencode', over)
      expect(shown()).toEqual(expected)
    })

    it.each([[undefined], [null], ['claude-code'], ['codex'], ['OpenCode'], ['something-new'], ['constructor']])('leave the panel of kind %s as it is today', (kind) => {
      const { container } = renderKind(kind)
      expect(container).not.toHaveTextContent('In OpenCode')
      expect(labels()).toEqual(['No', 'Yes', 'Yes, always allowpersists'])
    })

    it('restart the arm delay when they arrive late', () => {
      const request = makeOpenCodeOptionsRequest()
      const { rerender } = render(<PermissionPanel request={request} onDecide={vi.fn()} />)
      arm()
      expect(button('Yes')).toBeEnabled()
      rerender(<PermissionPanel request={request} agentKind="opencode" onDecide={vi.fn()} />)
      expect(button('Yes')).toBeDisabled()
      arm()
      expect(button('Yes')).toBeEnabled()
    })
  })

  describe('server text (BR-03)', () => {
    it('renders the phrase as one clean plain text node, cut at 300 code points', () => {
      const { container } = renderPanel(makeWriteOptionsRequest({ phrase: `<a href="https://x.test">go</a>\u202e\n${'y'.repeat(400)}` }))
      expect(container.querySelector('a')).toBeNull()
      expect(container.querySelector('[title]')).toBeNull()
      expect(screen.getByText(`<a href="https://x.test">go</a> ${'y'.repeat(300 - 32)}…`)).toBeInTheDocument()
    })

    it('renders an option label as plain safe text, cut at 100 code points', () => {
      const { container } = renderPanel(makeWriteOptionsRequest({ options: [{ id: 'a', label: `<b>x</b>\u202e${'z'.repeat(200)}`, scope: 'once' }] }))
      expect(container.querySelector('b')).toBeNull()
      expect(container.textContent).toContain(`<b>x</b> ${'z'.repeat(100 - 9)}…`)
    })
  })

  describe('decisions (AC-04, BR-04)', () => {
    it('emits the option id alone', () => {
      const { onDecide } = renderPanel()
      arm()
      fireEvent.click(button('Yes, during this session this session'))
      expect(onDecide.mock.calls).toEqual([[{ option: 'allow_session' }]])
    })

    it('emits deny with its id, and with the cleaned message only when there is one', () => {
      const { onDecide } = renderPanel()
      arm()
      const field = screen.getByRole('textbox', { name: 'Message (optional)' })
      fireEvent.click(button('No'))
      fireEvent.change(field, { target: { value: '   ' } })
      fireEvent.click(button('No'))
      fireEvent.change(field, { target: { value: '  not this one  ' } })
      fireEvent.click(button('No'))
      expect(onDecide.mock.calls).toEqual([[{ option: 'deny' }], [{ option: 'deny' }], [{ option: 'deny', message: 'not this one' }]])
    })

    it('never sends the message with an allow option', () => {
      const { onDecide } = renderPanel()
      arm()
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'secret words' } })
      fireEvent.click(button('Yes'))
      expect(onDecide.mock.calls).toEqual([[{ option: 'allow_once' }]])
    })

    it('never decides on Enter: no form, and the message field does not submit', () => {
      const { onDecide, container } = renderPanel()
      arm()
      expect(container.querySelector('form')).toBeNull()
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
      fireEvent.keyUp(screen.getByRole('textbox'), { key: 'Enter' })
      expect(onDecide).not.toHaveBeenCalled()
    })

    it('blocks everything while the caller disables it', () => {
      renderPanel(makeWriteOptionsRequest(), true)
      arm()
      for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
      expect(screen.getByRole('textbox')).toBeDisabled()
    })
  })

  describe('safety rules (AC-03, AC-18)', () => {
    const names = ['No', 'Yes', 'Yes, during this session this session']

    it('keeps every option disabled until the panel stood for 600 ms', () => {
      const { onDecide } = renderPanel()
      for (const name of names) expect(button(name)).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      for (const name of names) {
        expect(button(name)).toBeDisabled()
        fireEvent.click(button(name))
      }
      expect(onDecide).not.toHaveBeenCalled()
      arm(1)
      for (const name of names) expect(button(name)).toBeEnabled()
    })

    it('late options stay disabled for 600 ms from the moment they arrive', () => {
      const { rerender } = render(<PermissionPanel request={makePermissionRequest({ options: [DENY] })} onDecide={vi.fn()} />)
      arm()
      expect(button('No')).toBeEnabled()
      rerender(<PermissionPanel request={makeWriteOptionsRequest()} onDecide={vi.fn()} />)
      for (const name of names) expect(button(name)).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      expect(button('Yes')).toBeDisabled()
      arm(1)
      expect(button('Yes')).toBeEnabled()
    })

    it('restarts when the offered ids change, and when the phrase gate flips', () => {
      const { rerender } = render(<PermissionPanel request={makeWriteOptionsRequest()} onDecide={vi.fn()} />)
      arm()
      rerender(<PermissionPanel request={makeBashOptionsRequest()} onDecide={vi.fn()} />)
      expect(button('Yes')).toBeDisabled()
      arm()
      expect(button('Yes')).toBeEnabled()
      rerender(<PermissionPanel request={makeBashOptionsRequest({ phrase: '' })} onDecide={vi.fn()} />)
      expect(button('No')).toBeDisabled()
      arm()
      expect(button('No')).toBeEnabled()
      rerender(<PermissionPanel request={makeBashOptionsRequest()} onDecide={vi.fn()} />)
      expect(button('No')).toBeDisabled()
    })

    it.each([
      ['scope', { id: 'allow_once', label: 'Yes', scope: 'persistent' }],
      ['label', { id: 'allow_once', label: 'Yes, and keep the grant', scope: 'once' }],
    ])('restarts when the same ids come back with a different %s', (_, changed) => {
      const { rerender } = render(<PermissionPanel request={makeWriteOptionsRequest({ options: [DENY, WRITE_OPTIONS[0]] })} onDecide={vi.fn()} />)
      arm()
      expect(button('Yes')).toBeEnabled()
      rerender(<PermissionPanel request={makeWriteOptionsRequest({ options: [DENY, changed] })} onDecide={vi.fn()} />)
      for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      expect(button('No')).toBeDisabled()
      arm(1)
      for (const b of screen.getAllByRole('button')) expect(b).toBeEnabled()
    })

    it('restarts when the phrase changes with the same options', () => {
      const { rerender } = render(<PermissionPanel request={makeWriteOptionsRequest({ phrase: 'Edit a.ts' })} onDecide={vi.fn()} />)
      arm()
      expect(button('Yes')).toBeEnabled()
      rerender(<PermissionPanel request={makeWriteOptionsRequest({ phrase: 'Delete everything' })} onDecide={vi.fn()} />)
      expect(button('Yes')).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      expect(button('Yes')).toBeDisabled()
      arm(1)
      expect(button('Yes')).toBeEnabled()
    })

    it('does not restart when the same options arrive again', () => {
      const { rerender } = render(<PermissionPanel request={makeWriteOptionsRequest()} onDecide={vi.fn()} />)
      arm()
      rerender(<PermissionPanel request={makeWriteOptionsRequest({ options: [...WRITE_OPTIONS] })} onDecide={vi.fn()} />)
      expect(button('Yes')).toBeEnabled()
    })

    it('re-disables every control for 600 ms when restartKey changes', () => {
      const onDecide = vi.fn()
      const request = makeWriteOptionsRequest()
      const { rerender } = render(<PermissionPanel request={request} onDecide={onDecide} restartKey={0} />)
      arm()
      expect(button('Yes')).toBeEnabled()
      rerender(<PermissionPanel request={request} onDecide={onDecide} restartKey={1} />)
      for (const name of names) expect(button(name)).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      expect(button('No')).toBeDisabled()
      arm(1)
      expect(button('No')).toBeEnabled()
    })

    it('starts over, in the same commit, when the request id changes, and again coming back to the first id', () => {
      const onDecide = vi.fn()
      const first = makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID })
      const second = makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2 })
      const { rerender } = render(<PermissionPanel request={first} onDecide={onDecide} />)
      arm()
      rerender(<PermissionPanel request={second} onDecide={onDecide} />)
      expect(button('Yes')).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      rerender(<PermissionPanel request={first} onDecide={onDecide} />)
      expect(button('Yes')).toBeDisabled()
      arm(ARM_DELAY_MS - 1)
      expect(button('Yes')).toBeDisabled()
      arm(1)
      expect(button('Yes')).toBeEnabled()
    })

    it('forgets the message when the request id changes', () => {
      const onDecide = vi.fn()
      const { rerender } = render(<PermissionPanel request={makeWriteOptionsRequest()} onDecide={onDecide} />)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'for the first one' } })
      rerender(<PermissionPanel request={makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2 })} onDecide={onDecide} />)
      expect(screen.getByRole('textbox')).toHaveValue('')
    })

    it('does not count a hidden tab as visible, and starts over when the tab hides', () => {
      setHidden(true)
      renderPanel()
      arm(ARM_DELAY_MS * 3)
      expect(button('Yes')).toBeDisabled()
      setHidden(false)
      arm(ARM_DELAY_MS - 1)
      expect(button('Yes')).toBeDisabled()
      arm(1)
      expect(button('Yes')).toBeEnabled()
      setHidden(true)
      expect(button('Yes')).toBeDisabled()
    })

  })
})

describe('QuestionPanel', () => {
  function renderPanel(request: LiveRequest = makeQuestionRequest(), disabled?: boolean) {
    const onDecide = vi.fn()
    const view = render(<QuestionPanel request={request} onDecide={onDecide} disabled={disabled} />)
    return { onDecide, ...view }
  }
  const group = (name: string | RegExp) => within(screen.getByRole('group', { name }))
  const SCOPE = /Which scope/
  const CHECKS = /Which checks/
  const singleOne = (questions: LiveRequest['questions']) => makeQuestionRequest({ questions })

  describe('content (AC-01, BR-03)', () => {
    it('renders each question with its options, an Other field per question, one Send and the one-time note', () => {
      renderPanel()
      expect(screen.getByText('Scope')).toBeInTheDocument()
      expect(group(SCOPE).getByRole('button', { name: /This slice/ })).toHaveAccessibleName(/Only the current slice/)
      expect(group(SCOPE).getByRole('button', { name: 'The whole spec' })).toHaveAttribute('aria-pressed', 'false')
      expect(group(CHECKS).getByRole('checkbox', { name: 'Unit' })).not.toBeChecked()
      expect(group(CHECKS).getByRole('checkbox', { name: 'Lint' })).not.toBeChecked()
      for (const name of [SCOPE, CHECKS]) {
        expect(group(name).getByRole('textbox', { name: 'Other' })).toHaveAttribute('placeholder', 'Type an answer')
        expect(group(name).getByRole('textbox', { name: 'Other' })).toHaveAttribute('maxlength', '500')
      }
      expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1)
      expect(screen.getByText(ONE_TIME_NOTE)).toBeInTheDocument()
    })

    it('preselects nothing', () => {
      renderPanel()
      for (const option of screen.getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed'))) {
        expect(option).toHaveAttribute('aria-pressed', 'false')
      }
      for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked()
    })

    it('has nothing to send for an empty question list', () => {
      renderPanel(singleOne([]))
      arm()
      expect(button('Send')).toBeDisabled()
    })

  })

  describe('server text (BR-03)', () => {
    it('renders every text clean and capped, as plain text, with no link, markup or title', () => {
      const { container } = renderPanel(
        singleOne([
          {
            header: `<b>${'h'.repeat(50)}`,
            question: `\u202e${'q'.repeat(450)}`,
            options: [{ label: `[x](https://x.test)${'l'.repeat(120)}`, description: 'd'.repeat(350) }],
          },
        ]),
      )
      expect(container.querySelector('a, b, [title]')).toBeNull()
      expect(screen.getByText(`<b>${'h'.repeat(37)}…`)).toBeInTheDocument()
      expect(screen.getByText(`${'q'.repeat(400)}…`)).toBeInTheDocument()
      expect(screen.getByText(`[x](https://x.test)${'l'.repeat(81)}…`)).toBeInTheDocument()
      expect(screen.getByText(`${'d'.repeat(300)}…`)).toBeInTheDocument()
    })

    it('falls back to fixed text when a text cleans to nothing, and leaves out what is optional', () => {
      renderPanel(singleOne([{ header: '\u200b', question: '\u200b', options: [{ label: '\u200b', description: '\u200b' }] }]))
      expect(screen.getByRole('group', { name: 'Question 1' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Option 1' })).toBeInTheDocument()
    })
  })

  describe('answering (AC-01)', () => {
    it('submits by question and option index; labels never travel', () => {
      const { onDecide } = renderPanel()
      arm()
      fireEvent.click(group(SCOPE).getByRole('button', { name: 'The whole spec' }))
      fireEvent.click(group(CHECKS).getByRole('checkbox', { name: 'Lint' }))
      fireEvent.click(group(CHECKS).getByRole('checkbox', { name: 'Unit' }))
      fireEvent.click(button('Send'))
      expect(onDecide.mock.calls).toEqual([[{ answers: [{ q: 0, picks: [1] }, { q: 1, picks: [0, 1] }] }]])
    })

    it('never submits on a pick', () => {
      const { onDecide } = renderPanel()
      arm()
      fireEvent.click(group(SCOPE).getByRole('button', { name: /This slice/ }))
      fireEvent.click(group(CHECKS).getByRole('checkbox', { name: 'Unit' }))
      expect(onDecide).not.toHaveBeenCalled()
    })

    it('keeps one pick for a single choice, and a second click clears it', () => {
      const { onDecide } = renderPanel(singleOne([{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }]))
      arm()
      fireEvent.click(button('A'))
      fireEvent.click(button('B'))
      expect(button('A')).toHaveAttribute('aria-pressed', 'false')
      expect(button('B')).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(button('Send'))
      expect(onDecide).toHaveBeenLastCalledWith({ answers: [{ q: 0, picks: [1] }] })
      fireEvent.click(button('B'))
      expect(button('B')).toHaveAttribute('aria-pressed', 'false')
      expect(button('Send')).toBeDisabled()
    })

    it('drops a multiple-choice pick on a second click', () => {
      const { onDecide } = renderPanel(singleOne([{ question: 'Pick some', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }]))
      arm()
      fireEvent.click(screen.getByRole('checkbox', { name: 'A' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'B' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'A' }))
      fireEvent.click(button('Send'))
      expect(onDecide.mock.calls).toEqual([[{ answers: [{ q: 0, picks: [1] }] }]])
    })

    it('takes an Other alone, cleaned, with an empty pick list', () => {
      const { onDecide } = renderPanel(singleOne([{ question: 'Pick one', options: [{ label: 'A' }] }]))
      arm()
      fireEvent.change(screen.getByRole('textbox', { name: 'Other' }), { target: { value: '  my own\u200b answer ' } })
      fireEvent.click(button('Send'))
      expect(onDecide.mock.calls).toEqual([[{ answers: [{ q: 0, picks: [], other: 'my own answer' }] }]])
    })

    it('holds Send until every question has a pick or an Other', () => {
      renderPanel()
      arm()
      expect(button('Send')).toBeDisabled()
      fireEvent.click(group(SCOPE).getByRole('button', { name: /This slice/ }))
      expect(button('Send')).toBeDisabled()
      const other = group(CHECKS).getByRole('textbox', { name: 'Other' })
      fireEvent.change(other, { target: { value: ' \u200b ' } })
      expect(button('Send')).toBeDisabled()
      fireEvent.change(other, { target: { value: 'typecheck' } })
      expect(button('Send')).toBeEnabled()
    })

    it('never sends on Enter: no form, and the Other field does not submit', () => {
      const { onDecide, container } = renderPanel(singleOne([{ question: 'Pick one', options: [{ label: 'A' }] }]))
      arm()
      expect(container.querySelector('form')).toBeNull()
      const other = screen.getByRole('textbox', { name: 'Other' })
      fireEvent.change(other, { target: { value: 'mine' } })
      fireEvent.keyDown(other, { key: 'Enter' })
      fireEvent.keyUp(other, { key: 'Enter' })
      expect(onDecide).not.toHaveBeenCalled()
    })

    it('blocks everything while the caller disables it', () => {
      renderPanel(undefined, true)
      arm()
      fireEvent.click(group(SCOPE).getByRole('button', { name: /This slice/ }))
      expect(group(SCOPE).getByRole('button', { name: /This slice/ })).toBeDisabled()
      expect(group(CHECKS).getByRole('checkbox', { name: 'Unit' })).toBeDisabled()
      for (const field of screen.getAllByRole('textbox')) expect(field).toBeDisabled()
      expect(button('Send')).toBeDisabled()
    })
  })

  describe('safety rules (AC-18, NFR-03)', () => {
    const answered = singleOne([{ question: 'Pick one', options: [{ label: 'A' }] }])

    it('keeps Send disabled for 600 ms, whatever is picked, while the picks stay usable', () => {
      const { onDecide } = renderPanel(answered)
      fireEvent.click(button('A'))
      expect(button('A')).toHaveAttribute('aria-pressed', 'true')
      arm(ARM_DELAY_MS - 1)
      expect(button('Send')).toBeDisabled()
      fireEvent.click(button('Send'))
      expect(onDecide).not.toHaveBeenCalled()
      arm(1)
      expect(button('Send')).toBeEnabled()
    })

    it('forgets the picks and the text, and starts the delay over, when the request id changes', () => {
      const onDecide = vi.fn()
      const { rerender } = render(<QuestionPanel request={answered} onDecide={onDecide} />)
      arm()
      fireEvent.click(button('A'))
      fireEvent.change(screen.getByRole('textbox', { name: 'Other' }), { target: { value: 'for the first one' } })
      rerender(<QuestionPanel request={{ ...answered, id: LIVE_REQUEST_UUID_2 }} onDecide={onDecide} />)
      expect(button('A')).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('textbox', { name: 'Other' })).toHaveValue('')
      expect(button('Send')).toBeDisabled()
      fireEvent.click(button('A'))
      expect(button('Send')).toBeDisabled()
      arm()
      expect(button('Send')).toBeEnabled()
    })

  })
})
