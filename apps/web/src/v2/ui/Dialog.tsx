import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cva, type VariantProps } from "class-variance-authority";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ElementRef,
  type HTMLAttributes,
} from "react";

import { PixelIcon } from "@v2/assets";

import { cn } from "./cn";
import { IconButton } from "./IconButton";
import {
  DIALOG_DESCRIPTION,
  DIALOG_FOOTER,
  DIALOG_HEADER,
  DIALOG_TITLE,
  SCRIM,
  STICKY_FOOTER,
  STICKY_HEADER,
} from "./overlay-classes";

// Dialog (ALY-69.5, AC-05, AC-10, D-07, BR-02) on Radix: focus trap, Esc and outside-click close, focus
// restored to the trigger, aria-labelledby/describedby wired by DialogTitle/DialogDescription (Radix warns
// in the console when either is missing). Prototype sign-out dialog (App.dc.html ~l.76): scrim `c.scrim`
// with `fadein`, panel `pop`, 420 wide, 24 padding, radius 18, bg p, 1px border b2, shadow
// `0 30px 80px shs`, 14 gap; title JetBrains Mono 700 22px; actions right-aligned, 10 gap.
// Normalized: radius 18 -> 16 (rounded-ay-16), title 22 -> 20 (text-ay-2xl), width 420 -> Tailwind max-w
// steps (sm 384 / md 448 / lg 512; default md), 10 gap -> gap-ay-10. Motion is the token classes
// (animate-ay-dim scrim, animate-ay-pop panel); exit is instant (Radix unmounts on close, no exit token).
// modalRequired blocks Esc and outside click only: a controlled `open`/`onOpenChange`, DialogClose and
// any caller button still close it, so every modalRequired dialog must render a visible Close/Cancel.
// Nested dialogs: Esc closes only the topmost layer (Radix DismissableLayer).
// Submit loading state is the caller's: render the submit Button with `loading` so it blocks double submit.

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

// Sizes (ALY-254.1, D-13): `xl` is the connect-agent panel, 900 x 800 from SIZES tokens, capped to the wrapper
// (the viewport minus its padding) and top-aligned 48 from the top; `full` is the phone variant: inset 0,
// 100dvh, no radius and no border (the radius and border classes live in the other sizes so `full` simply has
// none), with no wrapper padding. `padding: "none"` drops the panel padding and gap so a layout owns them.
const PANEL_FRAME = "rounded-ay-16 border border-ay-b2";

const dialogContent = cva(
  "relative z-50 flex max-h-full w-full flex-col overflow-y-auto bg-ay-p text-ay-base text-ay-t shadow-ay-dialog animate-ay-pop",
  {
    variants: {
      size: {
        sm: `max-w-sm ${PANEL_FRAME}`,
        md: `max-w-md ${PANEL_FRAME}`,
        lg: `max-w-lg ${PANEL_FRAME}`,
        xl: `h-ay-connect-dialog-h max-w-ay-connect-dialog ${PANEL_FRAME}`,
        full: "h-dvh max-w-none",
      },
      padding: {
        default: "gap-ay-14 p-ay-24",
        none: "gap-ay-0 p-ay-0",
      },
    },
    defaultVariants: { size: "md", padding: "default" },
  },
);

// Safe areas (ALY-272.6, AC-13): the wrapper is the only element that reaches the screen edges, so it carries the
// insets. A centred dialog keeps its 16px gap as `max(16px, inset)` (`ay-inset-*`), so a notch or the home indicator
// only ever adds to it; `full` has no gap and pads exactly the inset (`ay-safe-*`), the panel (`max-h-full`) then fills
// what is left, so its header, close button and footer never sit under the notch or the indicator. The `xl` top gap
// stays the 48px `connect-dialog-top` (it is already past any top inset). At zero insets every size renders as before.
const dialogWrapper = cva("fixed inset-ay-0 z-50 flex justify-center", {
  variants: {
    size: {
      sm: "items-center pb-ay-inset-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-inset-top",
      md: "items-center pb-ay-inset-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-inset-top",
      lg: "items-center pb-ay-inset-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-inset-top",
      xl: "items-start pb-ay-inset-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-connect-dialog-top",
      full: "items-stretch pb-ay-safe-bottom pl-ay-safe-left pr-ay-safe-right pt-ay-safe-top",
    },
  },
  defaultVariants: { size: "md" },
});

