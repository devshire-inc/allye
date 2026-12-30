import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { modKeyLabel } from '@/lib/desktop'
import { paneStrings } from '../pane-strings'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { kbWrapper, makeKbSpaceSet, makeKbTree, stubMediaMd, treeAnswers } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), capture: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.menus.shortcuts
const originalMatchMedia = window.matchMedia

function Probe() {
  const { show, request } = useKbDialogs()
  return (
    <>
      <button onClick={() => show({ kind: 'shortcuts' })}>probe-show</button>
      <input aria-label="field" />
      <output data-testid="request">{request?.kind ?? 'none'}</output>
    </>
  )
}
function setup() {
  const Wrapper = kbWrapper('/kb/ALY')
  return render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <Probe />
          <KbDialogHost />
        </KbDialogProvider>
      </ConfirmProvider>
    </Wrapper>,
  )
}

beforeEach(() => {
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(treeAnswers({ ALY: makeKbTree([]) }))
})
afterAll(() => {
  window.matchMedia = originalMatchMedia
})

describe('KbDialogHost: shortcut sheet (AC-04)', () => {
  it('lists every v1 shortcut with the platform modifier and the macOS note', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const dialog = await screen.findByRole('dialog', { name: t.title })
    const list = within(dialog).getByRole('list', { name: t.listLabel })
    expect(within(list).getAllByRole('listitem')).toHaveLength(t.list.length + 2 + paneStrings.shortcuts.length)
    expect(within(list).getByText('Alt+N')).toBeInTheDocument()
    expect(within(list).queryByText(/\{mod\}/)).not.toBeInTheDocument()
    expect(within(dialog).getByText(t.macOptionNote)).toBeInTheDocument()
  })

  it('lists the editor palette, scopes the quick switcher outside editors and says Link stays in the bubble (ALY-136 AC-06, AC-08)', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const list = within(await screen.findByRole('dialog', { name: t.title })).getByRole('list', { name: t.listLabel })
    const rows = within(list)
      .getAllByRole('listitem')
      .map((li) => [li.querySelector('span')!.textContent, li.querySelector('kbd')?.textContent ?? null])
    const mod = modKeyLabel()
    expect(rows.slice(0, 3)).toEqual([
      [t.editor.quickSwitcherOutside, `${mod}+K`],
      [t.editor.editorPalette, `${mod}+K`],
      [t.list[1].label, `${mod}+Enter`],
    ])
    const toolbar = rows.findIndex(([label]) => label === t.editor.toolbarDock)
    expect(rows[toolbar]).toEqual([t.editor.toolbarDock, 'Alt+F10'])
    expect(rows[toolbar + 1]).toEqual([t.editor.linkBubble, null])
    expect(rows.some(([label]) => label === 'Open the quick switcher')).toBe(false)
  })

  it('lists the pane keys after the v1 shortcuts, with the platform modifier (ALY-159 BR-11)', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const list = within(await screen.findByRole('dialog', { name: t.title })).getByRole('list', { name: t.listLabel })
    const rows = within(list)
      .getAllByRole('listitem')
      .map((li) => [li.querySelector('span')!.textContent, li.querySelector('kbd')?.textContent ?? null])
    const mod = modKeyLabel()
    expect(rows.slice(-paneStrings.shortcuts.length)).toEqual(paneStrings.shortcuts.map((p) => [p.label, p.keys.replace('{mod}', mod)]))
    // Tree pane keys (ALY-253.3): Right / Left expand, collapse or move to child and parent; Enter / Space open or toggle.
    expect(rows.map(([, keys]) => keys)).toEqual(expect.arrayContaining(['Right / Left', 'Enter / Space', `${mod}+Up`, '/']))
    expect(rows.map(([, keys]) => keys)).not.toContain('Left / Backspace')
  })

  it('Escape closes it and focus returns to the opener', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    await screen.findByRole('dialog', { name: t.title })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'probe-show' })).toHaveFocus())
  })

  it('Cmd/Ctrl+/ toggles it, except from a text field', async () => {
    setup()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'field' }), { key: '/', ctrlKey: true })
    expect(screen.getByTestId('request')).toHaveTextContent('none')
    fireEvent.keyDown(document.body, { key: '/', ctrlKey: true })
    await screen.findByRole('dialog', { name: t.title })
    expect(screen.getByTestId('request')).toHaveTextContent('shortcuts')
    fireEvent.keyDown(document.body, { key: '/', ctrlKey: true })
    await waitFor(() => expect(screen.getByTestId('request')).toHaveTextContent('none'))
  })

  it('below md it is a sheet with the same content', async () => {
    stubMediaMd(false)
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const dialog = await screen.findByRole('dialog', { name: t.title })
    expect(within(dialog).getByRole('list', { name: t.listLabel })).toBeInTheDocument()
  })
})
