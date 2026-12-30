import { useEffect, useCallback } from 'react'
import { X, Download, ZoomIn, ZoomOut } from 'lucide-react'
import { useState } from 'react'
import { cn } from '@/lib/utils'

interface ImageLightboxProps {
  src: string
  alt?: string
  open: boolean
  onClose: () => void
}

export function ImageLightbox({ src, alt, open, onClose }: ImageLightboxProps) {
  const [scale, setScale] = useState(1)

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') onClose()
    if (e.key === '+' || e.key === '=') setScale((s) => Math.min(s + 0.25, 3))
    if (e.key === '-') setScale((s) => Math.max(s - 0.25, 0.25))
    if (e.key === '0') setScale(1)
  }, [onClose])

  useEffect(() => {
    if (!open) return
    setScale(1)
    document.addEventListener('keydown', handleKeyDown)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = ''
    }
  }, [open, handleKeyDown])

  if (!open) return null

  const handleDownload = () => {
    const a = document.createElement('a')
    a.href = src
    a.download = alt || 'image'
    a.target = '_blank'
    a.click()
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" />

      {/* Toolbar */}
      <div
        className="absolute top-4 right-4 z-10 flex items-center gap-1"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={() => setScale((s) => Math.max(s - 0.25, 0.25))}
          className="rounded-full p-2 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
          title="Zoom out (-)"
        >
          <ZoomOut className="h-5 w-5" />
        </button>
        <span className="text-white/60 text-xs min-w-[3rem] text-center select-none">
          {Math.round(scale * 100)}%
        </span>
        <button
          onClick={() => setScale((s) => Math.min(s + 0.25, 3))}
          className="rounded-full p-2 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
          title="Zoom in (+)"
        >
          <ZoomIn className="h-5 w-5" />
        </button>
        <div className="w-px h-5 bg-white/20 mx-1" />
        <button
          onClick={handleDownload}
          className="rounded-full p-2 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
          title="Download"
        >
          <Download className="h-5 w-5" />
        </button>
        <button
          onClick={onClose}
          className="rounded-full p-2 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
          title="Close (Esc)"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Image */}
      <img
        src={src}
        alt={alt}
        onClick={(e) => e.stopPropagation()}
        className={cn(
          'relative z-[1] max-h-[85vh] max-w-[90vw] object-contain rounded-lg shadow-2xl',
          'transition-transform duration-200 ease-out',
        )}
        style={{ transform: `scale(${scale})` }}
        draggable={false}
      />

      {/* Alt text */}
      {alt && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 text-white/50 text-xs truncate max-w-[60vw]">
          {alt}
        </div>
      )}
    </div>
  )
}
