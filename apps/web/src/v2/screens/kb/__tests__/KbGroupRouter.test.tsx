import { act, render, screen } from '@testing-library/react'
import { BrowserRouter, HashRouter, MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROUTE_IDS, UiRoute } from '@v2/switch'
import { registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'
import { KbGroupRouter, type KbPages } from '../KbGroupRouter'

const pages: KbPages = {
  home: ({ spaceParam }) => <p>home {spaceParam ?? '-'}</p>,
  search: ({ spaceParam }) => <p>search {spaceParam ?? '-'}</p>,
  trash: ({ spaceKey }) => <p>trash {spaceKey}</p>,
  page: ({ spaceKey, slugAndShortId }) => (
    <p>
      page {spaceKey} {slugAndShortId}
    </p>
  ),
  notFound: ({ pathname }) => <p>notfound {pathname}</p>,
}

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

const at = (path: string, p: KbPages = pages) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<KbGroupRouter pages={p} />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  )

describe('KbGroupRouter pages', () => {
  it.each([
    ['/kb', 'home -'],
    ['/kb?space=ALY', 'home ALY'],
    ['/kb/search', 'search -'],
    ['/kb/trash/ALY', 'trash ALY'],
    ['/kb/ALY/intro-abcdefghij', 'page ALY intro-abcdefghij'],
    ['/kb/ALY/x', 'page ALY x'],
  ])('%s renders %s', (path, text) => {
    at(path)
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('/kb/:spaceKey redirects to /kb (v1 parity) keeping ?space=', () => {
    at('/kb/ALY?space=ALY')
    expect(screen.getByTestId('where')).toHaveTextContent('/kb?space=ALY')
    expect(screen.getByText('home ALY')).toBeInTheDocument()
  })

  it('/kb/:spaceKey renders pages.space instead when supplied', () => {
    at('/kb/ALY', { ...pages, space: ({ spaceKey }) => <p>space {spaceKey}</p> })
    expect(screen.getByText('space ALY')).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/ALY')
  })

  it.each([
    ['/kb/ALY?level=abcdefghij', 'space ALY abcdefghij'],
    ['/kb/ALY?level=not-a-short-id', 'space ALY -'],
    ['/kb/ALY', 'space ALY -'],
  ])('%s hands pages.space the validated level (folder overview, ALY-253 AC-09): %s', (path, text) => {
    at(path, { ...pages, space: ({ spaceKey, level }) => <p>{`space ${spaceKey} ${level ?? '-'}`}</p> })
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('reserved segments are never space keys: /kb/trash is not found, not a redirect', () => {
    at('/kb/trash')
    expect(screen.getByText('notfound /kb/trash')).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/trash')
  })

  it('unknown paths render nothing without pages.notFound', () => {
    const { notFound: _unused, ...rest } = pages
    const { container } = at('/kb/a/b/c', rest)
    expect(container.querySelector('p')).toBeNull()
  })
})

// Spike (ALY-73.20): how the screen is mounted by App.tsx's kb group.
describe('KbGroupRouter as the UiRoute group replacement (App.tsx shape)', () => {
  let seenParams: Record<string, string | undefined> = {}
  function ParamsProbe() {
    seenParams = useParams()
    return null
  }
  function Screen() {
    return (
      <>
        <ParamsProbe />
        <KbGroupRouter pages={pages} />
      </>
    )
  }
  // App.tsx: <Route path="/kb" element={<UiRoute id=kb />}> with element-less child routes (the group screen owns the tree).
  const Tree = () => (
    <Routes>
      <Route path="/kb" element={<UiRoute id={ROUTE_IDS.kb} />}>
        <Route index />
        <Route path="search" />
        <Route path="trash/:spaceKey" />
        <Route path=":spaceKey" />
        <Route path=":spaceKey/:slugAndShortId" />
      </Route>
    </Routes>
  )

  beforeEach(() => {
    localStorage.clear()
    v2RegistryInternals.reset()
    v2RegistryInternals.setAreaModules({
      '../screens/test/routes.ts': { v2Registrations: () => registerV2Screen(ROUTE_IDS.kb, Screen) },
    })
    seenParams = {}
  })
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('MemoryRouter: the screen replaces the whole group (no Outlet, v1 page never mounts)', () => {
    render(
      <MemoryRouter initialEntries={['/kb/ALY/intro-abcdefghij']}>
        <Tree />
      </MemoryRouter>,
    )
    expect(screen.getByText('page ALY intro-abcdefghij')).toBeInTheDocument()
    // Spike: the group route's useParams carries the matched child's params, a router artifact the screen must not rely on.
    expect(seenParams).toEqual({ spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij' })
  })

  it('BrowserRouter with the /hq basename: the location is basename-relative', () => {
    window.history.replaceState(null, '', '/hq/kb/trash/ALY')
    render(
      <BrowserRouter basename="/hq">
        <Tree />
      </BrowserRouter>,
    )
    expect(screen.getByText('trash ALY')).toBeInTheDocument()
  })

  it('HashRouter (desktop): the location comes from the hash', async () => {
    window.history.replaceState(null, '', '/#/kb/search?space=ALY')
    render(
      <HashRouter>
        <Tree />
      </HashRouter>,
    )
    expect(screen.getByText('search ALY')).toBeInTheDocument()
    await act(async () => {})
  })
})
