import { useSyncExternalStore } from "react";

// Global command palette state (D-02): one store shared by the header command bar, the dock/mobile
// entry points and the palette itself. Plain module store so any shell part can open it.
export interface PaletteState {
  open: boolean;
  query: string;
}

const INITIAL: PaletteState = { open: false, query: "" };
let state: PaletteState = INITIAL;
const listeners = new Set<() => void>();

function set(next: PaletteState) {
  if (next.open === state.open && next.query === state.query) return;
  state = next;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

export interface PaletteStore extends PaletteState {
  openPalette: () => void;
  /** Closes and clears the query. */
  close: () => void;
  /** Clears the query and closes (team switch, sign-out: BR-08). */
  reset: () => void;
  setQuery: (query: string) => void;
}

const actions = {
  openPalette: () => set({ ...state, open: true }),
  close: () => set(INITIAL),
  reset: () => set(INITIAL),
  setQuery: (query: string) => set({ ...state, query }),
};

/** React binding: `const { open, query, openPalette, close, reset } = usePaletteStore()`. */
export function usePaletteStore(): PaletteStore {
  const s = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { ...s, ...actions };
}

/** Non-React access (shortcut handlers, sign-out cleanup). */
export const paletteStore = {
  getState: (): PaletteStore => ({ ...state, ...actions }),
  ...actions,
};
