import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTreeNode } from '@/types/kb.types'
import { KbPathBar } from '../KbPathBar'
import { paneStrings } from '../pane-strings'
import { makeKbTreeNode } from './harness'

// ALY-253.5 (F29): the crumbs `kb / <space> / <folders…> / <page>`: kb opens the root overview, the space its overview,
// each folder its folder overview; the page is the current item. No sibling menus and no fold (the board path is plain).

const t = paneStrings.pathBar

function node(id: string, parent: string | null, title: string, extra: Partial<KbTreeNode> = {}): KbTreeNode {
  return makeKbTreeNode(id, { parent_id: parent, title, position: id, has_children: true, ...extra })
}
function chain(depth: number): KbTreeNode[] {
  const out: KbTreeNode[] = []
  for (let i = 1; i <= depth; i++) out.push(node(`n${i}`, i === 1 ? null : `n${i - 1}`, `Level ${i}`))
  return out
}
function Where() {
  const { pathname, search } = useLocation()
  return <div data-testid="where">{pathname + search}</div>
}
function setup(ancestors: KbTreeNode[], title = 'Page', spaceName = 'Allye') {
  return render(
    <MemoryRouter initialEntries={['/kb/ALY/x']}>
      <KbPathBar page={{ id: 'page', title }} spaceKey="ALY" spaceName={spaceName} ancestors={ancestors} />
      <Where />
    </MemoryRouter>,
  )
}
const nav = () => screen.getByRole('navigation', { name: t.label })

describe('KbPathBar links', () => {
  it('shows kb, the space and every folder as overview links with the page last and not a link', () => {
    setup(chain(3))
    const bar = within(nav())
    expect(bar.getByRole('link', { name: t.root })).toHaveAttribute('href', '/kb')
    expect(bar.getByRole('link', { name: t.root })).toHaveAttribute('title', kbStrings.shell.pageTitle)
    expect(bar.getByRole('link', { name: 'Allye' })).toHaveAttribute('href', '/kb/ALY')
    expect(bar.getByRole('link', { name: 'Level 1' })).toHaveAttribute('href', '/kb/ALY?level=n1xxxxxxxx')
    expect(bar.getByRole('link', { name: 'Level 3' })).toHaveAttribute('href', '/kb/ALY?level=n3xxxxxxxx')
    const current = bar.getByText('Page')
    expect(current).toHaveAttribute('aria-current', 'page')
    expect(current.closest('a')).toBeNull()
    expect(bar.getAllByRole('listitem')).toHaveLength(6)
  })

  it('links a folder whose short id is not one to the space overview, never to a built path', () => {
    setup([node('bad', null, 'Odd', { short_id: '../evil' })])
    expect(within(nav()).getByRole('link', { name: 'Odd' })).toHaveAttribute('href', '/kb/ALY')
  })

  it('navigates in-app on a plain click and leaves modified clicks to the browser', async () => {
    const user = userEvent.setup()
    setup(chain(3))
    await user.keyboard('{Control>}')
    await user.click(within(nav()).getByRole('link', { name: 'Level 1' }))
    await user.keyboard('{/Control}')
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/ALY/x')
    await user.click(within(nav()).getByRole('link', { name: 'Level 1' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/ALY?level=n1xxxxxxxx')
  })

  it('no anchor opens a new tab without rel noopener noreferrer', () => {
    setup(chain(6))
    for (const a of nav().querySelectorAll('a')) {
      if (a.getAttribute('target') === '_blank') expect(a).toHaveAttribute('rel', 'noopener noreferrer')
      else expect(a.hasAttribute('target')).toBe(false)
    }
  })

  it('keeps long, right-to-left and emoji titles as plain text with a full-title tooltip, on one line with an ellipsis', () => {
    const rtl = 'مرحبا بالعالم '.repeat(10)
    const long = '📚 Guide '.repeat(12).trim()
    setup([node('a', null, `${rtl}<b>x</b>`)], long)
    const link = within(nav()).getByRole('link', { name: `${rtl}<b>x</b>` })
    expect(link).toHaveAttribute('dir', 'auto')
    expect(link).toHaveAttribute('title', `${rtl}<b>x</b>`)
    expect(link).toHaveClass('truncate')
    expect(link.className).not.toContain('break-words')
    expect(nav().querySelector('b')).toBeNull()
    const current = within(nav()).getByText(long)
    expect(current).toHaveAttribute('aria-current', 'page')
    expect(current).toHaveAttribute('title', long)
    expect(current).toHaveClass('truncate')
  })

  it('shows every folder of a deep path, with no sibling menu and no fold control', () => {
    setup(chain(8))
    const bar = within(nav())
    for (let i = 1; i <= 8; i++) expect(bar.getByRole('link', { name: `Level ${i}` })).toBeInTheDocument()
    expect(bar.queryAllByRole('button')).toEqual([])
  })

  it('an empty title reads Untitled', () => {
    setup([node('a', null, '')], '')
    expect(within(nav()).getByRole('link', { name: kbStrings.shell.untitled })).toBeInTheDocument()
    expect(within(nav()).getByText(kbStrings.shell.untitled, { selector: '[aria-current]' })).toBeInTheDocument()
  })
})
