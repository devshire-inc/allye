import { useContext } from "react";

import { ConfirmContext } from "./confirm-context";

// Confirm promise API (ALY-69.6, AC-06, BR-04, D-02). The provider lives in ConfirmProvider.tsx.

export interface ConfirmOptions {
  title: string;
  description?: string;
  /** Empty or missing falls back to "Confirm". */
  confirmLabel?: string;
  /** Empty or missing falls back to "Cancel". */
  cancelLabel?: string;
  /** `danger` renders Confirm as the solid danger Button and focuses Cancel first (safer default). */
  tone?: "default" | "danger";
}

export type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

/**
 * Returns `confirm(options): Promise<boolean>`: true on confirm; false on cancel, Esc, outside click,
 * provider unmount (also for a stale reference called afterwards), or when another confirmation is
 * already pending (no second dialog is opened).
 */
export function useConfirm(): ConfirmFn {
  const confirm = useContext(ConfirmContext);
  if (!confirm) {
    throw new Error("useConfirm must be used inside a <ConfirmProvider>.");
  }
  return confirm;
}
