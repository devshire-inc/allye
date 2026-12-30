import { render, screen } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { ImageLightbox } from '../image-lightbox'

describe('ImageLightbox', () => {
  it('renders nothing when open is false', () => {
    const { container } = render(
      <ImageLightbox src="https://example.com/img.png" open={false} onClose={vi.fn()} />
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders image when open is true', () => {
    render(
      <ImageLightbox src="https://example.com/img.png" alt="Test Image" open={true} onClose={vi.fn()} />
    )
    const img = screen.getByRole('img')
    expect(img).toHaveAttribute('src', 'https://example.com/img.png')
    expect(img).toHaveAttribute('alt', 'Test Image')
  })

  it('renders zoom percentage at 100% by default', () => {
    render(
      <ImageLightbox src="https://example.com/img.png" open={true} onClose={vi.fn()} />
    )
    expect(screen.getByText('100%')).toBeInTheDocument()
  })

  it('renders alt text at the bottom', () => {
    render(
      <ImageLightbox src="https://example.com/img.png" alt="My photo" open={true} onClose={vi.fn()} />
    )
    expect(screen.getByText('My photo')).toBeInTheDocument()
  })
})
