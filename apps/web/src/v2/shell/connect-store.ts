import { useSyncExternalStore } from "react";

import type { ConnectQueryStatus } from "@/hooks/use-connect-status";
import { readLastHarness, writeLastHarness } from "./connect/connect-prefs";
import { DEFAULT_HARNESS, type HarnessId } from "./connect/match-harness";

// Connect-agent open store (ALY-254.3, BR-06, BR-08, BR-10, D-12): one module store behind every entry point (nav,
// More, palette, Home, deep link, auto-open), modelled on palette-store.ts. It holds only what the entry points
// and the dialog share: open, the selected harness, the session-only waiting mark and the grants summary that
// ConnectAgentMount publishes (entry components read ONLY this store, never the grants query).
export interface ConnectState {
  open: boolean;
  harness: HarnessId;
  /** Harness selected when the first copy happened while not connected. Session-only: never persisted (BR-06). */
  waiting: HarnessId | null;
  grants: { status: ConnectQueryStatus; count: number };
}

export type ConnectEntryState = "unknown" | "setup" | "waiting" | "connected";

/** What an entry point shows: nothing until the grants read succeeded (AC-06), then connected > waiting > setup. */
export function connectEntryState(s: ConnectState): ConnectEntryState {
  if (s.grants.status !== "success") return "unknown";
  if (s.grants.count > 0) return "connected";
  return s.waiting !== null ? "waiting" : "setup";
}

const INITIAL: ConnectState = {
  open: false,
  harness: DEFAULT_HARNESS,
  waiting: null,
  grants: { status: "pending", count: 0 },
};
let state: ConnectState = INITIAL;
// The control that opened the dialog, for the focus return (AC-22). Not state: nothing renders from it.
let opener: HTMLElement | null = null;
const listeners = new Set<() => void>();

function set(next: ConnectState) {
  if (
    next.open === state.open &&
    next.harness === state.harness &&
    next.waiting === state.waiting &&
    next.grants.status === state.grants.status &&
    next.grants.count === state.grants.count
  ) {
    return;
  }
  state = next;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

export interface ConnectStore extends ConnectState {
  /** Opens the dialog on `harness` (a deep link: it becomes the last selected one) or on the last selected harness. */
  openConnect: (options?: { harness?: HarnessId; opener?: HTMLElement | null }) => void;
  /** Closes and gives focus back to the stored opener (palette and deep link have none). */
  close: () => void;
  /** Shows that harness's guide and stores it as the last selected one (BR-08). */
  selectHarness: (id: HarnessId) => void;
  /** The first successful copy while no grant exists: waiting for the selected harness (BR-06). */
  markWaiting: () => void;
  /** Published by ConnectAgentMount; a grant ends waiting. */
  setGrants: (grants: ConnectState["grants"]) => void;
  reset: () => void;
}

function openConnect(options?: { harness?: HarnessId; opener?: HTMLElement | null }) {
  const requested = options?.harness;
  if (requested !== undefined) writeLastHarness(requested);
  opener = options?.opener ?? null;
  set({ ...state, open: true, harness: requested ?? readLastHarness() });
}

function close() {
  const target = opener;
  opener = null;
  set({ ...state, open: false });
  // After the dialog unmounted: Radix has no trigger to return to, so the store does it.
  if (target) {
    setTimeout(() => {
      if (target.isConnected) target.focus();
    }, 0);
  }
}

function selectHarness(id: HarnessId) {
  writeLastHarness(id);
  set({ ...state, harness: id });
}

function markWaiting() {
  if (state.grants.count !== 0) return;
  set({ ...state, waiting: state.harness });
}

function setGrants(grants: ConnectState["grants"]) {
  set({ ...state, grants: { status: grants.status, count: grants.count }, waiting: grants.count > 0 ? null : state.waiting });
}

function reset() {
  opener = null;
  set(INITIAL);
}

const actions = { openConnect, close, selectHarness, markWaiting, setGrants, reset };

/** React binding: `const { open, harness, waiting, grants, openConnect, close } = useConnectStore()`. */
export function useConnectStore(): ConnectStore {
  const s = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { ...s, ...actions };
}

/** Non-React access (shortcut handlers, sign-out cleanup, tests). */
export const connectStore = {
  getState: (): ConnectStore => ({ ...state, ...actions }),
  ...actions,
};
