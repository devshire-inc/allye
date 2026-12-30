import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'

import { ThemeProvider } from '@/hooks/use-theme'
import LiveScreen from '../LiveScreen'
import { ShipDemoShell } from './ShipDemoShell'

// Dev-only demo harness (ALY-215 D-19): the REAL LiveScreen, fed by the folded design timeline.
// Imported only by dev/main.tsx (live-demo.html); never part of a build.

interface LiveDemoProps {
  queryClient: QueryClient
  /** A Ship scene (ALY-267 AC-04): the shell's box tree with the left menu in this state, and the theme store the scene reads. */
  shipMenu?: 'expanded' | 'collapsed'
}

/** Fresh query client and a router (LiveScreen reads `?session=`); no AuthProvider. */
export function LiveDemo({ queryClient, shipMenu }: LiveDemoProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        {shipMenu === undefined ? (
          <main id="main-content" className="min-h-screen bg-ay-bg text-ay-t">
            <LiveScreen />
          </main>
        ) : (
          <ThemeProvider>
            <ShipDemoShell rail={shipMenu === 'collapsed'}>
              <LiveScreen />
            </ShipDemoShell>
          </ThemeProvider>
        )}
      </BrowserRouter>
    </QueryClientProvider>
  )
}
