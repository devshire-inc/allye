// Dirty-work registry (ALY-292.2; AC-04, AC-05, D-03). A form that holds unsaved text and has no flusher (so it is
// invisible to `pendingFlushCount()` in lib/local-drafts) registers a probe here; the stale-chunk recovery in
// v2/switch/PwaBridge reads `hasDirtyWork()` next to `pendingFlushCount()` and skips its automatic reload while any
// probe answers true. Flag only: nothing is flushed, so `flushAll`, logout and the user's own Reload are unchanged.
// Pull-based: the probe is called when asked, never cached, so it always reflects the form right now.
// Eager code (PwaBridge) imports this by the deep path `@v2/patterns/shared/dirty-work`, never through the
// `@v2/patterns` barrel; react is the only import on purpose (shared/ is not a pattern folder, so AC-12 skips it).

import { useEffect, useRef } from "react";

/** One registration per owner (wrapped, so the same function registered twice stays two owners). */
interface Entry {
  probe: () => boolean;
}

const entries = new Set<Entry>();

/** Registers a probe; returns its unregister function (safe to call twice). */
export function registerDirtyWork(probe: () => boolean): () => void {
  const entry: Entry = { probe };
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

/** True while any registered probe reports unsaved work. A probe that throws counts as dirty (never lose text). */
export function hasDirtyWork(): boolean {
  for (const entry of entries) {
    try {
      if (entry.probe()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Joins the registry for the life of the calling component. `dirty` is a flag, or a function pulled at ask time;
 * the registration is made once and always reads the latest value. Unregisters on unmount.
 */
export function useDirtyWork(dirty: boolean | (() => boolean)): void {
  const latest = useRef(dirty);
  useEffect(() => {
    latest.current = dirty;
  });
  useEffect(
    () =>
      registerDirtyWork(() => {
        const value = latest.current;
        return typeof value === "function" ? value() : value;
      }),
    [],
  );
}
