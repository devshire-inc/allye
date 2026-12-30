import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "../Button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../Dialog";
import { ConfirmContext } from "./confirm-context";
import type { ConfirmFn, ConfirmOptions } from "./useConfirm";

// ConfirmProvider (ALY-69.6, AC-06, BR-04, D-02): one pending dialog at a time, driven by a promise.
// - The single-pending decision uses `pendingRef` (synchronous), never state, so two calls in the same
//   tick cannot both open.
// - Esc, outside click and Cancel resolve false (Dialog is not modalRequired). Resolve happens once.
// - Unmounting the provider while pending resolves false; a stale `confirm` called after unmount resolves
//   false immediately (`unmountedRef` is reset in the effect setup, so StrictMode remounts stay usable).
// - Initial focus: Confirm for default tone; Cancel for danger tone (a stray Enter must not destroy data).
//   Chained confirms (B asked right after A resolved) keep the dialog mounted, so focus is applied by an
//   effect per confirmation, not only by Radix's open auto-focus.
// - Focus returns to the element focused when confirm() was called. A chained confirm inherits the
//   previous opener (its own active element is the vanishing dialog button). If the opener left the
//   DOM (e.g. a RowMenu item) nothing is focused here: the caller restores focus where it makes sense.
// - role="alertdialog" (prototype), labelled by the title and described by the description when given.

interface Pending {
  resolve: (value: boolean) => void;
  options: ConfirmOptions;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const unmountedRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  const settle = useCallback((value: boolean) => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    pending.resolve(value);
    setCurrent(null);
  }, []);

  const confirm = useCallback<ConfirmFn>((options) => {
    if (unmountedRef.current || pendingRef.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const active = document.activeElement;
      const insideDialog = !!contentRef.current && contentRef.current.contains(active);
      if (!insideDialog && active instanceof HTMLElement && active !== document.body) {
        openerRef.current = active;
      }
      // Otherwise (focus is inside the dialog or on body while the previous dialog is closing) keep the
      // opener of the chain.
      const pending: Pending = { resolve, options };
      pendingRef.current = pending;
      setCurrent(pending);
    });
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const pending = pendingRef.current;
      pendingRef.current = null;
      pending?.resolve(false);
    };
  }, []);

  const focusDefault = useCallback((tone: ConfirmOptions["tone"]) => {
    (tone === "danger" ? cancelButtonRef : confirmButtonRef).current?.focus();
  }, []);

  // Chained confirm: the dialog stays mounted (no open auto-focus), so move focus per confirmation.
  // The first open is handled by onOpenAutoFocus (the portal content is not mounted yet in this effect).
  useEffect(() => {
    if (current) focusDefault(current.options.tone);
  }, [current, focusDefault]);

  const options = current?.options ?? null;
  const danger = options?.tone === "danger";
  const hasDescription = !!options?.description;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog
        open={current !== null}
        onOpenChange={(open) => {
          if (!open) settle(false);
        }}
      >
        {options ? (
          <DialogContent
            ref={contentRef}
            size="sm"
            role="alertdialog"
            {...(hasDescription ? {} : { "aria-describedby": undefined })}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              focusDefault(options.tone);
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // A newer confirmation already opened (chained): it restores focus when it closes.
              if (pendingRef.current) return;
              const opener = openerRef.current;
              openerRef.current = null;
              if (opener?.isConnected) opener.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>{options.title || "Confirm"}</DialogTitle>
              {options.description ? <DialogDescription>{options.description}</DialogDescription> : null}
            </DialogHeader>
            <DialogFooter>
              <Button ref={cancelButtonRef} variant="secondary" onClick={() => settle(false)}>
                {options.cancelLabel || "Cancel"}
              </Button>
              <Button ref={confirmButtonRef} variant={danger ? "danger" : "primary"} onClick={() => settle(true)}>
                {options.confirmLabel || "Confirm"}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </ConfirmContext.Provider>
  );
}
