import { useEffect, useRef, useState } from "react";

import type { SaveTracker } from "./save-tracker";
import type { EditablePropertyItem, PropertyEditorProps } from "./types";

// Edit state of one property popover (ALY-70.7, AC-13). Internal.
// - The draft is seeded on every open (and on mount) from the value being saved when a save is in flight,
//   else from `editValue ?? value`; it is kept while open (also after a rejection). Closing discards it.
// - `onSave` runs through the owner's SaveTracker, one promise path: a value or a resolved promise closes
//   the popover; a rejection or a synchronous throw keeps it open with the draft and marks the failure.
// - A save stays in flight until its promise settles, across close, reopen and unmount (the tracker lives
//   above the editor): meanwhile `saving` is true and `save` is ignored.
// - Every open, close and save starts a new attempt, and an unmounted editor ends its attempt. A result
//   applies only to the attempt that started it: the late result of a dismissed attempt is dropped (no
//   close, no error, no reopen).
// - A failure is withdrawn (onFailureChange(false)) on close, on a new save and on unmount.

export interface PropertyEdit {
  open: boolean;
  setOpen: (open: boolean) => void;
  editor: Omit<PropertyEditorProps, "errorId">;
  /** The last save of the open popover was rejected. */
  failed: boolean;
}

export function usePropertyEdit(
  property: EditablePropertyItem,
  tracker: SaveTracker,
  onFailureChange?: (failed: boolean) => void,
): PropertyEdit {
  const seed = () => tracker.pending(property.id) ?? property.editValue ?? property.value;
  const [open, setOpenState] = useState(false);
  const [draft, setDraft] = useState(seed);
  const [failed, setFailedState] = useState(false);
  const attempt = useRef(0);
  const failedRef = useRef(false);
  const onFailureRef = useRef(onFailureChange);

  useEffect(() => {
    onFailureRef.current = onFailureChange;
  });
  useEffect(
    () => () => {
      attempt.current += 1;
      if (failedRef.current) onFailureRef.current?.(false);
    },
    [],
  );

  const setFailed = (next: boolean) => {
    failedRef.current = next;
    setFailedState(next);
    onFailureRef.current?.(next);
  };

  const setOpen = (next: boolean) => {
    attempt.current += 1;
    setFailed(false);
    if (next) setDraft(seed());
    setOpenState(next);
  };

  const save = (next?: string) => {
    if (tracker.pending(property.id) !== undefined) return;
    const value = next ?? draft;
    if (next !== undefined) setDraft(next);
    const id = ++attempt.current;
    setFailed(false);
    tracker.start(property.id, value, property.onSave).then(
      () => {
        if (attempt.current === id) setOpen(false);
      },
      () => {
        if (attempt.current === id) setFailed(true);
      },
    );
  };

  const saving = tracker.pending(property.id) !== undefined;
  return { open, setOpen, failed, editor: { draft, setDraft, save, cancel: () => setOpen(false), saving } };
}
