import { createContext, useContext } from 'react'
import type { KbCapabilities, KbPage } from '@/types/kb.types'

/** No rights until a page or a space answers; the server stays authoritative (BR-03). */
export const KB_NO_CAPABILITIES: KbCapabilities = { read: false, write: false, delete: false }

/** What every v2 KB screen reads about the open location (same shape v1's `KbShellContext` carries). */
export interface KbShellValue {
  spaceKey: string | null
  page: KbPage | null
  capabilities: KbCapabilities
  canonicalPath: string | null
}

export const KB_EMPTY_SHELL: KbShellValue = {
  spaceKey: null,
  page: null,
  capabilities: KB_NO_CAPABILITIES,
  canonicalPath: null,
}

/** v2-owned: v2 never mounts v1's provider, so the two trees cannot read each other's state. */
export const KbShellContext = createContext<KbShellValue>(KB_EMPTY_SHELL)

export function useKbShell(): KbShellValue {
  return useContext(KbShellContext)
}

/** The one capabilities source for KB actions: open page, else none (spaces add theirs in the frame value). */
export function useKbCapabilities(): KbCapabilities {
  return useKbShell().capabilities
}
