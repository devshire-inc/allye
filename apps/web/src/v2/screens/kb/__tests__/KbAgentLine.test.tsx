import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kbService } from '@/services/kb.service'
import type { KbSpaceActivity, KbSpaceActivityItem, KbTreeNode } from '@/types/kb.types'
import { KbAgentLine } from '../KbAgentLine'
import { kbHomeStrings } from '../kb-home-state'
import { kbCodedError, kbWrapper, makeKbTreeNode } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u-ana', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaceActivity: vi.fn() } }
})

const svc = vi.mocked(kbService)
const h = kbHomeStrings.spaceHome.agentLine

const NODES: KbTreeNode[] = [
  makeKbTreeNode('dec', { title: 'Decisions', position: 'a' }),
  makeKbTreeNode('dec-1', { title: 'Use Postgres', parent_id: 'dec' }),
  makeKbTreeNode('chg', { title: 'Changelog', position: 'b' }),
]

function item(id: string, overrides: Partial<KbSpaceActivityItem> = {}): KbSpaceActivityItem {
  return {
    id,
    short_id: id.padEnd(10, 'x').slice(0, 10),
    url_path: `/kb/ALY/${id}-${id.padEnd(10, 'x').slice(0, 10)}`,
    space_kind: 'project',
    title: id,
    updated_at: '2026-10-19T10:00:00Z',
    actor_id: 'u-ana',
    source: 'agent',
    actor_client: 'claude-code',
    mission_ref: null,
    ...overrides,
  }
}

function activity(count: number, items: KbSpaceActivityItem[]): KbSpaceActivity {
  return { space_id: 's1', agent_updates_24h: count, items }
}

function setup(nodes: KbTreeNode[] = NODES) {
  const Wrapper = kbWrapper('/kb/ALY')
  return render(
    <Wrapper>
      <KbAgentLine spaceKey="ALY" nodes={nodes} />
    </Wrapper>,
  )
}

beforeEach(() => {
  auth.current = { user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaceActivity.mockReset()
})
afterEach(() => vi.clearAllMocks())

describe('KbAgentLine (AC-06, AC-07)', () => {
  it('shows the count, touched sections, actor name and mission label as plain text', async () => {
    svc.spaceActivity.mockResolvedValue(
      activity(3, [item('dec-1', { mission_ref: 'ALY-160' }), item('chg', { actor_id: 'u-ana' })]),
    )
    setup()
    const line = await screen.findByTestId('kb-agent-line')
    await waitFor(() => expect(line).toHaveTextContent('3 agent updates today'))
    expect(line).toHaveTextContent('Decisions')
    expect(line).toHaveTextContent('Changelog')
    expect(line).toHaveTextContent('Ana Souza')
    expect(line).toHaveTextContent('ALY-160')
    expect(line).not.toHaveAttribute('aria-live')
    expect(line.querySelector('[aria-live],[role="status"],[role="alert"]')).toBeNull()
    expect(svc.spaceActivity).toHaveBeenCalledWith('ALY', expect.objectContaining({ limit: expect.any(Number) }))
  })

  it('has no review, verified or approve control', async () => {
    svc.spaceActivity.mockResolvedValue(activity(1, [item('dec-1')]))
    setup()
    const line = await screen.findByTestId('kb-agent-line')
    expect(line.querySelectorAll('button, a, input, [role="button"]')).toHaveLength(0)
    expect(line.textContent ?? '').not.toMatch(/review|verified|approv/i)
  })

  it('never shows a raw actor id; unknown actors fall back to the client or are hidden', async () => {
    svc.spaceActivity.mockResolvedValue(
      activity(2, [
        item('dec-1', { actor_id: 'raw-uuid-1234', actor_client: 'claude-code' }),
        item('chg', { actor_id: 'raw-uuid-9999', actor_client: null }),
      ]),
    )
    setup()
    const line = await screen.findByTestId('kb-agent-line')
    expect(line).toHaveTextContent('claude-code')
    expect(line.textContent).not.toContain('raw-uuid')
  })

  it('renders hostile titles, actor client and mission labels as literal text', async () => {
    const hostile = '<img src=x onerror=alert(1)>'
    svc.spaceActivity.mockResolvedValue(
      activity(1, [item('evil', { actor_id: 'x', actor_client: hostile, mission_ref: hostile })]),
    )
    setup([makeKbTreeNode('evil', { title: hostile })])
    const line = await screen.findByTestId('kb-agent-line')
    expect(line.querySelector('img')).toBeNull()
    expect(line.textContent).toContain(hostile)
  })

  it('counts only agent items and hides when the count is zero', async () => {
    svc.spaceActivity.mockResolvedValue(activity(0, [item('dec-1', { source: 'human' })]))
    setup()
    await waitFor(() => expect(svc.spaceActivity).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByTestId('kb-agent-line')).toBeNull())
    expect(screen.queryByTestId('kb-agent-line-new')).toBeNull()
  })

  it('renders nothing while loading', () => {
    svc.spaceActivity.mockReturnValue(new Promise(() => {}))
    setup()
    expect(screen.queryByTestId('kb-agent-line')).toBeNull()
    expect(screen.queryByTestId('kb-agent-line-new')).toBeNull()
  })

  it('hides on a failure with no error state or toast text', async () => {
    svc.spaceActivity.mockRejectedValue(kbCodedError('boom', 500, 'KB_INTERNAL' as never))
    const { container } = setup()
    await waitFor(() => expect(svc.spaceActivity).toHaveBeenCalled())
    await waitFor(() => expect(container.textContent).toBe(''))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('hides on an uncoded routing 404 (route absent in older deploys)', async () => {
    svc.spaceActivity.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }))
    const { container } = setup()
    await waitFor(() => expect(svc.spaceActivity).toHaveBeenCalled())
    await waitFor(() => expect(container.textContent).toBe(''))
    expect(svc.spaceActivity).toHaveBeenCalledTimes(1)
  })

  it('a brand-new space (no pages) shows the new-space sentence and no request', async () => {
    setup([])
    expect(await screen.findByTestId('kb-agent-line-new')).toHaveTextContent(h.newSpace)
    expect(svc.spaceActivity).not.toHaveBeenCalled()
  })

  it('a space with pages but an empty activity hides the line', async () => {
    svc.spaceActivity.mockResolvedValue(activity(0, []))
    const { container } = setup()
    await waitFor(() => expect(svc.spaceActivity).toHaveBeenCalled())
    await waitFor(() => expect(container.textContent).toBe(''))
  })
})
