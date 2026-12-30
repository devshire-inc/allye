import { useState } from "react";

// In-flight saves by property id (ALY-70.7). Internal, not in the barrel. Owned above the editors
// (PropertyPanel, or the standalone PropertyPill), so a pending save survives the unmount of its editor:
// the mobile Sheet closing, an md crossing, a property turning read-only. A remounted editor sees the save
// in flight: it shows `saving`, seeds its draft from the value being saved and ignores save until the
// promise settles.

export interface SaveTracker {
  /** The value being saved for `id`, while that save is in flight. */
  pending: (id: string) => string | undefined;
  /** Runs `onSave(value)` as the in-flight save of `id` through one promise path (a throw rejects). */
  start: (id: string, value: string, onSave: (value: string) => unknown) => Promise<unknown>;
}

/** A tracker that re-renders its owner when a save starts or settles. */
export function useSaveTracker(): SaveTracker {
  const [, setVersion] = useState(0);
  const [tracker] = useState<SaveTracker>(() => {
    const inFlight = new Map<string, { value: string }>();
    const changed = () => setVersion((version) => version + 1);
    return {
      pending: (id) => inFlight.get(id)?.value,
      start: (id, value, onSave) => {
        const token = { value };
        inFlight.set(id, token);
        changed();
        const run = new Promise((resolve) => resolve(onSave(value)));
        const settle = () => {
          if (inFlight.get(id) === token) inFlight.delete(id);
          changed();
        };
        // Attached first: the tracker is settled before the editor's own handlers run.
        run.then(settle, settle);
        return run;
      },
    };
  });
  return tracker;
}
