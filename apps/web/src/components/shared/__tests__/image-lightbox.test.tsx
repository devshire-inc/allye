import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ImageLightbox } from '../image-lightbox'

describe('ImageLightbox', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns null when closed', () => {
    const { container } = render(
      <ImageLightbox src="https://example.com/a.png" open={false} onClose={vi.fn()} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders image and alt when open', () => {
    render(
      <ImageLightbox src="https://example.com/a.png" alt="Shot" open onClose={vi.fn()} />,
    )
    const img = screen.getByRole('img', { name: 'Shot' })
    expect(img).toHaveAttribute('src', 'https://example.com/a.png')
    expect(screen.getByText('Shot')).toBeInTheDocument()
  })

  it('calls onClose when backdrop is clicked', () => {
    const onClose = vi.fn()
    const { container } = render(
      <ImageLightbox src="https://example.com/a.png" open onClose={onClose} />,
    )
    const root = container.firstElementChild as HTMLElement
    fireEvent.click(root)
    expect(onClose).toHaveBeenCalled()
  })

  it('calls onClose from toolbar close button', () => {
    const onClose = vi.fn()
    render(<ImageLightbox src="https://example.com/a.png" open onClose={onClose} />)
    fireEvent.click(screen.getByTitle('Close (Esc)'))
    expect(onClose).toHaveBeenCalled()
  })

  it('closes on Escape via document listener', () => {
    const onClose = vi.fn()
    render(<ImageLightbox src="https://example.com/a.png" open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('adjusts scale with zoom buttons', () => {
    render(<ImageLightbox src="https://example.com/a.png" open onClose={vi.fn()} />)
    expect(screen.getByText('100%')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle('Zoom in (+)'))
    expect(screen.getByText('125%')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle('Zoom out (-)'))
    expect(screen.getByText('100%')).toBeInTheDocument()
  })

  it('resets scale via keyboard 0', () => {
    render(<ImageLightbox src="https://example.com/a.png" open onClose={vi.fn()} />)
    fireEvent.click(screen.getByTitle('Zoom in (+)'))
    fireEvent.keyDown(document, { key: '0' })
    expect(screen.getByText('100%')).toBeInTheDocument()
  })

  it('triggers download helper without throwing', () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    render(<ImageLightbox src="https://example.com/a.png" alt="file" open onClose={vi.fn()} />)
    fireEvent.click(screen.getByTitle('Download'))
    expect(clickSpy).toHaveBeenCalled()
    clickSpy.mockRestore()
  })
})
