import { useState, type ReactNode } from 'react'
import { AllyeLogo } from '@v2/assets'
import { AuthFrame } from '@v2/shell'
import { MonoTitle } from '@v2/ui'

// Shared frame of every v2 auth screen (ALY-77.4, AC-02, AC-08, D-02). Auth routes sit outside
// VersionedLayout, so the screen renders its own AuthFrame (the title bar on Electron). Layouts follow
// Auth.dc.html (brand panel + form column at md and up) and M-Auth.dc.html (brand strip over a rounded
// sheet below md). Deviations: logo size 72 -> 52 (largest AllyeLogo step), brand panel 560 -> 2/5 of the
// width, form column 420 -> 1/2 of its area, mobile strip height 250 -> padding, decorative stars and the
// fake "api · mcp · web online" status lines are not rendered (no data support), the sheet radius 26 -> 16.

/** True when the page is inside another browsing context; a throwing `window.top` counts as framed. */
export function isFramed(): boolean {
  try {
    return window.top !== window.self
  } catch {
    return true
  }
}

/** Computed once, synchronously, before the first render and before any child effect runs. */
export function useFrameGuard(): boolean {
  const [framed] = useState(isFramed)
  return framed
}

const LOGO_SIZE = 52 as const

export interface AuthScreenProps {
  title: string
  subtitle?: ReactNode
  children?: ReactNode
  footer?: ReactNode
}

export function AuthScreen({ title, subtitle, children, footer }: AuthScreenProps) {
  const framed = useFrameGuard()

  if (framed) {
    return (
      <AuthFrame>
        <div role="status" className="flex h-full items-center justify-center p-ay-24 text-center">
          <div className="flex flex-col gap-ay-8">
            <MonoTitle as="h1" size="2xl">
              Open in a new tab
            </MonoTitle>
            <p className="m-ay-0 text-ay-base text-ay-m">For your security, sign in is not available inside a frame.</p>
          </div>
        </div>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame>
      <div className="flex min-h-full flex-col md:flex-row">
        <aside
          aria-label="Allye"
          className="relative hidden shrink-0 flex-col justify-between gap-ay-40 overflow-hidden border-r border-ay-b bg-ay-p p-ay-52 md:flex md:w-2/5"
        >
          <span className="font-mono text-ay-sm text-ay-m">$ allye.app · sign-in</span>
          <div className="flex animate-ay-rise flex-col gap-ay-28">
            <AllyeLogo variant="lockup" size={LOGO_SIZE} motion="idle" />
            <p className="m-ay-0 text-ay-xl text-ay-t2">
              Shared workspace where teams and AI agents track work: projects, specs, knowledge, memories and skills.
            </p>
          </div>
          <span aria-hidden="true" />
        </aside>
        <div
          data-part="brand-strip"
          className="flex shrink-0 flex-col items-center justify-center gap-ay-12 border-b border-ay-b bg-ay-p py-ay-52 md:hidden"
        >
          <AllyeLogo variant="mark" size={LOGO_SIZE} motion="idle" />
          <span className="font-mono text-ay-xs text-ay-m">&gt; awaiting credentials</span>
        </div>
        <main className="-mt-ay-24 relative flex min-w-0 flex-1 flex-col rounded-t-ay-16 border-t border-ay-b bg-ay-bg px-ay-20 pb-ay-20 pt-ay-24 md:mt-ay-0 md:items-center md:justify-center md:border-t-0 md:px-ay-24">
          <div className="flex w-full animate-ay-rise flex-col gap-ay-16 motion-reduce:animate-none md:w-1/2 md:gap-ay-20">
            <div className="flex flex-col gap-ay-6">
              <MonoTitle as="h1" cursor className="md:text-ay-4xl">
                {title}
              </MonoTitle>
              {subtitle ? <div className="text-ay-base text-ay-m">{subtitle}</div> : null}
            </div>
            {children}
            {footer ? <div className="text-center text-ay-md text-ay-m">{footer}</div> : null}
          </div>
        </main>
      </div>
    </AuthFrame>
  )
}
