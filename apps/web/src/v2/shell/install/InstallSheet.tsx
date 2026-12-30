import type { RefObject } from "react";

import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@v2/ui";

// "How to install" on iOS (ALY-272 AC-20, D-10). Safari has no install prompt, so the sheet lists the steps. The
// caller holds `open` and the opener: the sheet has no Trigger of its own (Radix only returns focus to a Trigger),
// so on close it focuses `returnFocusRef` itself (AC-20), the pattern of the Live answer sheet.
const STEPS = [
  "Tap Share in the browser toolbar.",
  "Choose Add to Home Screen.",
  "Keep Open as Web App on, if you see it.",
  "Open Allye from your Home Screen and sign in.",
] as const;

export interface InstallSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The control that opened the sheet; it gets the focus back when the sheet closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function InstallSheet({ open, onOpenChange, returnFocusRef }: InstallSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        padded
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocusRef?.current?.focus({ preventScroll: true });
        }}
      >
        <SheetHeader>
          <SheetTitle>Install Allye</SheetTitle>
          <SheetDescription>Add Allye to your Home Screen to open it like an app.</SheetDescription>
        </SheetHeader>
        <ol className="m-ay-0 list-decimal pl-ay-24 text-ay-base text-ay-t">
          {STEPS.map((step) => (
            <li key={step} className="pb-ay-8 last:pb-ay-0">
              {step}
            </li>
          ))}
        </ol>
        <SheetFooter>
          <SheetClose asChild>
            <Button variant="secondary">Done</Button>
          </SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
