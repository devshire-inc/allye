import { createContext, createElement, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

/**
 * Open state of the right rail's SHEET (ALY-73.5): below the desktop breakpoint the rail content is not
 * shown inline; it opens as a `Sheet` from the page dock's "Links" action (KB-Mobile-Note).
 *
 * Contract: the composition (ALY-73.11) mounts `<KbRailProvider>` above `KbLayout` (next to
 * `KbPageContextProvider`), so the page's dock action (`KbPage`/`KbPageHeader`, owned by 73.4) can call
 * `useKbRail().openSheet()` and the rail (a `KbLayout` `rail` slot) renders the sheet from `sheetOpen`.
 * Outside a provider the hook is inert (nothing opens).
 */
export interface KbRailContextValue {
  sheetOpen: boolean
  openSheet: () => void
  closeSheet: () => void
  setSheetOpen: (open: boolean) => void
}

const noop = () => {}
const INERT: KbRailContextValue = { sheetOpen: false, openSheet: noop, closeSheet: noop, setSheetOpen: noop }

const KbRailContext = createContext<KbRailContextValue | null>(null)

export function KbRailProvider({ children }: { children?: ReactNode }) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const openSheet = useCallback(() => setSheetOpen(true), [])
  const closeSheet = useCallback(() => setSheetOpen(false), [])
  const value = useMemo(() => ({ sheetOpen, openSheet, closeSheet, setSheetOpen }), [sheetOpen, openSheet, closeSheet])
  return createElement(KbRailContext.Provider, { value }, children)
}

export function useKbRail(): KbRailContextValue {
  return useContext(KbRailContext) ?? INERT
}
