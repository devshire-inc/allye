import { act, fireEvent, render, screen } from '@testing-library/react'
import { AxiosError } from 'axios'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, roleAuth } from '@v2/access/testing'
import { ProjectTree } from '../ProjectTree'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))

const useProjects = vi.fn()
const useEpics = vi.fn()
const useSpecs = vi.fn()
vi.mock('@/hooks/use-projects', () => ({ useProjects: (...a: unknown[]) => useProjects(...a) }))
vi.mock('@/hooks/use-epics', () => ({ useEpics: (...a: unknown[]) => useEpics(...a) }))
vi.mock('@/hooks/use-specs', () => ({ useSpecs: (...a: unknown[]) => useSpecs(...a) }))

const ok = (data: unknown) => ({ data, isLoading: false, isError: false, error: null, refetch: vi.fn() })

const CAP = 20 // NAV_SPECS_PER_GROUP
const PROJECT = { id: 'p1', key: 'ALY', name: 'Allye' }
const EPICS = [
  { id: 'e1', key: 'ALY-E1', title: 'Shell', status: 'in_progress' },
  { id: 'e2', key: 'ALY-E2', title: 'Old', status: 'done' },
]
const SPECS = [
  { id: 's1', key: 'ALY-71', title: 'Shell spec', status: 'approved', priority: 'medium', epic: { id: 'e1', key: 'ALY-E1', title: 'Shell' } },
]

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}

function mount(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ProjectTree />
      <Where />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUseAuth.mockReturnValue(roleAuth('admin'))
  useProjects.mockReturnValue(ok([PROJECT]))
  useEpics.mockImplementation((_k: string, o?: { enabled?: boolean }) => (o?.enabled ? ok(EPICS) : { ...ok(undefined) }))
  useSpecs.mockImplementation((_f: unknown, o?: { enabled?: boolean }) => (o?.enabled ? ok(SPECS) : { ...ok(undefined) }))
})

