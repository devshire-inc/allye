import { act, Component, StrictMode, useState, type ComponentType, type ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { lazyScreen } from '@v2/switch/lazyScreen'
import { getV2Screen, registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

type ScreenModule = { default: ComponentType }

function deferred() {
  let resolve: (module: ScreenModule) => void = () => undefined
  const promise = new Promise<ScreenModule>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const LOG_FORMAT = '[v2 switch] screen "%s" failed to load its chunk'
const chunkError = () =>
  new TypeError('Failed to fetch dynamically imported module: http://localhost/hq/assets/TodosScreen-abc123.js')
const v2Logs = (log: MockInstance) => log.mock.calls.filter((call) => String(call[0]).startsWith('[v2 switch]'))

/** Stands in for the app's existing error boundaries (outside the lazy screen). */
class AppBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    return this.state.error ? <p>app boundary: {this.state.error.message}</p> : this.props.children
  }
}

beforeEach(() => v2RegistryInternals.reset())

afterEach(() => {
  v2RegistryInternals.reset()
  vi.restoreAllMocks()
})

describe('lazyScreen', () => {
  const todosScreen = () => <h1>Todos v2</h1>

  it('does not call the loader until the screen renders (the chunk stays out of the initial JS)', async () => {
    const loader = vi.fn(async () => ({ default: todosScreen }))
    const TodosV2 = lazyScreen(loader, { routeId: ROUTE_IDS.todos })
    expect(loader).not.toHaveBeenCalled()
    render(<TodosV2 />)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { name: 'Todos v2' })).toBeInTheDocument()
  })

  it('shows an accessible skeleton while the chunk is pending, then the loaded screen', async () => {
    const load = deferred()
    const TodosV2 = lazyScreen(() => load.promise, { routeId: ROUTE_IDS.todos })
    render(<TodosV2 />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading')
    // aria-busy would keep assistive technology from announcing the live "Loading…" text.
    expect(status).not.toHaveAttribute('aria-busy')
    // Pulse is reduced-motion safe (AC-09).
    for (const bar of status.querySelectorAll('.animate-pulse')) expect(bar).toHaveClass('motion-reduce:animate-none')
    expect(status.querySelectorAll('.animate-pulse')).toHaveLength(3)
    expect(screen.queryByRole('heading', { name: 'Todos v2' })).toBeNull()

    await act(async () => load.resolve({ default: todosScreen }))
    expect(await screen.findByRole('heading', { name: 'Todos v2' })).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the loaded screen mounted when the parent re-renders (state kept, no skeleton, one load)', async () => {
    const loader = vi.fn(
      async (): Promise<ScreenModule> => ({
        default: function Counter() {
          const [count, setCount] = useState(0)
          return <button onClick={() => setCount(count + 1)}>count {count}</button>
        },
      }),
    )
    const TodosV2 = lazyScreen(loader, { routeId: ROUTE_IDS.todos })
    const parent = (tick: number) => (
      <div data-tick={tick}>
        <TodosV2 />
      </div>
    )
    const view = render(parent(0))
    fireEvent.click(await screen.findByRole('button', { name: 'count 0' }))
    expect(screen.getByRole('button', { name: 'count 1' })).toBeInTheDocument()

    view.rerender(parent(1))
    view.rerender(parent(2))
    expect(screen.getByRole('button', { name: 'count 1' })).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('shows ChunkErrorState when the chunk fails, logging once with the route id and the error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const error = chunkError()
    const loader = vi.fn(() => Promise.reject(error))
    const TodosV2 = lazyScreen(loader, { routeId: ROUTE_IDS.todos })

    const view = render(
      <StrictMode>
        <TodosV2 />
      </StrictMode>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('This screen could not be loaded.')
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(LOG_FORMAT, ROUTE_IDS.todos, error)

    // Remounting the same failed screen (navigating away and back) neither reloads nor logs again.
    view.unmount()
    render(<TodosV2 />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(loader).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('logs a non-Error rejection once with the route id and the raw reason', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const TeamV2 = lazyScreen(() => Promise.reject('offline'), { routeId: ROUTE_IDS.team })
    render(<TeamV2 />)
    expect(await screen.findByRole('alert')).toHaveTextContent('This screen could not be loaded.')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(LOG_FORMAT, ROUTE_IDS.team, 'offline')
  })

  it('treats a module without a default export as a load failure (chunk-error state, logged once)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const namedOnly = { TodosScreen: todosScreen } as unknown as ScreenModule
    const TodosV2 = lazyScreen(async () => namedOnly, { routeId: ROUTE_IDS.todos })
    render(
      <AppBoundary>
        <TodosV2 />
      </AppBoundary>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('This screen could not be loaded.')
    expect(screen.queryByText(/app boundary:/)).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(LOG_FORMAT, ROUTE_IDS.todos, expect.any(Error))
  })

  it('leaves render errors of the loaded screen to the app error boundaries (no chunk-error state, no chunk log)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const broken = (): ReactNode => {
      throw new Error('render boom')
    }
    const TodosV2 = lazyScreen(async () => ({ default: broken }), { routeId: ROUTE_IDS.todos })
    render(
      <AppBoundary>
        <TodosV2 />
      </AppBoundary>,
    )
    expect(await screen.findByText('app boundary: render boom')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(v2Logs(log)).toHaveLength(0)
  })

  it('returns a V2Screen that registerV2Screen accepts during discovery, without loading the chunk', () => {
    const loader = vi.fn(async () => ({ default: todosScreen }))
    const TodosV2 = lazyScreen(loader, { routeId: ROUTE_IDS.todos })
    v2RegistryInternals.setAreaModules({
      '../screens/todos/routes.ts': { v2Registrations: () => registerV2Screen(ROUTE_IDS.todos, TodosV2) },
    })
    expect(getV2Screen(ROUTE_IDS.todos)).toBe(TodosV2)
    expect(loader).not.toHaveBeenCalled()
  })
})
