// Programmatic leave registry of the Document pattern (ALY-292.1; AC-01..03, D-02). `useLeaveGuard` covers Back /
// Forward, same-origin link clicks and unload; code that calls `navigate()` (a notification tap, Cmd+K, menus, toast
// actions, previous / next) asks through this module instead. Router-agnostic: it knows no router, only the guards
// that are mounted AND dirty right now.
// ZERO imports on purpose: eager code (SwMessageBridge, lib hook points) imports it by PATH, never through the
// `@v2/patterns` barrel, so the initial chunk stays inside its budget. Callers import it by the deep path
// `@v2/patterns/document/leave-registry` (like `@v2/patterns/shared/reload`): it is deliberately NOT a barrel
// export, because a runtime export of a pattern folder must be used in its gallery section (AC-12).
// Rules (the same as the link-click guard): no dirty guard = go at once and no prompt; otherwise ask the first dirty
// guard once (its own confirm; null = a prompt is already open, so the leave is dropped); cancel stays; confirm
// discards EVERY dirty guard (clears its flag and runs its `onDiscard`) before `go()` runs.

export interface LeaveGuardEntry {
  /** True while the guard holds unsaved text. */
  isDirty: () => boolean;
  /** Ask once: null when a prompt is already open. */
  confirmLeave: () => Promise<boolean> | null;
  /** The user chose to leave: clear the flag at once and run the caller's `onDiscard`. */
  discard: () => void;
}

const entries = new Set<LeaveGuardEntry>();

/** Registers a guard; returns its unregister function. */
export function registerLeaveGuard(entry: LeaveGuardEntry): () => void {
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

function dirtyEntries(): LeaveGuardEntry[] {
  return [...entries].filter((entry) => entry.isDirty());
}

async function ask(dirty: LeaveGuardEntry[]): Promise<boolean> {
  const asked = dirty[0]?.confirmLeave();
  if (!asked) return false; // a prompt is already open: drop this leave
  let ok = false;
  try {
    ok = await asked;
  } catch {
    return false; // a prompt that failed keeps the user on the page
  }
  if (!ok) return false;
  for (const entry of dirty) entry.discard();
  return true;
}

/** Resolves true when the caller may leave: nothing dirty, or the user confirmed (and the guards were discarded). */
export function confirmProgrammaticLeave(): Promise<boolean> {
  const dirty = dirtyEntries();
  return dirty.length === 0 ? Promise.resolve(true) : ask(dirty);
}

/**
 * Runs `go()` only when the leave is allowed. With nothing dirty `go()` runs synchronously (no tick of delay), so
 * clean and unguarded callers behave exactly as before. Usage: `void runGuarded(() => navigate(path))`.
 */
export function runGuarded(go: () => void): Promise<boolean> {
  const dirty = dirtyEntries();
  if (dirty.length === 0) {
    go();
    return Promise.resolve(true);
  }
  return ask(dirty).then((ok) => {
    if (ok) go();
    return ok;
  });
}
