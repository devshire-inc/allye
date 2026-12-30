import { useState } from 'react'
import { isElectron } from '@/lib/desktop'
import { Button, ErrorState, Pill } from '@v2/ui'
import { useAppUpdater } from './hooks/use-app-updater'

// Updater consent flow (ALY-71.11, AC-11, BR-09). Electron only. Presentation choice: a non-blocking
// bottom-right card (prototype toast/float language: panel p, 1px border b2, radius 16, float shadow,
// buttons h40) instead of a modal Dialog, so an update never interrupts work. Nothing is downloaded or
// installed except from the user's own click: download/install are only wired to buttons.
// "Later" dismisses the card for the session only (component state, nothing persisted).
// Motion: the card rises with the token animation (opacity/transform), disabled by motion-reduce;
// the progress bar animates transform only.

export function UpdaterFlow() {
  const { state, download, install } = useAppUpdater()
  const [dismissed, setDismissed] = useState(false)

  if (!isElectron() || state.status === 'idle') return null
  if (dismissed && state.status === 'available') return null

  return (
    <section
      role="status"
      aria-live="polite"
      aria-label="Application update"
      data-testid="v2-updater"
      className="fixed bottom-ay-40 right-ay-16 z-40 flex w-full max-w-sm flex-col gap-ay-12 rounded-ay-16 border border-ay-b2 bg-ay-p p-ay-16 text-ay-base text-ay-t shadow-ay-float animate-ay-rise motion-reduce:animate-none"
    >
      <div className="flex items-center justify-between gap-ay-8">
        <h2 className="font-mono text-ay-md font-bold">
          {state.status === 'available' && 'Update available'}
          {state.status === 'downloading' && 'Downloading update'}
          {state.status === 'downloaded' && 'Update ready'}
          {state.status === 'installing' && 'Restarting to update'}
          {state.status === 'error' && 'Update failed'}
        </h2>
        <Pill size="sm">{`v${state.version}`}</Pill>
      </div>

      {state.status === 'available' && (
        <>
          <p className="text-ay-md text-ay-t2">A new version is available. Download it when you are ready.</p>
          <div className="flex justify-end gap-ay-10">
            <Button variant="ghost" onClick={() => setDismissed(true)}>
              Later
            </Button>
            <Button onClick={download}>Download</Button>
          </div>
        </>
      )}

      {state.status === 'downloading' && <DownloadProgress percent={state.percent} />}

      {state.status === 'downloaded' && (
        <>
          <p className="text-ay-md text-ay-t2">The update is downloaded. Restart the app to install it.</p>
          <div className="flex justify-end">
            <Button onClick={install}>Install &amp; restart</Button>
          </div>
        </>
      )}

      {state.status === 'installing' && <p className="text-ay-md text-ay-t2">The app will restart in a moment.</p>}

      {state.status === 'error' && (
        <ErrorState
          variant="inline"
          error={{ title: 'The update could not be completed.', message: 'Check your connection and try again.', isUnexpected: false }}
          onRetry={download}
        />
      )}
    </section>
  )
}

function DownloadProgress({ percent }: { percent: number }) {
  const value = Math.min(100, Math.max(0, Math.round(percent)))
  return (
    <div className="flex flex-col gap-ay-6">
      <div
        role="progressbar"
        aria-label="Download progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        className="h-ay-6 w-full overflow-hidden rounded-ay-pill bg-ay-r"
      >
        <div
          className="h-full w-full origin-left bg-ay-a transition-transform duration-ay-pop motion-reduce:transition-none"
          style={{ transform: `scaleX(${value / 100})` }}
        />
      </div>
      <span className="font-mono text-ay-xs text-ay-m">{value}%</span>
    </div>
  )
}