describe('ProjectTree (AC-03, BR-03)', () => {
  it('loads epics and specs only once the project is expanded', () => {
    mount()
    expect(useEpics).toHaveBeenCalledWith('ALY', { enabled: false })
    expect(useSpecs).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'p1' }), { enabled: false })
    expect(useEpics).not.toHaveBeenCalledWith('ALY', { enabled: true })
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    expect(useEpics).toHaveBeenCalledWith('ALY', { enabled: true })
    expect(useSpecs).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'p1' }), { enabled: true })
    expect(screen.getByRole('link', { name: /Shell/ })).toBeInTheDocument()
    expect(screen.queryByText('Old')).toBeNull()
    expect(screen.queryByText('Shell spec')).toBeNull()
  })

  it('selecting a project, epic and spec navigates to it', () => {
    mount()
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY')
    fireEvent.click(screen.getByRole('link', { name: /Shell/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY/epics/ALY-E1')
    fireEvent.click(screen.getByRole('link', { name: /Shell spec/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY/specs/ALY-71')
  })

  it('marks the current route with aria-current', () => {
    mount('/projects/ALY')
    expect(screen.getByRole('link', { name: /Allye/ })).toHaveAttribute('aria-current', 'page')
    // Same current style as the main nav item.
    expect(screen.getByRole('link', { name: /Allye/ })).toHaveClass('border-ay-b', 'bg-ay-as', 'text-ay-a')
  })

  it('shows the server message and retries on failure', () => {
    const refetch = vi.fn()
    useProjects.mockReturnValue({ data: undefined, isLoading: false, isError: true, error: new Error('boom'), refetch })
    mount()
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(refetch).toHaveBeenCalled()
  })

  it('shows a loading skeleton, then an empty row', () => {
    useProjects.mockReturnValue({ data: undefined, isLoading: true, isError: false, error: null, refetch: vi.fn() })
    const first = mount()
    expect(screen.getByRole('status', { name: 'Loading projects' })).toBeInTheDocument()
    first.unmount()
    useProjects.mockReturnValue(ok([]))
    mount()
    expect(screen.getByText('No projects yet')).toBeInTheDocument()
  })

  it('renders nothing on the rail', () => {
    const { container } = render(
      <MemoryRouter>
        <ProjectTree collapsed />
      </MemoryRouter>,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('resets expansion on a team switch', () => {
    const view = mount()
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    expect(screen.getByRole('link', { name: /Shell/ })).toBeInTheDocument()
    mockUseAuth.mockReturnValue({ ...roleAuth('admin'), currentTeamId: 'other-team' })
    act(() => view.rerender(<MemoryRouter><ProjectTree /><Where /></MemoryRouter>))
    expect(useProjects).toHaveBeenLastCalledWith({ team_id: 'other-team', status: 'active' })
    expect(screen.queryByRole('link', { name: /^Shell/ })).toBeNull()
  })

  it('passes the open-work filters to useSpecs', () => {
    mount()
    expect(useSpecs).toHaveBeenCalledWith(
      { project_id: 'p1', include_done: false, include_cancelled: false },
      { enabled: false },
    )
  })

  it('renders the server message of a failed project request and retries both queries', () => {
    const refetchEpics = vi.fn()
    const refetchSpecs = vi.fn()
    const error = new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 403,
      statusText: 'Forbidden',
      headers: {},
      config: {} as never,
      data: { error: { statusCode: 403, message: 'Server says no' } },
    })
    useEpics.mockReturnValue({ data: undefined, isLoading: false, isError: true, error, refetch: refetchEpics })
    useSpecs.mockReturnValue({ data: undefined, isLoading: false, isError: false, error: null, refetch: refetchSpecs })
    mount()
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    expect(screen.getByText(/Server says no/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(refetchEpics).toHaveBeenCalled()
    expect(refetchSpecs).toHaveBeenCalled()
  })

  it('renders the server message of a failed projects request', () => {
    const error = { title: 'Server says no', isUnexpected: false }
    useProjects.mockReturnValue({ data: undefined, isLoading: false, isError: true, error, refetch: vi.fn() })
    mount()
    expect(screen.getByText('Server says no')).toBeInTheDocument()
  })

  it('shows loose specs under a No epic group that expands and navigates', () => {
    useSpecs.mockImplementation((_f: unknown, o?: { enabled?: boolean }) =>
      o?.enabled
        ? ok([{ id: 's9', key: 'ALY-9', title: 'Loose spec', status: 'draft', priority: 'low', epic: null }])
        : ok(undefined),
    )
    mount()
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    expect(screen.queryByText('Loose spec')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: /No epic/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY/specs')
    fireEvent.click(screen.getByRole('link', { name: /Loose spec/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY/specs/ALY-9')
  })

  it('caps a group and links the rest through View all', () => {
    const many = Array.from({ length: CAP + 3 }, (_, n) => ({
      id: `m${n}`,
      key: `ALY-${100 + n}`,
      title: `Many ${n}`,
      status: 'draft',
      priority: 'low',
      epic: { id: 'e1', key: 'ALY-E1', title: 'Shell' },
    }))
    useSpecs.mockImplementation((_f: unknown, o?: { enabled?: boolean }) => (o?.enabled ? ok(many) : ok(undefined)))
    mount()
    fireEvent.click(screen.getByRole('link', { name: /Allye/ }))
    fireEvent.click(screen.getByRole('link', { name: /Shell/ }))
    expect(screen.getAllByRole('link', { name: /^Many / })).toHaveLength(CAP)
    fireEvent.click(screen.getByRole('link', { name: `View all ${CAP + 3}` }))
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/ALY/specs')
  })

  it.each(MATRIX_ROLES)('shows the tree to %s (nav.projects-tree)', (role) => {
    mockUseAuth.mockReturnValue(roleAuth(role))
    mount()
    expect(screen.getByTestId('projects-nav-tree')).toBeInTheDocument()
  })

  it('hides the tree without projects:select', () => {
    mockUseAuth.mockReturnValue({ ...roleAuth('viewer'), permissions: [] })
    mount()
    expect(screen.queryByTestId('projects-nav-tree')).toBeNull()
    expect(useEpics).not.toHaveBeenCalledWith('ALY', { enabled: true })
  })
})
