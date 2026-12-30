import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { discordInviteUrl } from '@/lib/community-urls'
import { AccountMenu } from '../AccountMenu'
import { MoreScreen } from '../MoreScreen'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => true }))

const INVITE = 'https://discord.gg/abc123'

const wrap = (ui: React.ReactNode) =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <ConfirmProvider>{ui}</ConfirmProvider>
    </MemoryRouter>,
  )

beforeEach(() => {
  mockUseAuth.mockReturnValue({
    ...roleAuth('admin'),
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
    tenant: { id: 'tn', name: 'Acme Dev', type: 'org' },
    logout: vi.fn(),
  })
})
afterEach(() => vi.unstubAllEnvs())

describe('discordInviteUrl (BR-07, D-69)', () => {
  it.each([
    ['', null],
    ['   ', null],
    ['http://discord.gg/x', null],
    ['javascript:alert(1)', null],
    ['not a url', null],
    [`  ${INVITE}  `, INVITE],
  ])('maps %j to %j', (raw, expected) => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', raw)
    expect(discordInviteUrl()).toBe(expected)
  })

  it('is null when unset', () => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', undefined as unknown as string)
    expect(discordInviteUrl()).toBeNull()
  })
})

describe('Discord entry (AC-11)', () => {
  it('AccountMenu shows an external link before Sign out when configured', async () => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', INVITE)
    wrap(<AccountMenu />)
    await userEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    const item = screen.getByRole('menuitem', { name: /Community \(Discord\)/ })
    expect(item).toHaveAttribute('href', INVITE)
    expect(item).toHaveAttribute('target', '_blank')
    expect(item).toHaveAttribute('rel', 'noopener noreferrer')
    const items = screen.getAllByRole('menuitem')
    expect(items.indexOf(item)).toBe(items.length - 2)
    expect(items[items.length - 1]).toHaveTextContent('Sign out')
  })

  it('AccountMenu hides it when not configured', async () => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', '')
    wrap(<AccountMenu />)
    await userEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    expect(screen.queryByRole('menuitem', { name: /Discord/ })).toBeNull()
  })

  it('MoreScreen shows the row in the Account group when configured', () => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', INVITE)
    wrap(<MoreScreen />)
    const group = screen.getByRole('group', { name: 'Account' })
    const link = within(group).getByRole('link', { name: /Community \(Discord\)/ })
    expect(link).toHaveAttribute('href', INVITE)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('MoreScreen hides it when not configured', () => {
    vi.stubEnv('VITE_DISCORD_INVITE_URL', '')
    wrap(<MoreScreen />)
    expect(screen.queryByText(/Discord/)).toBeNull()
  })
})
