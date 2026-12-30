import type { ReactNode } from 'react'

import { useIsMobile } from '@/hooks/use-mobile'

// Dev-only frame of the Ship scenes (ALY-267 AC-04, AC-12). The real AppShell needs a signed-in user, so this keeps exactly what
// the scene's size depends on: the box tree of AppShell (`fixed inset-0`, one `main#main-content` that may scroll, the breakpoint
// of `useIsMobile`) and blank blocks of the same tokens where the menu (232, or 68 as a rail) and the tab bar (84) go, as the
// boards draw theirs. Imported only by dev/LiveDemo.tsx; never part of a build.

interface ShipDemoShellProps {
  /** The left menu as its icon rail. */
  rail: boolean
  children: ReactNode
}

export function ShipDemoShell({ rail, children }: ShipDemoShellProps) {
  const mobile = useIsMobile()
  return (
    <div className="fixed inset-0 flex flex-col bg-ay-bg text-ay-t">
      <div className="flex min-h-0 flex-1">
        {mobile ? null : <div data-demo-shell="nav" aria-hidden="true" className={`h-full shrink-0 border-r border-ay-b bg-ay-p ${rail ? 'w-ay-nav-rail' : 'w-ay-nav'}`} />}
        <div className="flex min-w-0 flex-1 flex-col">
          <main id="main-content" tabIndex={-1} className="min-h-0 flex-1 overflow-auto focus:outline-none">
            {children}
          </main>
          {mobile ? <div data-demo-shell="tabbar" aria-hidden="true" className="h-ay-tabbar-safe shrink-0 border-t border-ay-b bg-ay-p" /> : null}
        </div>
      </div>
    </div>
  )
}
