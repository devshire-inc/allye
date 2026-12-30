import { fireEvent, render, screen } from '@testing-library/react'
import { AxiosError } from 'axios'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { ProtectedRoute } from '../ProtectedRoute'

const mockUseAuth = vi.fn()

vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => mockUseAuth(),
}))

function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname + l.search + l.hash}</div>
}

function renderTerms(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route element={<ProtectedRoute />}>
          <Route path="/accept-terms" element={<div>Accept Screen</div>} />
          <Route path="*" element={<div>Protected Content</div>} />
        </Route>
        <Route path="/login" element={<div>Login Page</div>} />
      </Routes>
      <Where />
    </MemoryRouter>,
  )
}
const where = () => screen.getByTestId('where').textContent

function renderWithRouter(initialEntry = '/protected') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route element={<ProtectedRoute />}>
          <Route path="/protected" element={<div>Protected Content</div>} />
        </Route>
        <Route path="/login" element={<div>Login Page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ProtectedRoute', () => {
  it('shows loading spinner when auth is loading', () => {
    mockUseAuth.mockReturnValue({ isAuthenticated: false, isLoading: true })
    const { container } = renderWithRouter()
    expect(container.querySelector('.animate-spin')).toBeInTheDocument()
  })

  it('redirects to login when not authenticated', () => {
    mockUseAuth.mockReturnValue({ isAuthenticated: false, isLoading: false })
    renderWithRouter()
    expect(screen.getByText('Login Page')).toBeInTheDocument()
  })

  it('renders children when authenticated', () => {
    mockUseAuth.mockReturnValue({ isAuthenticated: true, isLoading: false })
    renderWithRouter()
    expect(screen.getByText('Protected Content')).toBeInTheDocument()
  })

  describe('session unavailable (ALY-280 AC-13, AC-14)', () => {
    const unavailable = (sessionFailure: unknown = new AxiosError('Network Error', 'ERR_NETWORK')) => ({
      isAuthenticated: false,
      isLoading: false,
      sessionFailure,
      retrySession: vi.fn(() => Promise.resolve()),
      logout: vi.fn(),
    })

    it('shows the retry state on the route, never going to login', () => {
      mockUseAuth.mockReturnValue(unavailable())
      renderTerms('/projects/ALY?tab=specs#top')

      expect(screen.getByRole('alert')).toHaveTextContent("Can't reach Allye.")
      expect(screen.queryByText('Login Page')).not.toBeInTheDocument()
      expect(screen.queryByText('Protected Content')).not.toBeInTheDocument()
      expect(where()).toBe('/projects/ALY?tab=specs#top')
    })

    it.each([[0], [''], [false]])('a recorded falsy failure (%j) still shows the retry state', (failure) => {
      mockUseAuth.mockReturnValue(unavailable(failure))
      renderTerms('/protected')
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })

    it('Retry calls retrySession, and only on the press', () => {
      const auth = unavailable()
      mockUseAuth.mockReturnValue(auth)
      renderTerms('/protected')
      expect(auth.retrySession).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

      expect(auth.retrySession).toHaveBeenCalledTimes(1)
      expect(auth.logout).not.toHaveBeenCalled()
    })

    it('Sign out runs logout with its default destination', () => {
      const auth = unavailable()
      mockUseAuth.mockReturnValue(auth)
      renderTerms('/protected')

      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

      expect(auth.logout).toHaveBeenCalledTimes(1)
      expect(auth.logout).toHaveBeenCalledWith()
      expect(auth.retrySession).not.toHaveBeenCalled()
    })

    it('the spinner shows while a retry loads', () => {
      mockUseAuth.mockReturnValue({ ...unavailable(null), isLoading: true })
      const { container } = renderTerms('/protected')
      expect(container.querySelector('.animate-spin')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('the requested route shows once the profile loaded', () => {
      mockUseAuth.mockReturnValue(unavailable())
      const { rerender } = renderTerms('/protected')
      mockUseAuth.mockReturnValue({ ...unavailable(null), isAuthenticated: true })
      rerender(
        <MemoryRouter initialEntries={['/protected']}>
          <Routes>
            <Route element={<ProtectedRoute />}>
              <Route path="*" element={<div>Protected Content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      )
      expect(screen.getByText('Protected Content')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('a failure never covers a signed-in user', () => {
      mockUseAuth.mockReturnValue({ ...unavailable(), isAuthenticated: true })
      renderTerms('/protected')
      expect(screen.getByText('Protected Content')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([[null], [undefined]])('sessionFailure %s goes to login as before', (sessionFailure) => {
      mockUseAuth.mockReturnValue({ isAuthenticated: false, isLoading: false, sessionFailure })
      renderTerms('/protected')
      expect(screen.getByText('Login Page')).toBeInTheDocument()
    })
  })

  describe('terms acceptance (ALY-244.4)', () => {
    const auth = (termsAcceptance?: string) => ({ isAuthenticated: true, isLoading: false, termsAcceptance })

    it.each([undefined, 'satisfied'])('renders protected content when termsAcceptance is %s', (v) => {
      mockUseAuth.mockReturnValue(auth(v))
      renderTerms('/protected')
      expect(screen.getByText('Protected Content')).toBeInTheDocument()
    })

    it('shows the spinner, never content, while the first network profile is pending', () => {
      mockUseAuth.mockReturnValue(auth('unknown'))
      const { container } = renderTerms('/protected')
      expect(container.querySelector('.animate-spin')).toBeInTheDocument()
      expect(screen.queryByText('Protected Content')).not.toBeInTheDocument()
    })

    it('waits on the accept screen too while unknown', () => {
      mockUseAuth.mockReturnValue(auth('unknown'))
      const { container } = renderTerms('/accept-terms')
      expect(container.querySelector('.animate-spin')).toBeInTheDocument()
      expect(screen.queryByText('Accept Screen')).not.toBeInTheDocument()
    })

    it('unauthenticated still goes to login, whatever the terms state', () => {
      mockUseAuth.mockReturnValue({ isAuthenticated: false, isLoading: false, termsAcceptance: 'required' })
      renderTerms('/protected')
      expect(screen.getByText('Login Page')).toBeInTheDocument()
    })

    it('redirects to accept-terms keeping path, query and hash in an encoded redirect', () => {
      mockUseAuth.mockReturnValue(auth('required'))
      renderTerms('/projects/ALY?tab=x&y=1#h')
      expect(screen.getByText('Accept Screen')).toBeInTheDocument()
      expect(where()).toBe(`/accept-terms?redirect=${encodeURIComponent('/projects/ALY?tab=x&y=1#h')}`)
    })

    it.each(['/accept-terms/x', '/accept-terms/x?y=1#z'])('never uses the child path %s as the redirect value', (path) => {
      mockUseAuth.mockReturnValue(auth('required'))
      renderTerms(path)
      expect(where()).toBe('/accept-terms?redirect=%2F')
    })

    it('treats the screen in any case as the screen (no redirect loop)', () => {
      mockUseAuth.mockReturnValue(auth('required'))
      renderTerms('/ACCEPT-TERMS')
      expect(screen.getByText('Accept Screen')).toBeInTheDocument()
      expect(where()).toBe('/ACCEPT-TERMS')
    })

    it('renders the accept screen (sign out reachable) when required', () => {
      mockUseAuth.mockReturnValue(auth('required'))
      renderTerms('/accept-terms?redirect=%2Fprojects')
      expect(screen.getByText('Accept Screen')).toBeInTheDocument()
      expect(where()).toBe('/accept-terms?redirect=%2Fprojects')
    })

    it('leaves the accept screen to the safe redirect once satisfied (second tab accepted)', () => {
      mockUseAuth.mockReturnValue(auth('satisfied'))
      renderTerms('/accept-terms?redirect=%2Fprojects%2FALY')
      expect(where()).toBe('/projects/ALY')
    })

    it.each(['//evil.com', 'https://evil.com', '/accept-terms', '/hq/accept-terms', '/\\evil.com', undefined])(
      'sends hostile redirect %s to the root once satisfied',
      (hostile) => {
        mockUseAuth.mockReturnValue(auth('satisfied'))
        renderTerms(hostile === undefined ? '/accept-terms' : `/accept-terms?redirect=${encodeURIComponent(hostile)}`)
        expect(where()).toBe('/')
      },
    )

    it('also leaves the accept screen when the flag is absent (undefined)', () => {
      mockUseAuth.mockReturnValue(auth(undefined))
      renderTerms('/accept-terms')
      expect(where()).toBe('/')
    })

    it('shows the spinner while loading even when required', () => {
      mockUseAuth.mockReturnValue({ isAuthenticated: false, isLoading: true, termsAcceptance: 'required' })
      const { container } = renderTerms('/protected')
      expect(container.querySelector('.animate-spin')).toBeInTheDocument()
    })
  })

  describe('signed-out return path (ALY-275 AC-12, D-13)', () => {
    const signedOut = { isAuthenticated: false, isLoading: false }

    it('keeps a valid session id on /live through the login redirect', () => {
      mockUseAuth.mockReturnValue(signedOut)
      renderTerms('/live?session=abcd')
      expect(where()).toBe('/login?redirect=%2Flive%3Fsession%3Dabcd')
    })

    it('drops the hash and every other parameter, so ?code= never rides along', () => {
      mockUseAuth.mockReturnValue(signedOut)
      renderTerms('/live?session=abcd&code=xyz#top')
      expect(where()).toBe('/login?redirect=%2Flive%3Fsession%3Dabcd')
    })

    it.each(['/live?session=ABCD', '/live?session=abc', '/live?session=abcdef012', '/live?session=abcd&session=abce', '/live?foo=1', '/live?code=1', '/live#x'])(
      'an invalid session URL %s keeps today plain /live redirect',
      (entry) => {
        mockUseAuth.mockReturnValue(signedOut)
        renderTerms(entry)
        expect(where()).toBe('/login?redirect=%2Flive')
      },
    )

    it('leaves other pages byte-identical: pathname only', () => {
      mockUseAuth.mockReturnValue(signedOut)
      renderTerms('/projects/ALY?session=abcd&tab=specs#top')
      expect(where()).toBe('/login?redirect=%2Fprojects%2FALY')
    })

    it('still scrubs a KB path', () => {
      mockUseAuth.mockReturnValue(signedOut)
      renderTerms('/kb/company/my-secret-title-Ab12Cd34Ef?session=abcd')
      expect(where()).toBe(`/login?redirect=${encodeURIComponent('/kb/company/Ab12Cd34Ef')}`)
    })

    it('does not change the terms branch: a signed-in user keeps the full path there', () => {
      mockUseAuth.mockReturnValue({ isAuthenticated: true, isLoading: false, termsAcceptance: 'required' })
      renderTerms('/live?session=abcd&x=1#h')
      expect(where()).toBe(`/accept-terms?redirect=${encodeURIComponent('/live?session=abcd&x=1#h')}`)
    })
  })
})
