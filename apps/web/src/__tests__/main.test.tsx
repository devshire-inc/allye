import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const render = vi.fn()
vi.mock('react-dom/client', () => ({ createRoot: vi.fn(() => ({ render })) }))
vi.mock('../App.tsx', () => ({ default: () => null }))
vi.mock('../index.css', () => ({}))

// Entry point wiring (ALY-78, AC-02, BR-02): the retired switch keys are cleared on load.
describe('main entry', () => {
  beforeEach(() => {
    vi.resetModules()
    render.mockClear()
    document.body.innerHTML = '<div id="root"></div>'
    window.localStorage.setItem('allye_ui_version', 'v1')
    window.localStorage.setItem('allye_ui_route_overrides', '{"kb":"v1"}')
    window.localStorage.setItem('allye-ui-theme', 'dark')
  })

  afterEach(() => {
    window.localStorage.clear()
    document.body.innerHTML = ''
  })

  it('clears the retired switch keys, keeps the others and renders the app', async () => {
    await import('../main')

    expect(window.localStorage.getItem('allye_ui_version')).toBeNull()
    expect(window.localStorage.getItem('allye_ui_route_overrides')).toBeNull()
    expect(window.localStorage.getItem('allye-ui-theme')).toBe('dark')
    expect(render).toHaveBeenCalledTimes(1)
  })
})
