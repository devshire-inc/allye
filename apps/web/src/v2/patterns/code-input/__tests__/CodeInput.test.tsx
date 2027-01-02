import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { CodeInput } from '../CodeInput'

function Harness({ length, onComplete }: { length?: number; onComplete: (value: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <>
      <CodeInput id="code" length={length} value={value} onChange={setValue} onComplete={onComplete} />
      <button onClick={() => setValue('')}>reset</button>
    </>
  )
}

describe('CodeInput', () => {
  it('calls onComplete when the sixth digit is entered', () => {
    const onComplete = vi.fn()
    render(<Harness onComplete={onComplete} />)
    const input = screen.getByLabelText('6-digit code') as HTMLInputElement
    fireEvent.change(input, { target: { value: '12a34' } })
    expect(input.value).toBe('1234')
    expect(onComplete).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '123456789' } })
    expect(input.value).toBe('123456')
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onComplete).toHaveBeenCalledWith('123456')
    fireEvent.click(screen.getByText('reset'))
    expect(input.value).toBe('')
  })

  it('takes eight digits pasted with spaces, and another code pasted over them, but no ninth digit', () => {
    const onComplete = vi.fn()
    render(<Harness length={8} onComplete={onComplete} />)
    const input = screen.getByLabelText('8-digit code') as HTMLInputElement
    expect(input).toHaveAttribute('autocomplete', 'one-time-code')
    fireEvent.change(input, { target: { value: ' 1234 5678 ' } })
    expect(input.value).toBe('12345678')
    fireEvent.change(input, { target: { value: '123456789' } })
    expect(onComplete.mock.calls).toEqual([['12345678']])
    fireEvent.change(input, { target: { value: '8765 4321' } })
    expect(onComplete.mock.calls).toEqual([['12345678'], ['87654321']])
  })
})
