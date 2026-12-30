import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import MyWorkRedirect from '../MyWorkRedirect'

function Where() {
  const { pathname, search } = useLocation()
  return <p data-testid="where">{pathname + search}</p>
}

function mount(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/my-work" element={<MyWorkRedirect />} />
        <Route path="/" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('MyWorkRedirect (ALY-185 AC-01)', () => {
  it('sends /my-work to Home with the Me view', () => {
    mount('/my-work')
    expect(screen.getByTestId('where')).toHaveTextContent('/?view=me')
  })

  it('keeps no stale params or hash', () => {
    mount('/my-work?x=1#frag')
    expect(screen.getByTestId('where').textContent).toBe('/?view=me')
  })
})
