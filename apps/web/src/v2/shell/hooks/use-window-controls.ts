import { useCallback, useEffect, useState } from 'react'
import { isElectron } from '@/lib/desktop'

export interface WindowControls {
  /** True only inside Electron; everything else is a no-op. */
  available: boolean
  isMaximized: boolean
  minimize: () => void
  maximize: () => void
  close: () => void
}

export function useWindowControls(): WindowControls {
  const available = isElectron()
  const [isMaximized, setIsMaximized] = useState(false)

  useEffect(() => {
    if (!isElectron()) return
    const api = window.electronAPI!
    let active = true
    void api.isMaximized().then((v) => {
      if (active) setIsMaximized(v)
    })
    const unlisten = api.onMaximizedChange((v) => setIsMaximized(v))
    return () => {
      active = false
      unlisten()
    }
  }, [])

  const minimize = useCallback(() => {
    if (isElectron()) window.electronAPI!.minimize()
  }, [])
  const maximize = useCallback(() => {
    if (isElectron()) window.electronAPI!.maximize()
  }, [])
  const close = useCallback(() => {
    if (isElectron()) window.electronAPI!.close()
  }, [])

  return { available, isMaximized, minimize, maximize, close }
}
