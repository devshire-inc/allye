import { useCallback, useEffect, useRef, useState } from 'react'
import { isElectron } from '@/lib/desktop'

export type AppUpdaterState =
  | { status: 'idle' }
  | { status: 'available'; version: string; releaseDate: string }
  | {
      status: 'downloading'
      version: string
      releaseDate: string
      percent: number
      bytesPerSecond: number
      transferred: number
      total: number
    }
  | { status: 'downloaded'; version: string; releaseDate: string }
  | { status: 'installing'; version: string; releaseDate: string }
  | { status: 'error'; message: string; version: string; releaseDate: string }

export interface AppUpdater {
  state: AppUpdaterState
  /** Starts the download; valid only from available or error (retry). Never called automatically. */
  download: () => void
  /** Installs and restarts; valid only once downloaded. Never called automatically. */
  install: () => void
}

const IDLE: AppUpdaterState = { status: 'idle' }

/** Main sends no error event and downloadUpdate() is fire-and-forget: no event for this long means a stalled download. */
export const UPDATE_STALL_MS = 45_000
const STALL_MESSAGE = 'The update download stalled.'

export function useAppUpdater(): AppUpdater {
  const [state, setState] = useState<AppUpdaterState>(IDLE)
  const ref = useRef<AppUpdaterState>(IDLE)

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearStall = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])

  const set = useCallback(
    (next: AppUpdaterState) => {
      if (next.status !== 'downloading') clearStall()
      ref.current = next
      setState(next)
    },
    [clearStall],
  )

  const armStall = useCallback(() => {
    clearStall()
    timer.current = setTimeout(() => {
      timer.current = null
      const cur = ref.current
      if (cur.status !== 'downloading') return
      set({ status: 'error', message: STALL_MESSAGE, version: cur.version, releaseDate: cur.releaseDate })
    }, UPDATE_STALL_MS)
  }, [clearStall, set])

  useEffect(() => {
    if (!isElectron()) return
    const api = window.electronAPI!
    const offs = [
      api.onUpdateAvailable((info) => {
        const s = ref.current.status
        // Never discard an in-flight or finished download.
        if (s !== 'idle' && s !== 'available' && s !== 'error') return
        set({ status: 'available', version: info.version, releaseDate: info.releaseDate })
      }),
      api.onUpdateProgress((p) => {
        const cur = ref.current
        if (cur.status === 'idle') return
        set({
          status: 'downloading',
          version: cur.version,
          releaseDate: cur.releaseDate,
          percent: p.percent,
          bytesPerSecond: p.bytesPerSecond,
          transferred: p.transferred,
          total: p.total,
        })
        armStall()
      }),
      api.onUpdateDownloaded(() => {
        const cur = ref.current
        if (cur.status === 'idle') return
        set({ status: 'downloaded', version: cur.version, releaseDate: cur.releaseDate })
      }),
    ]
    return () => {
      offs.forEach((off) => off())
      clearStall()
    }
  }, [set, armStall, clearStall])

  const download = useCallback(() => {
    const cur = ref.current
    if (!isElectron() || (cur.status !== 'available' && cur.status !== 'error')) return
    set({
      status: 'downloading',
      version: cur.version,
      releaseDate: cur.releaseDate,
      percent: 0,
      bytesPerSecond: 0,
      transferred: 0,
      total: 0,
    })
    armStall()
    try {
      window.electronAPI!.downloadUpdate()
    } catch (e) {
      set({
        status: 'error',
        message: e instanceof Error ? e.message : String(e),
        version: cur.version,
        releaseDate: cur.releaseDate,
      })
    }
  }, [set, armStall])

  const install = useCallback(() => {
    const cur = ref.current
    if (!isElectron() || cur.status !== 'downloaded') return
    set({ status: 'installing', version: cur.version, releaseDate: cur.releaseDate })
    window.electronAPI!.installUpdate()
  }, [set])

  return { state, download, install }
}