const CLOSE_ICON = 16 as const;

export interface DialogContentProps
  extends Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, "dangerouslySetInnerHTML">,
    VariantProps<typeof dialogContent> {
  /** When true Esc and outside click do not close; only an explicit DialogClose / controlled state does. */
  modalRequired?: boolean;
}

export const DialogContent = forwardRef<ElementRef<typeof DialogPrimitive.Content>, DialogContentProps>(
  function DialogContent(
    { size, padding, modalRequired = false, className, children, onEscapeKeyDown, onInteractOutside, ...rest },
    ref,
  ) {
    return (
      <DialogPrimitive.Portal>
        <div className={dialogWrapper({ size })}>
          <DialogPrimitive.Overlay className={`fixed inset-ay-0 ${SCRIM}`} />
          <DialogPrimitive.Content
            ref={ref}
            {...rest}
            onEscapeKeyDown={(event) => {
              onEscapeKeyDown?.(event);
              if (modalRequired) event.preventDefault();
            }}
            onInteractOutside={(event) => {
              onInteractOutside?.(event);
              if (modalRequired) event.preventDefault();
            }}
            className={cn(dialogContent({ size, padding }), className)}
          >
            {children}
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    );
  },
);

export interface DialogStickyProps extends Omit<HTMLAttributes<HTMLDivElement>, "dangerouslySetInnerHTML"> {
  /** Opt-in (ALY-176): pins the slot to the top (header) or bottom (footer) of the scrolling panel. */
  sticky?: boolean;
}

export const DialogHeader = forwardRef<HTMLDivElement, DialogStickyProps>(function DialogHeader(
  { className, sticky = false, ...rest },
  ref,
) {
  return <div ref={ref} {...rest} className={cn(DIALOG_HEADER, sticky && `${STICKY_HEADER} bg-ay-p`, className)} />;
});

/** Visible close control (ALY-176, BR-02): an X for the header, so a phone user never depends on Escape. */
export const DialogCloseButton = forwardRef<HTMLButtonElement, { label?: string; className?: string }>(
  function DialogCloseButton({ label = "Close", className }, ref) {
    return (
      <DialogPrimitive.Close asChild>
        <IconButton ref={ref} label={label} size="sm" icon={<PixelIcon name="close" size={CLOSE_ICON} />} className={className} />
      </DialogPrimitive.Close>
    );
  },
);

export const DialogTitle = forwardRef<
  ElementRef<typeof DialogPrimitive.Title>,
  Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Title>, "dangerouslySetInnerHTML">
>(function DialogTitle({ className, ...rest }, ref) {
  return (
    <DialogPrimitive.Title
      ref={ref}
      {...rest}
      className={cn(DIALOG_TITLE, className)}
    />
  );
});

export const DialogDescription = forwardRef<
  ElementRef<typeof DialogPrimitive.Description>,
  Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Description>, "dangerouslySetInnerHTML">
>(function DialogDescription({ className, ...rest }, ref) {
  return (
    <DialogPrimitive.Description
      ref={ref}
      {...rest}
      className={cn(DIALOG_DESCRIPTION, className)}
    />
  );
});

/** Actions slot, right-aligned (Cancel + primary). */
export const DialogFooter = forwardRef<HTMLDivElement, DialogStickyProps>(function DialogFooter(
  { className, sticky = false, ...rest },
  ref,
) {
  return <div ref={ref} {...rest} className={cn(DIALOG_FOOTER, sticky && `${STICKY_FOOTER} bg-ay-p pt-ay-8`, className)} />;
});
